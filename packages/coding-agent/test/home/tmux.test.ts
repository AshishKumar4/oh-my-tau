/**
 * The tmux workspace against a real tmux: every test has servers of its own in a directory of its own, and drives
 * Home and the user's clients through ptys as a person at a terminal would.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SgrState } from "@oh-my-pi/pi-tui/text/ansi";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { Terminal as VirtualTerminal } from "@oh-my-pi/pi-utils/vterm";
import type { TerminalWindow } from "../../src/home/workspace";

const FIXTURE = path.join(import.meta.dir, "fixtures", "workspace.ts");
const BACK = "\x1c";
const PREFIX = "\x02";
const TEST_MS = 40_000;

async function until<T>(check: () => T | Promise<T>, what: string, ms = 10_000): Promise<NonNullable<T>> {
	const deadline = Date.now() + ms;
	for (;;) {
		const value = await check();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`Gave up waiting for ${what}`);
		await Bun.sleep(50);
	}
}

interface Called {
	value?: unknown;
	error?: string;
}

/** Servers of one test. Their environment has no `TMUX`, so no command reaches a server outside the directory. */
class Lab implements AsyncDisposable {
	readonly #dir = TempDir.createSync("@omoi-tmux-");
	readonly #labels = new Set(["default"]);
	readonly env: Record<string, string>;
	#events = 0;

	constructor() {
		const home = this.#dir.path();
		this.env = {
			PATH: Bun.env.PATH ?? "",
			HOME: home,
			XDG_CONFIG_HOME: home,
			TMUX_TMPDIR: home,
			TERM: "xterm-256color",
			LANG: "C.UTF-8",
			SHELL: "/bin/sh",
		};
		// The virtual terminal does not know `ESC ( B`, which tmux sends in sgr0 for xterm.
		fs.writeFileSync(this.path("tmux.conf"), "set -as terminal-overrides ',*:sgr0=\\E[m'\n");
	}

	path(name: string): string {
		return path.join(this.#dir.path(), name);
	}

	/** tmux on the server `label` of this test, which starts with only the configuration of the test. */
	async tmux(args: string[], label = "default"): Promise<string> {
		this.#labels.add(label);
		const child = Bun.spawn(["tmux", "-f", this.path("tmux.conf"), "-L", label, ...args], {
			env: this.env,
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		if (code !== 0) throw new Error(`tmux ${args.join(" ")}: ${stderr.trim()}`);
		return stdout;
	}

	async sessions(label = "default"): Promise<string[]> {
		const listed = await this.tmux(["list-sessions", "-F", "#{session_name}"], label).catch(() => "");
		return listed.split("\n").filter(Boolean).sort();
	}

	async clients(label = "default"): Promise<{ session: string; control: boolean }[]> {
		const listed = await this.tmux(["list-clients", "-F", "#{client_control_mode} #{client_session}"], label);
		return listed
			.split("\n")
			.filter(Boolean)
			.map(line => ({ control: line.startsWith("1"), session: line.slice(2) }));
	}

	/** One call of the workspace in a process of its own, as Home makes it. */
	async call(op: string, args: string[] = [], env: Record<string, string> = this.env): Promise<Called> {
		const child = Bun.spawn([process.execPath, FIXTURE, op, ...args], { env, stdout: "pipe", stderr: "inherit" });
		return JSON.parse((await new Response(child.stdout).text()).trim());
	}

	async windows(): Promise<TerminalWindow[]> {
		const { value, error } = await this.call("windows");
		if (error) throw new Error(error);
		return Array.isArray(value) ? value : [];
	}

	/** Where an `open` call tells how it ended. */
	events(): { file: string; read: () => string } {
		const file = this.path(`events-${this.#events++}`);
		fs.writeFileSync(file, "");
		return { file, read: () => fs.readFileSync(file, "utf8") };
	}

	/** Home, opening `id` in the terminal `pty`. */
	open(pty: Pty, id: string, title = "the title") {
		const events = this.events();
		const home = Bun.spawn([process.execPath, FIXTURE, "open", id, events.file, title], {
			env: this.env,
			terminal: pty.terminal,
		});
		return { home, events: events.read };
	}

	/** A client of the user's, in the terminal `pty`. */
	attach(pty: Pty, session: string, label = "default") {
		return Bun.spawn(["tmux", "-L", label, "attach", "-t", session], { env: this.env, terminal: pty.terminal });
	}

	async [Symbol.asyncDispose](): Promise<void> {
		for (const label of this.#labels) await this.tmux(["kill-server"], label).catch(() => "");
		await this.#dir.remove();
	}
}

/** A terminal, and what a person sees on it. */
class Pty implements AsyncDisposable {
	readonly terminal: Bun.Terminal;
	readonly #screen: VirtualTerminal;
	/** Everything written to it. */
	wire = "";

	constructor(cols = 80, rows = 20) {
		this.#screen = new VirtualTerminal({ cols, rows, scrollback: 0 });
		const decoder = new TextDecoder();
		this.terminal = new Bun.Terminal({
			cols,
			rows,
			data: (_terminal, data) => {
				this.wire += decoder.decode(data, { stream: true });
				this.#screen.write(data);
			},
		});
	}

	rows(): string[] {
		const buffer = this.#screen.buffer.active;
		return Array.from({ length: this.#screen.rows }, (_, row) => buffer.getLine(row)?.translateToString(true) ?? "");
	}

	sees(text: string): boolean {
		return this.rows().some(row => row.includes(text));
	}

	type(text: string): void {
		this.terminal.write(text);
	}

	async [Symbol.asyncDispose](): Promise<void> {
		this.terminal.close();
		this.#screen.dispose();
	}
}

/** The window id of tmux in a workspace id, such as `@3` of `default@3`. */
const tmuxId = (window: TerminalWindow) => window.id.slice(window.id.indexOf("@"));

/** Prints `text` without its words in a row, so that only its output on a screen shows them together. */
const printing = (text: string) => ["sh", "-c", `printf '%s %s\\n' ${text.split(" ").join(" ")}; exec sleep 1000`];

/** The id of a pane of `window` that is not its active one. */
async function inactivePane(lab: Lab, window: TerminalWindow): Promise<string> {
	const listed = await lab.tmux(["list-panes", "-t", tmuxId(window), "-F", "#{pane_active} #{pane_id}"]);
	return `default${listed
		.split("\n")
		.find(line => line.startsWith("0 "))!
		.slice(2)}`;
}

async function showing(lab: Lab, window: TerminalWindow, text: string, label = "default"): Promise<boolean> {
	return (await lab.tmux(["capture-pane", "-p", "-t", tmuxId(window)], label)).includes(text);
}

describe.skipIf(!Bun.which("tmux"))("tmux workspace", () => {
	it(
		"lists each window once with what runs in it and the names people gave, and not the window of Home",
		async () => {
			await using lab = new Lab();
			const session = `my #1; "q" 's`;
			await lab.tmux(["new-session", "-d", "-s", session, "-x", "60", "-y", "15", "--", "sleep", "1000"]);
			await lab.tmux(["split-window", "-t", `=${session}:`, "--", "sleep", "1001"]);
			await lab.tmux(["new-window", "-d", "-t", `=${session}:`, "--", "cat", "-"]);
			// A session of the user's in the same group lists the same windows again.
			await lab.tmux(["new-session", "-d", "-t", `=${session}`, "-s", "twin"]);
			const [split, other] = (await lab.windows()).sort((a, b) => a.index - b.index);
			const name = `it's "a" #{b} ;c:d`;
			expect(await lab.call("rename", [other!.id, name])).toEqual({});

			const windows = (await lab.windows()).sort((a, b) => a.index - b.index);
			expect(windows.map(({ group, index, name, command }) => ({ group, index, name, command }))).toEqual([
				{ group: session, index: 0, name: undefined, command: "sleep" },
				{ group: session, index: 1, name, command: "cat" },
			]);
			expect(windows[0]!.panes.map(pane => pane.id)).toEqual([
				expect.stringMatching(/^default%\d+$/),
				expect.stringMatching(/^default%\d+$/),
			]);
			expect(new Set(windows[0]!.panes.map(pane => pane.tty)).size).toBe(2);
			expect(windows[0]!.id).toBe(split!.id);

			expect(windows[1]!.activeAt).toBeGreaterThan(Date.now() - 60_000);

			// Home in a window of the same server: the list leaves that window out.
			const out = lab.path("listed-by-home");
			const home = ["sh", "-c", 'exec "$0" "$1" windows > "$2"', process.execPath, FIXTURE, out];
			await lab.tmux(["new-window", "-d", "-t", `=${session}:`, "--", ...home]);
			const listed = await until(
				() => (fs.existsSync(out) ? fs.readFileSync(out, "utf8").trim() : undefined),
				"Home's list",
			);
			const seen: Called = JSON.parse(listed);
			expect(Array.isArray(seen.value) && seen.value.map(window => window.id).sort()).toEqual(
				windows.map(window => window.id).sort(),
			);
			// The server where phones started sessions before is listed while it runs.
			await lab.tmux(["new-session", "-d", "-s", "0", "--", "sleep", "1002"], "omp-remote");
			const old = (await lab.windows()).filter(window => window.id.startsWith("omp-remote@"));
			expect(old.map(({ group, command }) => ({ group, command }))).toEqual([{ group: "0", command: "sleep" }]);
		},
		TEST_MS,
	);

	it(
		"pictures the active pane in true color and wide characters, every row on its own",
		async () => {
			await using lab = new Lab();
			const art = [
				"\\033[38;2;255;100;0m日本語 orange\\n",
				// A bar of two full rows: the second row carries the first one's color.
				`\\033[48;2;10;20;30m${"x".repeat(160)}\\033[0m\\n`,
				"\\033]8;;https://example.com\\033\\\\link\\033]8;;\\033\\\\ after\\n",
			].join("");
			await lab.tmux(["new-session", "-d", "-s", "work", "-x", "80", "-y", "24", "--", ...printing("not active")]);
			// The new pane is the active one, and prints once it has its size.
			await lab.tmux(["split-window", "-t", "=work:", "--", "sh", "-c", `printf '${art}'; exec sleep 1000`]);
			const [window] = await lab.windows();
			const rows = await until(async () => {
				const { value } = await lab.call("picture", [window!.id]);
				return Array.isArray(value) && value.some(row => String(row).includes("after"))
					? value.map(String)
					: undefined;
			}, "the picture");

			expect(rows[0]).toContain("\x1b[38;2;255;100;0m");
			expect(rows[0]).toContain("日本語 orange");
			// No row leaves a color on for the next.
			expect(rows.filter(row => !new SgrState().feed(row).plain)).toEqual([]);
			// The bar fills the next two rows; each of them opens its own background.
			for (const row of [rows[1]!, rows[2]!]) {
				const opening = new SgrState().feed(row.slice(0, row.indexOf("x")));
				expect(opening.background).toBe("\x1b[48;2;10;20;30m");
			}
			expect(rows.join("\n")).not.toContain("\x1b]8");
			expect(rows.join("\n")).toContain("link after");
			expect(rows.join("\n")).not.toContain("not active");
			// The id of a pane pictures that pane.
			const inactive = await inactivePane(lab, window!);
			expect(window!.panes.map(pane => pane.id)).toContain(inactive);
			const { value: alone } = await lab.call("picture", [inactive]);
			expect(Array.isArray(alone) && alone.join("\n")).toContain("not active");
			expect((await lab.call("picture", ["default@99"])).error).toBeTruthy();
		},
		TEST_MS,
	);

	it(
		"opens a window in this terminal under its own line, keeps the user's status line running unseen, and comes back",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-x", "100", "-y", "30", "--", "cat", "-"]);
			const jobs = lab.path("jobs");
			await lab.tmux(["set-option", "-g", "status-interval", "1"]);
			await lab.tmux(["set-option", "-g", "status-right", `#(echo SECRET-JOB; date +%s%N >> ${jobs})`]);
			const options = await lab.tmux(["show-options", "-t", "work"]);
			const root = await lab.tmux(["list-keys", "-T", "root"]);
			const [window] = await lab.windows();

			await using pty = new Pty(80, 20);
			const title = `it's #{session_name} #(echo no) #[fg=red] ;x:y`;
			const { home, events } = lab.open(pty, window!.id, title);
			await until(() => pty.rows()[0]?.includes("← omoi"), "the line above the window");
			expect(pty.rows()[0]).toContain(title);
			expect(pty.rows()[0]).toContain("the news");
			expect(pty.rows()[0]).toContain("ctrl+\\");

			pty.type("typed by a person\r");
			await until(() => showing(lab, window!, "typed by a person"), "the typing in the window");
			home.kill("SIGUSR2");
			await until(() => pty.rows()[0]?.includes("again"), "the changed line");

			// Only the view is attached, and what the user's status line runs keeps running.
			const runs = () => (fs.existsSync(jobs) ? fs.readFileSync(jobs, "utf8").split("\n").length : 0);
			const ran = runs();
			await until(() => runs() > ran + 1, "the status job");
			expect(pty.wire).not.toContain("SECRET-JOB");

			pty.type(BACK);
			await until(() => events() === "closed\n", "coming back");
			expect(await home.exited).toBe(0);
			await until(async () => (await lab.sessions()).join() === "work", "the view to go");
			expect(await lab.tmux(["show-options", "-t", "work"])).toBe(options);
			expect(await lab.tmux(["list-keys", "-T", "root"])).toBe(root);
			expect(await showing(lab, window!, "typed by a person")).toBe(true);
		},
		TEST_MS,
	);

	it(
		"shares a window with a client of the user's on a larger screen and leaves that client as it was",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "--", "cat", "-"]);
			await lab.tmux(["set-option", "-g", "status-right", "USER-STATUS"]);
			await using screen = new Pty(100, 30);
			lab.attach(screen, "work");
			await until(() => screen.sees("USER-STATUS"), "the user's client");
			const [window] = await lab.windows();

			await using pty = new Pty(70, 18);
			const { events } = lab.open(pty, window!.id);
			await until(() => pty.rows()[0]?.includes("← omoi"), "the view");
			pty.type("from the view\r");
			await until(() => screen.sees("from the view"), "the typing on the user's screen");
			pty.type(BACK);
			await until(() => events() === "closed\n", "coming back");

			expect(await lab.clients()).toEqual([{ session: "work", control: false }]);
			await until(
				async () =>
					(await lab.tmux(["display-message", "-p", "-t", tmuxId(window!), "#{window_width}"])).trim() === "100",
				"the window's own size",
			);
			expect(screen.sees("USER-STATUS")).toBe(true);
			expect(await lab.sessions()).toEqual(["work"]);
		},
		TEST_MS,
	);

	it(
		"opens a pane of a split window, made the active one",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "--", "cat", "-"]);
			await lab.tmux(["split-window", "-t", "=work:", "--", "cat", "-"]);
			const [window] = await lab.windows();
			const pane = await inactivePane(lab, window!);
			const target = pane.slice(pane.indexOf("%"));

			await using pty = new Pty(80, 20);
			const { events } = lab.open(pty, pane);
			await until(() => pty.rows()[0]?.includes("← omoi"), "the view");
			pty.type("to that pane\r");
			const typed = async () => (await lab.tmux(["capture-pane", "-p", "-t", target])).includes("to that pane");
			await until(typed, "the typing in that pane");
			expect(await lab.tmux(["display-message", "-p", "-t", target, "#{pane_active}"])).toBe("1\n");
			pty.type(BACK);
			await until(() => events() === "closed\n", "coming back");
		},
		TEST_MS,
	);

	it(
		"comes back when the window's program ends, without drawing the window beside it",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "--", "cat", "-"]);
			await lab.tmux(["new-window", "-d", "-t", "=work:", "--", ...printing("NEIGH BOUR")]);
			const [window, beside] = (await lab.windows()).sort((a, b) => a.index - b.index);
			await until(() => showing(lab, beside!, "NEIGH BOUR"), "the window beside");

			await using pty = new Pty(80, 20);
			const { events } = lab.open(pty, window!.id);
			await until(() => pty.rows()[0]?.includes("← omoi"), "the view");
			const before = pty.wire.length;
			// The end of input ends cat, and its window with it.
			pty.type("\x04");
			await until(() => events() === "closed\n", "coming back");
			expect(pty.wire.slice(before)).not.toContain("NEIGH BOUR");
			await until(async () => (await lab.sessions()).join() === "work", "the view to go");
			expect((await lab.windows()).map(window => window.id)).toEqual([beside!.id]);
		},
		TEST_MS,
	);

	it(
		"lets the user switch windows in the view, and follows them",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "--", "cat", "-"]);
			await lab.tmux(["new-window", "-d", "-t", "=work:", "--", ...printing("NEXT WINDOW")]);
			await lab.tmux(["new-window", "-d", "-t", "=work:", "--", "cat", "-"]);
			const [window] = (await lab.windows()).sort((a, b) => a.index - b.index);

			await using pty = new Pty(80, 20);
			const { events } = lab.open(pty, window!.id);
			await until(() => pty.rows()[0]?.includes("← omoi"), "the view");
			pty.type(`${PREFIX}n`);
			await until(() => pty.sees("NEXT WINDOW"), "the next window");
			// The window the view was opened on ends while the user looks at another one.
			await lab.tmux(["kill-window", "-t", tmuxId(window!)]);
			// Nothing tells that the view stays; a moment shows that it does.
			await Bun.sleep(300);
			expect(events()).toBe("");
			expect((await lab.sessions()).length).toBe(2);
			pty.type(BACK);
			await until(() => events() === "closed\n", "coming back");
			await until(async () => (await lab.sessions()).join() === "work", "the view to go");
		},
		TEST_MS,
	);

	it(
		"inside the same tmux switches the user's client to the window and back, and never nests",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "--", "cat", "-"]);
			await lab.tmux(["new-window", "-d", "-t", "=work:", "--", "cat", "-"]);
			await lab.tmux(["new-session", "-d", "-s", "home", "--", "sleep", "1000"]);
			await lab.tmux(["set-option", "-w", "-t", "=home:", "remain-on-exit", "on"]);
			await using screen = new Pty(80, 20);
			const client = lab.attach(screen, "home");
			await until(async () => (await lab.clients()).length === 1, "the user's client");
			const [window, other] = (await lab.windows())
				.filter(window => window.group === "work")
				.sort((a, b) => a.index - b.index);

			/** Home in its pane opens `id`, as the user just asked it to. */
			const open = async (id: string) => {
				const events = lab.events();
				const home = ["--", process.execPath, FIXTURE, "open", id, events.file];
				await lab.tmux(["respawn-pane", "-k", "-t", "=home:", ...home]);
				await until(
					async () => (await lab.clients()).some(c => !c.control && c.session.startsWith("omoi-view-")),
					"the view",
				);
				return events.read;
			};
			const settled = async (events: () => string) => {
				await until(() => events() === "closed\n", "Home to know");
				await until(async () => (await lab.sessions()).join() === "home,work", "the view to go");
				await until(async () => (await lab.clients()).every(c => !c.control), "the control client to go");
			};

			let events = await open(window!.id);
			expect((await lab.clients()).filter(c => !c.control)).toHaveLength(1);
			screen.type("in the same server\r");
			await until(() => showing(lab, window!, "in the same server"), "the typing in the window");
			screen.type(BACK);
			await until(async () => (await lab.clients()).some(c => c.session === "home"), "the client back at Home");
			await settled(events);

			// The window ends while the user is in it.
			events = await open(window!.id);
			await lab.tmux(["kill-window", "-t", tmuxId(window!)]);
			await until(async () => (await lab.clients()).some(c => c.session === "home"), "the client back at Home");
			await settled(events);

			// The user's terminal goes away.
			events = await open(other!.id);
			client.kill("SIGKILL");
			await until(() => events() === "closed\n", "Home to know");
			await until(async () => (await lab.sessions()).join() === "home,work", "the view to go");
		},
		TEST_MS,
	);

	it(
		"inside another tmux server attaches in Home's pane and comes back",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "--", "cat", "-"]);
			await lab.tmux(["new-session", "-d", "-s", "home", "-x", "80", "-y", "20", "--", "sleep", "1000"], "outer");
			await lab.tmux(["set-option", "-w", "-t", "=home:", "remain-on-exit", "on"], "outer");
			await using screen = new Pty(80, 20);
			lab.attach(screen, "home", "outer");
			await until(async () => (await lab.clients("outer")).length === 1, "the user's client");
			const [window] = await lab.windows();

			const events = lab.events();
			await lab.tmux(
				["respawn-pane", "-k", "-t", "=home:", "--", process.execPath, FIXTURE, "open", window!.id, events.file],
				"outer",
			);
			await until(async () => (await lab.clients()).length === 1, "the nested client");
			screen.type("nested\r");
			await until(() => showing(lab, window!, "nested"), "the typing in the window");
			screen.type(BACK);
			await until(() => events.read() === "closed\n", "coming back");
			await until(async () => (await lab.sessions()).join() === "work", "the view to go");
			expect((await lab.clients("outer")).map(c => c.session)).toEqual(["home"]);
		},
		TEST_MS,
	);

	it(
		"leaves the programs running and no view when Home is killed and its terminal goes away",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "--", "cat", "-"]);
			const [window] = await lab.windows();
			const pty = new Pty(80, 20);
			const { home } = lab.open(pty, window!.id);
			await until(() => pty.rows()[0]?.includes("← omoi"), "the view");
			home.kill("SIGKILL");
			await home.exited;
			await pty[Symbol.asyncDispose]();
			await until(async () => (await lab.sessions()).join() === "work", "the view to go");
			expect(
				await lab.tmux(["display-message", "-p", "-t", tmuxId(window!), "#{pane_dead} #{pane_current_command}"]),
			).toBe("0 cat\n");
		},
		TEST_MS,
	);

	it(
		"comes back on a click at the left end of its line, for a user who has the mouse on",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "--", "cat", "-"]);
			await lab.tmux(["set-option", "-g", "mouse", "on"]);
			const [window] = await lab.windows();
			await using pty = new Pty(80, 20);
			const { events } = lab.open(pty, window!.id);
			await until(() => pty.rows()[0]?.includes("← omoi"), "the view");
			// A press and a release of the left button on the arrow, as SGR mouse reports.
			pty.type("\x1b[<0;2;1M\x1b[<0;2;1m");
			await until(() => events() === "closed\n", "coming back");
			await until(async () => (await lab.sessions()).join() === "work", "the view to go");
		},
		TEST_MS,
	);

	it(
		"settles when the server ends",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "--", "cat", "-"]);
			const [window] = await lab.windows();
			await using pty = new Pty(80, 20);
			const { events } = lab.open(pty, window!.id);
			await until(() => pty.rows()[0]?.includes("← omoi"), "the view");
			await lab.tmux(["kill-server"]);
			await until(() => events() === "closed\n", "Home to know");
		},
		TEST_MS,
	);

	it(
		"removes views a crash left behind, only where that ends nothing",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "--", "cat", "-"]);
			await lab.tmux(["new-session", "-d", "-t", "=work", "-s", "omoi-view-left"]);
			// Its group's other session is gone: it alone holds its window now.
			await lab.tmux(["new-session", "-d", "-s", "gone", "--", "sleep", "1000"]);
			await lab.tmux(["new-session", "-d", "-t", "=gone", "-s", "omoi-view-last"]);
			await lab.tmux(["kill-session", "-t", "=gone"]);

			const windows = await lab.windows();
			expect(windows.map(window => window.group).sort()).toEqual(["gone", "work"]);
			await until(async () => (await lab.sessions()).join() === "omoi-view-last,work", "the leftover to go");
			expect((await lab.windows()).map(window => window.command).sort()).toEqual(["cat", "sleep"]);
		},
		TEST_MS,
	);

	it(
		"starts terminals as windows of the session omoi, starting the server when none runs",
		async () => {
			await using lab = new Lab();
			const cwd = lab.path(`a #{b} "c" it's;`);
			fs.mkdirSync(cwd);
			const where = lab.path("where");
			const { value } = await lab.call("start", [cwd, "sh", "-c", `pwd > '${where}'; exec sleep 1000`]);
			if (!isRecord(value)) throw new Error("start answered nothing");
			const id = String(value.id);
			const pid = Number(value.pid);
			expect(id).toMatch(/^default@\d+$/);
			await until(() => fs.existsSync(where) && fs.readFileSync(where, "utf8").trim(), "the command to run");
			expect(fs.readFileSync(where, "utf8").trim()).toBe(cwd);
			// The login shell gave its process to the command.
			expect(fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")[0]).toBe("sleep");

			const shell = await lab.call("start", [cwd]);
			expect(shell.error).toBeUndefined();
			const windows = await lab.tmux(["list-windows", "-t", "=omoi", "-F", "#{window_id} #{pane_current_path}"]);
			expect(windows.trim().split("\n")).toHaveLength(2);
			expect(windows).toContain(`${id.slice(id.indexOf("@"))} ${cwd}`);
			expect(await lab.sessions()).toEqual(["omoi"]);
		},
		TEST_MS,
	);

	it(
		"starts a phone's session with `launch`, so that an omp started as omoi does not open Home there",
		async () => {
			await using lab = new Lab();
			const launcher = lab.path("omoi");
			const argv = lab.path("argv");
			fs.writeFileSync(launcher, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argv}'\nexec sleep 1000\n`, { mode: 0o755 });
			// A compiled omp started by the launcher `omoi` starts its sessions by that launcher.
			const child = Bun.spawn([process.execPath, FIXTURE, "session", lab.path("."), "a-session"], {
				env: { ...lab.env, PI_COMPILED: "1" },
				argv0: launcher,
				stdout: "pipe",
				stderr: "inherit",
			});
			const { value, error }: Called = JSON.parse((await new Response(child.stdout).text()).trim());
			expect(error).toBeUndefined();
			if (!isRecord(value)) throw new Error("startSession answered nothing");
			expect(String(value.window)).toMatch(/^default@\d+$/);
			expect(Number(value.pid)).toBeGreaterThan(0);
			const started = await until(
				() => (fs.existsSync(argv) ? fs.readFileSync(argv, "utf8").trim() : undefined),
				"the launcher to run",
			);
			expect(started.split("\n")).toEqual(["launch", "--resume", "a-session"]);
		},
		TEST_MS,
	);

	it(
		"knows the terminal of a process and the name of its window",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "named by me", "--", "sleep", "1000"]);
			const [pid, tty] = (await lab.tmux(["display-message", "-p", "-t", "=work:", "#{pane_pid} #{pane_tty}"]))
				.trim()
				.split(" ");
			expect((await lab.call("terminals", [pid!])).value).toEqual({ [pid!]: { tty, name: "named by me" } });
		},
		TEST_MS,
	);
});

it("without tmux lists no window, and says what to install to open or start one", async () => {
	await using lab = new Lab();
	const env = { ...lab.env, PATH: lab.path("bin") };
	expect(await lab.call("windows", [], env)).toEqual({ value: [] });
	expect((await lab.call("start", [lab.path("")], env)).error).toContain("install the tmux package");
	const events = lab.events();
	const open = Bun.spawn([process.execPath, FIXTURE, "open", "default@1", events.file], { env });
	await open.exited;
	expect(events.read()).toContain("install the tmux package");
});
