/**
 * What the user does in a tmux window, on its way there: keys by tmux's names, text, pastes and mouse reports as the
 * program asked for them, each to one pane while it runs the program Home showed; and steps that run commands of the
 * user's keys and answer where tmux has the keys after them.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { getDaemonDir } from "@oh-my-pi/pi-utils";
import type { Terminal } from "@oh-my-pi/pi-utils/vterm";
import { commands, type Expecting, type Reply, type TmuxControl } from "./tmux-control";
import { commandText } from "./tmux-server";
import type { Typed } from "./workspace";

/** tmux's names of keys, where Home's differ. */
const KEY_NAMES: Readonly<Record<string, string>> = {
	escape: "Escape",
	enter: "Enter",
	tab: "Tab",
	space: "Space",
	backspace: "BSpace",
	delete: "DC",
	insert: "IC",
	home: "Home",
	end: "End",
	pageUp: "PPage",
	pageDown: "NPage",
	up: "Up",
	down: "Down",
	left: "Left",
	right: "Right",
};

/** tmux's names of keys that are no one character, as `send-keys` takes them. */
const TMUX_KEYS: ReadonlySet<string> = new Set([
	...Object.values(KEY_NAMES),
	"BTab",
	...Array.from({ length: 12 }, (_, at) => `F${at + 1}`),
]);

/**
 * Whether `name` names a key as `send-keys` takes it, such as `S-Enter`, `C-M-x` or `F5`: `C-`, `M-` and `S-` before a
 * name of tmux's or one printable character. Nothing else, so that no name is read as an option, a command or text.
 */
export function isTmuxKey(name: string): boolean {
	const base = name.replace(/^(?:[CMS]-)+(?=.)/, "");
	if (TMUX_KEYS.has(base)) return true;
	const [char, ...more] = base;
	return char !== undefined && more.length === 0 && /^[^\p{C}]$/u.test(char);
}

/**
 * A key without text as `send-keys` names it: by tmux's names with `C-`, `M-` and `S-`, which tmux encodes the way
 * the program asked. None for what tmux has no name for.
 */
export function keyName(id: string): string | undefined {
	let rest = id;
	const modifiers = new Set<string>();
	for (const modifier of ["ctrl", "alt", "shift", "super"]) {
		if (rest.startsWith(`${modifier}+`) && rest.length > modifier.length + 1) {
			modifiers.add(modifier);
			rest = rest.slice(modifier.length + 1);
		}
	}
	// tmux knows no Super.
	if (modifiers.has("super")) return undefined;
	if (rest === "tab" && modifiers.has("shift")) {
		modifiers.delete("shift");
		rest = "btab";
	}
	const name =
		rest === "btab"
			? "BTab"
			: (KEY_NAMES[rest] ??
				(/^f([1-9]|1[0-2])$/.test(rest) ? rest.toUpperCase() : [...rest].length === 1 ? rest : ""));
	if (!name) return undefined;
	const prefix = `${modifiers.has("ctrl") ? "C-" : ""}${modifiers.has("alt") ? "M-" : ""}${modifiers.has("shift") ? "S-" : ""}`;
	return prefix + name;
}

/**
 * A mouse event in the bytes the program asked for, at `x`, `y` of the pane, which a drag past its edges stays on;
 * none when it did not ask for it.
 */
export function mouseReport(
	event: MouseEvent,
	at: { x: number; y: number },
	terminal: Pick<Terminal, "modes" | "cols" | "rows">,
): Buffer | undefined {
	const { modes } = terminal;
	const x = Math.min(Math.max(at.x, 0), terminal.cols - 1);
	const y = Math.min(Math.max(at.y, 0), terminal.rows - 1);
	const tracking = modes.mouseTrackingMode;
	if (tracking === "none") return undefined;
	const motion = event.action === "move" || event.action === "drag";
	if (motion && (tracking === "x10" || tracking === "vt200")) return undefined;
	if (event.action === "move" && tracking !== "any") return undefined;
	if (event.action === "release" && tracking === "x10") return undefined;
	const wheel = { "wheel-up": 64, "wheel-down": 65, "wheel-left": 66, "wheel-right": 67 } as const;
	const buttons = { left: 0, middle: 1, right: 2, none: 3 } as const;
	let code: number =
		event.button in wheel ? wheel[event.button as keyof typeof wheel] : buttons[event.button as keyof typeof buttons];
	if (event.button.startsWith("wheel") && event.action === "release") return undefined;
	if (motion) code += 32;
	if (event.mods.includes("shift")) code += 4;
	if (event.mods.includes("alt")) code += 8;
	if (event.mods.includes("ctrl")) code += 16;
	const release = event.action === "release";
	if (modes.mouseEncoding === "sgr") return Buffer.from(`\x1b[<${code};${x + 1};${y + 1}${release ? "m" : "M"}`);
	// The older encodings know no button of a release.
	if (release) code = (code & ~3) | 3;
	if (modes.mouseEncoding === "urxvt") return Buffer.from(`\x1b[${code + 32};${x + 1};${y + 1}M`);
	// One byte a value, or one character in UTF-8; past what that holds, the last place it can name.
	const utf8 = modes.mouseEncoding === "utf8";
	const value = (n: number) => String.fromCodePoint(Math.min(utf8 ? 2047 : 255, 32 + n));
	return Buffer.from(`\x1b[M${value(code)}${value(x + 1)}${value(y + 1)}`, utf8 ? "utf8" : "latin1");
}

/** What one command line passes on, in order: keys by name, together; bytes, together; each paste on its own. */
type Piece = { readonly kind: "keys"; names: string[] } | { readonly kind: "bytes" | "paste"; data: Buffer };

/**
 * `inputs` as pieces of one line, mouse reports written as the program on `terminal` asked for them; none without its
 * screen, whose program's wishes are not known.
 */
export function piecesOf(inputs: readonly Typed[], terminal: Terminal | undefined): Piece[] {
	const pieces: Piece[] = [];
	for (const input of inputs) {
		const last = pieces.at(-1);
		if (input.kind === "key") {
			if (last?.kind === "keys") last.names.push(input.name);
			else pieces.push({ kind: "keys", names: [input.name] });
			continue;
		}
		const data =
			input.kind !== "mouse"
				? Buffer.from(input.text)
				: terminal
					? mouseReport(input.event, input, terminal)
					: undefined;
		// A click of a program that did not ask for the mouse.
		if (!data) continue;
		if (input.kind !== "paste" && last?.kind === "bytes") last.data = Buffer.concat([last.data, data]);
		else pieces.push({ kind: input.kind === "paste" ? "paste" : "bytes", data });
	}
	return pieces;
}

/** All of `conditions`, as one format. */
export function all(...conditions: string[]): string {
	return conditions.reduce((both, one) => `#{&&:${both},${one}}`);
}

/** What only goes to a pane while it runs the program `pid` Home saw there, is not dead, and is not synchronized. */
export function typingGuard(pid: number): string {
	return all(`#{==:#{pane_pid},${pid}}`, "#{==:#{pane_dead},0}", "#{==:#{pane_synchronized},0}");
}

/** What tmux says in place of running the commands of a guarded line, whose condition it found false. */
const REFUSED = "omoi-refused";

/**
 * One command line: `before`, then, if tmux finds `condition` true of `target`, the commands `then`, as one step that
 * no other client comes between; else tmux says {@link REFUSED}. An error ends the line.
 */
export function guardedLine(
	target: string,
	condition: string,
	then: readonly (readonly string[])[],
	before: readonly (readonly string[])[] = [],
) {
	const refused = (replies: readonly Reply[]) => replies[before.length + 1]?.lines[0] === REFUSED;
	const count = (replies: readonly Reply[]) => before.length + 1 + (refused(replies) ? 1 : then.length);
	return {
		line: commandText(...before, [
			"if-shell",
			"-F",
			"-t",
			target,
			condition,
			commandText(...then),
			commandText(["display-message", "-p", REFUSED]),
		]),
		expecting: (replies: readonly Reply[]) =>
			replies.at(-1)?.ok !== false && (replies.length <= before.length + 1 || replies.length < count(replies)),
		refused,
		/** Whether every command ran, `then` too. */
		ran: (replies: readonly Reply[]) =>
			replies.length === before.length + 1 + then.length && replies.every(reply => reply.ok) && !refused(replies),
	};
}

/**
 * Where Home keeps what is typed until tmux has read it: given to a command, it would stand in tmux's message log,
 * which `show-messages` shows. A folder of the user's own, in the runtime directory of the login if there is one.
 */
export function inputFolder(): string {
	const runtime = Bun.env.XDG_RUNTIME_DIR;
	return runtime ? path.join(runtime, "omp", "home") : path.join(path.dirname(getDaemonDir()), "home");
}

/** Names the tmux buffer that passes on input `name`, which begins with the pid of the process that loads it. */
const BUFFER = "omoi-";

/**
 * The pid of the process that loaded the tmux buffer `name` to pass on input, as Home names them whole,
 * `omoi-<pid>-<8 hex>-<n>`; none for a buffer of anyone else's, one the user named alike too.
 */
export function bufferOwner(name: string): number | undefined {
	const pid = /^omoi-(\d+)-[0-9a-f]{8}-\d+$/.exec(name)?.[1];
	return pid === undefined ? undefined : Number(pid);
}

/** The path of a file `name` in {@link inputFolder}, which is there afterwards. */
function inputFile(name: string): string {
	const runtime = Bun.env.XDG_RUNTIME_DIR;
	// The runtime directory comes and goes with the login: Home makes its own folder in it, never the directory.
	if (runtime) fs.statSync(runtime);
	const folder = inputFolder();
	fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
	return path.join(folder, name);
}

/** How a batch went: it reached the pane, the guard refused it, or tmux ended the client first, saying why itself. */
export type Delivery = "delivered" | "refused" | "ended";

/**
 * Passes on one batch to `pane`, which `target` names with its session and window, as one command line, and says how
 * it went. Bytes and pastes go through files, named by `nameOf`, which tmux reads into buffers of the same names first.
 * Then, as one step no other client comes between, while the pane still runs the program Home saw, is not dead, and
 * sends no keys to other panes: once each buffer is there, out of copy mode, as typing `q` would take it, the keys by
 * name, for tmux to encode as the program asked, and each buffer, written to this pane alone and deleted. Refused, the
 * buffers go too. The files go in any case; one Home cannot write, or tmux cannot read, throws, and nothing of the
 * batch reaches the pane.
 */
export async function deliver(
	control: TmuxControl,
	pid: number,
	target: string,
	pieces: readonly Piece[],
	nameOf: () => string,
): Promise<Delivery> {
	const loads: string[][] = [];
	const sends: string[][] = [];
	const buffers: string[] = [];
	const files: string[] = [];
	try {
		for (const piece of pieces) {
			if (piece.kind === "keys") {
				sends.push(["send-keys", "-t", target, ...piece.names]);
				continue;
			}
			const name = nameOf();
			const file = inputFile(name);
			// Only its owner reads it, and no file that was there is used, nor removed. A full disk can leave a part of it.
			const opened = fs.openSync(file, "wx", 0o600);
			files.push(file);
			try {
				fs.writeFileSync(opened, piece.data);
			} finally {
				fs.closeSync(opened);
			}
			const buffer = `${BUFFER}${name}`;
			buffers.push(buffer);
			loads.push(["load-buffer", "-b", buffer, file]);
			// A paste in marks, if the program asked for them, and its line ends as carriage returns; else as it is.
			sends.push(["paste-buffer", piece.kind === "paste" ? "-p" : "-r", "-d", "-b", buffer, "-t", target]);
		}
		// load-buffer says it ran before it reads; a buffer tmux could not fill is not there, which renaming it to its
		// own name finds out, stopping the rest.
		const there = buffers.map(buffer => ["set-buffer", "-b", buffer, "-n", buffer]);
		const then = [...there, ["copy-mode", "-q", "-t", target], ...sends];
		const line = guardedLine(target, typingGuard(pid), then, loads);
		const replies = await control.send(line.line, line.expecting).catch(() => undefined);
		if (!replies) return "ended";
		if (line.ran(replies)) return "delivered";
		// Each on its own: one that is not there would end a line of them.
		for (const buffer of buffers)
			void control.send(commandText(["delete-buffer", "-b", buffer]), commands(1)).catch(() => undefined);
		const missing = replies.findIndex(reply => !reply.ok) - loads.length - 1;
		if (!line.refused(replies) && missing >= 0 && missing < buffers.length)
			throw new Error(`tmux could not read ${files[missing]}`);
		return "refused";
	} finally {
		for (const file of files) fs.rmSync(file, { force: true });
	}
}

/** Where tmux has the keys after a step, as tmux names them: the window, its active pane, and whether it zooms it. */
export interface TmuxAnswer {
	readonly window: string;
	readonly pane: string;
	readonly pid: number;
	readonly zoomed: boolean;
}

/**
 * What a step did: where tmux has the keys after it, none when the pane was not the one any more, nor its window
 * there; and what tmux said against what it ran, if it did.
 */
export interface Ran {
	/** Whether the guard found the pane not the one any more, and nothing ran. */
	readonly refused: boolean;
	readonly answer: TmuxAnswer | undefined;
	readonly refusal?: string;
}

/** The format of an answer, after the step's words and what it noted. */
const ANSWER = "#{window_id} #{pane_id} #{pane_pid} #{window_zoomed_flag}";

/** A step of a client, and its words to tell its lines apart: the client's own name, and how many steps it took. */
export interface Stepping {
	readonly name: string;
	readonly step: number;
}

/** The words that begin the replies of a step Home tells apart, of which the end is one that nothing makes fail. */
interface Words {
	readonly answer: string;
	readonly refused: string;
	readonly end: string;
	/** The session's current window before what the user wrote ran, and the replies of that around it. */
	readonly noted: string;
	readonly start: string;
	readonly stop: string;
	/** The window a command of the user's made, as it names it. */
	readonly made: string;
}

function wordsOf({ name, step }: Stepping): Words {
	const word = (what: string) => `omoi-${what}-${name}-${step}`;
	return {
		answer: word("answer"),
		refused: word("refused"),
		end: word("done"),
		noted: word("noted"),
		start: word("start"),
		stop: word("stop"),
		made: word("made"),
	};
}

/** The format that names the window a command of the user's made in step `stepping`, for `-P -F`. */
export function madeFormat(stepping: Stepping): string {
	return `${wordsOf(stepping).made} ${ANSWER}`;
}

/** Replies up to the one that ends the step. */
function upToEnd(end: string): Expecting {
	return replies => replies.at(-1)?.lines[0] !== end;
}

/**
 * What a step did, from its replies: the answer, if what it ran ran on the pane Home named, and the first error tmux
 * gave before it, as it put it.
 */
function ranOf(replies: readonly Reply[], answerWords: string, refusedWords: string): Ran {
	if (replies.some(reply => reply.lines[0] === refusedWords)) return { answer: undefined, refused: true };
	const at = replies.findIndex(reply => reply.lines[0]?.startsWith(`${answerWords} `));
	const [, noted = "", window = "", pane = "", pid = "", zoomed = ""] = (replies[at]?.lines[0] ?? "").split(" ");
	if (!noted) return { answer: undefined, refused: true };
	const answer = window && pane ? { window, pane, pid: Number(pid), zoomed: zoomed === "1" } : undefined;
	const failed = replies.slice(0, at < 0 ? replies.length : at).find(reply => !reply.ok);
	return failed
		? { answer, refused: false, refusal: failed.lines.join(" ").trim() || "tmux refused it" }
		: { answer, refused: false };
}

/**
 * Runs `commandsOf`, Home's own with their targets put in, on the pane `target` names, with its session and window, as
 * one step behind the same guard as typing, then `after`; answers where `window` has the keys after them, none when it
 * ended with them.
 */
export async function runOwn(
	control: TmuxControl,
	stepping: Stepping,
	pid: number,
	target: string,
	window: string,
	commandsOf: readonly (readonly string[])[],
	after: readonly string[] = [],
): Promise<Ran> {
	const words = wordsOf(stepping);
	const lines = [
		commandText([
			"if-shell",
			"-F",
			"-t",
			target,
			typingGuard(pid),
			commandText(...commandsOf),
			commandText(["display-message", "-p", words.refused]),
		]),
		...after,
		// Of a window that ended with them, nothing: the end says it all the same.
		commandText(["display-message", "-p", "-t", window, `${words.answer} 1 ${ANSWER}`]),
		commandText(["display-message", "-p", words.end]),
	];
	return ranOf(await control.send(lines.join("\n"), upToEnd(words.end)), words.answer, words.refused);
}

/**
 * Runs `groups`, the commands of a key of the user's tmux a line a group, for the user at `pane` of `session`'s window
 * `window`, as tmux runs them for a client with that pane before it: sourced from a file of Home's own with that pane
 * as theirs (`source-file -t`), while it runs the program Home saw. Nothing of the session is borrowed for it, nor put
 * back after. `before` and `after` go on either side, each a line of its own, so that an error in what the user wrote
 * ends no more than its own group; what tmux could not read of it, `errors` hears of, by the file's name. Answers where
 * tmux has the keys after it, for a client that had that pane before it: in the window that a command which names it
 * made, `made`; in the session's current window, if what ran changed it; else in `window`, if it is still there: in
 * the pane it made the active one, else in that pane. tmux may take its time, as for a script; `signal` gives up on
 * it, ending `control`.
 */
export async function runWritten(
	control: TmuxControl,
	stepping: Stepping,
	pane: { readonly id: string; readonly pid: number },
	session: string,
	window: string,
	groups: readonly string[],
	before: readonly string[],
	after: readonly string[],
	errors: Map<string, string>,
	signal?: AbortSignal,
): Promise<Ran & { readonly made?: boolean }> {
	const words = wordsOf(stepping);
	const target = `${session}:${window}.${pane.id}`;
	const file = inputFile(`${stepping.name}-${stepping.step}.conf`);
	const opened = fs.openSync(file, "wx", 0o600);
	try {
		try {
			fs.writeFileSync(opened, `${groups.join("\n")}\n`);
		} finally {
			fs.closeSync(opened);
		}
		const lines = [
			commandText(["display-message", "-p", "-t", session, `${words.noted} #{window_id}`]),
			commandText(["display-message", "-p", "-t", `${session}:${window}`, `${words.noted}-pane #{pane_id}`]),
			...before,
			commandText(["display-message", "-p", words.start]),
			commandText([
				"if-shell",
				"-F",
				"-t",
				target,
				typingGuard(pane.pid),
				commandText(["source-file", "-t", target, file]),
				commandText(["display-message", "-p", words.refused]),
			]),
			commandText(["display-message", "-p", words.stop]),
			...after,
			commandText(["display-message", "-p", "-t", session, `${words.answer} session ${ANSWER}`]),
			commandText(["display-message", "-p", "-t", `${session}:${window}`, `${words.answer} window ${ANSWER}`]),
			commandText(["display-message", "-p", words.end]),
		];
		const give = () => control.abandon("Given up, as its window was left");
		signal?.throwIfAborted();
		signal?.addEventListener("abort", give, { once: true });
		try {
			const replies = await control.send(lines.join("\n"), upToEnd(words.end), { patient: true });
			const ran = writtenRan(replies, words, window, pane);
			const unread = errors.get(file);
			errors.delete(file);
			return unread === undefined ? ran : { answer: undefined, refused: false, refusal: unread };
		} finally {
			signal?.removeEventListener("abort", give);
		}
	} finally {
		fs.rmSync(file, { force: true });
	}
}

/** What the user's commands did, from the replies of {@link runWritten}. */
function writtenRan(
	replies: readonly Reply[],
	words: Words,
	window: string,
	pane: { readonly id: string; readonly pid: number },
): Ran & { readonly made?: boolean } {
	const first = (word: string) => replies.find(reply => reply.lines[0]?.startsWith(`${word} `));
	if (replies.some(reply => reply.lines[0] === words.refused)) return { answer: undefined, refused: true };
	const answerOf = (line: string | undefined): TmuxAnswer | undefined => {
		const [window = "", pane = "", pid = "", zoomed = ""] = (line ?? "").split(" ");
		return window && pane ? { window, pane, pid: Number(pid), zoomed: zoomed === "1" } : undefined;
	};
	const rest = (word: string) => first(word)?.lines[0]?.slice(word.length + 1);
	const noted = rest(words.noted);
	const activeBefore = rest(`${words.noted}-pane`);
	const inSession = answerOf(rest(`${words.answer} session`));
	const inWindow = answerOf(rest(`${words.answer} window`));
	const made = answerOf(
		replies
			.flatMap(reply => reply.lines)
			.find(line => line.startsWith(`${words.made} `))
			?.slice(words.made.length + 1),
	);
	// What the user's commands said against them, between the guard and its end.
	const start = replies.findIndex(reply => reply.lines[0] === words.start);
	const stop = replies.findIndex(reply => reply.lines[0] === words.stop);
	const failed = replies.slice(start + 1, stop < 0 ? replies.length : stop).find(reply => !reply.ok);
	// In the window: the pane what ran made the active one, or the pane it ran for, as if that had been the active one.
	const stayed =
		inWindow?.window !== window
			? undefined
			: inWindow.pane !== activeBefore
				? inWindow
				: { ...inWindow, pane: pane.id, pid: pane.pid };
	const answer = made ?? (inSession && inSession.window !== noted ? inSession : stayed);
	const refusal = failed && (failed.lines.join(" ").trim() || "tmux refused it");
	return { answer, refused: false, ...(refusal ? { refusal } : {}), ...(made ? { made: true } : {}) };
}
