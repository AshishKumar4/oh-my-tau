/**
 * Pictures of tmux panes: what tmux shows of a pane, read with `capture-pane` and a line of its facts, written onto a
 * terminal of Home's own that goes on from there with what the pane writes.
 */
import { logger } from "@oh-my-pi/pi-utils";
import { cellSgr, Terminal, tmuxWidth, VS16 } from "@oh-my-pi/pi-utils/vterm";
import { quote, recordFormat, recordsOf } from "./tmux-server";

const RESET = "\x1b[0m";
/** Shift out to the line drawing of G1, and in again. */
const SO = "\x0e";
const SI = "\x0f";

/** What a picture of the pane holds besides its rows, in this order. */
export const PICTURE = [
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

/** `keys` as the first record tmux printed in `text` of a {@link formatOf} of them; none it did not print, empty. */
export function fieldsOf<const K extends readonly string[]>(keys: K, text: string): Record<K[number], string> {
	return namedOf(keys, recordsOf(text)[0] ?? []);
}

/** `keys` as each record tmux printed in `text` of a {@link formatOf} of them, a pane each. */
export function allFieldsOf<const K extends readonly string[]>(keys: K, text: string): Record<K[number], string>[] {
	return recordsOf(text).map(values => namedOf(keys, values));
}

/** The words of a record of `keys`, by their keys. */
export function namedOf<const K extends readonly string[]>(
	keys: K,
	values: readonly string[],
): Record<K[number], string> {
	return Object.fromEntries(keys.map((key, at) => [key, values[at] ?? ""])) as Record<K[number], string>;
}

/** The format that prints `keys` as one record, which {@link fieldsOf} reads. */
export function formatOf(keys: readonly string[]): string {
	return recordFormat(keys);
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

/**
 * The commands of a picture of the pane `target`, in one line: its facts, its rows from the history on, the normal
 * screen while the alternate one is on, and the same rows as the lines the program wrote, which tells the wraps.
 */
export function pictureCommands(target: string): string[] {
	const quoted = quote(target);
	return [
		`display-message -p -t ${quoted} ${quote(formatOf(PICTURE))}`,
		`capture-pane -p -e -N -S - -E - -t ${quoted}`,
		`capture-pane -p -e -N -a -q -t ${quoted}`,
		`capture-pane -p -J -S - -E - -t ${quoted}`,
	];
}
