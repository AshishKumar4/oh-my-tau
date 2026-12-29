/**
 * A pane of tmux, open in Home. A client of tmux in control mode, attached to the pane's session (`tmux-control.ts`),
 * brings what the pane writes onto a terminal of Home's own; what the user types goes to that pane alone, by its id,
 * and tmux encodes it the way the program there asked. Home changes nothing on the server but the size of a window
 * of one pane, which it marks with its pid and puts back.
 */
import { type Accessor, type KeyEvent, signal } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import type { MouseTracking } from "@oh-my-pi/pi-tui/driver/io";
import { $which, logger } from "@oh-my-pi/pi-utils";
import { segmentGraphemes } from "@oh-my-pi/pi-utils/graphemes";
import { cellSgr, type SgrOptions, styledRow, Terminal, tmuxWidth, VS16 } from "@oh-my-pi/pi-utils/vterm";
import { commands, TmuxControl } from "./tmux-control";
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
const SUBSCRIPTION = "omoi-pane";
const RESET = "\x1b[0m";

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
 * changed since; each row fills the width, and one that would take more stays on its line.
 */
export function writeCapture(terminal: Terminal, rows: readonly string[], tabs: readonly number[]): void {
	terminal.write("\x1b)0\x1b[?7l");
	for (const [at, captured] of rows.entries()) {
		if (at > 0) terminal.write("\r\n");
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
	}
	terminal.write(`${RESET}\x0f\x1b)B\x1b[?7h`);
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
	writeCapture(terminal, alternate ? [...main.slice(0, history), ...saved] : main, tabs);
	if (alternate) {
		terminal.write(`${moveTo(number("alternate_saved_y"), number("alternate_saved_x"))}\x1b[?1049h\x1b[H`);
		writeCapture(terminal, main.slice(history), tabs);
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

/**
 * A key as `send-keys` names it: characters as they are, one each, and the other keys by tmux's names with `C-`, `M-`
 * and `S-`, which tmux encodes the way the program asked. None for what tmux has no name for.
 */
export function keyNames(event: Pick<KeyEvent, "id" | "text" | "kind">): string[] {
	if (event.kind === "release") return [];
	if (event.text !== undefined) return [...segmentGraphemes(event.text)].map(part => part.segment);
	let rest = event.id;
	const modifiers = new Set<string>();
	for (const modifier of ["ctrl", "alt", "shift", "super"]) {
		if (rest.startsWith(`${modifier}+`) && rest.length > modifier.length + 1) {
			modifiers.add(modifier);
			rest = rest.slice(modifier.length + 1);
		}
	}
	// tmux knows no Super.
	if (modifiers.has("super")) return [];
	if (rest === "tab" && modifiers.has("shift")) {
		modifiers.delete("shift");
		rest = "btab";
	}
	const name =
		rest === "btab"
			? "BTab"
			: (KEY_NAMES[rest] ??
				(/^f([1-9]|1[0-2])$/.test(rest) ? rest.toUpperCase() : [...rest].length === 1 ? rest : ""));
	if (!name) return [];
	const prefix = `${modifiers.has("ctrl") ? "C-" : ""}${modifiers.has("alt") ? "M-" : ""}${modifiers.has("shift") ? "S-" : ""}`;
	return [prefix + name];
}

/** `text` in double quotes as tmux reads them: no character of it is taken for anything else. */
function doubleQuoted(text: string): string {
	let quoted = '"';
	for (const char of text) {
		const code = char.charCodeAt(0);
		if (char === "\\" || char === '"' || char === "$") quoted += `\\${char}`;
		else if (code < 0x20 || code === 0x7f) quoted += `\\${code.toString(8).padStart(3, "0")}`;
		else quoted += char;
	}
	return `${quoted}"`;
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
	/** The pane as `send-keys` names it: session, window and pane together. */
	target: string;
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
	/** Whether this Home set the window's size, and puts it back. */
	#sizing = false;
	/** A new picture is on its way; what the pane writes meanwhile is in it, and what is typed waits for it. */
	#picturing = false;
	#again = false;
	#keys: string[] = [];
	#sending = false;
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
		const names = keyNames(event);
		if (names.length === 0) return;
		this.#follow();
		// What one read of the terminal brought goes in one command.
		if (this.#keys.length === 0) queueMicrotask(() => this.#flush());
		this.#keys.push(...names);
	}

	paste(text: string): void {
		const ids = this.#ids;
		if (!ids || !text) return;
		this.#follow();
		// tmux marks it as a paste if the program asked for that, and writes its line ends as carriage returns.
		const buffer = `omoi-paste-${process.pid}`;
		void this.#typed(
			`set-buffer -b ${buffer} ${doubleQuoted(text)} ; paste-buffer -p -d -b ${buffer} -t ${quote(ids.target)}`,
			2,
		);
	}

	mouse(event: MouseEvent, row: number, col: number): void {
		const terminal = this.#terminal;
		const ids = this.#ids;
		if (!terminal || !ids) return;
		const report = mouseReport(event, col + this.#left, row + this.#top, terminal.modes);
		if (report !== undefined) {
			const bytes = [...report].map(byte => byte.toString(16).padStart(2, "0"));
			void this.#typed(`send-keys -H -t ${quote(ids.target)} ${bytes.join(" ")}`, 1);
			return;
		}
		if (event.button !== "wheel-up" && event.button !== "wheel-down") return;
		// The program did not ask for the mouse: the wheel goes through what the pane showed before.
		const history = terminal.buffer.active.baseY;
		this.#scroll = Math.max(0, Math.min(history, this.#scroll + (event.button === "wheel-up" ? 3 : -3)));
		this.#changed();
	}

	resize(columns: number, rows: number): void {
		this.#room = { columns, rows };
		if (this.#sizing) void this.#size();
	}

	close(): void {
		this.#leave.resolve();
	}

	get #open(): boolean {
		return this.#control !== undefined && this.#terminal !== undefined;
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

	/** Typing brings the view back to the live screen. */
	#follow(): void {
		if (this.#scroll === 0) return;
		this.#scroll = 0;
		this.#changed();
	}

	async #run(): Promise<void> {
		const binary = $which("tmux");
		if (!binary) throw new Error(MISSING);
		await checkVersion(binary);
		const target = this.#target;
		const [facts = "", ...rest] = (
			await tmux(
				target.server,
				commandLine(
					["display-message", "-p", "-t", tmuxTarget(target), formatOf(FACTS)],
					["show-options", "-wqv", "-t", target.window, "window-size"],
					["display-message", "-p", "-t", target.window, `#{${SIZED_BY}}`],
				),
			)
		).split("\n");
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
		const [ownSize = "", sizedBy = ""] = rest;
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
		try {
			// A window of this pane alone takes Home's size, unless the user gave it one of their own.
			this.#sizing = known.window_panes === "1" && (ownSize === "" || sizedBy !== "");
			if (this.#sizing) await Promise.race([this.#size(), ended]);
			await Promise.race([this.#picture(true), ended]);
			await Promise.race([this.#leave.promise, ended]);
		} catch (error) {
			if (this.#terminal) return;
			throw error;
		} finally {
			this.#leave.resolve();
			this.#terminal = undefined;
			this.#keys = [];
			await this.#end(control);
		}
	}

	/** Puts back the size of the window, if this Home set it, and ends the client. */
	async #end(control: TmuxControl): Promise<void> {
		const ids = this.#ids;
		if (this.#sizing && ids) {
			const window = ids.window;
			const unsize = commandText(
				["set-option", "-wu", "-t", window, "window-size"],
				["set-option", "-wu", "-t", window, SIZED_BY],
			);
			await tmux(this.#target.server, [
				"if-shell",
				"-F",
				"-t",
				window,
				`#{==:#{${SIZED_BY}},${process.pid}}`,
				unsize,
			]).catch(error => logger.debug("Could not put back the size of a tmux window", { error: String(error) }));
		}
		await control.close();
	}

	/** The window of this pane alone, at Home's size, marked as sized by this Home. */
	async #size(): Promise<void> {
		const { window } = this.#ids!;
		const { columns, rows } = this.#room;
		await this.#control!.send(
			commandText(
				["resize-window", "-t", window, "-x", String(columns), "-y", String(rows)],
				["set-option", "-w", "-t", window, SIZED_BY, String(process.pid)],
			),
			commands(2),
		);
	}

	/**
	 * A new picture of the pane, in one command line: what the pane wrote before tmux ran it is in the picture, what it
	 * writes after comes as output. The first one also pauses the session's other panes and subscribes to whether this
	 * one still runs its program; one after a pause lets the pane go on.
	 */
	async #picture(first = false): Promise<void> {
		if (this.#picturing) {
			this.#again = true;
			return;
		}
		const control = this.#control!;
		const ids = this.#ids!;
		this.#picturing = true;
		const target = quote(ids.target);
		const lines = [
			`display-message -p -t ${target} ${quote(formatOf(PICTURE))}`,
			`capture-pane -p -e -N -S - -E - -t ${target}`,
			`capture-pane -p -e -N -a -q -t ${target}`,
		];
		if (first) {
			lines.push(`refresh-client -B ${quote(`${SUBSCRIPTION}:${ids.pane}:#{pane_dead} #{pane_pid}`)}`);
			const panes = await tmux(this.#target.server, ["list-panes", "-s", "-t", ids.session, "-F", "#{pane_id}"]);
			const others = panes.split("\n").filter(pane => pane && pane !== ids.pane);
			for (const pane of others) this.#paused.add(pane);
			if (others.length > 0)
				lines.push(`refresh-client ${others.map(pane => `-A ${quote(`${pane}:pause`)}`).join(" ")}`);
		}
		if (this.#paused.has(ids.pane)) lines.push(`refresh-client -A ${quote(`${ids.pane}:continue`)}`);
		const replies = await control.send(lines.join(" ; "), commands(lines.length));
		try {
			if (replies.length < lines.length || replies.some(reply => !reply.ok)) throw new Error(CHANGED);
			const [facts, main, saved] = replies;
			const picture = fieldsOf(PICTURE, facts!.lines[0] ?? "");
			if (picture.pid !== this.#target.pid || picture.pane_pid !== ids.pid) throw new Error(CHANGED);
			this.#paused.delete(ids.pane);
			this.#terminal = screenOf(picture, main!.lines, saved!.lines);
			this.#changed();
		} catch (error) {
			this.#leave.reject(error);
			throw error;
		} finally {
			this.#picturing = false;
		}
		if (this.#again) {
			this.#again = false;
			await this.#picture();
		}
		this.#flush();
	}

	#output(pane: string, data: Uint8Array): void {
		const ids = this.#ids;
		if (!ids) return;
		if (pane !== ids.pane) {
			// Another pane of the session: tmux would keep its output for Home; paused, it runs on unhindered.
			if (this.#paused.has(pane)) return;
			this.#paused.add(pane);
			void this.#control?.send(`refresh-client -A ${quote(`${pane}:pause`)}`, commands(1));
			return;
		}
		if (this.#picturing || !this.#terminal) return;
		this.#terminal.write(data);
		this.#changed();
	}

	#notice(line: string): void {
		const ids = this.#ids;
		if (!ids) return;
		const [kind = "", first = ""] = line.split(" ");
		if (kind === "%pause" && first === ids.pane) {
			// Home fell behind: tmux dropped what it had not sent, and a new picture takes its place.
			this.#paused.add(ids.pane);
			void this.#picture().catch(() => undefined);
		} else if (kind === "%layout-change" && first === ids.window) void this.#picture().catch(() => undefined);
		else if ((kind === "%window-close" || kind === "%unlinked-window-close") && first === ids.window)
			this.#leave.resolve();
		// detach-on-destroy off moves a client whose session ended to another session.
		else if (kind === "%session-changed" && first !== ids.session) this.#leave.resolve();
		else if (kind === "%subscription-changed" && first === SUBSCRIPTION) {
			const [dead = "", pid = ""] = line.slice(line.indexOf(" : ") + 3).split(" ");
			if (dead === "1" || pid !== ids.pid) this.#leave.resolve();
		} else if (kind === "%exit") this.#leave.resolve();
	}

	/** Sends what was typed, as one command, while the pane still runs the program that was opened. */
	#flush(): void {
		if (this.#sending || this.#picturing || this.#keys.length === 0 || !this.#ids) return;
		const keys = this.#keys.splice(0);
		const ids = this.#ids;
		this.#sending = true;
		void this.#typed(`send-keys -t ${quote(ids.target)} ${keys.map(quote).join(" ")}`, 1).finally(() => {
			this.#sending = false;
			this.#flush();
		});
	}

	/**
	 * Runs `command`, of `count` commands, if the pane at the same place still runs the program Home opened; else, and
	 * when it fails, Home goes back. What was typed for the pane never reaches another.
	 */
	async #typed(command: string, count: number): Promise<void> {
		const ids = this.#ids;
		const control = this.#control;
		if (!ids || !control || !this.#open) return;
		const guard = [
			"if-shell",
			"-F",
			"-t",
			ids.target,
			`#{==:#{pane_pid},${ids.pid}}`,
			command,
			`display-message -p ${CHANGED_SIGN}`,
		];
		const replies = await control
			.send(commandText(guard), replies => {
				if (replies.length === 1) return replies[0]!.ok;
				const [, answer] = replies;
				return answer!.ok && answer!.lines[0] !== CHANGED_SIGN && replies.length < count + 1 && replies.at(-1)!.ok;
			})
			.catch(() => []);
		const failed = replies.length === 0 || replies.some(reply => !reply.ok) || replies[1]?.lines[0] === CHANGED_SIGN;
		if (failed) this.#leave.resolve();
	}
}
