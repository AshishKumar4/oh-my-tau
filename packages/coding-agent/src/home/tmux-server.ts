/** tmux servers, as Home finds and reaches them, and the windows and panes its ids name on them. */
import * as fs from "node:fs";
import * as path from "node:path";
import { $which, isEnoent } from "@oh-my-pi/pi-utils";
// tmux reads single-quoted words as a POSIX shell does.
import { quotePosixArgument as quote } from "../utils/shell-quote";

export { quote };

/** How long tmux may take to answer a command: one that does not answer is no longer one Home can work with. */
export const TIMEOUT_MS = 5_000;
export const MISSING =
	"Terminals here need tmux, which is not installed: install the tmux package, such as with `apt install tmux` or `brew install tmux`";
export const CHANGED = "This window has closed or changed since Home showed it";

/** The window or pane is no longer the one that was listed: it closed, or runs another program. */
export class ChangedError extends Error {
	constructor() {
		super(CHANGED);
	}
}
/** The window ended, by what was done in it or otherwise: there is nothing more to it. */
export class EndedError extends Error {
	constructor() {
		super("This window has ended");
	}
}

/** Opening a pane needs control mode as tmux 3.2 has it: pausing output, subscriptions. */
const OPENS_FROM = [3, 2] as const;
/** Separates the fields tmux lists: a path may hold a newline, and nothing holds this. */
export const FIELD = "\x1f";

export interface Server {
	/** How ids name it: the label of `tmux -L`, or the path of its socket. */
	name: string;
	socket: string;
	/** How tmux reaches it: by label tmux makes the directory of the socket, which a server that never ran lacks. */
	flags: readonly string[];
}

function socketDirectory(): string {
	const base = path.join(Bun.env.TMUX_TMPDIR || "/tmp", `tmux-${process.getuid?.()}`);
	// tmux names its sockets by the real path, and so does `$TMUX`.
	try {
		return fs.realpathSync(base);
	} catch (error) {
		if (isEnoent(error)) return base;
		throw error;
	}
}

/** The server of a label, as with `tmux -L`, or of a socket path. */
export function serverOf(name: string): Server {
	if (name.includes("/")) return { name, socket: name, flags: ["-S", name] };
	return { name, socket: path.join(socketDirectory(), name), flags: ["-L", name] };
}

/** The server this process runs in, if it runs in tmux. */
export function ownServer(): Server | undefined {
	const socket = Bun.env.TMUX?.split(",")[0];
	if (!socket) return undefined;
	return serverOf(path.dirname(socket) === socketDirectory() ? path.basename(socket) : socket);
}

/** A window or a pane, as an id of the workspace names it. */
export interface Target {
	server: Server;
	/** The pid of the server: windows of a server that started again are other windows of the same numbers. */
	pid: string;
	window: string;
	pane?: string;
}

/**
 * Ids are `default.4242@3` for a window and `default.4242@3%7` for a pane of it, of one of `servers`, those a
 * workspace lists: an id that names another server, or a socket of its own, names nothing.
 */
export function targetOf(id: string, servers: readonly Server[]): Target {
	const match = /^(.+)\.(\d+)(@\d+)(%\d+)?$/.exec(id);
	const server = match ? servers.find(server => server.name === match[1]) : undefined;
	if (!match || !server) throw new Error(`${id} names no tmux window or pane of this computer`);
	return { server, pid: match[2]!, window: match[3]!, pane: match[4] };
}

/** The id of a window, or of a pane of it: what {@link targetOf} reads back. */
export function idOf({ server, pid, window, pane }: Target): string {
	return `${server.name}.${pid}${window}${pane ?? ""}`;
}

/** `@3`, or `@3.%7`, which tmux finds no more once the pane has left the window. */
export function tmuxTarget({ window, pane }: Target): string {
	return pane ? `${window}.${pane}` : window;
}

/** Whether tmux, given `target`, finds the very window or pane of `target` on the server it was listed on. */
export function sameFormat(target: Target): string {
	const same = [`#{==:#{pid},${target.pid}}`, `#{==:#{window_id},${target.window}}`];
	if (target.pane) same.push(`#{==:#{pane_id},${target.pane}}`);
	return same.reduce((all, one) => `#{&&:${all},${one}}`);
}

/** `value` as one argument on tmux's command line, which reads a trailing `;` as the end of a command. */
export function tmuxArgument(value: string): string {
	const trailingSemicolon = /(\\*);$/u.exec(value);
	if (!trailingSemicolon) return value;
	const backslashes = trailingSemicolon[1]!.length;
	return `${value.slice(0, -backslashes - 1)}${"\\".repeat(backslashes + 1)};`;
}

/** `text` taken as it is where tmux expands formats, such as names and start directories. */
export function tmuxLiteral(text: string): string {
	return text.replaceAll("#", "##");
}

/** Several tmux commands as one command line, which tmux runs as one. */
export function commandLine(...commands: readonly (readonly string[])[]): string[] {
	return commands.flatMap((command, at) => (at === 0 ? command : [";", ...command]));
}

/** Commands as one string, as `if-shell` and control mode take them. */
export function commandText(...commands: readonly (readonly string[])[]): string {
	return commands.map(command => command.map(quote).join(" ")).join(" ; ");
}

/** Run one tmux command line on `server`, after `wrap` such as `systemd-run`, and return what it prints. */
export async function tmux(server: Server, args: readonly string[], wrap: readonly string[] = []): Promise<string> {
	const binary = $which("tmux");
	if (!binary) throw new Error(MISSING);
	// -u: names and pictures come through as UTF-8 whatever the locale of this process.
	const child = Bun.spawn([...wrap, binary, "-u", ...server.flags, ...args], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		timeout: TIMEOUT_MS,
		killSignal: "SIGKILL",
	});
	const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
	const exitCode = await child.exited;
	// A server that does not answer, as one that is stopped, holds on to the output of its client: no end of it comes.
	if (child.signalCode) throw new Error("tmux did not answer");
	const [stdout, stderr] = await output;
	if (exitCode !== 0) throw new Error(stderr.trim() || `tmux ${args[0]} failed`);
	return stdout;
}

let version: Promise<string> | undefined;

/** tmux's version, as `tmux -V` tells it: its words, and its number. */
export async function versionOf(binary: string): Promise<{ text: string; at: readonly [number, number] }> {
	version ??= new Response(Bun.spawn([binary, "-V"], { stdout: "pipe", stderr: "ignore" }).stdout).text();
	const text = (await version).trim();
	const [, major = "", minor = ""] = /(\d+)\.(\d+)/.exec(text) ?? [];
	return { text, at: [Number(major), Number(minor)] };
}

/** Whether version `at` is `from` or newer. */
export function isFrom(at: readonly [number, number], from: readonly [number, number]): boolean {
	return at[0] > from[0] || (at[0] === from[0] && at[1] >= from[1]);
}

/** Opening needs tmux {@link OPENS_FROM}: older ones would fail with messages of their own. */
export async function checkVersion(binary: string): Promise<void> {
	const { text, at } = await versionOf(binary);
	if (isFrom(at, OPENS_FROM)) return;
	throw new Error(
		`Opening a window needs tmux ${OPENS_FROM.join(".")} or newer; this PC has ${text || "an unknown tmux"}`,
	);
}
