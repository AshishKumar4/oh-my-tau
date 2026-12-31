/** tmux servers, as Home finds and reaches them, and the windows and panes its ids name on them. */
import * as fs from "node:fs";
import * as path from "node:path";
import { $which, isEexist, isEnoent } from "@oh-my-pi/pi-utils";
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

/**
 * The oldest tmux a control client of ours attaches to: one whose control mode cannot end the server. tmux 3.2 has
 * pausing output and subscriptions, but its server crashes when a pane's program ends with remain-on-exit on while a
 * control client still has that pane's output queued (control_write_pending reads the dead pane); 3.3 checks for it.
 */
export const CONTROL_FROM = [3, 3] as const;
/**
 * A format that prints `variables` as one record: each quoted as tmux quotes a word for a shell (`#{q:…}`), between
 * spaces, and `|` after the last, as tmux takes a `;` at the end of a word for the end of a command. Whatever a name,
 * a path or a title holds, a newline too, stays within its word, which {@link recordsOf} reads back.
 */
export function recordFormat(variables: readonly string[]): string {
	return `${variables.map(variable => `#{q:${variable}}`).join(" ")}|`;
}

/**
 * The records tmux printed of a {@link recordFormat}, each the words of its variables as they are. Undone are tmux's
 * quoting and the escapes with which tmux 3.4 to 3.5a print what a command says: of a control character, as octal or
 * in C's way, and of a `$` before a name. Neither is ever another's: the quoting puts a backslash before no digit and
 * no letter, and the escapes leave a backslash as it is.
 */
export function recordsOf(text: string): string[][] {
	const records: string[][] = [];
	let record: string[] = [];
	let word = "";
	for (let at = 0; at < text.length; at++) {
		const char = text[at]!;
		if (char === "\\") {
			word += text.slice(at, at + 2);
			at++;
		} else if (char === " " || char === "|") {
			record.push(unescaped(word));
			word = "";
			if (char === " ") continue;
			records.push(record);
			record = [];
			// The line tmux ends each with.
			if (text[at + 1] === "\n") at++;
		} else word += char;
	}
	return records;
}

/** Control characters as tmux 3.4 to 3.5a escape them in C's way. */
const C_STYLE: Readonly<Record<string, string>> = { a: "\x07", b: "\b", f: "\f", r: "\r", v: "\v" };

function unescaped(word: string): string {
	return word.replace(
		/\\(?:([0-7]{3})|([abfrv])|\\\$(?=[A-Za-z_{])|([^]))/g,
		(_, octal?: string, control?: string, quoted?: string) =>
			octal ? String.fromCharCode(Number.parseInt(octal, 8)) : control ? C_STYLE[control]! : (quoted ?? "$"),
	);
}

export interface Server {
	/** How ids name it: the label of `tmux -L`, or the path of its socket. */
	name: string;
	/**
	 * Its socket, by which alone Home reaches it, as `-S`: by a label tmux would look in /tmp once the folder of
	 * `TMUX_TMPDIR` is not there, at a server Home never named. A server started by that label has this socket too.
	 */
	socket: string;
}

/**
 * The folder tmux keeps the sockets of labels in, `tmux-<uid>` in TMUX_TMPDIR or /tmp: in the real path of that, as
 * tmux and `$TMUX` name it. The folder itself is taken as it stands, as tmux takes it: a link there is no folder.
 */
function socketDirectory(): string {
	const parent = Bun.env.TMUX_TMPDIR || "/tmp";
	const folder = `tmux-${process.getuid?.()}`;
	try {
		return path.join(fs.realpathSync(parent), folder);
	} catch (error) {
		if (isEnoent(error)) return path.join(parent, folder);
		throw error;
	}
}

/** The server of a label, as with `tmux -L`, or of a socket path. */
export function serverOf(name: string): Server {
	return { name, socket: name.includes("/") ? name : path.join(socketDirectory(), name) };
}

/** The folder of a label's socket is one tmux would not use: no folder, a link, another's, or open to others. */
export class FolderError extends Error {}

/**
 * Checks the folder of the socket of `server`, of a label, as tmux does each time it reaches a server by label: a
 * folder itself, not a link to one, the user's alone. A socket path of its own is as the user named it.
 */
export async function checkFolder(server: Server): Promise<void> {
	if (server.name.includes("/")) return;
	const folder = path.dirname(server.socket);
	const found = await fs.promises.lstat(folder);
	if (!found.isDirectory()) throw new FolderError(`${folder} is not a directory`);
	if (found.uid !== process.getuid?.() || (found.mode & 0o007) !== 0)
		throw new FolderError(`directory ${folder} has unsafe permissions`);
}

/** Makes the folder of the socket of `server`, of a label, as tmux makes it for a server it starts, and checks it. */
export async function socketFolder(server: Server): Promise<void> {
	if (!server.name.includes("/"))
		await fs.promises.mkdir(path.dirname(server.socket), { mode: 0o700 }).catch(error => {
			if (!isEexist(error)) throw error;
		});
	await checkFolder(server);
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
	await checkFolder(server);
	// -u: names and pictures come through as UTF-8 whatever the locale of this process.
	const child = Bun.spawn([...wrap, binary, "-u", "-S", server.socket, ...args], {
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

/** A control client needs tmux {@link CONTROL_FROM}: an older one could end the user's server, and is never started. */
export async function checkVersion(binary: string): Promise<void> {
	const { text, at } = await versionOf(binary);
	if (isFrom(at, CONTROL_FROM)) return;
	throw new Error(
		`Opening a window needs tmux ${CONTROL_FROM.join(".")} or newer; this computer has ${text || "an unknown tmux"}`,
	);
}
