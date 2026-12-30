/**
 * What the tests of Home and tmux share: tmux servers in a directory of their own, terminals as a person sees them,
 * and the real Home on such a terminal.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Terminal as VirtualTerminal } from "@oh-my-pi/pi-utils/vterm";
import type { TerminalPane, TerminalWindow } from "../../src/home/workspace";
import { sizedSession } from "./sized-session";
import { ServerWatch } from "./server-watch";

export const FIXTURE = path.join(import.meta.dir, "fixtures", "workspace.ts");
const CLI = path.join(import.meta.dir, "..", "..", "src", "cli.ts");
export const BACK = "\x1c";

export async function until<T>(check: () => T | Promise<T>, what: string, ms = 10_000): Promise<NonNullable<T>> {
	const deadline = Date.now() + ms;
	for (;;) {
		const value = await check();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`Gave up waiting for ${what}`);
		await Bun.sleep(25);
	}
}

export interface Called {
	value?: unknown;
	error?: string;
}

/** Servers of one test. Their environment has no `TMUX`, so no command reaches a server outside the directory. */
export class Lab implements AsyncDisposable {
	readonly #dir = TempDir.createSync("@omoi-tmux-");
	readonly #labels = new Set(["default"]);
	readonly env: Record<string, string>;
	readonly #watch: ServerWatch;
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
		this.#watch = new ServerWatch(label => ["tmux", "-L", label], this.env);
		fs.writeFileSync(this.path("tmux.conf"), "");
	}

	path(name: string): string {
		return path.join(this.#dir.path(), name);
	}

	/** tmux on the server `label` of this test, which starts with only the configuration of the test. */
	async tmux(args: string[], label = "default"): Promise<string> {
		this.#labels.add(label);
		const child = Bun.spawn(["tmux", "-f", this.path("tmux.conf"), "-L", label, ...sizedSession(args)], {
			env: this.env,
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		await this.#watch.watch(label);
		if (code !== 0) throw new Error(`tmux ${args.join(" ")}: ${stderr.trim()}`);
		return stdout;
	}

	async sessions(label = "default"): Promise<string[]> {
		const listed = await this.tmux(["list-sessions", "-F", "#{session_name}"], label).catch(() => "");
		return listed.split("\n").filter(Boolean).sort();
	}

	/** One call of the workspace in a process of its own, as Home makes it. */
	/** A call of the workspace; the servers it may have started are watched from then on. */
	async call(op: string, args: string[] = [], env: Record<string, string> = this.env): Promise<Called> {
		const child = Bun.spawn([process.execPath, FIXTURE, op, ...args], { env, stdout: "pipe", stderr: "inherit" });
		const called = JSON.parse((await new Response(child.stdout).text()).trim());
		for (const label of this.#labels) await this.#watch.watch(label);
		return called;
	}

	async windows(): Promise<TerminalWindow[]> {
		const { value, error } = await this.call("windows");
		if (error) throw new Error(error);
		return Array.isArray(value) ? value : [];
	}

	/**
	 * The workspace opening the pane `listed` in a process of its own, as the phone's view of one pane does, which tells
	 * how it went in `events`.
	 */
	openPane(listed: TerminalPane, size = { columns: 100, rows: 30 }) {
		const file = this.path(`events-${this.#events++}`);
		fs.writeFileSync(file, "");
		const open = ["view", JSON.stringify(listed), file, String(size.columns), String(size.rows)];
		const child = Bun.spawn([process.execPath, FIXTURE, ...open], {
			env: this.env,
			stdout: "ignore",
			stderr: "inherit",
		});
		return { child, events: () => fs.readFileSync(file, "utf8") };
	}

	/** A client of the user's, in the terminal `pty`. */
	attach(pty: Pty, session: string, label = "default") {
		return Bun.spawn(["tmux", "-L", label, "attach", "-t", session], { env: this.env, terminal: pty.terminal });
	}

	/** Ends the servers of the test, which must not have crashed meanwhile. */
	async [Symbol.asyncDispose](): Promise<void> {
		for (const label of this.#labels) await this.#watch.watch(label);
		for (const label of this.#labels) await this.tmux(["kill-server"], label).catch(() => "");
		try {
			await this.#watch.check();
		} finally {
			await this.#dir.remove();
		}
	}
}

/**
 * A terminal, and what a person sees on it. A `rate` in bytes a second makes it as slow to take output as SSH. One
 * that `answers` tells where its cursor is when asked, as terminals do, its characters of ambiguous width narrow.
 */
export class Pty implements AsyncDisposable {
	readonly terminal: Bun.Terminal;
	readonly #screen: VirtualTerminal;
	/** What the clipboard got through OSC 52, in order. */
	readonly copies: string[] = [];
	/** How many bytes the terminal got. */
	received = 0;
	/** All the terminal got, as text: what it drew at any time, also what it drew over since. */
	written = "";
	readonly #decoder = new TextDecoder();

	constructor(cols = 80, rows = 20, rate?: number, answers = false) {
		this.#screen = new VirtualTerminal({ cols, rows, scrollback: 0 });
		if (answers)
			this.#screen.onData(data => {
				if (/^\x1b\[\d+;\d+R$/.test(data)) this.terminal.write(data);
			});
		this.#screen.onString((kind, body) => {
			const [, data] = /^52;[^;]*;([A-Za-z0-9+/=]*)$/.exec(kind === "osc" ? body : "") ?? [];
			if (data !== undefined) this.copies.push(Buffer.from(data, "base64").toString("utf8"));
		}, Number.POSITIVE_INFINITY);
		this.terminal = new Bun.Terminal({
			cols,
			rows,
			data: (_terminal, data) => {
				this.received += data.length;
				this.written += this.#decoder.decode(data, { stream: true });
				this.#screen.write(data);
				// Nothing more is read meanwhile: the PTY fills up, and the writer waits, as for a slow terminal.
				if (rate) Bun.sleepSync((data.length / rate) * 1000);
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

	/** The columns of row `row` drawn on a background of their own, as a selection is. */
	marked(row: number): number[] {
		const line = this.#screen.buffer.active.getLine(row);
		if (!line) return [];
		return line.cells.flatMap((cell, col) => (cell.attrs.bgMode !== 0 ? [col] : []));
	}

	/** Where the cursor stands, and whether it shows. */
	cursor(): { x: number; y: number } {
		return { x: this.#screen.buffer.active.cursorX, y: this.#screen.buffer.active.cursorY };
	}

	type(text: string): void {
		this.terminal.write(text);
	}

	resize(cols: number, rows: number): void {
		this.#screen.resize(cols, rows);
		this.terminal.resize(cols, rows);
	}

	async [Symbol.asyncDispose](): Promise<void> {
		this.terminal.close();
		this.#screen.dispose();
	}
}

/** The real Home, `omp home`, on the terminal `pty`, with the servers of `lab`. */
export class Home implements AsyncDisposable {
	readonly child: Bun.Subprocess;

	/** Home of this checkout, or of the program `omp` names, such as an older one installed; `env` adds to the lab's. */
	constructor(
		lab: Lab,
		readonly pty: Pty,
		omp: readonly string[] = [process.execPath, CLI],
		env: Record<string, string> = {},
	) {
		this.child = Bun.spawn([...omp, "home"], { env: { ...lab.env, ...env }, terminal: pty.terminal });
	}

	/** Whether the sidebar has the focus: its selected row is marked at its left edge, or it lists nothing. */
	inSidebar(): boolean {
		return this.pty.rows().some(row => row.slice(0, 2).includes("▎")) || this.pty.sees("Nothing runs yet");
	}

	/** Until Home lists the terminal named `name`, selected, in its sidebar. */
	async listing(name: string): Promise<void> {
		await until(
			() => this.pty.rows().some(row => row.slice(0, 2).includes("▎") && row.includes(name)),
			`Home to list ${name}`,
			20_000,
		);
	}

	/** Selects the row that names `name` with a click on it in the sidebar, as a person would. */
	async select(name: string): Promise<void> {
		const selected = () => this.pty.rows().some(row => row.slice(0, 2).includes("▎") && row.includes(name));
		if (selected()) return;
		const row = await until(() => this.pty.rows().findIndex(line => line.slice(0, 36).includes(name)) + 1, name);
		this.pty.type(`\x1b[<0;5;${row}M\x1b[<0;5;${row}m`);
		await until(selected, `Home to select ${name}`);
	}

	/** Goes into the selected terminal's window, until the sidebar has let go of the focus. */
	async open(): Promise<void> {
		this.pty.type("\r");
		await until(() => !this.inSidebar(), "the window within Home");
	}

	/**
	 * The terminal takes another size. A PTY of Bun tells no process of it: Home hears of it as from a terminal being
	 * dragged to a size, more than once.
	 */
	async resize(cols: number, rows: number): Promise<void> {
		this.pty.resize(cols, rows);
		for (let at = 0; at < 3; at++) {
			this.child.kill("SIGWINCH");
			await Bun.sleep(50);
		}
	}

	/** Back to the sidebar, with the key. */
	async back(): Promise<void> {
		this.pty.type(BACK);
		await until(() => this.inSidebar(), "Home's sidebar again");
	}

	/** Quits from the sidebar, as `q` does, and waits for Home to end. */
	async quit(): Promise<void> {
		if (!this.inSidebar()) await this.back();
		this.pty.type("q");
		await this.child.exited;
	}

	async [Symbol.asyncDispose](): Promise<void> {
		this.child.kill("SIGTERM");
		await this.child.exited;
	}
}

/** The window id of tmux in a workspace id, such as `@3` of `default.4242@3`. */
export const tmuxId = (window: TerminalWindow) => window.id.slice(window.id.indexOf("@"));

export async function showing(lab: Lab, target: string, text: string, label = "default"): Promise<boolean> {
	return (await lab.tmux(["capture-pane", "-p", "-t", target], label)).includes(text);
}

/**
 * The size of a window, whether a Home marked it or left its name there, and its `window-size`, or `own` for none of
 * its own.
 */
export async function windowState(lab: Lab, window: string): Promise<string> {
	const shown = await lab.tmux([
		"display-message",
		"-p",
		"-t",
		window,
		"#{window_width}x#{window_height} #{?#{||:#{@omoi-home},#{@omoi-sizer}},marked,unmarked}",
	]);
	const size = await lab.tmux(["show-options", "-wqv", "-t", window, "window-size"]);
	return `${shown.trim()} ${size.trim() || "own"}`;
}
