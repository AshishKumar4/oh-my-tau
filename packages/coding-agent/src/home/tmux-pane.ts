/**
 * A pane of tmux, open in Home. A client of tmux in control mode, attached to the pane's session (`tmux-control.ts`),
 * brings what the pane writes onto a terminal of Home's own; what the user types goes to that pane alone, by its id,
 * and tmux encodes it the way the program there asked. Home changes nothing on the server but the size of a window
 * of one pane, which it marks with its pid and puts back.
 */
import { type Accessor, type KeyEvent, signal } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import type { MouseTracking } from "@oh-my-pi/pi-tui/driver/io";
import * as fs from "node:fs";
import * as path from "node:path";
import { $which, getDaemonDir, logger } from "@oh-my-pi/pi-utils";
import { cellSgr, type SgrOptions, styledRow, Terminal, tmuxWidth, VS16 } from "@oh-my-pi/pi-utils/vterm";
import { commands, type Reply, TmuxControl } from "./tmux-control";
import {
	CHANGED,
	checkVersion,
	commandLine,
	commandText,
	FIELD,
	MISSING,
	quote,
	type Target,
	tmux,
	tmuxTarget,
} from "./tmux-server";
import type { OpenPane, PaneView } from "./workspace";

/** Marks a window whose size a Home set, with the pid of that Home. */
export const SIZED_BY = "@omoi-home";
/** At most how often Home draws the pane anew, as its renderer draws frames: what the pane writes faster comes together. */
const FRAME_MS = 16;
/** How many seconds Home may fall behind the pane before tmux pauses it and Home takes a new picture. */
const PAUSE_AFTER = 1;
/** What tmux says in place of passing on what was typed, when the pane runs another program than the one opened. */
const CHANGED_SIGN = "omoi-changed";
/** What tmux says in place of sizing a window that is no longer one Home may size. */
const UNSIZED = "omoi-unsized";
const SUBSCRIPTION = "omoi-pane";
const RESET = "\x1b[0m";
/** Shift out to the line drawing of G1, and in again. */
const SO = "\x0e";
const SI = "\x0f";

/** What Home learns of a pane before it connects, in this order. */
const FACTS = ["pid", "session_id", "window_id", "pane_id", "pane_pid", "window_panes", "pane_synchronized"] as const;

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

/** How many columns tmux gives text of a capture: its styles, links and shifts take none. */
export function columnsOf(text: string): number {
	const plain = text.replace(/\x1b\[[0-9;:]*m|\x1b\]8;[^\x07\x1b]*(?:\x1b\\|\x07)|[\x0e\x0f]/g, "");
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

/**
 * A terminal holding what tmux shows of a pane: its history and screens as `capture-pane -e` wrote them (`main`, and
 * `saved`, the normal screen while the alternate one is on), its cursor, margins, tabs and modes.
 */
export function screenOf(picture: Picture, main: readonly string[], saved: readonly string[]): Terminal {
	const number = (key: keyof Picture) => Number(picture[key]) || 0;
	const on = (key: keyof Picture) => picture[key] === "1";
	const terminal = new Terminal({
		cols: number("pane_width"),
		rows: number("pane_height"),
		scrollback: number("history_limit"),
		emulate: "tmux",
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

/**
 * A key without text as `send-keys` names it: by tmux's names with `C-`, `M-` and `S-`, which tmux encodes the way
 * the program asked. None for what tmux has no name for.
 */
function keyName(id: string): string | undefined {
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

/** A mouse event in the bytes the program asked for, at `x`, `y` of the pane; none when it did not ask for it. */
export function mouseReport(event: MouseEvent, x: number, y: number, modes: Terminal["modes"]): Buffer | undefined {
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

/** What the user did for the pane, in the order it came: keys by tmux's names, bytes as they are, and pastes. */
type Input =
	| { readonly kind: "keys"; names: string[] }
	| { readonly kind: "bytes"; bytes: Uint8Array }
	| { readonly kind: "paste"; readonly text: string };

let inputDirectory: string | undefined;

/**
 * Where Home puts what is typed, for tmux to read: text given to a command would stand in tmux's message log, which
 * `show-messages` shows. A directory of the user's own.
 */
function inputFolder(): string {
	if (inputDirectory) return inputDirectory;
	const base = Bun.env.XDG_RUNTIME_DIR ? path.join(Bun.env.XDG_RUNTIME_DIR, "omp") : path.dirname(getDaemonDir());
	inputDirectory = path.join(base, "home");
	fs.mkdirSync(inputDirectory, { recursive: true, mode: 0o700 });
	return inputDirectory;
}

/** Replies to `if-shell` and the `count` commands it runs, or to its other branch, which says `sign`. */
function guarded(count: number, sign: string): (replies: readonly Reply[]) => boolean {
	return replies => {
		if (replies.length === 1) return replies[0]!.ok;
		const answer = replies[1]!;
		return answer.ok && answer.lines[0] !== sign && replies.length < count + 1 && replies.at(-1)!.ok;
	};
}

/** Whether the replies of {@link guarded} say every command ran. */
function ran(replies: readonly Reply[], count: number, sign: string): boolean {
	return replies.length === count + 1 && replies.every(reply => reply.ok) && replies[1]?.lines[0] !== sign;
}

/**
 * The commands that give a window a Home sized, by the mark `mark` (`<pid> <size before> <size of Home's>`), its own
 * size back: when the mark, the manual size and the dimensions are still Home's, the size before and the window's own
 * policy come back; when anything of it changed since, only the mark of that Home goes.
 */
export function unsizing(window: string, serverPid: string, mark: string): string[] {
	const [pid = "", before = "", ours = ""] = mark.split(" ");
	const [width = "", height = ""] = before.split("x");
	const [columns = "", rows = ""] = ours.split("x");
	const same = [
		`#{==:#{pid},${serverPid}}`,
		`#{==:#{${SIZED_BY}},${mark}}`,
		"#{==:#{window-size},manual}",
		`#{==:#{window_width},${columns}}`,
		`#{==:#{window_height},${rows}}`,
	].reduce((all, one) => `#{&&:${all},${one}}`);
	const unmark = ["set-option", "-wu", "-t", window, SIZED_BY];
	const back = commandText(
		["resize-window", "-t", window, "-x", width, "-y", height],
		["set-option", "-wu", "-t", window, "window-size"],
		unmark,
	);
	const onlyMark = commandText(["if-shell", "-F", "-t", window, `#{m:${pid} *,#{${SIZED_BY}}}`, commandText(unmark)]);
	return ["if-shell", "-F", "-t", window, same, back, onlyMark];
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
	readonly #sgr: SgrOptions;
	readonly #leave = Promise.withResolvers<void>();
	#room: { columns: number; rows: number };
	#ids: Ids | undefined;
	#control: TmuxControl | undefined;
	#terminal: Terminal | undefined;
	/** From the user's way back on, everything is Home's, also the rest of what one read brought. */
	#closed = false;
	/** Whether a window of this pane alone takes Home's size. */
	#sizing = false;
	/** What this Home wrote last into the window's mark, which it takes away again. */
	#mark: string | undefined;
	/** The last sizing sent, which leaving waits for: a size tmux sets after it would stay. */
	#sized: Promise<void> = Promise.resolve();
	/** A new picture is on its way; what the pane writes meanwhile is in it, and what is typed waits for it. */
	#picturing = false;
	#again = false;
	/** tmux paused the pane while a picture was on its way: the next picture lets it go on. */
	#pausedLately = false;
	/** What the first picture also does, whatever asks for it first. */
	#setup: string[] = [];
	readonly #queue: Input[] = [];
	#queued = false;
	#sending = false;
	/** Names this pane's files of input and tmux buffers apart from those of any other. */
	readonly #name = `${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
	#paused = new Set<string>();
	#redraw: Timer | undefined;
	#drawn = 0;
	/** How many rows above the live screen the view shows; 0 follows the pane. */
	#scroll = 0;
	#left = 0;
	#top = 0;

	constructor(target: Target, room: { columns: number; rows: number }, sgr: SgrOptions = {}) {
		this.#target = target;
		this.#room = room;
		this.#sgr = sgr;
		// Settled by whichever comes first: the user, the pane's end, a failure; awaited only while open.
		this.#leave.promise.catch(() => undefined);
		this.closed = this.#run();
	}

	get version(): Accessor<number> {
		return this.#version;
	}

	/** The pane's screen as Home holds it; none until the first picture came, and after it closed. */
	get terminal(): Terminal | undefined {
		return this.#terminal;
	}

	view(columns: number, rows: number): PaneView {
		this.#version();
		const terminal = this.#terminal;
		if (!terminal) return { rows: [] };
		const buffer = terminal.buffer.active;
		const cursorX = Math.min(terminal.cols - 1, buffer.cursorX);
		const cursorY = buffer.cursorY;
		// A pane wider or taller than the room shows from its top left, moved along so that the cursor stays in view.
		const fit = (offset: number, at: number, room: number, size: number) =>
			Math.max(0, Math.min(size - room, at < offset ? at : at >= offset + room ? at - room + 1 : offset));
		this.#left = fit(this.#left, cursorX, columns, terminal.cols);
		this.#top = fit(this.#top, cursorY, rows, terminal.rows);
		const first = buffer.baseY + this.#top - this.#scroll;
		const shown: string[] = [];
		for (let row = 0; row < Math.min(rows, terminal.rows); row++) {
			const line = buffer.getLine(first + row);
			const text = line ? styledRow(line, this.#sgr, this.#left, this.#left + columns) : "";
			shown.push(text.includes("\x1b[") ? `${text}${RESET}` : text);
		}
		const seen = this.#scroll === 0 && terminal.modes.cursorVisible;
		const cursor = seen ? { row: cursorY - this.#top, col: cursorX - this.#left } : undefined;
		return cursor && cursor.row < rows && cursor.col < columns ? { rows: shown, cursor } : { rows: shown };
	}

	cursorStyle(): number {
		this.#version();
		return this.#terminal?.modes.cursorStyle ?? 0;
	}

	mouseTracking(): MouseTracking {
		this.#version();
		const tracking = this.#terminal?.modes.mouseTrackingMode ?? "none";
		return tracking === "any" ? "any" : tracking === "drag" ? "drag" : "click";
	}

	key(event: Pick<KeyEvent, "id" | "text" | "kind">): void {
		if (event.kind === "release") return;
		// Text goes as it is; the other keys by name.
		if (event.text !== undefined) return this.#enqueue({ kind: "bytes", bytes: Buffer.from(event.text) });
		const name = keyName(event.id);
		if (name) this.#enqueue({ kind: "keys", names: [name] });
	}

	paste(text: string): void {
		if (text) this.#enqueue({ kind: "paste", text });
	}

	mouse(event: MouseEvent, row: number, col: number): void {
		const terminal = this.#terminal;
		const report = terminal && mouseReport(event, col + this.#left, row + this.#top, terminal.modes);
		if (report) return this.#enqueue({ kind: "bytes", bytes: report });
		if (!terminal || (event.button !== "wheel-up" && event.button !== "wheel-down")) return;
		// The program did not ask for the mouse: the wheel goes through what the pane showed before.
		const history = terminal.buffer.active.baseY;
		this.#scroll = Math.max(0, Math.min(history, this.#scroll + (event.button === "wheel-up" ? 3 : -3)));
		this.#changed();
	}

	resize(columns: number, rows: number): void {
		if (this.#closed || (columns === this.#room.columns && rows === this.#room.rows)) return;
		this.#room = { columns, rows };
		if (this.#sizing && this.#control) void this.#size().catch(() => undefined);
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#queue.length = 0;
		this.#terminal = undefined;
		this.#draw();
		this.#leave.resolve();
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
		const [facts = "", listed = ""] = (
			await tmux(
				target.server,
				commandLine(
					["display-message", "-p", "-t", tmuxTarget(target), formatOf(FACTS)],
					["list-panes", "-s", "-t", tmuxTarget(target), "-F", "#{pane_id}"],
				),
			)
		).split(/\n(.*)/s);
		// The user went back meanwhile.
		if (this.#closed) return;
		const known = fieldsOf(FACTS, facts);
		if (
			known.pid !== target.pid ||
			known.window_id !== target.window ||
			(target.pane && known.pane_id !== target.pane)
		)
			throw new Error(CHANGED);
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
		const control = new TmuxControl(
			[
				binary,
				"-u",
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
		const ended = control.ended.then(why => {
			throw new Error(why);
		});
		ended.catch(() => undefined);
		// The user may go back while it opens: it opens no further.
		const left = this.#leave.promise.then(() => true);
		const step = <T>(work: Promise<T>) => Promise.race([work.then(() => false), ended, left]);
		try {
			// The session's other panes pause: tmux would keep their output for Home; paused, they run on unhindered. A
			// subscription of all panes tells of one held by remain-on-exit, dead, too.
			const others = listed.split("\n").filter(pane => pane && pane !== ids.pane);
			for (const pane of others) this.#paused.add(pane);
			this.#setup = [
				`refresh-client -B ${quote(`${SUBSCRIPTION}:%*:#{pane_dead} #{pane_pid}`)}`,
				...others.map(pane => `refresh-client -A ${quote(`${pane}:pause`)}`),
			];
			// A window of this pane alone takes Home's size, unless the user gave it one of their own.
			this.#sizing = known.window_panes === "1";
			if (this.#sizing && (await step(this.#size()))) return;
			if (await step(this.#picture())) return;
			await Promise.race([left, ended]);
		} catch (error) {
			if (this.#terminal) return;
			throw error;
		} finally {
			this.close();
			await this.#end(control);
		}
	}

	/** Gives the window its size back, if this Home set it, and ends the client. */
	async #end(control: TmuxControl): Promise<void> {
		const ids = this.#ids;
		await this.#sized;
		if (this.#mark && ids)
			await tmux(this.#target.server, unsizing(ids.window, this.#target.pid, this.#mark)).catch(error =>
				logger.debug("Could not give a tmux window its size back", { error: String(error) }),
			);
		await control.close();
	}

	/**
	 * The window at Home's size, in one guarded command: on the server Home connected to, of this pane alone, and of
	 * no manual size but the one a Home gave it, which its mark names last. The mark keeps the size the window had
	 * before the first Home and names this Home; a window split or sized by its owner, before or meanwhile, is not sized.
	 */
	#size(): Promise<void> {
		const sized = this.#sizeNow();
		this.#sized = sized.catch(() => undefined);
		return sized;
	}

	async #sizeNow(): Promise<void> {
		const { window } = this.#ids!;
		if (!this.#mark) {
			const local = (option: string) => ["show-options", "-wqv", "-t", window, option];
			const [policy, mark] = await this.#control!.send(
				commandText(local("window-size"), local(SIZED_BY)),
				commands(2),
			);
			// A policy its owner gave this very window would be lost when Home takes back its own.
			if (policy?.lines[0] && !mark?.lines[0]) {
				this.#sizing = false;
				return;
			}
		}
		const { columns, rows } = this.#room;
		const ours = `#{&&:#{==:#{window-size},manual},#{==:#{window_width}x#{window_height},#{s/^.* //:${SIZED_BY}}}}`;
		const sizable = [
			`#{==:#{pid},${this.#target.pid}}`,
			"#{==:#{window_panes},1}",
			`#{?#{${SIZED_BY}},${ours},#{!=:#{window-size},manual}}`,
		].reduce((all, one) => `#{&&:${all},${one}}`);
		const before = `#{?#{${SIZED_BY}},#{s/^[0-9]+ ([0-9]+x[0-9]+) .*/\\1/:${SIZED_BY}},#{window_width}x#{window_height}}`;
		const resizing = commandText(
			["set-option", "-w", "-F", "-t", window, SIZED_BY, `${process.pid} ${before} ${columns}x${rows}`],
			["resize-window", "-t", window, "-x", String(columns), "-y", String(rows)],
			["display-message", "-p", "-t", window, `#{${SIZED_BY}}`],
		);
		const replies = await this.#control!.send(
			commandText(["if-shell", "-F", "-t", window, sizable, resizing, `display-message -p ${UNSIZED}`]),
			guarded(3, UNSIZED),
		);
		if (!ran(replies, 3, UNSIZED)) {
			this.#sizing = false;
			return;
		}
		this.#mark = replies[3]!.lines[0];
	}

	/**
	 * A new picture of the pane, in one command line: what the pane wrote before tmux ran it is in the picture, what it
	 * writes after comes as output; the parser tells which, at its last reply. The first one also does the setup; one
	 * after a pause lets the pane go on.
	 */
	#picture(): Promise<void> {
		if (this.#closed) return Promise.resolve();
		if (this.#picturing) {
			this.#again = true;
			return Promise.resolve();
		}
		const ids = this.#ids!;
		const target = quote(ids.target);
		const lines = [
			`display-message -p -t ${target} ${quote(formatOf(PICTURE))}`,
			`capture-pane -p -e -N -S - -E - -t ${target}`,
			`capture-pane -p -e -N -a -q -t ${target}`,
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
		if (this.#closed) return;
		const ids = this.#ids!;
		const [facts, main, saved] = replies;
		const picture = fieldsOf(PICTURE, facts?.lines[0] ?? "");
		const intact = replies.length === asked.count && replies.every(reply => reply.ok);
		// The pane is gone, runs another program, or remain-on-exit holds it dead: Home goes back.
		if (!intact || picture.pid !== this.#target.pid || picture.pane_pid !== ids.pid || picture.pane_dead === "1") {
			this.#leave.reject(new Error(CHANGED));
			return;
		}
		if (asked.resumes && !this.#pausedLately) this.#paused.delete(ids.pane);
		const next = screenOf(picture, main!.lines, saved!.lines);
		// The screen it takes the place of read the pane up to the picture: what no picture shows comes from there,
		// but for what tmux dropped while the pane was paused.
		if (this.#terminal) next.continueFrom(this.#terminal, asked.resumes);
		this.#terminal = next;
		this.#changed();
		if (this.#again) {
			this.#again = false;
			void this.#picture().catch(() => undefined);
		} else this.#pump();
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
		} else if (kind === "%layout-change" && first === ids.window) void this.#picture().catch(() => undefined);
		else if ((kind === "%window-close" || kind === "%unlinked-window-close") && first === ids.window)
			this.#leave.resolve();
		// detach-on-destroy off moves a client whose session ended to another session.
		else if (kind === "%session-changed" && first !== ids.session) this.#leave.resolve();
		else if (kind === "%subscription-changed" && first === SUBSCRIPTION && pane === ids.pane) {
			const [dead = "", pid = ""] = line.slice(line.indexOf(" : ") + 3).split(" ");
			if (dead === "1" || pid !== ids.pid) this.#leave.resolve();
		} else if (kind === "%exit") this.#leave.resolve();
	}

	/** Takes what the user did, in order: what one read of the terminal brought goes in one batch. */
	#enqueue(input: Input): void {
		if (this.#closed) return;
		if (this.#scroll !== 0) {
			// Typing brings the view back to the live screen.
			this.#scroll = 0;
			this.#changed();
		}
		const last = this.#queue.at(-1);
		if (last?.kind === "keys" && input.kind === "keys") last.names.push(...input.names);
		else if (last?.kind === "bytes" && input.kind === "bytes") last.bytes = Buffer.concat([last.bytes, input.bytes]);
		else this.#queue.push(input);
		if (this.#queued) return;
		this.#queued = true;
		queueMicrotask(() => {
			this.#queued = false;
			this.#pump();
		});
	}

	/** One batch at a time, once the pane shows and while no picture is on its way: nothing overtakes, nothing is lost. */
	#pump(): void {
		if (this.#sending || this.#picturing || this.#closed || !this.#terminal || this.#queue.length === 0) return;
		const batch = this.#queue.splice(0);
		this.#sending = true;
		void this.#send(batch).finally(() => {
			this.#sending = false;
			this.#pump();
		});
	}

	/**
	 * Sends a batch as one guarded command: while the pane at the same place still runs the program Home opened, is not
	 * dead, and takes no keys for other panes. Keys go by name, for tmux to encode as the program asked; bytes and
	 * pastes through a file and a buffer of their own, which paste-buffer writes to this pane alone and deletes. Else,
	 * and when it fails, Home goes back: what was typed for the pane never reaches another.
	 */
	async #send(batch: readonly Input[]): Promise<void> {
		const ids = this.#ids!;
		const parts: string[][] = [];
		const files: string[] = [];
		for (const input of batch) {
			if (input.kind === "keys") {
				parts.push(["send-keys", "-t", ids.target, ...input.names]);
				continue;
			}
			const file = path.join(inputFolder(), `${this.#name}-${files.length}`);
			fs.writeFileSync(file, input.kind === "bytes" ? input.bytes : input.text, { mode: 0o600 });
			files.push(file);
			const buffer = `omoi-input-${this.#name}-${files.length}`;
			parts.push(["load-buffer", "-b", buffer, file]);
			// A paste in marks if the program asked for them, and its line ends as carriage returns; else as it is.
			parts.push(["paste-buffer", input.kind === "paste" ? "-p" : "-r", "-d", "-b", buffer, "-t", ids.target]);
		}
		const condition = [`#{==:#{pane_pid},${ids.pid}}`, "#{==:#{pane_dead},0}", "#{==:#{pane_synchronized},0}"].reduce(
			(all, one) => `#{&&:${all},${one}}`,
		);
		const command = commandText([
			"if-shell",
			"-F",
			"-t",
			ids.target,
			condition,
			commandText(...parts),
			`display-message -p ${CHANGED_SIGN}`,
		]);
		const replies = await this.#control!.send(command, guarded(parts.length, CHANGED_SIGN)).catch(() => []);
		// What was typed stays nowhere.
		for (const file of files) fs.rmSync(file, { force: true });
		if (!ran(replies, parts.length, CHANGED_SIGN)) this.#leave.resolve();
	}
}
