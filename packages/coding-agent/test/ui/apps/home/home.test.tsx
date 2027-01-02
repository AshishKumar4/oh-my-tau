/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, expect, test } from "bun:test";
import { signal, untrack } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { Terminal } from "@oh-my-pi/pi-utils/vterm";
import { HubLink } from "../../../../src/home/hub-link";
import type { Binding } from "../../../../src/home/tmux-keys";
import { EndedError } from "../../../../src/home/tmux-server";
import type {
	Answer,
	KeyFacts,
	OpenWindow,
	PaneRef,
	PassCopy,
	ShownPane,
	TerminalWindow,
	WindowLayout,
	Workspace,
} from "../../../../src/home/workspace";
import type { HubSession } from "../../../../src/remote/hub";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { Home } from "../../../../src/ui/apps/home/home";
import { HomeModel } from "../../../../src/ui/apps/home/model";
import { parseHtmlForm } from "../../../../src/tools/html-form/parse";
import "../../../../src/ui/styles/apps/screen/look";
import { paintAppRows, paintStyledRows } from "../harness";

const env = staticEnvironment(loadThemeSync("dark"));

/** In the list by their number: the time of each is its own, and no clock that ticks between two changes their order. */
const STARTED = Date.now();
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
		since: STARTED - pid,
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
	server: "default.1",
	session: "$1",
	group: "main",
	index: pid,
	cwd: "/work",
	panes: [{ id: `%${pid}`, tty: `/dev/pts/${pid}`, pid, active: true }],
	layout: `b25d,80x24,0,0,${pid}`,
	activeAt: Date.now(),
	...more,
});

/** tmux's own keys, as a server without configuration has them, the ones these tests use. */
const BINDINGS: ReadonlyMap<string, Binding> = new Map([
	["C-b", { command: "send-prefix", repeat: false }],
	["z", { command: "resize-pane -Z", repeat: false }],
	["%", { command: "split-window -h", repeat: false }],
	["o", { command: "select-pane -t :.+", repeat: false }],
	["c", { command: "new-window", repeat: false }],
	["n", { command: "next-window", repeat: false }],
	["p", { command: "previous-window", repeat: false }],
	["x", { command: 'confirm-before -p "kill-pane #P? (y/n)" kill-pane', repeat: false }],
	["&", { command: 'confirm-before -p "kill-window #W? (y/n)" kill-window', repeat: false }],
	[",", { command: 'command-prompt -I "#W" { rename-window -- "%%" }', repeat: false }],
	["?", { command: "list-keys -N", repeat: false }],
	["[", { command: "copy-mode", repeat: false }],
	["Up", { command: "select-pane -U", repeat: true }],
	["0", { command: "select-window -t :=0", repeat: false }],
	["9", { command: "select-window -t :=9", repeat: false }],
	["S", { command: "run-shell 'sleep 1'", repeat: false }],
]);

/** A pane of a fake window: it shows `on <its id>`, and the test tells it what tmux would do with it. */
interface FakePane extends ShownPane {
	/** Its program ends. */
	end(): void;
	/** A picture of it came. */
	picture(): void;
	/** Another picture takes the place of the one shown. */
	replaces(): void;
	copies(text: string): void;
	/** Its window tells its prefix, and a picture of it comes. */
	tells(): void;
	/** tmux lays out the panes of its window anew. */
	lays(layout: string): void;
	/** tmux makes it the active pane, as another client did. */
	activates(): void;
}

/** A window of tmux that notes what is done in it, whose panes show `on <id>`. */
function fakeWindow(
	window: TerminalWindow,
	room: { columns: number; rows: number },
	noted: Noted,
	copy: PassCopy,
): OpenWindow {
	const refs = window.panes.map(pane => ({ id: pane.id, pid: pane.pid }));
	const firstActive = window.panes.find(pane => pane.active) ?? window.panes[0];
	const layout = signal<WindowLayout>({
		layout: window.layout,
		visible: window.layout,
		zoomed: false,
		panes: refs,
		active: firstActive && { id: firstActive.id, pid: firstActive.pid },
	});
	const panes = signal<ReadonlyMap<string, ShownPane>>(new Map());
	const keys = signal<KeyFacts | undefined>(noted.late ? undefined : { prefix: "C-b", repeatTime: 500 });
	const ended = Promise.withResolvers<void>();
	if (noted.refuses === window.id) ended.reject(new Error("This window sends what is typed to all its panes"));
	const live = new Map<string, FakePane>();
	const show = (pane: FakePane) => {
		if (!panes.peek().has(pane.ref.id)) panes.set(new Map([...panes.peek(), [pane.ref.id, pane]]));
	};
	const answer = (pane: PaneRef): Answer =>
		noted.answer?.(pane) ?? { terminal: window.id, pane: layout.peek().active ?? pane, zoomed: layout.peek().zoomed };
	const gone = (id: string) => {
		live.delete(id);
		const rest = layout.peek().panes.filter(each => each.id !== id);
		const active = layout.peek().active?.id === id ? rest[0] : layout.peek().active;
		layout.set({ ...layout.peek(), panes: rest, active });
		const shown = new Map(panes.peek());
		shown.delete(id);
		panes.set(shown);
		if (rest.length === 0) ended.resolve();
	};
	for (const ref of refs) {
		const newTerminal = () => new Terminal({ cols: room.columns, rows: room.rows, scrollback: 0 });
		let terminal = newTerminal();
		terminal.write(`on ${ref.id}`);
		const version = signal(noted.late ? 0 : 1);
		const pane: FakePane = {
			ref,
			version,
			title: signal(""),
			get terminal() {
				return version.peek() > 0 ? terminal : undefined;
			},
			end: () => {
				noted.closedPanes.push(ref.id);
				gone(ref.id);
			},
			picture: () => {
				version.set(version.peek() + 1);
				show(pane);
			},
			replaces: () => {
				terminal = newTerminal();
				version.set(version.peek() + 1);
			},
			copies: text => copy(text, "c"),
			tells: () => {
				keys.set({ prefix: "C-b", repeatTime: 500 });
				pane.picture();
			},
			lays: text => layout.set({ ...layout.peek(), layout: text, visible: text }),
			activates: () => layout.set({ ...layout.peek(), active: ref }),
		};
		live.set(ref.id, pane);
		noted.panes.set(ref.id, pane);
		if (!noted.late) show(pane);
	}
	return {
		closed: ended.promise,
		layout,
		panes,
		keys,
		keyTable: async () => BINDINGS,
		async deliver(pane, typed) {
			if (!live.has(pane.id)) return false;
			for (const each of typed) {
				if (each.kind === "mouse") {
					const note = `${pane.id} ${each.event.action} ${each.x},${each.y}`;
					noted.mice.push(note);
					noted.order.push(note);
				} else if (each.kind === "paste") noted.typed.push(`${pane.id} paste:${each.text}`);
				else {
					const note = `${pane.id} ${each.kind === "key" ? each.name : each.text}`;
					noted.typed.push(note);
					noted.order.push(note);
				}
			}
			return true;
		},
		async run(written, pane, signal) {
			noted.ran.push(`${pane.id} ${written}`);
			const failure = noted.fails?.(written);
			if (failure) throw failure;
			// A command that runs a while runs until the test lets it end, or Home gives it up.
			const gate = noted.gate?.(written);
			if (gate)
				await Promise.race([
					gate,
					new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason))),
				]);
			// tmux has the keys where it answers they are.
			const answered = answer(pane);
			if (answered.terminal === window.id) layout.set({ ...layout.peek(), active: answered.pane });
			return answered;
		},
		async select(pane) {
			noted.ran.push(`${pane.id} select-pane`);
			layout.set({ ...layout.peek(), active: pane });
			return answer(pane);
		},
		async resizePane(pane, axis, size) {
			noted.ran.push(`${pane.id} resize-pane -${axis} ${size}`);
			return answer(pane);
		},
		async zoom(pane) {
			noted.ran.push(`${pane.id} resize-pane -Z`);
			layout.set({ ...layout.peek(), zoomed: !layout.peek().zoomed });
			return answer(pane);
		},
		async killPane(pane) {
			noted.ran.push(`${pane.id} kill-pane`);
			live.get(pane.id)?.end();
			if (layout.peek().panes.length === 0) throw new EndedError();
			return answer(pane);
		},
		resize() {},
		async takeRoom() {
			const active = layout.peek().active;
			if (active) noted.entered.push(active.id);
		},
		sizing: () => false,
		close() {
			for (const id of live.keys()) noted.closedPanes.push(id);
			live.clear();
			ended.resolve();
		},
	};
}

interface Noted {
	/** The panes the user went into, and the keys they typed in them. */
	entered: string[];
	typed: string[];
	closedPanes: string[];
	/** The mouse events the programs got, at their cells. */
	mice: string[];
	/** What programs copied that reached the user's clipboard. */
	passed: string[];
	/** Windows opened from now on show no picture and know no prefix until the test says so. */
	late: boolean;
	/** What the programs got, keys and mouse together, in order. */
	order: string[];
	/** Starting a session waits for it. */
	startGate: Promise<void>;
	/** The tmux commands run on panes, as `<pane> <command>`. */
	ran: string[];
	/** Where tmux has the keys after a command, if not the active pane of the window. */
	answer?: (pane: PaneRef) => Answer | undefined;
	/** What tmux says against a command, if it refuses it. */
	fails?: (written: string) => Error | undefined;
	/** Until when a command runs, if it runs a while. */
	gate?: (written: string) => Promise<void> | undefined;
	/** The window that cannot open, as one that sends what is typed to all its panes. */
	refuses?: string;
	/** Each window closed, with the panes it was to have then, as `<id> <pane>=<pid>,…`. */
	closedWith: string[];
	panes: Map<string, FakePane>;
}

/** Home over a hub and terminals that only note what is asked of them. */
async function open(sessions: HubSession[], windows: TerminalWindow[], width = 120, reportsFrames = false) {
	// The size of the screen last painted, as Home's terminal tells it.
	const columns = signal(width);
	const rows = signal(30);
	const asked: Record<string, unknown>[] = [];
	const noted: Noted = {
		entered: [],
		typed: [],
		closedPanes: [],
		mice: [],
		passed: [],
		order: [],
		late: false,
		startGate: Promise.resolve(),
		ran: [],
		closedWith: [],
		panes: new Map(),
	};
	const closed: string[] = [];
	const opened: OpenWindow[] = [];
	let isOver = false;
	let send = (_frame: object): void => {};
	const hub = new HubLink(receive => {
		send = frame => receive(JSON.stringify(frame));
		return {
			close() {},
			send(text) {
				const request = JSON.parse(text);
				asked.push(request);
				const saved = { sessionId: "old", title: "Fix the login", cwd: "/work/shop", at: 1 };
				const data =
					request.op === "recent"
						? { projects: [{ cwd: "/work/shop", at: 1 }], sessions: [saved] }
						: request.op === "start"
							? { pid: 9, window: "@9" }
							: request.op === "agents"
								? [{ id: "codex", name: "Codex" }]
								: undefined;
				// A start answers once the test lets it.
				void (request.op === "start" ? noted.startGate : Promise.resolve()).then(() => {
					if (request.op === "start") {
						windows.push(windowOf(9));
						send({ t: "sessions", changed: [session(9, "fresh", "idle")] });
					}
					queueMicrotask(() => send({ t: "result", id: request.id, data }));
				});
			},
		};
	});
	const workspace: Workspace = {
		windows: async () => [...windows],
		picture: async id => [`\x1b[32mon ${id}\x1b[0m`, ""],
		openWindow: (window, room, copy) => {
			const fake = fakeWindow(window, room, noted, copy);
			opened.push(fake);
			return fake;
		},
		port: pane => {
			const window = opened.findLast(each => untrack(each.layout).panes.some(ref => ref.id === pane.id));
			if (!window) throw new Error(`No open window has ${pane.id}`);
			return window;
		},
		start: async () => ({ id: "@9", pid: 9 }),
		rename: async () => {},
		close: async (id, panes) => {
			closed.push(id);
			noted.closedWith.push(`${id} ${panes?.map(pane => `${pane.id}=${pane.pid}`).join(",")}`);
		},
		tidy: async () => {},
	};
	const model: HomeModel = new HomeModel({
		hub,
		workspace,
		cwd: "/work/here",
		size: { columns, rows },
		copy: () => {},
		pass: text => void noted.passed.push(text),
		quit: () => void (isOver = true),
		reportsFrames,
	});
	model.run();
	running.push(model);
	send({ t: "sessions", sessions });
	await Bun.sleep(5);
	return {
		send,
		asked: (op: string) => asked.filter(request => request.op === op),
		model,
		noted,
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
		/** A frame goes out, as the terminal's would after a change, and what waited for it goes on. */
		async frame() {
			this.screen();
			await Bun.sleep(5);
		},
		/** Painted at a size, then a key. */
		async pressAt(columns: number, rows: number, id: string) {
			this.screen(columns, rows);
			this.pressUnseen(id);
			await Bun.sleep(5);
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
		/** The terminal takes another size; nothing is painted at it yet. */
		resize(width: number, height: number) {
			columns.set(width);
			rows.set(height);
		},
		screen(columns = width, rows = 30) {
			this.resize(columns, rows);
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

test("after the prefix, a key does what the user's tmux binds it to: z the window alone, the prefix again sends it, one bound to nothing nothing", async () => {
	const home = await open([session(1, "docs", "idle")], [windowOf(1)]);
	await home.press("enter");
	expect(home.model.layout().side).toBeGreaterThan(0);
	await home.press("ctrl+b", "z");
	expect(home.model.layout()).toMatchObject({ side: 0, window: { left: 0, columns: 120 } });
	expect(home.screen()).not.toContain("Ready 1");
	await home.press("ctrl+b", "z", "ctrl+b", "ctrl+b", "ctrl+b", "y", "x");
	expect(home.model.layout().side).toBeGreaterThan(0);
	expect(home.ran).toEqual(["%1 send-prefix"]);
	expect(home.typed).toEqual(["%1 x"]);
	// Back to the sidebar brings it back too.
	await home.press("ctrl+b", "z", "ctrl+\\");
	expect(home.model.layout().side).toBeGreaterThan(0);
	expect(home.model.focus()).toBe("sidebar");
});

test("a narrow screen has a slim sidebar of tiles, and under 70 columns the sidebar covers the window while it has the focus", async () => {
	const slim = await open([session(1, "docs", "idle")], [windowOf(1)], 100);
	expect(slim.model.layout()).toMatchObject({ side: 7, slim: true, window: { left: 8, columns: 92 } });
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

/** Home served by the real backend on a terminal of `columns` by `rows`: mouse dispatch as the user gets it. */
function served(home: Awaited<ReturnType<typeof open>>, columns: number, rows: number) {
	home.screen(columns, rows);
	const theme = loadThemeSync("dark");
	return createTestTerminal(
		() => ({
			layer: (
				<overlay key="fullscreen" size="full" role="omp.app.screen">
					<Home model={home.model} rows={() => rows} />
				</overlay>
			),
		}),
		{ columns, rows, theme },
	);
}

test("x ends the window as the user saw it: a pane split off since makes tmux refuse", async () => {
	const windows = [windowOf(1)];
	const home = await open([], windows);
	home.screen();
	// Split in another client, the first pane still the active one; the list hears of it before a new frame.
	windows[0] = windowOf(1, {
		panes: [
			{ id: "%1", tty: "/dev/pts/1", pid: 1, active: true },
			{ id: "%7", tty: "/dev/pts/7", pid: 7, active: false },
		],
	});
	await Bun.sleep(1_100);
	home.pressUnseen("x");
	home.screen();
	await Bun.sleep(320);
	await home.press("y");
	expect(home.noted.closedWith).toEqual(["@1 %1=1"]);
});

test("y ends nothing while the question whether to is not all on the screen", async () => {
	const home = await open([], [windowOf(1)]);
	await home.pressAt(120, 6, "x");
	home.screen(120, 6);
	await Bun.sleep(320);
	await home.pressAt(120, 6, "y");
	expect(home.closed).toEqual([]);
	// Where it all shows, it ends a while after.
	home.screen(120, 30);
	await Bun.sleep(320);
	await home.pressAt(120, 30, "y");
	expect(home.closed).toEqual(["@1"]);
});

test("the card shows what a question says around it and what each option means, or takes no digit", async () => {
	const form = parseHtmlForm(
		"<p>This drops the table orders in the database billing-prod.</p><p>Proceed?</p>" +
			'<label><input type="radio" name="go" value="yes"> Yes</label><label><input type="radio" name="go" value="no"> No</label>',
	);
	const dialog = {
		type: "extension_ui_request" as const,
		id: "f1",
		method: "form_fields" as const,
		form: { sections: form.sections, cards: form.cards },
	};
	const home = await open([session(1, "db", "asking", { dialog })], [windowOf(1)]);
	expect(home.screen()).toContain("This drops the table orders in the database billing-prod.");
	await home.read();
	await home.press("1");
	expect(home.asked("answer")).toMatchObject([{ response: { data: { go: "yes" } } }]);
	// Where what it says around it does not fit, Enter goes in, and digits answer nothing.
	const detail = "Every order of the last ten years goes, and nothing of it can be brought back afterwards.";
	const select = asks(2, "shop", "Delete?", ["Yes", "No"]);
	const many = {
		...select,
		dialog: { ...select.dialog!, optionDetails: [{ description: detail }, { description: "" }] },
	};
	const narrow = await open([many], [windowOf(2)], 60);
	expect(narrow.screen(60, 30)).toContain("afterwards.");
	narrow.screen(60, 9);
	await Bun.sleep(320);
	expect(narrow.screen(60, 9)).toContain("Enter goes in");
	narrow.pressUnseen("1");
	await Bun.sleep(5);
	expect(narrow.asked("answer")).toEqual([]);
});

test("what is typed behind a click on a replaced picture still reaches the pane when the user leaves at once", async () => {
	const home = await open([], [windowOf(1)]);
	await home.press("enter");
	home.screen();
	home.noted.order.length = 0;
	const pane = home.noted.panes.get("%1")!;
	pane.replaces();
	pane.terminal!.write("\x1b[?1000h\x1b[?1006h");
	const at = { row: 5, col: 60, button: "left", mods: [] } as const;
	home.model.mouse({ ...at, action: "press" });
	home.model.mouse({ ...at, action: "release" });
	home.pressUnseen("ctrl+c");
	home.pressUnseen("ctrl+\\");
	expect(home.noted.order).toEqual([]);
	await home.model.close();
	expect(home.noted.order.map(each => each.split(" ")[1])).toEqual(["press", "release", "C-c"]);
	expect(home.noted.closedPanes).toEqual(["%1"]);
});

test("a card too narrow for its options takes no digit", async () => {
	const home = await open([asks(1, "shop", "Proceed?", ["Yes", "No"])], [windowOf(1)], 43);
	home.screen(43, 30);
	await Bun.sleep(320);
	home.screen(43, 30);
	home.pressUnseen("1");
	await Bun.sleep(5);
	expect(home.asked("answer")).toEqual([]);
});

test("the question whether to end a row names it whole, and how many panes end with it", async () => {
	const name = "deploy-production-europe-west-cluster-7";
	const panes = [
		{ id: "%1", tty: "/dev/pts/1", pid: 1, active: true },
		{ id: "%7", tty: "/dev/pts/7", pid: 7, active: false },
	];
	const home = await open([], [windowOf(1, { name, panes })], 150);
	await home.pressAt(150, 30, "x");
	const foot = home
		.screen(150, 30)
		.split("\n")
		.slice(-8)
		.map(row => row.slice(0, 36).trim());
	expect(foot.join("")).toContain(`${name}?`);
	expect(foot.join(" ")).toContain("Its 2 panes end.");
	expect(foot.join(" ")).toContain("yes");
	await Bun.sleep(320);
	await home.pressAt(150, 30, "y");
	expect(home.noted.closedWith).toEqual(["@1 %1=1,%7=7"]);
});

test("a click on the pane goes in only while it shows the conversation the frame showed", async () => {
	const home = await open([session(1, "docs", "idle", { tty: "/dev/pts/1" })], [windowOf(1)]);
	home.screen();
	// Another conversation in the same program and pane, not painted yet.
	home.send({
		t: "sessions",
		changed: [{ ...session(1, "docs", "idle", { tty: "/dev/pts/1" }), sessionId: "id-next" }],
	});
	await Bun.sleep(5);
	home.model.mouse(press(60));
	home.model.mouse(release(60));
	home.pressUnseen("x");
	expect(home.entered).toEqual([]);
	expect(home.typed).toEqual([]);
});

test("a click goes where the pane was in the frame the user saw, not where a frame held back moved it", async () => {
	const home = await open([], [windowOf(1)], 120, true);
	home.screen();
	home.model.presented();
	await home.press("enter");
	home.model.presented();
	// Wider than the room, the program asks for the mouse and its cursor goes far right: the next view follows it.
	const terminal = home.panes.get("%1")!.terminal!;
	terminal.resize(200, 30);
	terminal.write("\x1b[?1000h\x1b[?1006h\x1b[1;150Hfar");
	home.screen();
	home.model.mouse(press(60));
	home.model.mouse(release(60));
	await Bun.sleep(1);
	expect(home.mice[0]).toBe("%1 press 23,5");
});

test("from a resize until a frame of the new size went out, no digit answers", async () => {
	const home = await open([asks(1, "shop", "Ship it?", ["Yes", "No"])], [windowOf(1)], 120, true);
	home.screen();
	home.model.presented();
	await Bun.sleep(320);
	home.resize(48, 30);
	home.pressUnseen("1");
	await Bun.sleep(5);
	expect(home.asked("answer")).toEqual([]);
});

test("closing lets go of the window at once, beside a start on its way, and starts nothing after its choices", async () => {
	const home = await open([session(1, "docs", "idle")], [windowOf(1)]);
	let letGo = () => {};
	home.noted.startGate = new Promise(resolve => {
		letGo = resolve;
	});
	home.screen();
	await home.press("n", "s", "h", "o", "p", "enter");
	const closing = home.model.close();
	expect(home.closedPanes).toEqual(["%1"]);
	letGo();
	await closing;
	// A choice confirmed as Home closes starts nothing.
	const other = await open([session(1, "docs", "idle")], [windowOf(1)]);
	await other.press("n", "s", "h", "o", "p");
	const choosing = other.model.choose();
	await other.model.close();
	await choosing;
	expect(other.asked("start")).toEqual([]);
});

test("a window gone into before a picture of it came copies nothing to the clipboard", async () => {
	const home = await open([], [windowOf(1), windowOf(2)]);
	home.screen();
	home.noted.late = true;
	await home.press("down", "enter");
	home.screen();
	home.panes.get("%2")!.copies("unseen");
	expect(home.passed).toEqual([]);
});

test("a pane split off beside the one shown keeps it shown, and Enter goes into it", async () => {
	const windows = [windowOf(1)];
	const home = await open([], windows);
	home.screen();
	// The user splits the window in another client: the pane shown is still the active one.
	windows[0] = windowOf(1, {
		panes: [
			{ id: "%1", tty: "/dev/pts/1", pid: 1, active: true },
			{ id: "%7", tty: "/dev/pts/7", pid: 7, active: false },
		],
	});
	await Bun.sleep(1_100);
	home.screen();
	await home.press("enter");
	expect(home.entered).toEqual(["%1"]);
});

/** A window of two panes side by side, the first or the second active. */
function twoPanes(pid: number, firstActive: boolean): TerminalWindow {
	const pane = (id: number, active: boolean) => ({ id: `%${id}`, tty: `/dev/pts/${id}`, pid: id, active });
	return windowOf(pid, {
		panes: [pane(pid, firstActive), pane(pid + 1, !firstActive)],
		layout: `c0de,121x30,0,0{60x30,0,0,${pid},60x30,61,0,${pid + 1}}`,
	});
}

test("what is typed behind a command goes to the pane it led to, or nowhere once another client has the keys elsewhere", async () => {
	const home = await open([], [twoPanes(5, true)]);
	await home.press("enter");
	const other = home.noted.panes.get("%6")!;
	// The command goes to the second pane, and what is typed before the frame shows it waits for that one.
	home.noted.answer = () => {
		other.activates();
		return { terminal: "@5", pane: { id: "%6", pid: 6 }, zoomed: false };
	};
	await home.press("ctrl+b", "o");
	home.pressUnseen("a");
	await home.frame();
	expect(home.typed.at(-1)).toBe("%6 a");
	// tmux says the first pane has the keys; before a frame shows it, another client goes to the second.
	home.noted.answer = () => ({ terminal: "@5", pane: { id: "%5", pid: 5 }, zoomed: false });
	const before = home.typed.length;
	await home.press("ctrl+b", "o");
	home.pressUnseen("b");
	await Bun.sleep(1);
	other.activates();
	await home.frame();
	expect(home.typed).toHaveLength(before);
	expect(home.model.notice.peek()?.text).toContain("another pane has the keys");
	home.noted.answer = undefined;
	await home.press("c");
	expect(home.typed.at(-1)).toBe("%6 c");
});

test("a window shows all its panes, and a click goes into the pane it is on, what is typed after it too", async () => {
	const home = await open([], [twoPanes(5, true)]);
	const screen = home.screen();
	expect(screen).toContain("on %5");
	expect(screen).toContain("on %6");
	// Beside the sidebar and its empty column: the second pane from column 37 + 61.
	home.model.mouse(press(37 + 61 + 5, 3));
	home.model.mouse(release(37 + 61 + 5, 3));
	// What is typed after it waits until a frame shows where it went.
	await home.press("x");
	expect(home.typed).toEqual([]);
	await home.frame();
	expect(home.entered).toEqual(["%5"]);
	expect(home.ran).toEqual(["%6 select-pane"]);
	expect(home.typed).toEqual(["%6 x"]);
	// The user's key for the next pane runs in tmux, which answers the first has the keys: what is typed goes there.
	home.noted.answer = () => ({ terminal: "@5", pane: { id: "%5", pid: 5 }, zoomed: false });
	await home.press("ctrl+b", "o", "y");
	await home.frame();
	expect(home.ran).toEqual(["%6 select-pane", "%6 select-pane -t :.+"]);
	expect(home.typed).toEqual(["%6 x", "%5 y"]);
});

test("a click goes into the pane the frame showed there, while tmux has laid the panes out anew since", async () => {
	const home = await open([], [twoPanes(5, true)]);
	home.screen();
	// tmux makes the first pane wider; the terminal still shows the second where it was.
	home.noted.panes.get("%5")!.lays("c0de,121x30,0,0{100x30,0,0,5,20x30,101,0,6}");
	home.model.mouse(press(37 + 61 + 5, 3));
	home.model.mouse(release(37 + 61 + 5, 3));
	await Bun.sleep(1);
	expect(home.ran).toEqual(["%6 select-pane"]);
	// Once a frame of the new layout went out, the same cell is in the first.
	home.screen();
	home.model.mouse(press(37 + 61 + 5, 3));
	home.model.mouse(release(37 + 61 + 5, 3));
	await Bun.sleep(1);
	expect(home.ran).toEqual(["%6 select-pane", "%5 select-pane"]);
});

test("the user's key to close a pane asks for that pane, and the user is in the window after; x asks for the window", async () => {
	const home = await open([], [twoPanes(5, true)]);
	await home.press("enter");
	await home.press("ctrl+b", "x");
	expect(home.screen()).toContain("Close this pane of");
	await Bun.sleep(320);
	home.screen();
	await home.press("y");
	expect(home.ran).toEqual(["%5 kill-pane"]);
	// Still in the window: what is typed goes to the pane tmux made active, not to the sidebar.
	expect(home.model.focus()).toBe("window");
	await home.press("e", "a");
	expect(home.typed).toEqual(["%6 e", "%6 a"]);
	// The sidebar's x asks for the whole window, as the list has it, and y closes it.
	await home.press("ctrl+\\", "x");
	expect(home.screen()).toContain("Its 2 panes end.");
	await Bun.sleep(320);
	home.screen();
	await home.press("y");
	expect(home.ran).toEqual(["%5 kill-pane"]);
	expect(home.noted.closedWith).toEqual(["@5 %5=5,%6=6"]);
});

test("under a covering sidebar, a click does what the sidebar shows there, never what is drawn below it", async () => {
	const home = await open([asks(1, "shop", "Drop the table?", ["Yes", "No"])], []);
	const term = served(home, 36, 24);
	await Bun.sleep(320);
	term.render();
	// Where the rows of the sidebar are, and where the window would hold the question.
	for (let row = 6; row < 12; row++) term.mouse({ row, col: 20, button: "left", action: "press", mods: [] });
	await Bun.sleep(10);
	expect(home.asked("answer")).toEqual([]);
	term.dispose();
});

test("a drag from the window over a row of the sidebar keeps its own rows", async () => {
	const home = await open([session(1, "docs", "idle")], [windowOf(1)]);
	const term = served(home, 120, 24);
	await home.press("enter");
	home.panes.get("%1")!.terminal!.write("\x1b[?1002h\x1b[?1006h");
	term.render();
	const row = term.screen().findIndex(line => line.includes("docs"));
	term.mouse({ row: 12, col: 60, button: "left", action: "press", mods: [] });
	term.mouse({ row, col: 10, button: "left", action: "drag", mods: [] });
	term.mouse({ row, col: 10, button: "left", action: "release", mods: [] });
	await Bun.sleep(1);
	// Rows as far apart as on the screen; one relative to the row of the sidebar would be 0.
	const rowOf = (action: string) => Number(home.mice.find(mouse => mouse.includes(action))?.split(",")[1]);
	expect(rowOf("drag") - rowOf("press")).toBe(row - 12);
	term.dispose();
});

test("what the terminal has not taken was not seen: no answer nor click counts until a frame of it went out", async () => {
	const home = await open([asks(1, "shop", "Drop the table?", ["Yes", "No"])], [], 120, true);
	home.screen();
	await Bun.sleep(320);
	home.pressUnseen("1");
	await Bun.sleep(5);
	expect(home.asked("answer")).toEqual([]);
	// The frame goes out; the question is read from then on.
	home.model.presented();
	home.pressUnseen("1");
	await Bun.sleep(5);
	expect(home.asked("answer")).toEqual([]);
	await Bun.sleep(320);
	home.pressUnseen("1");
	await Bun.sleep(5);
	expect(home.asked("answer")).toMatchObject([{ response: { value: "Yes" } }]);
});

test("a session that starts after Home began to close opens and sizes nothing", async () => {
	const home = await open([session(1, "docs", "idle")], [windowOf(1)]);
	let letGo = () => {};
	home.noted.startGate = new Promise(resolve => {
		letGo = resolve;
	});
	await home.press("n", "s", "h", "o", "p", "enter");
	expect(home.asked("start")).toHaveLength(1);
	const closing = home.model.close();
	letGo();
	await closing;
	await Bun.sleep(20);
	expect(home.entered).toEqual([]);
	expect(home.panes.has("%9")).toBe(false);
});

test("a pane under the covering sidebar copies nothing to the clipboard", async () => {
	const home = await open([], [windowOf(1)]);
	home.screen(36, 24);
	home.panes.get("%1")!.copies("hidden");
	expect(home.passed).toEqual([]);
	home.screen(120, 24);
	home.panes.get("%1")!.copies("seen");
	expect(home.passed).toEqual(["seen"]);
});

test("the mouse waits behind what is typed before the pane told its prefix", async () => {
	const home = await open([], [windowOf(1), windowOf(2)]);
	home.noted.late = true;
	await home.press("down", "enter");
	// Its picture comes, with a program that asks for the mouse; its prefix not yet.
	const pane = home.panes.get("%2")!;
	pane.picture();
	pane.terminal!.write("\x1b[?1000h\x1b[?1006h");
	home.screen();
	await home.press("a");
	home.model.mouse(press(60));
	home.model.mouse(release(60));
	expect(home.order).toEqual([]);
	pane.tells();
	await Bun.sleep(5);
	home.screen();
	expect(home.order[0]).toBe("%2 a");
	expect(home.order.slice(1).some(mouse => mouse.startsWith("%2 press"))).toBe(true);
});

test("the window keeps an empty column off the sidebar, and a press there is one on its first column", async () => {
	const home = await open([session(1, "docs", "idle")], [windowOf(1)]);
	expect(home.model.layout()).toMatchObject({ side: 36, window: { left: 37, columns: 83 } });
	const rows = home.screen().split("\n");
	expect(rows.find(row => row.includes("on %1"))?.indexOf("on %1")).toBe(37);
	expect(rows.every(row => row[36] === " ")).toBe(true);
	await home.press("enter");
	// The program asks for the mouse.
	home.panes.get("%1")!.terminal!.write("\x1b[?1000h\x1b[?1006h");
	home.screen();
	for (const col of [36, 37, 40]) {
		home.model.mouse({ row: 3, col, button: "left", action: "press", mods: [] });
		home.model.mouse({ row: 3, col, button: "left", action: "release", mods: [] });
	}
	await Bun.sleep(1);
	expect(home.mice.filter(mouse => mouse.includes("press"))).toEqual(["%1 press 0,3", "%1 press 0,3", "%1 press 3,3"]);
});

const press = (col: number, row = 5) => ({ row, col, button: "left", action: "press", mods: [] }) as const;
const release = (col: number, row = 5) => ({ ...press(col, row), action: "release" }) as const;

test("moving to a row without a window of tmux closes the one shown: nothing more reaches it", async () => {
	const outside = session(5, "outside", "idle", { tty: "/dev/pts/99" });
	const home = await open([session(1, "docs", "idle"), outside], [windowOf(1)]);
	await home.press("enter", "ctrl+\\");
	await home.press(...(home.model.current()?.name === "outside" ? [] : ["down"]));
	expect(home.model.current()?.name).toBe("outside");
	home.screen();
	expect(home.model.shown()).toBeUndefined();
	expect(home.closedPanes).toEqual(["%1"]);
	home.model.mouse(press(60));
	expect(home.entered).toEqual(["%1"]);
	home.panes.get("%1")!.copies("secret");
	expect(home.passed).toEqual([]);
	// Nor does a search that finds nothing leave one open.
	await home.press("up", "/", "z", "z", "z");
	home.screen();
	expect(home.model.shown()).toBeUndefined();
});

test("a click goes into the pane it is on, not into the one selected since, whose picture has not come", async () => {
	const home = await open([], [windowOf(1), windowOf(2)]);
	home.screen();
	expect(home.model.shown()?.key).toBe("@1");
	home.noted.late = true;
	await home.press("down");
	expect(home.screen()).toContain("on %1");
	home.model.mouse(press(60));
	home.model.mouse(release(60));
	await home.press("x");
	expect(home.entered).toEqual(["%1"]);
	expect(home.typed).toEqual(["%1 x"]);
	expect(home.closedPanes).toEqual(["%2"]);
});

test("what is to be chosen stands over the window: clicks are its own, and the program under it copies nothing", async () => {
	const home = await open([], [windowOf(1)]);
	home.screen();
	await home.press("t");
	expect(home.model.isChoosing()).toBe(true);
	const screen = home.screen();
	expect(screen).not.toContain("on %1");
	home.model.mouse(press(100, 0));
	expect(home.entered).toEqual([]);
	home.panes.get("%1")!.copies("secret");
	expect(home.passed).toEqual([]);
	// Beside the sidebar again, it copies as before.
	await home.press("escape");
	home.screen();
	home.panes.get("%1")!.copies("seen");
	expect(home.passed).toEqual(["seen"]);
});

test("Home draws the question as a card over the window, and a digit answers only while all of it shows", async () => {
	const home = await open([asks(1, "shop", "Which payments?", ["All", "New ones"])], [windowOf(1)]);
	// What the program shows of it counts for nothing: the card is Home's.
	home.panes.get("%1")!.terminal!.write("\r\n 1. All\r\n 2. New ones");
	const screen = home.screen();
	expect(screen).toContain("▎ Which payments?");
	expect(screen).toMatch(/▎ 2 {2}New ones/);
	// Not before it stood there a while.
	home.pressUnseen("2");
	await Bun.sleep(5);
	expect(home.asked("answer")).toEqual([]);
	await home.read();
	await home.press("2");
	expect(home.asked("answer")).toMatchObject([{ response: { value: "New ones" } }]);
	// Where it does not fit, it says how to answer, and digits answer nothing.
	home.screen(50, 6);
	await Bun.sleep(320);
	expect(home.screen(50, 6)).toContain("Enter go");
	home.pressUnseen("1");
	await Bun.sleep(5);
	expect(home.asked("answer")).toHaveLength(1);
	// Covered whole by the sidebar, there is none.
	home.screen(36, 30);
	await Bun.sleep(320);
	home.pressUnseen("1");
	await Bun.sleep(5);
	expect(home.asked("answer")).toHaveLength(1);
	// In the window, keys are the program's, and there is no card.
	await home.press("enter");
	expect(home.screen()).not.toContain("▎ Which payments?");
});

test("a paste after the prefix goes on, the prefix not, and what is typed before the prefix is known waits for it", async () => {
	const home = await open([], [windowOf(1), windowOf(2)]);
	await home.press("enter");
	await home.press("ctrl+b");
	home.model.paste("pasted");
	await home.press("x");
	expect(home.typed).toEqual(["%1 paste:pasted", "%1 x"]);
	await home.press("ctrl+\\");
	// Gone into before its pane told its prefix: ctrl+b z must not reach it.
	home.noted.late = true;
	await home.press("down", "enter");
	home.typed.length = 0;
	await home.press("ctrl+b", "z", "a");
	expect(home.typed).toEqual([]);
	home.panes.get("%2")!.tells();
	await Bun.sleep(5);
	// What waited goes once a frame showed where it goes.
	home.screen();
	await Bun.sleep(1);
	expect(home.typed).toEqual(["%2 a"]);
	expect(home.model.zoomed()).toBe(true);
});

test("back to the sidebar by a click, what is typed next is the sidebar's", async () => {
	const home = await open([], [windowOf(1), windowOf(2), windowOf(3)]);
	await home.press("enter", "a");
	home.click(`row:${home.model.rows()[1]!.key}`);
	expect(home.model.focus()).toBe("sidebar");
	await home.press("down");
	expect(home.model.current()?.key).toBe(home.model.rows()[2]!.key);
});

test("below the last tile of the slim sidebar, the window stays in its columns", async () => {
	const home = await open([], [windowOf(1, { layout: "c0de,92x30,0,0,1" })], 100);
	home.panes.get("%1")!.terminal!.write("\x1b[28;1Hbottom");
	const rows = home.screen(100, 30).split("\n");
	expect(rows[27]!.indexOf("bottom")).toBe(8);
});

test("a wide character across the edge of the covering sidebar leaves a blank, and the rest stays in its columns", async () => {
	const home = await open([], [windowOf(1)], 64);
	const terminal = home.panes.get("%1")!.terminal!;
	terminal.write(`\r\n${"x".repeat(35)}漢after`);
	const row = home
		.screen(64, 30)
		.split("\n")
		.find(line => line.includes("after"))!;
	expect(visibleWidth(row.slice(0, row.indexOf("after")))).toBe(37);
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
	home.panes.get("%1")!.terminal!.write("\r\nWhich payments?\r\n 1. All\r\n 2. New ones");
	await home.press("up");
	await home.read();
	home.send({
		t: "sessions",
		// Asking longer: questions are listed oldest first, as in every client.
		changed: [{ ...asks(2, "api", "Drop the table?", ["Yes", "No"]), since: Date.now() - 60e3 }],
	});
	expect(home.screen().indexOf("api")).toBeLessThan(home.screen().indexOf("shop"));
	await home.press("2");
	expect(home.asked("answer")).toMatchObject([{ pid: 1, response: { id: "q-1", value: "New ones" } }]);
});

test("a digit meant for one question never answers the one that took its place", async () => {
	const home = await open([asks(1, "shop", "Which payments?", ["All", "New ones"])], [windowOf(1), windowOf(2)]);
	home.panes.get("%1")!.terminal!.write("\r\n 1. All  2. New ones  1. Yes  2. No");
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

test("a session outside tmux has its question on the card too, answered only when all of it shows", async () => {
	const many = asks(1, "shop", "Which one?", ["a", "b", "c", "d", "e", "f"]);
	const home = await open([many], []);
	expect(home.screen(120, 8)).toContain("Too little room here to answer it.");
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
	// Another agent, chosen in the same panel.
	await home.press("ctrl+\\", "n", "shift+tab");
	expect(home.screen()).toContain("with Codex");
	await home.press("s", "h", "o", "p", "enter");
	expect(home.asked("start")[3]).toMatchObject({ cwd: "/work/shop", agent: "codex" });
});

test("gives a session its supervisor, another one, and none", async () => {
	const home = await open([session(1, "docs", "idle"), session(2, "api", "idle"), session(3, "boss", "idle")], []);
	const docs = (supervisedBy?: string) =>
		home.send({ t: "sessions", changed: [{ ...session(1, "docs", "idle"), supervisedBy }] });
	expect(home.screen()).toContain("Work on docs");
	// Not itself, and nobody only once somebody does.
	await home.press("s");
	expect(home.screen()).toContain("docs: Supervised by");
	expect(home.screen()).not.toContain("Nobody");
	await home.press("b", "o", "s", "enter");
	expect(home.asked("supervise")).toMatchObject([{ conversation: "id-1", supervisor: "id-3", prior: null }]);
	docs("id-3");
	expect(home.screen()).toContain("↳ boss");
	// What it was seen under goes along: a supervisor it has by then is not taken away unseen.
	await home.press("s", "a", "p", "i", "enter");
	expect(home.asked("supervise")[1]).toMatchObject({ conversation: "id-1", supervisor: "id-2", prior: "id-3" });
	docs("id-2");
	await home.press("s", "n", "o", "b", "o", "d", "y", "enter");
	expect(home.asked("supervise")[2]).toMatchObject({ conversation: "id-1", supervisor: null, prior: "id-2" });
	docs(undefined);
	expect(home.screen()).not.toContain("↳");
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

test("Enter goes into the window shown, and what is typed goes to the pane drawn as its active one", async () => {
	const windows = [windowOf(1), twoPanes(5, true)];
	const home = await open([session(1, "docs", "idle")], windows);
	await home.press("down");
	const screen = home.screen();
	expect(screen).toContain("on %5");
	expect(screen).toContain("on %6");
	// The other pane becomes the active one in another client, and no frame has shown it yet: what is typed goes to
	// the one drawn active.
	await home.press("enter");
	home.noted.panes.get("%6")!.activates();
	home.pressUnseen("a");
	await Bun.sleep(5);
	expect(home.entered).toEqual(["%5"]);
	expect(home.typed).toEqual(["%5 a"]);
	// Once a frame has, to the other, drawn active from then on.
	home.screen();
	await home.press("b");
	expect(home.typed).toEqual(["%5 a", "%6 b"]);
	expect(home.entered).toEqual(["%5"]);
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

test("the prefix and n go to the next window of the session, also from a window with two sessions of omp in it", async () => {
	const both = windowOf(1, {
		panes: [
			{ id: "%1", tty: "/dev/pts/1", pid: 1, active: true },
			{ id: "%2", tty: "/dev/pts/2", pid: 2, active: false },
		],
		layout: "b25d,80x24,0,0{40x24,0,0,1,39x24,41,0,2}",
	});
	const home = await open([session(1, "docs", "idle"), session(2, "shop", "idle")], [both, windowOf(3)]);
	await home.press("enter");
	await home.press("ctrl+b", "n");
	// What is typed after it waits until a frame shows the window it went to.
	await Bun.sleep(20);
	home.screen();
	await home.press("x");
	await Bun.sleep(20);
	expect(home.typed).toEqual(["%3 x"]);
});

test("a navigation that fails lets go of what was typed after it, which never goes to the window it came from", async () => {
	const home = await open([], [windowOf(1), windowOf(2)]);
	await home.press("enter");
	home.screen();
	// The prefix and 9, for a window there is none of, and a paste at once.
	home.pressUnseen("ctrl+b");
	home.pressUnseen("9");
	home.paste("echo hi\r");
	await home.frame();
	await home.frame();
	expect(home.typed).toEqual([]);
	expect(home.model.notice()?.text).toContain("This tmux session has no window 9.");
	expect(home.model.notice()?.text).toContain("went nowhere");
	// What is typed after that goes there as ever.
	await home.press("a");
	await home.frame();
	expect(home.typed).toEqual(["%1 a"]);
});

test("the back key leaves a command that never ends, and gives it up with what waited behind it", async () => {
	const home = await open([], [twoPanes(5, true)]);
	await home.press("enter");
	home.noted.gate = written => (written.startsWith("run-shell") ? new Promise(() => {}) : undefined);
	await home.press("ctrl+b", "S", "ctrl+b", "%", "a");
	await home.frame();
	expect(home.ran).toEqual(["%5 run-shell 'sleep 1'"]);
	expect(home.typed).toEqual([]);
	await home.press("ctrl+\\");
	expect(home.model.focus()).toBe("sidebar");
	expect(home.model.notice()?.text).toContain("went nowhere");
	// In again, typing goes to the pane at once; the split that waited never runs.
	await home.press("enter", "b");
	await home.frame();
	expect(home.ran).toEqual(["%5 run-shell 'sleep 1'"]);
	expect(home.typed).toEqual(["%5 b"]);
});

test("what waits for a window that cannot open goes nowhere, and Home goes on", async () => {
	const home = await open([], [windowOf(1), windowOf(2), windowOf(3)]);
	home.noted.refuses = "@2";
	await home.press("enter");
	home.screen();
	// To the next window, which cannot open, and a key at once.
	for (const id of ["ctrl+b", "n", "a"]) home.pressUnseen(id);
	await home.frame();
	await home.frame();
	expect(home.typed).toEqual([]);
	expect(home.model.focus()).toBe("sidebar");
	expect(home.model.notice()?.text).toContain("sends what is typed to all its panes");
	// What comes at once after was typed for that window too; a while later the sidebar takes keys again.
	await Bun.sleep(600);
	await home.press("down");
	expect(home.model.current()?.window?.id).toBe("@3");
});

test("a click that waited counts only on a pane the frame shows at its turn, not one a zoom hid meanwhile", async () => {
	const home = await open([], [twoPanes(5, true)]);
	await home.press("enter");
	const script = Promise.withResolvers<void>();
	home.noted.gate = written => (written.startsWith("run-shell") ? script.promise : undefined);
	await home.press("ctrl+b", "S");
	// Behind the script: a click on the right pane, and a key.
	home.model.mouse(press(37 + 61 + 5, 3));
	home.model.mouse(release(37 + 61 + 5, 3));
	home.pressUnseen("t");
	// tmux shows the left pane alone meanwhile.
	home.panes.get("%5")!.lays("b25d,121x30,0,0,5");
	script.resolve();
	await home.frame();
	await home.frame();
	expect(home.ran).toEqual(["%5 run-shell 'sleep 1'"]);
	expect(home.typed).toEqual(["%5 t"]);
});
