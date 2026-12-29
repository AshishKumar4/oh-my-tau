import { afterEach, expect, test } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { Terminal } from "@oh-my-pi/pi-utils/vterm";
import { HubLink } from "../../../../src/home/hub-link";
import type { OpenPane, TerminalWindow, Workspace } from "../../../../src/home/workspace";
import type { HubSession } from "../../../../src/remote/hub";
import { Home } from "../../../../src/ui/apps/home/home";
import { HomeModel } from "../../../../src/ui/apps/home/model";
import { paintAppRows, paintStyledRows } from "../harness";

const env = staticEnvironment(loadThemeSync("dark"));

function session(pid: number, name: string, status: HubSession["status"], more: Partial<HubSession> = {}): HubSession {
	return {
		pid,
		name,
		title: `🧪 ${name}: Work on ${name}`,
		sessionId: `id-${pid}`,
		project: "/work",
		cwd: `/work/${name}`,
		tty: `/dev/pts/${pid}`,
		status,
		since: Date.now(),
		runningAgents: 0,
		controllable: true,
		...more,
	};
}

function asks(pid: number, name: string, question: string, options: string[]): HubSession {
	const dialog = {
		type: "extension_ui_request" as const,
		id: `q-${pid}`,
		method: "select" as const,
		title: question,
		options,
	};
	return session(pid, name, "asking", { dialog });
}

const windowOf = (pid: number, more: Partial<TerminalWindow> = {}): TerminalWindow => ({
	id: `@${pid}`,
	group: "main",
	index: pid,
	cwd: "/work",
	panes: [{ id: `%${pid}`, tty: `/dev/pts/${pid}`, pid, active: true }],
	layout: `b25d,80x24,0,0,${pid}`,
	activeAt: Date.now(),
	...more,
});

/** A pane that shows `on <its id>`, ends when told to, and notes what is done with it. */
function fakePane(id: string, room: { columns: number; rows: number }, noted: Noted): OpenPane & { end(): void } {
	const terminal = new Terminal({ cols: room.columns, rows: room.rows, scrollback: 0 });
	terminal.write(`on ${id}`);
	const ended = Promise.withResolvers<void>();
	const end = () => {
		noted.closedPanes.push(id);
		ended.resolve();
	};
	return {
		closed: ended.promise,
		version: signal(1),
		terminal,
		key: event => void noted.typed.push(`${id} ${event.id}`),
		paste() {},
		mouse() {},
		resize() {},
		close: end,
		end,
		isPrefix: key => key.id === "ctrl+b",
		takeRoom: () => void noted.entered.push(id),
		sizing: () => false,
	};
}

interface Noted {
	/** The panes the user went into, and the keys they typed in them. */
	entered: string[];
	typed: string[];
	closedPanes: string[];
	panes: Map<string, ReturnType<typeof fakePane>>;
}

/** Home over a hub and terminals that only note what is asked of them. */
async function open(sessions: HubSession[], windows: TerminalWindow[], width = 120) {
	// The size of the screen last painted, as Home's terminal tells it.
	const size = { columns: width, rows: 30 };
	const asked: Record<string, unknown>[] = [];
	const noted: Noted = { entered: [], typed: [], closedPanes: [], panes: new Map() };
	const closed: string[] = [];
	let isOver = false;
	let send = (_frame: object): void => {};
	const hub = new HubLink(receive => {
		send = frame => receive(JSON.stringify(frame));
		return {
			close() {},
			send(text) {
				const request = JSON.parse(text);
				asked.push(request);
				if (request.op === "start") {
					windows.push(windowOf(9));
					send({ t: "sessions", changed: [session(9, "fresh", "idle")] });
				}
				const saved = { sessionId: "old", title: "Fix the login", cwd: "/work/shop", at: 1 };
				const data =
					request.op === "recent"
						? { projects: [{ cwd: "/work/shop", at: 1 }], sessions: [saved] }
						: request.op === "start"
							? { pid: 9, window: "@9" }
							: undefined;
				queueMicrotask(() => send({ t: "result", id: request.id, data }));
			},
		};
	});
	const workspace: Workspace = {
		windows: async () => [...windows],
		picture: async id => [`\x1b[32mon ${id}\x1b[0m`, ""],
		open: (pane, room) => {
			const fake = fakePane(pane.id, room, noted);
			noted.panes.set(pane.id, fake);
			return fake;
		},
		start: async () => ({ id: "@9", pid: 9 }),
		rename: async () => {},
		close: async id => void closed.push(id),
		tidy: async () => {},
	};
	const model: HomeModel = new HomeModel({
		hub,
		workspace,
		cwd: "/work/here",
		size: { columns: () => size.columns, rows: () => size.rows },
		copy: () => {},
		pass: () => {},
		quit: () => void (isOver = true),
	});
	model.run();
	running.push(model);
	send({ t: "sessions", sessions });
	await Bun.sleep(5);
	return {
		send,
		asked: (op: string) => asked.filter(request => request.op === op),
		model,
		...noted,
		closed,
		isOver: () => isOver,
		async press(...ids: string[]) {
			for (const id of ids) {
				this.screen();
				this.pressUnseen(id);
				await Bun.sleep(5);
			}
		},
		/** A key on its way while the screen still shows what was there before. */
		pressUnseen: (id: string) => model.key({ id, text: id.length === 1 ? id : undefined, kind: "press" }),
		click: (act: string) => model.click(act),
		paste: (text: string) => model.paste(text),
		/** Painted, and looked at long enough to be read. */
		async read() {
			this.screen();
			await Bun.sleep(320);
		},
		hold: (id: string) => model.key({ id, text: id, kind: "repeat" }),
		rows: () => paintStyledRows(() => Home({ model, rows: () => 30 }), env, 120),
		screen(columns = width, rows = 30) {
			size.columns = columns;
			size.rows = rows;
			return paintAppRows(() => Home({ model, rows: () => rows }), env, columns)
				.map(stripEscapes)
				.join("\n");
		},
	};
}

const running: HomeModel[] = [];
afterEach(() => {
	for (const model of running.splice(0)) model.dispose();
});

test("lists sessions by what they need in a sidebar, with the window of the selected one beside it", async () => {
	const home = await open(
		[
			session(1, "docs", "idle"),
			session(2, "api", "working", { line: "\x1b]0;x\x07bun test\x1b[2J" }),
			asks(3, "shop", "Ship it?", ["Yes"]),
		],
		[windowOf(1), windowOf(2), windowOf(3), windowOf(7, { name: "logs", command: "journalctl" })],
	);
	const wide = home.screen();
	const places = [
		"Needs you 1",
		"shop",
		"Ship it?",
		"Working 1",
		"api",
		"bun test",
		"Ready 1",
		"docs",
		"Terminals 1",
		"logs",
	];
	const found = places.map(text => wide.indexOf(text));
	expect(found).toEqual(found.toSorted((a, b) => a - b));
	expect(found).not.toContain(-1);
	// Beside it, the window of the selected one, as it is: looking does not go in.
	expect(wide).toContain("on %3");
	expect(home.entered).toEqual([]);
	// What a session says cannot reach the terminal as anything but text.
	expect(home.rows().join("\n")).not.toMatch(/\x1b\](?!8;)|\x1b\[2J/);
	await home.press("/", "j", "o", "u", "r", "enter");
	expect(home.entered).toEqual(["%7"]);
});

test("moving in the sidebar shows each window beside it, and closes the one before; going in and back is Ctrl+\\", async () => {
	const home = await open([session(1, "docs", "idle")], [windowOf(1), windowOf(2)]);
	expect(home.screen()).toContain("on %1");
	await home.press("down");
	expect(home.screen()).toContain("on %2");
	expect(home.closedPanes).toEqual(["%1"]);
	// In, typing for the window, and back to the sidebar with the same key; what is typed there is the sidebar's.
	await home.press("ctrl+\\", "a", "ctrl+\\");
	expect(home.entered).toEqual(["%2"]);
	expect(home.typed).toEqual(["%2 a"]);
	await home.press("up");
	expect(home.screen()).toContain("on %1");
	expect(home.closedPanes).toEqual(["%1", "%2"]);
});

test("the prefix and z show the window alone and bring the sidebar back; the prefix twice sends it", async () => {
	const home = await open([session(1, "docs", "idle")], [windowOf(1)]);
	await home.press("enter");
	expect(home.model.layout().side).toBeGreaterThan(0);
	await home.press("ctrl+b", "z");
	expect(home.model.layout()).toMatchObject({ side: 0, window: { left: 0, columns: 120 } });
	expect(home.screen()).not.toContain("Ready 1");
	await home.press("ctrl+b", "z", "ctrl+b", "ctrl+b", "ctrl+b", "x");
	expect(home.model.layout().side).toBeGreaterThan(0);
	expect(home.typed).toEqual(["%1 ctrl+b", "%1 ctrl+b", "%1 x"]);
	// Back to the sidebar brings it back too.
	await home.press("ctrl+b", "z", "ctrl+\\");
	expect(home.model.layout().side).toBeGreaterThan(0);
	expect(home.model.focus()).toBe("sidebar");
});

test("a narrow screen has a slim sidebar of tiles, and under 70 columns the sidebar covers the window while it has the focus", async () => {
	const slim = await open([session(1, "docs", "idle")], [windowOf(1)], 100);
	expect(slim.model.layout()).toMatchObject({ side: 7, slim: true, window: { left: 7, columns: 93 } });
	expect(slim.screen()).toContain(" D ");
	const narrow = await open([session(1, "docs", "idle")], [windowOf(1)], 64);
	expect(narrow.model.layout()).toMatchObject({ side: 36, window: { left: 0, columns: 64 } });
	expect(narrow.screen()).toContain("docs");
	await narrow.press("enter");
	expect(narrow.model.layout()).toMatchObject({ side: 0, window: { left: 0, columns: 64 } });
	expect(narrow.screen()).not.toContain("docs");
});

test("? lists the keys over the window, and the next key puts them away and does what it does", async () => {
	const home = await open([session(1, "shop", "idle"), session(2, "docs", "idle")], []);
	expect(home.screen(120, 30)).toContain("? keys");
	await home.press("?");
	const keys = home.screen(120, 30);
	expect(keys).toContain("After your tmux prefix");
	expect(keys).toContain("only the window");
	await home.press("down");
	const after = home.screen(120, 30);
	expect(after).not.toContain("After your tmux prefix");
	expect(after).toMatch(/▎.*docs/);
});

test("what needs the user is never out of view: the edge of the list says so", async () => {
	const ready = Array.from({ length: 8 }, (_, at) => session(10 + at, `ready${at}`, "idle"));
	const home = await open([asks(1, "shop", "Ship it?", ["Yes"]), ...ready], []);
	expect(home.screen(120, 16)).not.toContain("1 needs you");
	await home.press("end");
	const screen = home.screen(120, 16);
	expect(screen).toContain("ready7");
	expect(screen).toContain("↑ 1 needs you");
	expect(screen).not.toContain("Ship it?");
});

test("a click in the window goes in, and the click does nothing more", async () => {
	const home = await open([session(1, "docs", "idle")], [windowOf(1)]);
	home.screen();
	const press = { row: 5, col: 60, button: "left", action: "press", mods: [] } as const;
	expect(home.model.mouse(press)).toBe(true);
	expect(home.model.mouse({ ...press, action: "release" })).toBe(true);
	expect(home.entered).toEqual(["%1"]);
	expect(home.model.focus()).toBe("window");
	// A click on a row of the sidebar is the sidebar's again.
	home.click("row:@1");
	expect(home.model.focus()).toBe("sidebar");
});

test("a digit answers the question on screen, also when another one has moved above it", async () => {
	const home = await open([asks(1, "shop", "Which payments?", ["All", "New ones"])], [windowOf(1), windowOf(2)]);
	await home.press("up");
	await home.read();
	home.send({
		t: "sessions",
		changed: [{ ...asks(2, "api", "Drop the table?", ["Yes", "No"]), since: Date.now() + 1e3 }],
	});
	expect(home.screen().indexOf("api")).toBeLessThan(home.screen().indexOf("shop"));
	await home.press("2");
	expect(home.asked("answer")).toMatchObject([{ pid: 1, response: { id: "q-1", value: "New ones" } }]);
});

test("a digit meant for one question never answers the one that took its place", async () => {
	const home = await open([asks(1, "shop", "Which payments?", ["All", "New ones"])], [windowOf(1), windowOf(2)]);
	await home.read();
	// Someone answered it on the phone; the next one is not painted yet, and then only just.
	const next = asks(1, "shop", "Delete the rest?", ["Yes", "No"]);
	home.send({ t: "sessions", changed: [{ ...next, dialog: { ...next.dialog!, id: "q-next" } }] });
	home.pressUnseen("1");
	expect(home.screen()).toContain("Delete the rest?");
	await home.press("1");
	expect(home.asked("answer")).toEqual([]);
	await home.read();
	home.hold("1");
	expect(home.asked("answer")).toEqual([]);
	await home.press("1");
	expect(home.asked("answer")).toMatchObject([{ response: { id: "q-next", value: "Yes" } }]);
});

test("a session outside tmux has its question drawn by Home, and only answers in sight can be given", async () => {
	const many = asks(1, "shop", "Which one?", ["a", "b", "c", "d", "e", "f"]);
	const home = await open([many], []);
	expect(home.screen(120, 10)).toContain("and 4 more");
	await Bun.sleep(320);
	home.pressUnseen("6");
	expect(home.asked("answer")).toEqual([]);
	home.screen();
	await Bun.sleep(320);
	await home.press("6");
	expect(home.asked("answer")).toMatchObject([{ response: { value: "f" } }]);
	// One that takes several answers is answered there, not by a digit.
	home.send({
		t: "sessions",
		changed: [{ ...many, dialog: { ...many.dialog!, id: "q-2", selectionMarker: "checkbox" } }],
	});
	await home.read();
	await home.press("1");
	expect(home.asked("answer")).toHaveLength(1);
});

test("starts and resumes sessions, and goes to them", async () => {
	const home = await open([session(1, "docs", "idle")], [windowOf(1)]);
	await home.press("n", "s", "h", "o", "p", "enter");
	expect(home.asked("start")).toMatchObject([{ cwd: "/work/shop" }]);
	expect(home.entered).toEqual(["%9"]);
	await home.press("ctrl+\\", "r", "l", "o", "g", "i", "n");
	expect(home.screen()).toContain("Fix the login");
	await home.press("enter");
	expect(home.asked("start")[1]).toMatchObject({ cwd: "/work/shop", sessionId: "old" });
	// A path pasted and confirmed at once starts there, not in the folder that stood first until then.
	await home.press("ctrl+\\", "n");
	home.paste(`${import.meta.dir}/`);
	await home.press("enter");
	await Bun.sleep(30);
	expect(home.asked("start")[2]).toMatchObject({ cwd: import.meta.dir });
});

test("ends only what was asked about, and only after a yes", async () => {
	const home = await open(
		[session(1, "docs", "idle"), session(2, "api", "working")],
		[windowOf(1), windowOf(2), windowOf(7)],
	);
	// While it asks about one, nothing else happens: a click beside it takes the question back.
	await home.press("x");
	home.click("open");
	expect(home.asked("end")).toEqual([]);
	expect(home.entered).toEqual([]);
	await home.press("x");
	home.hold("x");
	expect(home.screen()).toContain("End api?");
	// It ended by itself meanwhile, and another session stands in its place.
	home.send({ t: "sessions", gone: [2] });
	expect(home.screen()).toContain("End api?");
	// An answer before anybody can have read the question is none, and the question stays.
	await home.press("y", "enter");
	expect(home.asked("end")).toEqual([]);
	await home.read();
	await home.press("y");
	expect(home.asked("end")).toMatchObject([{ pid: 2, sessionId: "id-2" }]);
	await home.press("end", "x", "n", "x");
	await home.read();
	await home.press("y");
	expect(home.closed).toEqual(["@7"]);
	expect(home.isOver()).toBe(false);
	await home.press("q");
	expect(home.isOver()).toBe(true);
});

test("a key never reaches a row that took the place of the one on screen", async () => {
	const home = await open([session(1, "docs", "idle"), session(2, "api", "working")], [windowOf(1), windowOf(2)]);
	home.screen();
	home.send({ t: "sessions", gone: [2] });
	// `api` runs no more; its window is a plain terminal now, and `docs` stands first.
	for (const id of ["enter", "e", "x"]) home.pressUnseen(id);
	home.click("open");
	expect(home.entered).toEqual([]);
	expect(home.screen()).not.toContain("End ");
	expect(home.screen()).not.toContain("Close ");
	// A session that starts in a terminal while Home asks whether to close it keeps it open.
	const other = await open([session(1, "docs", "idle")], [windowOf(1), windowOf(5)]);
	await other.press("down", "x");
	expect(other.screen()).toContain("Close shell?");
	await other.read();
	other.send({ t: "sessions", changed: [session(5, "fresh", "working")] });
	await other.press("y");
	expect(other.closed).toEqual([]);
	expect(other.screen()).toContain("A session runs there now");
	// Another conversation in the same terminal is not the one on screen either.
	other.screen();
	other.send({ t: "sessions", changed: [{ ...session(5, "fresh", "working"), sessionId: "id-next" }] });
	other.pressUnseen("x");
	expect(other.screen()).not.toContain("End ");
});

test("Enter goes into the pane shown, not the one that became the active one of its window", async () => {
	const pane = (id: number, active: boolean) => ({ id: `%${id}`, tty: `/dev/pts/${id}`, pid: id, active });
	const windows = [windowOf(1), windowOf(5, { panes: [pane(5, true), pane(6, false)] })];
	const home = await open([session(1, "docs", "idle")], windows);
	await home.press("down");
	expect(home.screen()).toContain("on %5");
	// The other pane becomes the active one, and the list has not heard of it: what is shown and Enter are of the first.
	windows[1] = windowOf(5, { panes: [pane(5, false), pane(6, true)] });
	await home.press("enter");
	expect(home.entered).toEqual(["%5"]);
	// Back in the sidebar, the list reads the other pane, which nobody has seen: Enter does nothing yet.
	await home.press("ctrl+\\");
	await Bun.sleep(1_100);
	home.click("row:@5");
	home.pressUnseen("enter");
	expect(home.entered).toEqual(["%5"]);
	expect(home.screen()).toContain("on %6");
	// What follows a key that did nothing was typed for it too, for a moment.
	await Bun.sleep(600);
	await home.press("enter");
	expect(home.entered).toEqual(["%5", "%6"]);
});

test("what is typed as a pane ends by itself closes nothing in the list", async () => {
	const home = await open([session(1, "docs", "idle")], [windowOf(1), windowOf(2)]);
	await home.press("down", "enter");
	home.panes.get("%2")!.end();
	await Bun.sleep(5);
	await home.press("x");
	expect(home.screen()).not.toContain("Close ");
	// Once the typing has stopped, keys are Home's again.
	await Bun.sleep(600);
	await home.press("x");
	expect(home.screen()).toContain("Close ");
	// A session outside tmux does not open, and what is typed for it does nothing either.
	const outside = await open([session(1, "docs", "working")], []);
	await outside.press("enter", "x", "enter");
	expect(outside.screen()).toContain("runs in a terminal outside tmux");
	expect(outside.screen()).not.toContain("End ");
	expect(outside.asked("end")).toEqual([]);
});

test("Tab goes on in the folder that was pasted, and a folder that is not there cannot be chosen", async () => {
	const home = await open([session(1, "docs", "idle")], [windowOf(1)]);
	await home.press("t");
	home.paste(import.meta.dir.slice(0, -1));
	home.pressUnseen("tab");
	await Bun.sleep(30);
	expect(home.screen(160)).toContain("ui/apps/home/");
	await home.press("ctrl+u");
	home.paste("/no/such/folder/");
	await Bun.sleep(30);
	expect(home.screen()).toContain("Nothing by that name");
	await home.press("enter");
	expect(home.entered).toEqual([]);
});
