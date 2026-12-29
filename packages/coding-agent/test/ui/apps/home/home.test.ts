import { afterEach, expect, test } from "bun:test";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { HubLink } from "../../../../src/home/hub-link";
import type { OpenPane, TerminalWindow, Workspace } from "../../../../src/home/workspace";
import type { HubSession } from "../../../../src/remote/hub";
import { Home } from "../../../../src/ui/apps/home/home";
import { HomeModel, type HomeRow } from "../../../../src/ui/apps/home/model";
import { PaneScreen } from "../../../../src/ui/apps/home/pane-screen";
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

/** Home over a hub and terminals that only note what is asked of them. */
async function open(
	sessions: HubSession[],
	windows: TerminalWindow[],
	within?: (row: HomeRow, model: HomeModel) => Promise<void>,
) {
	const asked: Record<string, unknown>[] = [];
	const opened: string[] = [];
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
		watch: async () => async () => {},
		picture: async id => [`\x1b[32mon ${id}\x1b[0m`, ""],
		open: () => {
			throw new Error("Home opens a pane through its own open");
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
		copy: () => {},
		open: async (row: HomeRow) => {
			opened.push(row.name);
			await within?.(row, model);
		},
		quit: () => void (isOver = true),
	});
	model.run();
	running.push(model);
	send({ t: "sessions", sessions });
	await Bun.sleep(5);
	return {
		send,
		asked: (op: string) => asked.filter(request => request.op === op),
		opened,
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
		screen: (width = 120, height = 30) =>
			paintAppRows(() => Home({ model, rows: () => height }), env, width)
				.map(stripEscapes)
				.join("\n"),
	};
}

const running: HomeModel[] = [];
afterEach(() => {
	for (const model of running.splice(0)) model.dispose();
});

test("lists sessions by what they need, with the terminals they run in and those they do not", async () => {
	const home = await open(
		[
			session(1, "docs", "idle"),
			session(2, "api", "working", { line: "\x1b]0;x\x07bun test\x1b[2J" }),
			asks(3, "shop", "Ship it?", ["Yes"]),
		],
		[windowOf(1), windowOf(2), windowOf(3), windowOf(7, { name: "logs", command: "journalctl" })],
	);
	// What is on the selected one comes a moment later.
	await Bun.sleep(450);
	const wide = home.screen();
	const places = ["Needs you 1", "shop", "Working 1", "api", "bun test", "Ready 1", "docs", "Terminals 1", "logs"];
	const found = places.map(text => wide.indexOf(text));
	expect(found).toEqual(found.toSorted((a, b) => a - b));
	expect(found).not.toContain(-1);
	expect(wide).toContain("on %3");
	// What a session says cannot reach the terminal as anything but text.
	expect(home.rows().join("\n")).not.toMatch(/\x1b\](?!8;)|\x1b\[2J/);
	expect(home.screen(70)).toContain("1  Yes");
	await home.press("/", "j", "o", "u", "r", "enter");
	expect(home.opened).toEqual(["logs"]);
});

test("a digit answers the question on screen, also when another one has moved above it", async () => {
	const home = await open([asks(1, "shop", "Which payments?", ["All", "New ones"])], [windowOf(1), windowOf(2)]);
	await home.press("up");
	await home.read();
	home.send({
		t: "sessions",
		changed: [{ ...asks(2, "api", "Drop the table?", ["Yes", "No"]), since: Date.now() + 1e3 }],
	});
	expect(home.screen(70).indexOf("api")).toBeLessThan(home.screen(70).indexOf("shop"));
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
	home.click("answer:0");
	expect(home.asked("answer")).toEqual([]);
	await home.read();
	home.hold("1");
	expect(home.asked("answer")).toEqual([]);
	await home.press("1");
	expect(home.asked("answer")).toMatchObject([{ response: { id: "q-next", value: "Yes" } }]);
});

test("only answers in sight can be given, and none of a question that takes several", async () => {
	const many = asks(1, "shop", "Which one?", ["a", "b", "c", "d", "e", "f"]);
	const home = await open([many], [windowOf(1)]);
	expect(home.screen(120, 12)).toContain("see all 6 answers");
	await Bun.sleep(320);
	home.pressUnseen("6");
	home.pressUnseen("4");
	expect(home.asked("answer")).toEqual([]);
	home.send({ t: "sessions", changed: [{ ...many, dialog: { ...many.dialog!, selectionMarker: "checkbox" } }] });
	expect(home.screen()).toContain("answer it there");
});

test("starts and resumes sessions, and goes to them", async () => {
	const home = await open([session(1, "docs", "idle")], [windowOf(1)]);
	await home.press("n", "s", "h", "o", "p", "enter");
	expect(home.asked("start")).toMatchObject([{ cwd: "/work/shop" }]);
	expect(home.opened).toEqual(["fresh"]);
	await home.press("r", "l", "o", "g", "i", "n");
	expect(home.screen()).toContain("Fix the login");
	await home.press("enter");
	expect(home.asked("start")[1]).toMatchObject({ cwd: "/work/shop", sessionId: "old" });
	// A path pasted and confirmed at once starts there, not in the folder that stood first until then.
	await home.press("n");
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
	expect(home.opened).toEqual([]);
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
	expect(home.opened).toEqual([]);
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

test("Enter opens the pane whose picture is on screen, not the one that became the active one of its window", async () => {
	const pane = (id: number, active: boolean) => ({ id: `%${id}`, tty: `/dev/pts/${id}`, pid: id, active });
	const windows = [windowOf(1), windowOf(5, { panes: [pane(5, true), pane(6, false)] })];
	const panes: (string | undefined)[] = [];
	const home = await open([session(1, "docs", "idle")], windows, async row => void panes.push(row.pane?.id));
	await home.press("down");
	await Bun.sleep(450);
	expect(home.screen()).toContain("on %5");
	// The other pane becomes the active one, and the list has not heard of it: picture and Enter are of the first.
	windows[1] = windowOf(5, { panes: [pane(5, false), pane(6, true)] });
	await home.press("enter");
	expect(panes).toEqual(["%5"]);
	// Coming back read the list. The row is of the other pane now, which nobody has seen: Enter does nothing yet.
	await Bun.sleep(600);
	home.click("row:@5");
	home.pressUnseen("enter");
	expect(panes).toEqual(["%5"]);
	await Bun.sleep(600);
	expect(home.screen()).toContain("on %6");
	await home.press("enter");
	expect(panes).toEqual(["%5", "%6"]);
});

test("what is typed as a pane ends by itself closes nothing in the list", async () => {
	const ended = Promise.withResolvers<void>();
	const pane: OpenPane = {
		closed: ended.promise,
		version: () => 0,
		terminal: undefined,
		key() {},
		paste() {},
		mouse() {},
		resize() {},
		close() {},
	};
	const home = await open([session(1, "docs", "idle")], [windowOf(1), windowOf(2)], async (row, model) => {
		model.opened.set({ screen: new PaneScreen(pane, model.selections), row });
		await pane.closed;
		model.opened.set(undefined);
	});
	await home.press("down", "enter");
	ended.resolve();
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
	expect(home.opened).toEqual([]);
});
