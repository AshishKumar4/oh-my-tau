/**
 * The tmux workspace against a real tmux: every test has servers of its own in a directory of its own, and drives
 * Home and the user's clients through ptys as a person at a terminal would.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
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

/** The window id of tmux in a workspace id, such as `@3` of `default.4242@3`. */
const tmuxId = (window: TerminalWindow) => window.id.slice(window.id.indexOf("@"));

/** Prints `text` without its words in a row, so that only its output on a screen shows them together. */
const printing = (text: string) => ["sh", "-c", `printf '%s %s\\n' ${text.split(" ").join(" ")}; exec sleep 1000`];

/** The workspace ids of the panes of `window`: its active one, and the others. */
async function panesOf(lab: Lab, window: TerminalWindow): Promise<{ active: string; others: string[] }> {
	const listed = await lab.tmux(["list-panes", "-t", tmuxId(window), "-F", "#{pane_active} #{pane_id}"]);
	const rows = listed.trim().split("\n");
	const id = (row: string) => `${window.id}${row.slice(2)}`;
	return {
		active: id(rows.find(row => row.startsWith("1 "))!),
		others: rows.filter(row => row.startsWith("0 ")).map(id),
	};
}

/** The tmux id of a pane in a workspace id, such as `%7` of `default.4242@3%7`. */
const tmuxPane = (pane: string) => pane.slice(pane.indexOf("%"));

async function showing(lab: Lab, target: string, text: string, label = "default"): Promise<boolean> {
	return (await lab.tmux(["capture-pane", "-p", "-t", target], label)).includes(text);
}

/** Everything of the user's that tmux shows, as it shows it. */
async function userState(lab: Lab, session: string): Promise<string> {
	const views = [
		"list-sessions",
		"list-windows -a",
		"list-keys",
		"show-options -g",
		"show-options -g -w",
		"show-hooks -g",
	];
	const own = [`show-options -t =${session}:`, `show-options -w -t =${session}:`, `show-hooks -t =${session}:`];
	const shown = await Promise.all([...views, ...own].map(command => lab.tmux(command.split(" "))));
	return shown.join("\n----\n");
}

/** Until no view is left. */
async function viewGone(lab: Lab, label = "default"): Promise<void> {
	await until(async () => !(await lab.sessions(label)).some(name => name.startsWith("omoi-view-")), "the view to go");
}

/** Home opening `window` in `pty`, until its line shows. */
async function opened(lab: Lab, pty: Pty, id: string, title?: string) {
	const home = lab.open(pty, id, title);
	await until(() => pty.rows()[0]?.includes("← omoi"), "the view");
	return home;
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
			// Only the marker makes a view, not the name.
			await lab.tmux(["new-session", "-d", "-s", "omoi-view-mine", "--", "sleep", "1003"]);
			const [split, other] = (await lab.windows())
				.filter(window => window.group === session)
				.sort((a, b) => a.index - b.index);
			const name = `it's "a" #{b} ;c:d`;
			expect(await lab.call("rename", [other!.id, name])).toEqual({});

			const windows = (await lab.windows()).sort((a, b) => a.group.localeCompare(b.group) || a.index - b.index);
			expect(windows.map(({ group, index, name, command }) => ({ group, index, name, command }))).toEqual([
				{ group: session, index: 0, name: undefined, command: "sleep" },
				{ group: session, index: 1, name, command: "cat" },
				{ group: "omoi-view-mine", index: 0, name: undefined, command: "sleep" },
			]);
			const pid = (await lab.tmux(["display-message", "-p", "#{pid}"])).trim();
			expect(windows[0]!.id).toBe(split!.id);
			expect(windows[0]!.id).toBe(`default.${pid}${tmuxId(windows[0]!)}`);
			expect(windows[0]!.panes.map(pane => pane.id)).toEqual([
				expect.stringMatching(new RegExp(`^default\\.${pid}@\\d+%\\d+$`)),
				expect.stringMatching(new RegExp(`^default\\.${pid}@\\d+%\\d+$`)),
			]);
			expect(new Set(windows[0]!.panes.map(pane => pane.tty)).size).toBe(2);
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
			const old = (await lab.windows()).filter(window => window.id.startsWith("omp-remote."));
			expect(old.map(({ group, command }) => ({ group, command }))).toEqual([{ group: "0", command: "sleep" }]);
			expect(await lab.sessions()).toEqual([session, "omoi-view-mine", "twin"].sort());
		},
		TEST_MS,
	);

	it(
		"pictures the active pane in true color and wide characters, every row on its own, or the pane asked for",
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
			const [quiet] = (await panesOf(lab, window!)).others;
			const { value: alone } = await lab.call("picture", [quiet!]);
			expect(Array.isArray(alone) && alone.join("\n")).toContain("not active");
			expect((await lab.call("picture", [`${window!.id}%99`])).error).toBeTruthy();
		},
		TEST_MS,
	);

	it(
		"opens a window under its own line, runs the user's status line unseen, comes back, and leaves the user's tmux as it was",
		async () => {
			await using lab = new Lab();
			// Of the size the view gives it, so that the list of windows shows the same size after.
			// Named, so that tmux does not rename it while the test looks.
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "main", "-x", "120", "-y", "19", "--", "cat", "-"]);
			const jobs = lab.path("jobs");
			await lab.tmux(["set-option", "-g", "status-interval", "1"]);
			await lab.tmux(["set-option", "-g", "status-right", `#(echo SECRET-JOB; date +%s%N >> ${jobs})`]);
			// A table of the user's own with the name Home once used.
			await lab.tmux(["bind-key", "-T", "omoi", "x", "display-message", "mine"]);
			const before = await userState(lab, "work");
			const [window] = await lab.windows();
			const { active } = await panesOf(lab, window!);

			await using pty = new Pty(120, 20);
			const title = `it's #{session_name} #(echo no) #[fg=red] ;x:y %Y-%m-%d`;
			const { home, events } = lab.open(pty, active, title);
			await until(() => pty.rows()[0]?.includes("← omoi"), "the line above the window");
			expect(pty.rows()[0]).toContain(title);
			expect(pty.rows()[0]).toContain("the news");
			expect(pty.rows()[0]).toContain("ctrl+\\");

			pty.type("typed by a person\r");
			await until(() => showing(lab, tmuxId(window!), "typed by a person"), "the typing in the window");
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
			await viewGone(lab);
			expect(await userState(lab, "work")).toBe(before);
			expect(await showing(lab, tmuxId(window!), "typed by a person")).toBe(true);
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
			const width = async () =>
				(await lab.tmux(["display-message", "-p", "-t", tmuxId(window!), "#{window_width}"])).trim();
			await until(async () => (await width()) === "100", "the window's own size");
			expect(screen.sees("USER-STATUS")).toBe(true);
			expect(await lab.sessions()).toEqual(["work"]);
		},
		TEST_MS,
	);

	it(
		"opens a pane of a split window without changing the active pane of the user's client, and zooms it again after",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "--", "cat", "-"]);
			await lab.tmux(["split-window", "-t", "=work:", "--", "cat", "-"]);
			const [window] = await lab.windows();
			const { active, others } = await panesOf(lab, window!);
			await lab.tmux(["resize-pane", "-Z", "-t", tmuxPane(active)]);
			await using screen = new Pty(80, 20);
			lab.attach(screen, "work");
			await until(async () => (await lab.clients()).length === 1, "the user's client");
			const facts = () =>
				lab.tmux(["display-message", "-p", "-t", tmuxId(window!), "#{pane_id} #{window_zoomed_flag}"]);

			// The zoomed pane opens as it is.
			await using pty = new Pty(80, 20);
			let opened = lab.open(pty, active);
			await until(() => pty.rows()[0]?.includes("← omoi"), "the view");
			expect(await facts()).toBe(`${tmuxPane(active)} 1\n`);
			pty.type(BACK);
			await until(() => opened.events() === "closed\n", "coming back");

			// The other one shows in the view alone; the user's client keeps its own.
			await using again = new Pty(80, 20);
			opened = lab.open(again, others[0]!);
			await until(() => again.rows()[0]?.includes("← omoi"), "the view");
			again.type("to that pane\r");
			await until(() => showing(lab, tmuxPane(others[0]!), "to that pane"), "the typing in that pane");
			expect(await showing(lab, tmuxPane(active), "to that pane")).toBe(false);
			// It could not be seen zoomed out of the way; the zoom comes back with the user.
			expect(await facts()).toBe(`${tmuxPane(active)} 0\n`);
			again.type(BACK);
			await until(() => opened.events() === "closed\n", "coming back");
			await until(async () => (await facts()) === `${tmuxPane(active)} 1\n`, "the zoom again");
		},
		TEST_MS,
	);

	it(
		"comes back when the window's program ends, and no other window shows",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "--", "cat", "-"]);
			await lab.tmux(["new-window", "-d", "-t", "=work:", "--", ...printing("NEIGH BOUR")]);
			const [window, beside] = (await lab.windows()).sort((a, b) => a.index - b.index);
			await until(() => showing(lab, tmuxId(beside!), "NEIGH BOUR"), "the window beside");

			await using pty = new Pty(80, 20);
			const { events } = lab.open(pty, window!.id);
			await until(() => pty.rows()[0]?.includes("← omoi"), "the view");
			const before = pty.wire.length;
			// The end of input ends cat, and its window with it.
			pty.type("\x04");
			await until(() => events() === "closed\n", "coming back");
			expect(pty.wire.slice(before)).not.toContain("NEIGH BOUR");
			await viewGone(lab);
			expect((await lab.windows()).map(window => window.id)).toEqual([beside!.id]);
		},
		TEST_MS,
	);

	it(
		"puts a window the user makes in the view into the user's session, in the folder of the window",
		async () => {
			await using lab = new Lab();
			const folder = lab.path("the folder");
			fs.mkdirSync(folder);
			await lab.tmux(["new-session", "-d", "-s", "work", "-c", folder, "--", "cat", "-"]);
			const [window] = await lab.windows();
			const listWork = () => lab.tmux(["list-windows", "-t", "=work:", "-F", "#{window_id} #{pane_current_path}"]);

			await using pty = new Pty(80, 20);
			const { events } = lab.open(pty, window!.id);
			await until(() => pty.rows()[0]?.includes("the title"), "the view");
			pty.type(`${PREFIX}c`);
			await until(
				async () => (await listWork()).trim().split("\n").length === 2,
				"the new window in the user's session",
			);
			// The line names the window the user is in.
			await until(() => !pty.rows()[0]?.includes("the title"), "the line of the new window");
			expect((await listWork()).trim().split("\n")[1]).toEndWith(` ${folder}`);
			pty.type(BACK);
			await until(() => events() === "closed\n", "coming back");
			await viewGone(lab);
			expect((await listWork()).trim().split("\n")).toHaveLength(2);
		},
		TEST_MS,
	);

	it(
		"opens again after the user renamed the session and made a new one of the old name, and every window stays",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "--", "cat", "-"]);
			const open = async (window: TerminalWindow) => {
				await using pty = new Pty(80, 20);
				const { events } = lab.open(pty, window.id);
				await until(() => pty.rows()[0]?.includes("← omoi"), "the view");
				pty.type(BACK);
				await until(() => events() === "closed\n", "coming back");
				await viewGone(lab);
			};
			const [first] = await lab.windows();
			await open(first!);
			await lab.tmux(["rename-session", "-t", "=work", "archive"]);
			await lab.tmux(["new-session", "-d", "-s", "work", "--", "cat", "-"]);
			const [second] = (await lab.windows()).filter(window => window.group === "work");
			await open(second!);
			await lab.tmux(["new-window", "-d", "-t", "=work:", "--", "cat", "-"]);
			await lab.tmux(["new-window", "-d", "-t", "=archive:", "--", "cat", "-"]);

			const count = async (session: string) =>
				(await lab.tmux(["list-windows", "-t", `=${session}:`, "-F", "#{window_id}"])).trim().split("\n").length;
			expect([await count("archive"), await count("work")]).toEqual([2, 2]);
			expect(await lab.tmux(["list-sessions", "-F", "#{session_name} #{session_grouped}"])).toBe(
				"archive 0\nwork 0\n",
			);
		},
		TEST_MS,
	);

	it(
		"leaves the size of the other windows of a detached session as it was",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "big", "-x", "200", "-y", "50", "--", "cat", "-"]);
			await lab.tmux(["new-window", "-d", "-t", "=big:", "--", "cat", "-"]);
			const [window, other] = (await lab.windows()).sort((a, b) => a.index - b.index);
			const size = (of: TerminalWindow) =>
				lab.tmux(["display-message", "-p", "-t", tmuxId(of), "#{window_width}x#{window_height}"]);
			expect(await size(other!)).toBe("200x50\n");

			await using pty = new Pty(80, 20);
			const { events } = lab.open(pty, window!.id);
			await until(() => pty.rows()[0]?.includes("← omoi"), "the view");
			expect(await size(window!)).toBe("80x19\n");
			expect(await size(other!)).toBe("200x50\n");
			pty.type(BACK);
			await until(() => events() === "closed\n", "coming back");
			await viewGone(lab);
			expect(await size(other!)).toBe("200x50\n");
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
			const home = ["--", process.execPath, FIXTURE, "open", window!.id, events.file];
			await lab.tmux(["respawn-pane", "-k", "-t", "=home:", ...home], "outer");
			await until(async () => (await lab.clients()).length === 1, "the nested client");
			screen.type("nested\r");
			await until(() => showing(lab, tmuxId(window!), "nested"), "the typing in the window");
			screen.type(BACK);
			await until(() => events.read() === "closed\n", "coming back");
			await viewGone(lab);
			expect((await lab.clients("outer")).map(c => c.session)).toEqual(["home"]);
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
			await viewGone(lab);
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
		"refuses to open, rename or close what is no longer the window Home listed",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "--", "cat", "-"]);
			const [window] = await lab.windows();
			const { active } = await panesOf(lab, window!);
			const restarted = window!.id.replace(/\.\d+@/, ".1@");
			const refused = "This window has closed or changed since Home showed it";
			expect((await lab.call("rename", [restarted, "x"])).error).toBe(refused);
			expect((await lab.call("close", [restarted])).error).toBe(refused);

			// A pane the user added since Home listed the window.
			await lab.tmux(["split-window", "-d", "-t", tmuxId(window!), "--", "cat", "-"]);
			expect((await lab.call("close", [window!.id, active])).error).toBe(refused);
			const events = lab.events();
			const open = Bun.spawn([process.execPath, FIXTURE, "open", `${restarted}${tmuxPane(active)}`, events.file], {
				env: lab.env,
			});
			await open.exited;
			expect(events.read()).toBe(`error ${refused}\n`);
			expect(await lab.sessions()).toEqual(["work"]);

			const { others } = await panesOf(lab, window!);
			expect(await lab.call("close", [window!.id, active, ...others])).toEqual({});
			expect(await lab.sessions()).toEqual([]);
		},
		TEST_MS,
	);

	it(
		"starts terminals as windows of the session omoi, starting the server when none runs, only in a folder",
		async () => {
			await using lab = new Lab();
			const cwd = lab.path(`a #{b} "c" it's;`);
			fs.mkdirSync(cwd);
			const where = lab.path("where");
			const { value } = await lab.call("start", [cwd, "sh", "-c", `pwd > '${where}'; exec sleep 1000`]);
			if (!isRecord(value)) throw new Error("start answered nothing");
			const id = String(value.id);
			const pid = Number(value.pid);
			expect(id).toMatch(/^default\.\d+@\d+$/);
			await until(() => fs.existsSync(where) && fs.readFileSync(where, "utf8").trim(), "the command to run");
			expect(fs.readFileSync(where, "utf8").trim()).toBe(cwd);
			// The login shell gave its process to the command.
			expect(fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")[0]).toBe("sleep");
			expect((await lab.windows()).map(window => window.id)).toEqual([id]);

			const shell = await lab.call("start", [cwd]);
			expect(shell.error).toBeUndefined();
			const windows = await lab.tmux(["list-windows", "-t", "=omoi", "-F", "#{window_id} #{pane_current_path}"]);
			expect(windows.trim().split("\n")).toHaveLength(2);
			expect(windows).toContain(`${id.slice(id.indexOf("@"))} ${cwd}`);
			expect(await lab.sessions()).toEqual(["omoi"]);
			expect((await lab.call("start", [lab.path("nowhere")])).error).toBe(
				`${lab.path("nowhere")} is not a folder on this PC`,
			);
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
			expect(String(value.window)).toMatch(/^default\.\d+@\d+$/);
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
			const shown = await lab.tmux(["display-message", "-p", "-t", "=work:", "#{pane_pid} #{pane_tty}"]);
			const [pid, tty] = shown.trim().split(" ");
			expect((await lab.call("terminals", [pid!])).value).toEqual({ [pid!]: { tty, name: "named by me" } });
		},
		TEST_MS,
	);

	it(
		"lets two Homes open one window and come back in either order",
		async () => {
			await using lab = new Lab();
			// Of the size the view gives it, as a window keeps the size of its last viewer.
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "main", "-x", "80", "-y", "19", "--", "cat", "-"]);
			const [window] = await lab.windows();
			for (const order of [
				[0, 1],
				[1, 0],
			]) {
				const before = await userState(lab, "work");
				await using first = new Pty(80, 20);
				await using second = new Pty(80, 20);
				const ptys = [first, second];
				const homes = [await opened(lab, first, window!.id), await opened(lab, second, window!.id)];
				first.type("from both\r");
				await until(() => second.sees("from both"), "the typing in the other view");
				for (const at of order) {
					ptys[at]!.type(BACK);
					await until(() => homes[at]!.events() === "closed\n", "coming back");
				}
				await viewGone(lab);
				expect(await userState(lab, "work")).toBe(before);
			}
		},
		TEST_MS,
	);

	it(
		"keeps a window made in the view, and a pane broken out of it, when the user leaves at once",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "--", "cat", "-"]);
			await lab.tmux(["split-window", "-d", "-t", "=work:", "--", "cat", "-"]);
			const [window] = await lab.windows();
			const work = async () =>
				(await lab.tmux(["list-windows", "-t", "=work:", "-F", "#{window_panes} #{pane_dead}"])).trim().split("\n");

			await using pty = new Pty(80, 20);
			const { events } = await opened(lab, pty, window!.id);
			// A new window, then the pane the view shows broken out into a window of its own: both only in the view.
			pty.type(`${PREFIX}c`);
			await until(async () => (await lab.tmux(["list-windows", "-a"])).split("\n").length > 3, "the new window");
			const [view] = (await lab.sessions()).filter(name => name.startsWith("omoi-view-"));
			const shows = () => lab.tmux(["display-message", "-p", "-t", `=${view}:`, "#{window_id}"]);
			pty.type(`${PREFIX}p`);
			await until(async () => (await shows()) === `${tmuxId(window!)}\n`, "the opened window again");
			pty.type(`${PREFIX}!`);
			const panes = () => lab.tmux(["display-message", "-p", "-t", tmuxId(window!), "#{window_panes}"]);
			await until(async () => (await panes()) === "1\n", "the broken out pane");
			pty.type(BACK);
			await until(() => events() === "closed\n", "coming back");
			await viewGone(lab);
			expect((await work()).sort()).toEqual(["1 0", "1 0", "1 0"]);
		},
		TEST_MS,
	);

	it(
		"comes back with its key after the user went to another session from the view",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "main", "-x", "80", "-y", "19", "--", "cat", "-"]);
			const other = ["new-session", "-d", "-s", "other", "-n", "main", "-x", "80", "-y", "19"];
			await lab.tmux([...other, "--", ...printing("OTHER SESSION")]);
			const before = await userState(lab, "work");
			const [window] = (await lab.windows()).filter(window => window.group === "work");
			await using pty = new Pty(80, 20);
			const { events } = await opened(lab, pty, window!.id);
			pty.type(`${PREFIX})`);
			await until(() => pty.sees("OTHER SESSION"), "the other session");
			pty.type(BACK);
			await until(() => events() === "closed\n", "coming back");
			await viewGone(lab);
			expect(await userState(lab, "work")).toBe(before);
		},
		TEST_MS,
	);

	it(
		"lets a paste hold the back key, and takes the back key split over two reads",
		async () => {
			await using lab = new Lab();
			const pasted = lab.path("pasted");
			const record = ["sh", "-c", `stty raw -echo; dd bs=1 count=11 of='${pasted}' 2>/dev/null; exec sleep 1000`];
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "main", "-x", "80", "-y", "19", "--", ...record]);
			const before = await userState(lab, "work");
			const [window] = await lab.windows();
			await using pty = new Pty(80, 20);
			const { events } = await opened(lab, pty, window!.id);
			pty.type("\x1b[200~hello\x1cworld\x1b[201~");
			await until(() => fs.existsSync(pasted) && fs.readFileSync(pasted, "latin1").length === 11, "the paste");
			expect(fs.readFileSync(pasted, "latin1")).toBe("hello\x1cworld");
			expect(events()).toBe("");
			// As the kitty keyboard protocol sends it, in two reads.
			pty.type("\x1b[92;");
			// A read that ends before the key does: the rest comes in the next one.
			await Bun.sleep(50);
			pty.type("5u");
			await until(() => events() === "closed\n", "coming back");
			await viewGone(lab);
			expect(await userState(lab, "work")).toBe(before);
		},
		TEST_MS,
	);

	it(
		"opens from Home in a pane of the same tmux, under the user's prefix and mouse",
		async () => {
			await using lab = new Lab();
			// The size the view in Home's pane gives it.
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "main", "-x", "80", "-y", "22", "--", "cat", "-"]);
			await lab.tmux(["new-session", "-d", "-s", "home", "-n", "home", "--", "sleep", "1000"]);
			await lab.tmux(["set-option", "-g", "mouse", "on"]);
			await lab.tmux(["set-option", "-w", "-t", "=home:", "remain-on-exit", "on"]);
			await using screen = new Pty(80, 24);
			lab.attach(screen, "home");
			await until(async () => (await lab.clients()).length === 1, "the user's client");
			const before = await userState(lab, "work");
			const [window] = (await lab.windows()).filter(window => window.group === "work");

			const open = async () => {
				const events = lab.events();
				const home = ["--", process.execPath, FIXTURE, "open", window!.id, events.file];
				await lab.tmux(["respawn-pane", "-k", "-t", "=home:", ...home]);
				await until(() => screen.rows()[0]?.includes("← omoi"), "the view in Home's pane");
				return events.read;
			};
			let events = await open();
			screen.type("nested in the same tmux\r");
			await until(() => showing(lab, tmuxId(window!), "nested in the same tmux"), "the typing in the window");
			// The prefix is the user's own tmux's.
			screen.type(`${PREFIX}:`);
			await until(() => screen.rows().at(-1)?.startsWith(":"), "the user's command prompt");
			screen.type("display-message 'the outer tmux'\r");
			await until(() => screen.sees("the outer tmux"), "the user's tmux to answer");
			screen.type(BACK);
			await until(() => events() === "closed\n", "coming back");
			await viewGone(lab);

			// A click on the arrow, through the user's tmux, which has the mouse on.
			events = await open();
			screen.type("\x1b[<0;3;1M\x1b[<0;3;1m");
			await until(() => events() === "closed\n", "coming back by a click");
			await viewGone(lab);
			expect(await userState(lab, "work")).toBe(before);
		},
		TEST_MS,
	);

	it(
		"after Home was killed, tidy keeps every window and ends only the views it marked",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "--", "cat", "-"]);
			await lab.tmux(["new-session", "-d", "-s", "gone", "--", "cat", "-"]);
			// Named like a view, but no view: a session of the user's, or what tmux-resurrect brought back of one.
			await lab.tmux(["new-session", "-d", "-s", "omoi-view-mine", "--", "cat", "-"]);
			const windows = await lab.windows();
			const [work] = windows.filter(window => window.group === "work");
			const [gone] = windows.filter(window => window.group === "gone");
			const killed = async (window: TerminalWindow, then: (pty: Pty) => Promise<void>) => {
				const pty = new Pty(80, 20);
				const { home } = await opened(lab, pty, window.id);
				await then(pty);
				home.kill("SIGKILL");
				await home.exited;
				await pty[Symbol.asyncDispose]();
			};
			// Killed while the view shows the window.
			await killed(work!, async () => {});
			// Killed with a window made in the view that nothing else holds yet.
			await killed(work!, async pty => {
				pty.type(`${PREFIX}c`);
				await until(async () => (await lab.tmux(["list-windows", "-a"])).split("\n").length > 5, "the new window");
			});
			// Killed after the session the window came from ended: only the view holds it.
			await killed(gone!, async () => {
				await lab.tmux(["kill-session", "-t", "=gone"]);
			});
			// A view another Home still shows.
			await using live = new Pty(80, 20);
			const { events } = await opened(lab, live, work!.id);

			const views = async () => (await lab.sessions()).filter(name => /^omoi-view-.{8}$/.test(name));
			expect(await views()).toHaveLength(4);
			expect(await lab.call("tidy")).toEqual({});
			// Only the view another Home shows is left; the window made in a view went to its session, the one whose
			// session had ended to omoi.
			expect(await views()).toHaveLength(1);
			const alive = (session: string) =>
				lab.tmux(["list-windows", "-t", `=${session}:`, "-F", "#{pane_dead} #{pane_current_command}"]);
			expect(await alive("work")).toBe("0 cat\n0 sh\n");
			expect(await alive("omoi")).toBe("0 cat\n");
			expect(await alive("omoi-view-mine")).toBe("0 cat\n");
			live.type(BACK);
			await until(() => events() === "closed\n", "coming back");
			await until(async () => (await views()).length === 0, "the last view to go");
			expect(await lab.sessions()).toEqual(["omoi", "omoi-view-mine", "work"]);
		},
		TEST_MS,
	);

	it(
		"starts the first terminal after tmux-continuum has restored the saved sessions",
		async () => {
			const plugins = ["tmux-resurrect", "tmux-continuum"].map(name => path.join(os.homedir(), name));
			if (!plugins.every(dir => fs.existsSync(dir))) return;
			await using lab = new Lab();
			for (const plugin of plugins) fs.cpSync(plugin, lab.path(path.basename(plugin)), { recursive: true });
			const saved = lab.path("resurrect");
			// tmux-continuum restores only on the only tmux server of the user: it counts them with ps.
			fs.mkdirSync(lab.path("bin"));
			fs.writeFileSync(
				lab.path("bin/ps"),
				`#!/bin/sh\ncase "$*" in *"command pid"*) exit 0 ;; esac\nexec ${Bun.which("ps")} "$@"\n`,
				{
					mode: 0o755,
				},
			);
			const env = { ...lab.env, PATH: `${lab.path("bin")}:${lab.env.PATH}` };
			// What a save of the session omoi looked like.
			const saving = { ...env, TMUX_TMPDIR: lab.path("saving") };
			fs.mkdirSync(saving.TMUX_TMPDIR);
			const old = (...args: string[]) => Bun.spawn(["tmux", "-f", "/dev/null", ...args], { env: saving }).exited;
			await old("new-session", "-d", "-s", "omoi", "-n", "saved", "-c", lab.path("."), "--", "sh");
			await old("set-option", "-g", "@resurrect-dir", saved);
			await Bun.spawn(["bash", lab.path("tmux-resurrect/scripts/save.sh"), "quiet"], { env: saving }).exited;
			await old("kill-server");
			expect(fs.existsSync(path.join(saved, "last"))).toBe(true);
			fs.writeFileSync(
				lab.path(".tmux.conf"),
				[
					`set -g @resurrect-dir '${saved}'`,
					"set -g @continuum-restore 'on'",
					`run-shell ${lab.path("tmux-resurrect/resurrect.tmux")}`,
					`run-shell ${lab.path("tmux-continuum/continuum.tmux")}`,
					"",
				].join("\n"),
			);

			const child = Bun.spawn([process.execPath, FIXTURE, "start", lab.path("."), "sleep", "1000"], {
				env,
				stdout: "pipe",
			});
			const { value }: Called = JSON.parse((await new Response(child.stdout).text()).trim());
			if (!isRecord(value)) throw new Error("start answered nothing");
			const id = String(value.id);
			const windows = await lab.tmux([
				"list-windows",
				"-t",
				"=omoi:",
				"-F",
				"#{window_index} #{window_name} #{window_id}",
			]);
			const [restored, mine] = windows.trim().split("\n");
			expect(restored).toStartWith("0 saved ");
			expect(mine).toEndWith(` ${id.slice(id.indexOf("@"))}`);
			const command = () => fs.readFileSync(`/proc/${value.pid}/cmdline`, "utf8").split("\0")[0];
			await until(() => command() === "sleep", "the login shell to give way to the command");
			expect(await lab.sessions()).toEqual(["omoi"]);
		},
		TEST_MS,
	);

	it.skipIf(process.platform !== "linux")(
		"keeps up on a terminal that takes 100 KB a second: ctrl+c answers soon, memory stays, the screen and modes come right",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-x", "160", "-y", "44", "--", "sh", "-i"]);
			await lab.tmux(["set-option", "-g", "mouse", "on"]);
			const [window] = await lab.windows();
			await lab.tmux(["new-window", "-d", "-t", "work:", "--", "cat"]);
			const events = lab.events();
			const slow = Bun.spawn(
				[
					process.execPath,
					path.join(import.meta.dir, "fixtures/slow-terminal.ts"),
					window!.id,
					events.file,
					"100000",
				],
				{
					env: lab.env,
					stdout: "pipe",
					stderr: "inherit",
				},
			);
			const seen = JSON.parse((await new Response(slow.stdout).text()).trim());
			expect(seen.answered).toBeLessThan(1_000);
			expect(Math.max(...seen.megabytes) - Math.min(...seen.megabytes)).toBeLessThan(20);
			expect(seen.shown.slice(0, 44)).toEqual(seen.pane.slice(0, 44));
			expect(seen.modes).toEqual({ "1000": false, "1006": false, "2004": true });
			expect(seen.left).toEqual({ "1000": false, "1006": false, "1049": false, "2004": false });
			expect(events.read()).toBe("closed\n");
		},
		TEST_MS,
	);

	const resurrect = [
		path.join(os.homedir(), "tmux-resurrect"),
		path.join(os.homedir(), ".tmux/plugins/tmux-resurrect"),
	].find(dir => fs.existsSync(path.join(dir, "scripts/save.sh")));
	it.skipIf(!resurrect)(
		"lets tmux-resurrect save every window of the user's while views open and close",
		async () => {
			await using lab = new Lab();
			const plugin = lab.path("tmux-resurrect");
			fs.cpSync(resurrect!, plugin, { recursive: true });
			await lab.tmux(["new-session", "-d", "-s", "work", "--", "cat", "-"]);
			await lab.tmux(["new-window", "-d", "-t", "=work:", "--", "cat", "-"]);
			const saved = lab.path("resurrect");
			await lab.tmux(["set-option", "-g", "@resurrect-dir", saved]);
			const [window] = await lab.windows();
			const saves: string[] = [];
			let opening = true;
			const saving = (async () => {
				while (opening || saves.length < 3) {
					const save = Bun.spawn(["bash", path.join(plugin, "scripts/save.sh"), "quiet"], { env: lab.env });
					await save.exited;
					saves.push(fs.readFileSync(path.join(saved, "last"), "utf8"));
				}
			})();
			for (let round = 0; round < 3; round++) {
				await using pty = new Pty(80, 20);
				const { events } = lab.open(pty, window!.id);
				await until(() => pty.rows()[0]?.includes("← omoi"), "the view");
				pty.type(BACK);
				await until(() => events() === "closed\n", "coming back");
			}
			opening = false;
			await saving;
			for (const save of saves) {
				const lines = save.split("\n");
				expect(lines.filter(line => line.startsWith("window\twork\t"))).toHaveLength(2);
				expect(lines.filter(line => line.startsWith("pane\twork\t"))).toHaveLength(2);
			}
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
	const open = Bun.spawn([process.execPath, FIXTURE, "open", "default.1@1%1", events.file], { env });
	await open.exited;
	expect(events.read()).toContain("install the tmux package");
});
