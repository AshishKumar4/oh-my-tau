/**
 * A pane of tmux, open in Home. A client of tmux in control mode, attached to the pane's session (`tmux-control.ts`),
 * brings what the pane writes onto a terminal of Home's own; what the user types goes to that pane alone, by its id,
 * and tmux encodes it the way the program there asked. Home changes nothing on the server but the size of a window
 * of one pane, which it marks with its pid and puts back.
 */
import { type Accessor, type KeyEvent, type Signal, signal } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import * as fs from "node:fs";
import * as path from "node:path";
import { $which, getDaemonDir, logger, toError } from "@oh-my-pi/pi-utils";
import { cellSgr, Terminal, tmuxWidth, VS16 } from "@oh-my-pi/pi-utils/vterm";
import { commands, type Reply, TmuxControl } from "./tmux-control";
import { commandWords } from "./tmux-keys";
import {
	ChangedError,
	checkVersion,
	commandLine,
	commandText,
	FIELD,
	idOf,
	MISSING,
	quote,
	type Target,
	tmux,
	tmuxTarget,
} from "./tmux-server";
import type { OpenPane, PassCopy } from "./workspace";

/** Marks a window whose size a Home set, with the pid of that Home. */
/**
 * The size mark of a window, `<pid> <size before> <its size>`, as every Home writes it, an older one too; and which
 * sizer of that process wrote it, `<pid>.<n>`: the phone's, for one, sizes from Home's process.
 */
export const SIZED_BY = "@omoi-home";
export const SIZER = "@omoi-sizer";
/** How the sizer found the panes laid out, and how its size laid them out: `<layout before> <its layout>`. */
export const SIZED_LAYOUT = "@omoi-layout";
/** At most how often Home draws the pane anew, as its renderer draws frames: what the pane writes faster comes together. */
const FRAME_MS = 16;
/** How many seconds Home may fall behind the pane before tmux pauses it and Home takes a new picture. */
const PAUSE_AFTER = 1;
/** What tmux says in place of running the commands of a guarded line, whose condition it found false. */
const REFUSED = "omoi-refused";
/**
 * Subscriptions of the client: of each pane, whether it still runs its program, what tmux passes on of what it writes
 * for the terminal outside, and its title, last as it may hold spaces; of the window, its mark.
 */
const SUBSCRIPTION = "omoi-pane";
const SUBSCRIBED =
	"#{pane_dead} #{pane_pid} #{set-clipboard} #{allow-passthrough} #{scroll-on-clear} #{pane_active} #{pane_title}";
const MARK_SUBSCRIPTION = "omoi-mark";
const RESET = "\x1b[0m";
/** Shift out to the line drawing of G1, and in again. */
const SO = "\x0e";
const SI = "\x0f";

/** What Home learns of a pane before it connects, in this order: of the pane, and what tmux passes on of its program. */
const FACTS = [
	"pid",
	"session_id",
	"window_id",
	"pane_id",
	"pane_pid",
	"window_visible_layout",
	"pane_synchronized",
	"set-clipboard",
	"allow-passthrough",
	"input-buffer-size",
] as const;

/** What a picture of the pane holds besides its rows, in this order. */
const PICTURE = [
	"pid",
	"pane_pid",
	"pane_width",
	"pane_height",
	"history_size",
	"history_limit",
	"cursor_x",
	"cursor_y",
	"cursor_flag",
	"cursor_shape",
	"cursor_blinking",
	"alternate_on",
	"alternate_saved_x",
	"alternate_saved_y",
	"scroll_region_upper",
	"scroll_region_lower",
	"pane_tabs",
	"insert_flag",
	"keypad_cursor_flag",
	"keypad_flag",
	"wrap_flag",
	"origin_flag",
	"mouse_standard_flag",
	"mouse_button_flag",
	"mouse_all_flag",
	"mouse_sgr_flag",
	"mouse_utf8_flag",
	"pane_dead",
	"scroll-on-clear",
	"pane_title",
	"pane_active",
] as const;

export type Picture = Record<(typeof PICTURE)[number], string>;

function fieldsOf<const K extends readonly string[]>(keys: K, line: string): Record<K[number], string> {
	const values = line.split(FIELD);
	return Object.fromEntries(keys.map((key, at) => [key, values[at] ?? ""])) as Record<K[number], string>;
}

/** The format that prints `keys` as one line. */
function formatOf(keys: readonly string[]): string {
	return keys.map(key => `#{${key}}`).join(FIELD);
}

function moveTo(row: number, column: number): string {
	return `\x1b[${row + 1};${column + 1}H`;
}

/** DECSCUSR of tmux's names for the cursor: the even numbers stay still, the odd ones blink. */
function cursorStyleOf(shape: string, blinking: boolean): number {
	const still = { block: 2, underline: 4, bar: 6 }[shape];
	return still ? still - Number(blinking) : 0;
}

/** The characters of a capture's text, without the styles, links and shifts of `capture-pane -e`. */
function plainOf(text: string): string {
	return text.replace(/\x1b\[[0-9;:]*m|\x1b\]8;[^\x07\x1b]*(?:\x1b\\|\x07)|[\x0e\x0f]/g, "");
}

/** How many columns tmux gives text of a capture: its styles, links and shifts take none. */
export function columnsOf(text: string): number {
	const plain = plainOf(text);
	let columns = 0;
	let last = 0;
	for (const char of plain) {
		const code = char.codePointAt(0)!;
		const width = code < 0x80 ? 1 : tmuxWidth(code);
		// tmux widens a character of one column that VS16 follows.
		if (code === VS16 && last === 1) {
			columns++;
			last = 2;
		} else if (width > 0) {
			columns += width;
			last = width;
		}
	}
	return columns;
}

/**
 * Writes rows of `capture-pane -e` onto `terminal`, one under another from where its cursor is. capture-pane writes
 * line drawing between SO and SI; overline as `5:3`, which reads as blink; and a tab tmux keeps over blank cells as
 * `\t`: those cells show as blanks in the colors before it, up to the tab stop it had, which `tabs` holds unless they
 * changed since; each row fills the width, and one that would take more stays on its line. The rendition and line
 * drawing go on from one row to the next, as capture-pane carries them; `carried` is what they were after rows of the
 * same capture before these, and comes back as they are after these. A row scrolled in comes blank.
 */
export function writeCapture(
	terminal: Terminal,
	rows: readonly string[],
	tabs: readonly number[],
	carried = "",
): string {
	terminal.write(`\x1b)0\x1b[?7l${carried}`);
	let shifted = carried.endsWith(SO);
	for (const [at, captured] of rows.entries()) {
		if (at > 0) terminal.write(`${RESET}\r\n${terminal.rendition}`);
		const row = captured.replace(
			/\x1b\[([0-9;:]*)m/g,
			(_, params: string) =>
				`\x1b[${params
					.split(";")
					.map(param => (param === "5:3" ? "53" : param))
					.join(";")}m`,
		);
		const parts = row.split("\t");
		for (const [index, part] of parts.entries()) {
			if (index > 0) {
				const x = terminal.buffer.active.cursorX;
				// Room for the rest of the row: its text, and a column at least for each tab after this one.
				const rest = columnsOf(parts.slice(index).join("")) + parts.length - 1 - index;
				const stop = tabs.find(column => column > x) ?? terminal.cols - 1;
				terminal.write(" ".repeat(Math.max(1, Math.min(stop, terminal.cols - rest) - x)));
			}
			terminal.write(part);
		}
		const shift = Math.max(row.lastIndexOf(SO), row.lastIndexOf(SI));
		if (shift >= 0) shifted = row[shift] === SO;
	}
	const after = `${terminal.rendition}${shifted ? SO : ""}`;
	terminal.write(`${RESET}${SI}\x1b)B\x1b[?7h`);
	return after;
}

/** Tab stops as tmux lists them: their columns, from 0. */
export function tabsOf(listed: string): number[] {
	return listed.split(",").filter(Boolean).map(Number);
}

/** How many characters of `text` are not blanks. */
function inked(text: string): number {
	let count = 0;
	for (const char of text) if (char !== " ") count++;
	return count;
}

/**
 * Which rows of a capture go on from the row before: `joined` is the same capture with `-J`, a line of each line the
 * program wrote, wrapped over rows or not. Each takes the rows that hold its characters. Blank rows after a wrap are
 * taken as rows of their own, which copy as nothing either way. None when the two do not agree.
 */
export function wrapsOf(rows: readonly string[], joined: readonly string[]): boolean[] | undefined {
	const continues = rows.map(() => false);
	let row = 0;
	for (const line of joined) {
		if (row >= rows.length) return undefined;
		const want = inked(line);
		let got = inked(plainOf(rows[row++]!));
		while (got < want && row < rows.length) {
			continues[row] = true;
			got += inked(plainOf(rows[row++]!));
		}
		if (got !== want) return undefined;
	}
	return rows.slice(row).every(left => inked(plainOf(left)) === 0) ? continues : undefined;
}

/**
 * A terminal holding what tmux shows of a pane: its history and screens as `capture-pane -e` wrote them (`main`, and
 * `saved`, the normal screen while the alternate one is on), which rows of `main` go on from the row before, as
 * {@link wrapsOf} tells from `joined`, its cursor, margins, tabs and modes.
 */
export function screenOf(
	picture: Picture,
	main: readonly string[],
	saved: readonly string[],
	joined: readonly string[],
): Terminal {
	const number = (key: keyof Picture) => Number(picture[key]) || 0;
	const on = (key: keyof Picture) => picture[key] === "1";
	const terminal = new Terminal({
		cols: number("pane_width"),
		rows: number("pane_height"),
		scrollback: number("history_limit"),
		emulate: "tmux",
		scrollOnClear: picture["scroll-on-clear"] !== "0",
	});
	const tabs = tabsOf(picture.pane_tabs);
	terminal.write(`\x1b[3g${tabs.map(column => `\x1b[${column + 1}G\x1bH`).join("")}\x1b[H`);
	const history = number("history_size");
	const alternate = on("alternate_on");
	if (alternate) {
		// One capture of the history and the alternate screen; another of the normal screen, between them.
		const carried = writeCapture(terminal, main.slice(0, history), tabs);
		if (history > 0) terminal.write(`${RESET}\r\n`);
		writeCapture(terminal, saved, tabs);
		terminal.write(`${moveTo(number("alternate_saved_y"), number("alternate_saved_x"))}\x1b[?1049h\x1b[H`);
		writeCapture(terminal, main.slice(history), tabs, carried);
	} else writeCapture(terminal, main, tabs);
	const wraps = wrapsOf(main, joined);
	if (!wraps) logger.warn("A capture of a tmux pane and its joined lines do not agree: copies of it break each row");
	for (const [row, continues] of (wraps ?? []).entries()) {
		const buffer = alternate && row >= history ? terminal.buffer.alternate : terminal.buffer.normal;
		const line = buffer.getLine(alternate && row >= history ? row - history : row);
		if (line) line.isWrapped = continues;
	}
	const upper = number("scroll_region_upper");
	let modes = `\x1b[${upper + 1};${number("scroll_region_lower") + 1}r`;
	if (on("origin_flag")) modes += "\x1b[?6h";
	const x = number("cursor_x");
	const width = number("pane_width");
	modes += moveTo(number("cursor_y") - (on("origin_flag") ? upper : 0), Math.min(x, width - 1));
	if (on("insert_flag")) modes += "\x1b[4h";
	if (on("keypad_cursor_flag")) modes += "\x1b[?1h";
	if (on("keypad_flag")) modes += "\x1b=";
	if (!on("wrap_flag")) modes += "\x1b[?7l";
	if (!on("cursor_flag")) modes += "\x1b[?25l";
	modes += `\x1b[${cursorStyleOf(picture.cursor_shape, on("cursor_blinking"))} q`;
	if (on("mouse_all_flag")) modes += "\x1b[?1003h";
	else if (on("mouse_button_flag")) modes += "\x1b[?1002h";
	else if (on("mouse_standard_flag")) modes += "\x1b[?1000h";
	if (on("mouse_sgr_flag")) modes += "\x1b[?1006h";
	else if (on("mouse_utf8_flag")) modes += "\x1b[?1005h";
	terminal.write(modes);
	// tmux's cursor stands past the last column when the next character wraps: the last one is written again to say so.
	if (x >= width) rewriteLast(terminal);
	return terminal;
}

/** Writes the cell at the end of the cursor's row again, in its rendition, leaving the cursor waiting to wrap. */
function rewriteLast(terminal: Terminal): void {
	const buffer = terminal.buffer.active;
	const line = buffer.getLine(buffer.baseY + buffer.cursorY);
	if (!line) return;
	const end = line.cells[terminal.cols - 1]?.width === 0 ? terminal.cols - 2 : terminal.cols - 1;
	const cell = line.getCell(end);
	if (!cell) return;
	terminal.write(`\x1b[${end + 1}G${RESET}${cellSgr(cell)}${cell.getChars() || " "}${RESET}`);
}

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

interface Ids {
	session: string;
	window: string;
	pane: string;
	/** The pid of the program the pane ran when Home opened it. */
	pid: string;
	/** The pane as commands name it: session, window and pane together. */
	target: string;
}

/** What the user did for the pane, in the order it came; a mouse event is written as the program asks, once it shows. */
type Input =
	| { readonly kind: "key"; readonly name: string }
	| { readonly kind: "text" | "paste"; readonly text: string }
	| { readonly kind: "mouse"; readonly event: MouseEvent; readonly x: number; readonly y: number }
	| Command;

/** What an input takes while it waits, in bytes. */
function bytesOf(input: Input): number {
	switch (input.kind) {
		case "text":
		case "paste":
			return Buffer.byteLength(input.text);
		case "key":
			return input.name.length;
		case "command":
			return input.words.reduce((bytes, word) => bytes + Buffer.byteLength(word) + 1, 0);
		case "mouse":
			return 16;
	}
}

/** A command bound to a key, as its words, and the one who waits to hear whether it ran. */
interface Command {
	readonly kind: "command";
	readonly words: readonly string[];
	readonly ran: PromiseWithResolvers<Keys | undefined>;
}

/** What only goes to the pane while it runs the program it ran when opened, is not dead, and is not synchronized. */
function typingGuard(pane: Ids): string {
	return all(`#{==:#{pane_pid},${pane.pid}}`, "#{==:#{pane_dead},0}", "#{==:#{pane_synchronized},0}");
}

/** Where tmux has the keys of a session: its active window, and the active pane there with its process. */
export interface Keys {
	window: string;
	pane: string;
	pid: number;
}

/**
 * Runs `command` on `pane`, as one step behind the same guard as typing: where the pane's session has the keys once
 * tmux ran it, undefined when the pane is not the one opened any more. tmux takes no target for a command from where
 * it runs, not even from `if-shell -t`: the pane's own goes into it, or, for a new window, its session.
 */
async function runOn(control: TmuxControl, pane: Ids, { words }: Command): Promise<Keys | undefined> {
	const [name = "", ...args] = words;
	const session = `${pane.session}:`;
	const target = name === "new-window" || name === "neww" ? session : pane.target;
	const line = guardedLine(pane.target, typingGuard(pane), [
		[name, "-t", target, ...args],
		["display-message", "-p", "-t", session, "#{window_id} #{pane_id} #{pane_pid}"],
	]);
	const replies = await control.send(line.line, line.expecting);
	if (line.ran(replies)) {
		const [window = "", active = "", pid = ""] = (replies.at(-1)?.lines[0] ?? "").split(" ");
		return { window, pane: active, pid: Number(pid) };
	}
	if (line.refused(replies)) return undefined;
	throw new Error(`This needs tmux itself: ${replies.at(-1)?.lines.join(" ") || name}`);
}

/** What one command line passes on, in order: keys by name, together; bytes, together; each paste on its own. */
type Piece = { readonly kind: "keys"; names: string[] } | { readonly kind: "bytes" | "paste"; data: Buffer };

function piecesOf(inputs: readonly Exclude<Input, Command>[], terminal: Terminal): Piece[] {
	const pieces: Piece[] = [];
	for (const input of inputs) {
		const last = pieces.at(-1);
		if (input.kind === "key") {
			if (last?.kind === "keys") last.names.push(input.name);
			else pieces.push({ kind: "keys", names: [input.name] });
			continue;
		}
		const data = input.kind === "mouse" ? mouseReport(input.event, input, terminal) : Buffer.from(input.text);
		// A click of a program that did not ask for the mouse.
		if (!data) continue;
		if (input.kind !== "paste" && last?.kind === "bytes") last.data = Buffer.concat([last.data, data]);
		else pieces.push({ kind: input.kind === "paste" ? "paste" : "bytes", data });
	}
	return pieces;
}

/** All of `conditions`, as one format. */
function all(...conditions: string[]): string {
	return conditions.reduce((both, one) => `#{&&:${both},${one}}`);
}

/**
 * One command line: `before`, then, if tmux finds `condition` true of `target`, the commands `then`, as one step that
 * no other client comes between; else tmux says {@link REFUSED}. An error ends the line.
 */
function guardedLine(target: string, condition: string, then: readonly string[][], before: readonly string[][] = []) {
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
/** The whole name of such a buffer: `omoi-<pid>-<8 hex digits of the pane>-<count>`, and no other's. */
const BUFFER_NAME = /^omoi-(\d+)-[0-9a-f]{8}-\d+$/;

/** The pid of the process that loaded the tmux buffer `name` to pass on input; none for a buffer of anyone else's. */
export function bufferOwner(name: string): number | undefined {
	const pid = BUFFER_NAME.exec(name)?.[1];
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
type Delivery = "delivered" | "refused" | "ended";

/**
 * Passes on one batch, as one command line, and says how it went. Bytes and pastes go through files,
 * named by `nameOf`, which tmux reads into buffers of the same names first. Then, as one step no other client comes
 * between, while the pane still runs the program Home opened, is not dead, and sends no keys to other panes: once each
 * buffer is there, out of copy mode, as typing `q` would take it, the keys by name, for tmux to encode as the program
 * asked, and each buffer, written to this pane alone and deleted. Refused, the buffers go too. The files go in any
 * case; one Home cannot write, or tmux cannot read, throws, and nothing of the batch reaches the pane.
 */
async function deliver(
	control: TmuxControl,
	pane: Ids,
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
				sends.push(["send-keys", "-t", pane.target, ...piece.names]);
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
			sends.push(["paste-buffer", piece.kind === "paste" ? "-p" : "-r", "-d", "-b", buffer, "-t", pane.target]);
		}
		// load-buffer says it ran before it reads; a buffer tmux could not fill is not there, which renaming it to its
		// own name finds out, stopping the rest.
		const there = buffers.map(buffer => ["set-buffer", "-b", buffer, "-n", buffer]);
		const then = [...there, ["copy-mode", "-q", "-t", pane.target], ...sends];
		const line = guardedLine(pane.target, typingGuard(pane), then, loads);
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

/**
 * The commands that give a window the sizer `sizer` sized, by its mark `mark` and its layouts `layouts`, its own size
 * back: when the mark, the sizer, the manual size and the dimensions are still that sizer's, the size before and the
 * window's own policy come back, and the panes as they were laid out unless the user laid them out anew meanwhile;
 * when anything else of it changed since under its mark, only the mark goes; another's stays, but for a name of
 * `sizer` an older Home left beside its own mark.
 */
export function unsizing(window: string, serverPid: string, mark: string, sizer: string, layouts: string): string[] {
	const [pid = "", before = "", ours = ""] = mark.split(" ");
	const [width = "", height = ""] = before.split("x");
	const [columns = "", rows = ""] = ours.split("x");
	const [layoutBefore = ""] = layouts.split(" ");
	const bySizer = `#{==:#{${SIZER}},${sizer}}`;
	const same = all(
		`#{==:#{pid},${serverPid}}`,
		`#{==:#{${SIZED_BY}},${mark}}`,
		bySizer,
		"#{==:#{window-size},manual}",
		`#{==:#{window_width},${columns}}`,
		`#{==:#{window_height},${rows}}`,
	);
	const unmark = ["set-option", "-wu", "-t", window, SIZED_BY];
	const unname = ["set-option", "-wu", "-t", window, SIZER];
	const unlayout = ["set-option", "-wu", "-t", window, SIZED_LAYOUT];
	const unsize = [
		["resize-window", "-t", window, "-x", width, "-y", height],
		["set-option", "-wu", "-t", window, "window-size"],
		unmark,
		unname,
		unlayout,
	];
	// The panes as they were, while they are as this size laid them out; checked before the size changes them.
	const back = layoutBefore
		? commandText([
				"if-shell",
				"-F",
				"-t",
				window,
				LAID_OUT_SO,
				commandText(...unsize, ["select-layout", "-t", window, layoutBefore]),
				commandText(...unsize),
			])
		: commandText(...unsize);
	const onlyMark = commandText(
		["if-shell", "-F", "-t", window, all(`#{m:${pid} *,#{${SIZED_BY}}}`, bySizer), commandText(unmark)],
		["if-shell", "-F", "-t", window, bySizer, commandText(unname, unlayout)],
	);
	return ["if-shell", "-F", "-t", window, same, back, onlyMark];
}

/** The window's size of a sizer's, as the third part of its mark names it. */
const MARKED_SIZE = `#{&&:#{==:#{window-size},manual},#{==:#{window_width}x#{window_height},#{s/^[^ ]+ [^ ]+ ([^ ]+).*/\\1/:${SIZED_BY}}}}`;
/** Whether the window's panes are as the sizer's size laid them out, as the second part of its layouts names it. */
const LAID_OUT_SO = `#{?#{${SIZED_LAYOUT}},#{==:#{window_layout},#{s/^[^ ]* //:${SIZED_LAYOUT}}},0}`;
/** The size the window had before the first sizer, as the second part of its mark names it. */
const MARKED_BEFORE = `#{s/^[^ ]+ ([^ ]+).*/\\1/:${SIZED_BY}}`;

/** Names each sizer of this process apart: `<pid>.<n>`. */
let sizers = 0;

/**
 * A sizer's hold on the size of a window of one pane, which it marks `<pid> <size before> <its size>` and names itself
 * in, `<pid>.<n>`. In with `take`: the latest to take the room sizes the window. On with `fit`, while it holds it.
 * Out with `release`, which gives the size back while the mark is still its own. A window no sizer marked is taken as
 * long as its owner gave it no policy of its own; one another sizer marked is taken over, its size before kept. A sizer
 * whose mark is gone only looks from then on, until it takes the room again.
 */
class WindowSize {
	readonly owner = `${process.pid}.${++sizers}`;
	readonly #control: TmuxControl;
	readonly #window: string;
	readonly #target: Target;
	readonly #holding: Signal<boolean>;
	#room: { columns: number; rows: number };
	/** What this sizer wrote last into the window's mark, and of its layouts. */
	#mark: string | undefined;
	#layouts = "";
	/** A sizing went to tmux and its answer did not come whole: the marks may be this sizer's all the same. */
	#unsure = false;
	#work: Promise<void> = Promise.resolve();

	constructor(control: TmuxControl, window: string, target: Target, holding: Signal<boolean>) {
		this.#control = control;
		this.#window = window;
		this.#target = target;
		this.#holding = holding;
		this.#room = { columns: 0, rows: 0 };
	}

	/** The window at the size of `room`, taken from whoever held it, after what was asked before. */
	take(room: { columns: number; rows: number }): Promise<void> {
		this.#room = room;
		return this.#then(() => this.#takeNow());
	}

	/** The window at the size of `room`, while this sizer holds it. */
	fit(room: { columns: number; rows: number }): Promise<void> {
		this.#room = room;
		return this.#then(() => this.#fitNow());
	}

	/**
	 * The window is now named `sizer` and marked `mark`: by another sizer, by another Home, or by none, it is not this
	 * sizer's any more.
	 */
	marked(sizer: string, mark: string): void {
		if (sizer !== this.owner || !mark.startsWith(`${process.pid} `)) this.#holding.set(false);
	}

	/** Gives the window its size back, if this sizer set it and nobody changed it since. */
	async release(): Promise<void> {
		await this.#work;
		const mark = this.#mark ?? (this.#unsure ? await this.#markOfOwn() : undefined);
		if (!mark) return;
		const commands = unsizing(this.#window, this.#target.pid, mark, this.owner, this.#layouts);
		await tmux(this.#target.server, commands).catch(error =>
			logger.debug("Could not give a tmux window its size back", { error: String(error) }),
		);
	}

	/**
	 * The mark on the window while it names this sizer: what a sizing whose answer was lost left, read by a client of
	 * its own, since the one of the pane may be gone. The sizer's name is this process's and this sizer's alone.
	 */
	async #markOfOwn(): Promise<string | undefined> {
		const format = `#{pid}${FIELD}#{${SIZER}}${FIELD}#{${SIZED_BY}}`;
		const shown = await tmux(this.#target.server, ["display-message", "-p", "-t", this.#window, format]).catch(
			error => {
				logger.debug("Could not read the marks of a tmux window", { error: String(error) });
				return "";
			},
		);
		const [pid, sizer, mark] = shown.trimEnd().split(FIELD);
		return pid === this.#target.pid && sizer === this.owner && mark ? mark : undefined;
	}

	#then(work: () => Promise<void>): Promise<void> {
		const next = this.#work.then(work);
		// A command that fails ended the client, which ends the pane.
		this.#work = next.catch(() => undefined);
		return next;
	}

	async #takeNow(): Promise<void> {
		const window = this.#window;
		const [own, inherited, mark] = await this.#control.send(
			commandText(
				["show-options", "-wqv", "-t", window, "window-size"],
				["show-options", "-gwqv", "window-size"],
				["display-message", "-p", "-t", window, `#{${SIZED_BY}}`],
			),
			commands(3),
		);
		const policy = inherited?.lines[0] ?? "";
		// A policy its owner gave this very window would be lost when the size goes back; a manual size, too.
		if ((own?.lines[0] && !mark?.lines[0]) || policy === "manual") return this.#holding.set(false);
		// Marked by a sizer, the size its mark names; else still the policy every window has.
		this.#holding.set(await this.#resize(`#{?#{${SIZED_BY}},${MARKED_SIZE},#{==:#{window-size},${policy}}}`));
	}

	async #fitNow(): Promise<void> {
		if (!this.#holding.peek() || !this.#mark) return;
		this.#holding.set(
			// Not once the user laid the panes out anew: the window is theirs then.
			await this.#resize(
				all(`#{==:#{${SIZED_BY}},${this.#mark}}`, `#{==:#{${SIZER}},${this.owner}}`, MARKED_SIZE, LAID_OUT_SO),
			),
		);
	}

	/**
	 * The window at the room's size, marked with how its panes were laid out before the first sizer and how this size
	 * lays them out, if tmux finds `condition` true of it on the server that listed it: one that started again since
	 * has other windows of the same numbers.
	 */
	async #resize(condition: string): Promise<boolean> {
		const window = this.#window;
		const { columns, rows } = this.#room;
		const before = `#{?#{${SIZED_BY}},${MARKED_BEFORE},#{window_width}x#{window_height}}`;
		const layoutBefore = `#{?#{${SIZED_BY}},#{s/ .*//:${SIZED_LAYOUT}},#{window_layout}}`;
		const ours = all(`#{==:#{pid},${this.#target.pid}}`, condition);
		const line = guardedLine(window, ours, [
			["set-option", "-w", "-F", "-t", window, SIZED_BY, `${process.pid} ${before} ${columns}x${rows}`],
			["set-option", "-w", "-t", window, SIZER, this.owner],
			["set-option", "-w", "-F", "-t", window, SIZED_LAYOUT, layoutBefore],
			["resize-window", "-t", window, "-x", String(columns), "-y", String(rows)],
			["set-option", "-w", "-F", "-t", window, SIZED_LAYOUT, `#{${SIZED_LAYOUT}} #{window_layout}`],
			["display-message", "-p", "-t", window, `#{${SIZED_BY}}`],
			["display-message", "-p", "-t", window, `#{${SIZED_LAYOUT}}`],
		]);
		let replies: readonly Reply[];
		try {
			replies = await this.#control.send(line.line, line.expecting);
		} catch (error) {
			this.#unsure = true;
			throw error;
		}
		if (line.ran(replies)) {
			this.#mark = replies.at(-2)!.lines[0];
			this.#layouts = replies.at(-1)!.lines[0] ?? "";
			return true;
		}
		// Refused by its guard, nothing changed; failed past it, the marks may be this sizer's.
		if (!line.refused(replies)) this.#unsure = true;
		return false;
	}
}

/** The replies of a picture, and whether it lets the pane go on after a pause. */
interface Asked {
	count: number;
	resumes: boolean;
}

export class TmuxPane implements OpenPane {
	readonly closed: Promise<void>;
	readonly #version = signal(0);
	readonly #target: Target;
	/** The process the pane ran when it was listed. */
	readonly #pid: number;
	readonly #copy: PassCopy;
	readonly #leave = Promise.withResolvers<void>();
	#room: { columns: number; rows: number };
	#ids: Ids | undefined;
	#control: TmuxControl | undefined;
	#terminal: Terminal | undefined;
	#size: WindowSize | undefined;
	/** A new picture is on its way; what the pane writes meanwhile is in it, and what is typed waits for it. */
	#picturing = false;
	#again = false;
	/** tmux paused the pane while a picture was on its way: the next picture lets it go on. */
	#pausedLately = false;
	/** What the first picture also does, whatever asks for it first. */
	#setup: string[] = [];
	/** Until the user goes back, what they do for the pane is taken; what was taken before still reaches it. */
	#taking = true;
	readonly #queue: Input[] = [];
	/** Bytes of {@link #queue}. */
	#waiting = 0;
	#queued = false;
	#sending = false;
	/** Names this pane's files of input and tmux buffers apart from those of any other, and how many it named. */
	readonly #name = `${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
	#named = 0;
	#paused = new Set<string>();
	#redraw: Timer | undefined;
	#drawn = 0;
	/** What tmux passes on of what the program writes for the terminal outside it. */
	#passing = { clipboard: false, passthrough: false };
	#limit = 0;
	/** Whether the user went in: from then on a window of this pane alone takes the room's size. */
	#inside = false;
	readonly #sizing = signal(false);
	readonly #title = signal("");
	readonly #active = signal(false);
	/** How tmux shows the window's panes: one alone while it zooms it. */
	readonly #layout = signal("");

	/** Opens the pane of `target` while it runs `pid`, as its workspace listed it. */
	constructor(target: Target, pid: number, room: { columns: number; rows: number }, copy: PassCopy) {
		this.#target = target;
		this.#pid = pid;
		this.#room = room;
		this.#copy = copy;
		// Settled by whichever comes first: the user, the pane's end, a failure; awaited only while open.
		this.#leave.promise.catch(() => undefined);
		// However it ends, also before it opened: a command that waits hears that it did not run.
		this.closed = this.#run().finally(() => this.#drop());
	}

	/** Whether this pane holds the size of its window, as the latest to take the room. */
	get sizing(): Accessor<boolean> {
		return this.#sizing;
	}

	/** The pane's title, as tmux keeps it: as its program set it, where allow-set-title lets it. */
	/** Whether it is the active pane of its window, as tmux says as soon as that changes. */
	get active(): Accessor<boolean> {
		return this.#active;
	}

	get title(): Accessor<string> {
		return this.#title;
	}

	get version(): Accessor<number> {
		return this.#version;
	}

	/** The pane's screen as Home holds it; none until the first picture came, and after it closed. */
	get terminal(): Terminal | undefined {
		return this.#terminal;
	}

	key(event: Pick<KeyEvent, "id" | "text" | "kind">): void {
		if (event.kind === "release") return;
		// Text goes as it is; the other keys by name.
		if (event.text !== undefined) return this.#take({ kind: "text", text: event.text });
		const name = keyName(event.id);
		if (name) this.#take({ kind: "key", name });
	}

	/** A key by tmux's name for it, as a client elsewhere sends it; none that {@link isTmuxKey} refuses. */
	tmuxKey(name: string): void {
		if (isTmuxKey(name)) this.#take({ kind: "key", name });
	}

	paste(text: string): void {
		if (text) this.#take({ kind: "paste", text });
	}

	/**
	 * Runs a command bound to a key, as `list-keys` writes it, on this pane, after what was typed before it. Resolves
	 * with the window and pane its session has the keys in once tmux ran it, as ids of its workspace, undefined when the
	 * pane closed or changed; rejects, saying why, for what needs tmux itself: more than one command, a command that
	 * names a target of its own, or one tmux refuses.
	 */
	async run(command: string): Promise<{ terminal: string; pane: { id: string; pid: number } } | undefined> {
		const words = commandWords(command);
		if (!words) throw new Error("This needs tmux itself: it is more than one command");
		// A flag group with `t` names a target; only the pane's own may go in.
		if (words.slice(1).some(word => /^-[A-Za-z]*t/.test(word)))
			throw new Error("This needs tmux itself: it names a target of its own");
		if (!this.#taking) return undefined;
		const ran = Promise.withResolvers<Keys | undefined>();
		this.#take({ kind: "command", words, ran });
		const keys = await ran.promise;
		if (!keys) return undefined;
		const window = { ...this.#target, window: keys.window, pane: undefined };
		return { terminal: idOf(window), pane: { id: idOf({ ...window, pane: keys.pane }), pid: keys.pid } };
	}

	mouse(event: MouseEvent, x: number, y: number): void {
		// Written as the program asks once it shows: before, what it asked for is not known yet.
		this.#take({ kind: "mouse", event, x, y });
	}

	/** How tmux shows the panes of its window, as `#{window_visible_layout}`; "" before it opened. */
	get layout(): Accessor<string> {
		return this.#layout;
	}

	/** Settles once the window was taken, or could not be; before the pane shows, it is taken as it opens. */
	takeRoom(): Promise<void> {
		this.#inside = true;
		if (!this.#taking || !this.#size) return Promise.resolve();
		// A command that fails ended the client, which ends the pane.
		return this.#size.take(this.#room).catch(() => undefined);
	}

	/** Bytes of what was taken and waits to go to the pane: text as UTF-8, a key by its name, a command as written. */
	get waiting(): number {
		return this.#waiting;
	}

	resize(columns: number, rows: number): void {
		if (columns === this.#room.columns && rows === this.#room.rows) return;
		this.#room = { columns, rows };
		if (this.#taking) void this.#size?.fit(this.#room).catch(() => undefined);
	}

	close(): void {
		// From the way back on nothing more is taken. What was still reaches the pane, once it showed as the one named:
		// the user typed it into a window they saw opening.
		this.#taking = false;
		this.#pump();
	}

	/**
	 * Tells the painter at once when it heard nothing at once for a frame, as of the echo of a key; what comes within
	 * the frame after it, once that frame is over.
	 */
	#changed(): void {
		if (this.#redraw) return;
		const wait = this.#drawn + FRAME_MS - performance.now();
		if (wait <= 0) {
			this.#drawn = performance.now();
			return this.#draw();
		}
		this.#redraw = setTimeout(() => {
			this.#redraw = undefined;
			this.#draw();
		}, wait);
	}

	#draw(): void {
		this.#version.set(this.#version.peek() + 1);
	}

	async #run(): Promise<void> {
		const binary = $which("tmux");
		if (!binary) throw new Error(MISSING);
		await checkVersion(binary);
		const target = this.#target;
		// The user may go back while it opens: it opens no further.
		const left: Promise<true> = this.#leave.promise.then(() => true);
		const listed = await Promise.race([
			tmux(
				target.server,
				commandLine(
					["display-message", "-p", "-t", tmuxTarget(target), formatOf(FACTS)],
					["list-panes", "-s", "-t", tmuxTarget(target), "-F", "#{pane_id}"],
				),
			),
			left,
		]);
		if (listed === true) return;
		const [facts = "", panes = ""] = listed.split(/\n(.*)/s);
		const known = fieldsOf(FACTS, facts);
		if (
			known.pid !== target.pid ||
			known.window_id !== target.window ||
			known.pane_id !== target.pane ||
			known.pane_pid !== String(this.#pid)
		)
			throw new ChangedError();
		if (known.pane_synchronized === "1")
			throw new Error(
				"This window sends what is typed to all its panes (synchronize-panes), which Home would not show: open it in tmux",
			);
		const ids: Ids = {
			session: known.session_id,
			window: known.window_id,
			pane: known.pane_id,
			pid: known.pane_pid,
			target: `${known.session_id}:${known.window_id}.${known.pane_id}`,
		};
		this.#ids = ids;
		this.#passes(known["set-clipboard"], known["allow-passthrough"]);
		this.#limit = Number(known["input-buffer-size"]);
		this.#layout.set(known.window_visible_layout);
		const control = new TmuxControl(
			[
				binary,
				"-u",
				// A server that ended since the pane was listed is not started again, with the user's configuration.
				"-N",
				...target.server.flags,
				"-C",
				"attach-session",
				"-E",
				"-f",
				`ignore-size,pause-after=${PAUSE_AFTER}`,
				"-t",
				ids.session,
			],
			{ ...Bun.env, TMUX: undefined, TMUX_PANE: undefined },
			{ output: (pane, data) => this.#output(pane, data), notice: line => this.#notice(line) },
		);
		this.#control = control;
		// Once the pane showed, its end is no failure, but for tmux not answering: Home goes back, saying so.
		const ended = control.ended.then(why => {
			if (this.#terminal) return true;
			throw new Error(why);
		});
		// Awaited while open; one that fails after the user went back has nobody to tell.
		ended.catch(() => undefined);
		const step = (work: Promise<void>) => Promise.race([work.then(() => false), left, ended]);
		try {
			// The session's other panes pause: tmux would keep their output for Home; paused, they run on unhindered. A
			// subscription of all panes tells of one held by remain-on-exit, dead, too, and of what tmux passes on.
			const others = panes.split("\n").filter(pane => pane && pane !== ids.pane);
			for (const pane of others) this.#paused.add(pane);
			this.#setup = [
				`refresh-client -B ${quote(`${SUBSCRIPTION}:%*:${SUBSCRIBED}`)}`,
				`refresh-client -B ${quote(`${MARK_SUBSCRIPTION}:${ids.window}:#{${SIZER}} #{${SIZED_BY}}`)}`,
				...others.map(pane => `refresh-client -A ${quote(`${pane}:pause`)}`),
			];
			this.#size = new WindowSize(control, ids.window, target, this.#sizing);
			// One the user left while it opened keeps its size: it shows only to take what they typed.
			if (this.#inside && this.#taking && (await step(this.#size.take(this.#room)))) return;
			if (await step(this.#picture())) return;
			await Promise.race([left, ended]);
		} finally {
			this.#finish();
			await this.#size?.release();
			await control.close();
		}
	}

	/** Nothing more comes from the pane, nor goes to it. */
	#finish(): void {
		this.#drop();
		this.#ids = undefined;
		this.#terminal = undefined;
		this.#draw();
		this.#leave.resolve();
	}

	/**
	 * A new picture of the pane, in one command line: what the pane wrote before tmux ran it is in the picture, what it
	 * writes after comes as output; the parser tells which, at its last reply. The first one also does the setup; one
	 * after a pause lets the pane go on.
	 */
	#picture(): Promise<void> {
		const ids = this.#ids;
		if (!ids) return Promise.resolve();
		if (this.#picturing) {
			this.#again = true;
			return Promise.resolve();
		}
		const target = quote(ids.target);
		const lines = [
			`display-message -p -t ${target} ${quote(formatOf(PICTURE))}`,
			`capture-pane -p -e -N -S - -E - -t ${target}`,
			`capture-pane -p -e -N -a -q -t ${target}`,
			// Of the same rows, a line of each line the program wrote: which rows a wrap goes on in.
			`capture-pane -p -J -S - -E - -t ${target}`,
		];
		lines.push(...this.#setup.splice(0));
		const asked: Asked = { count: lines.length, resumes: this.#paused.has(ids.pane) };
		if (asked.resumes) {
			lines.push(`refresh-client -A ${quote(`${ids.pane}:continue`)}`);
			asked.count++;
		}
		this.#picturing = true;
		this.#pausedLately = false;
		return this.#control!.send(lines.join(" ; "), commands(asked.count), replies =>
			this.#pictured(replies, asked),
		).then(() => undefined);
	}

	/** The replies of a picture, at once as the parser reads the last of them. */
	#pictured(replies: readonly Reply[], asked: Asked): void {
		this.#picturing = false;
		const ids = this.#ids;
		if (!ids) return;
		const [facts, main, saved, joined] = replies;
		const picture = fieldsOf(PICTURE, facts?.lines[0] ?? "");
		const intact = replies.length === asked.count && replies.every(reply => reply.ok);
		// The pane is gone, runs another program, or remain-on-exit holds it dead: Home goes back, and says so if the
		// pane never showed.
		if (!intact || picture.pid !== this.#target.pid || picture.pane_pid !== ids.pid || picture.pane_dead === "1") {
			if (this.#terminal) this.#leave.resolve();
			else this.#leave.reject(new ChangedError());
			return;
		}
		if (asked.resumes && !this.#pausedLately) this.#paused.delete(ids.pane);
		const next = screenOf(picture, main!.lines, saved!.lines, joined!.lines);
		next.onString((kind, body) => this.#passOn(kind, body), this.#limit);
		// The screen it takes the place of read the pane up to the picture: what no picture shows comes from there,
		// but for what tmux dropped while the pane was paused.
		if (this.#terminal) next.continueFrom(this.#terminal, asked.resumes);
		this.#terminal = next;
		this.#title.set(picture.pane_title);
		this.#active.set(picture.pane_active === "1");
		this.#changed();
		if (this.#again) {
			this.#again = false;
			void this.#picture().catch(() => undefined);
		} else this.#pump();
	}

	/**
	 * What the program writes for the terminal outside, which tmux passes on as the server says: a copy to the clipboard,
	 * OSC 52, with set-clipboard on, or in its passthrough with allow-passthrough on. Nothing else of a passthrough, as of
	 * an image, has its place in Home; a question for the clipboard is never passed on.
	 */
	#passOn(kind: "osc" | "dcs", body: string): void {
		// On the way back the pane is no longer what the user looks at.
		if (!this.#taking) return;
		const passthrough = /^tmux;\x1b\x1b\](.*?)(?:\x07|\x1b\x1b\\)$/s.exec(body);
		const osc = kind === "osc" ? this.#passing.clipboard && body : this.#passing.passthrough && passthrough?.[1];
		const [, selections = "", data] = /^52;([cpqs0-7]*);([A-Za-z0-9+/=]+)$/.exec(osc || "") ?? [];
		const text = data && Buffer.from(data, "base64").toString("utf8");
		if (text) this.#copy(text, selections);
	}

	/** What the options of the server and the pane say now: tmux reads them at each write. */
	#passes(clipboard: string | undefined, passthrough: string | undefined): void {
		this.#passing = { clipboard: clipboard === "on", passthrough: passthrough === "on" || passthrough === "all" };
	}

	#output(pane: string, data: Uint8Array): void {
		const ids = this.#ids;
		if (!ids) return;
		if (pane !== ids.pane) {
			// Another pane of the session: tmux would keep its output for Home; paused, it runs on unhindered.
			if (this.#paused.has(pane)) return;
			this.#paused.add(pane);
			void this.#control?.send(`refresh-client -A ${quote(`${pane}:pause`)}`, commands(1)).catch(() => undefined);
			return;
		}
		const terminal = this.#terminal;
		if (!terminal) return;
		// What the pane writes while a picture is on its way is in the picture; the screen it takes the place of reads it
		// for what no picture shows.
		if (this.#picturing) return terminal.write(data);
		const alternate = terminal.buffer.active === terminal.buffer.alternate;
		terminal.write(data);
		this.#changed();
		// tmux gives the normal screen back as it kept it, reflowed to a size that may have changed since.
		if (alternate && terminal.buffer.active !== terminal.buffer.alternate)
			void this.#picture().catch(() => undefined);
	}

	#notice(line: string): void {
		const ids = this.#ids;
		if (!ids) return;
		const [kind = "", first = "", , , , pane] = line.split(" ");
		if (kind === "%pause" && first === ids.pane) {
			// Home fell behind: tmux dropped what it had not sent, and a new picture takes its place.
			this.#paused.add(ids.pane);
			if (this.#picturing) this.#pausedLately = true;
			void this.#picture().catch(() => undefined);
		} else if (kind === "%layout-change" && first === ids.window) {
			// %layout-change <window> <layout> <visible layout> <flags>
			this.#layout.set(line.split(" ")[3] ?? "");
			void this.#picture().catch(() => undefined);
		} else if ((kind === "%window-close" || kind === "%unlinked-window-close") && first === ids.window)
			this.#leave.resolve();
		// detach-on-destroy off moves a client whose session ended to another session.
		else if (kind === "%session-changed" && first !== ids.session) this.#leave.resolve();
		else if (kind === "%subscription-changed" && first === MARK_SUBSCRIPTION) {
			const value = line.slice(line.indexOf(" : ") + 3);
			const space = value.indexOf(" ");
			this.#size?.marked(value.slice(0, space), value.slice(space + 1));
		} else if (kind === "%subscription-changed" && first === SUBSCRIPTION && pane === ids.pane) {
			const [dead = "", pid = "", clipboard, passthrough, scrollOnClear, active, ...title] = line
				.slice(line.indexOf(" : ") + 3)
				.split(" ");
			this.#active.set(active === "1");
			this.#title.set(title.join(" "));
			if (this.#terminal) this.#terminal.scrollOnClear = scrollOnClear !== "0";
			if (dead === "1" || pid !== ids.pid) this.#leave.resolve();
			this.#passes(clipboard, passthrough);
		} else if (kind === "%exit") this.#leave.resolve();
	}

	/** Takes what the user did, in order: what one read of the terminal brought goes in one batch. */
	#take(input: Input): void {
		if (!this.#taking) return;
		this.#queue.push(input);
		this.#waiting += bytesOf(input);
		if (this.#queued) return;
		this.#queued = true;
		queueMicrotask(() => {
			this.#queued = false;
			this.#pump();
		});
	}

	/**
	 * Passes on what was taken, one batch at a time, once the pane shows and while no picture is on its way: nothing
	 * overtakes, nothing is lost. Once the user went back and all of it went, Home goes back.
	 */
	#pump(): void {
		if (this.#sending) return;
		if (this.#queue.length === 0) {
			if (!this.#taking) this.#leave.resolve();
			return;
		}
		const control = this.#control;
		const ids = this.#ids;
		const terminal = this.#terminal;
		if (this.#picturing || !control || !ids || !terminal) return;
		const head = this.#queue[0];
		if (head?.kind === "command") {
			this.#queue.shift();
			this.#waiting -= bytesOf(head);
			this.#sending = true;
			// A command tmux refuses is no reason to leave; the pane's end is found as it is for typing.
			runOn(control, ids, head)
				.then(ran => head.ran.resolve(ran), head.ran.reject)
				.finally(() => {
					this.#sending = false;
					this.#pump();
				});
			return;
		}
		const until = this.#queue.findIndex(input => input.kind === "command");
		const batch = this.#queue.splice(0, until < 0 ? this.#queue.length : until);
		for (const input of batch) this.#waiting -= bytesOf(input);
		const pieces = piecesOf(
			batch.filter((input): input is Exclude<Input, Command> => input.kind !== "command"),
			terminal,
		);
		if (pieces.length === 0) return this.#pump();
		this.#sending = true;
		deliver(control, ids, pieces, () => `${this.#name}-${this.#named++}`)
			.then(delivery => {
				if (delivery === "delivered") {
					this.#sending = false;
					return this.#pump();
				}
				this.#drop();
				// The pane changed: Home goes back. Where the client ended, its end tells why.
				if (delivery === "refused") this.#leave.resolve();
			})
			.catch((error: unknown) => {
				this.#drop();
				this.#leave.reject(new Error(`What was typed could not reach the pane: ${toError(error).message}`));
			});
	}

	/** Nothing more is taken, and nothing that waits goes out: without what came before it, it would mean something else. */
	#drop(): void {
		this.#taking = false;
		this.#waiting = 0;
		for (const input of this.#queue.splice(0)) if (input.kind === "command") input.ran.resolve(undefined);
	}
}
