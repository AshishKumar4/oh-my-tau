/**
 * A selection of what a pane shows and showed before, as a terminal makes one: from cell to cell across lines, by
 * words or by lines, or a block. It holds on to the lines of the pane's terminal, which move along as the screen
 * scrolls, so it stays on its text while output comes; and it copies that text as tmux does.
 */
import { wordAt } from "@oh-my-pi/pi-tui/text/words";
import type { BufferLine, BufferView } from "@oh-my-pi/pi-utils/vterm";

/** What a press selects, and a drag from there goes on by: one click a cell, two a word, three a line. */
export type Unit = "cell" | "word" | "line";

/** Columns `[start, end)` of `line`. */
export interface Span {
	readonly line: BufferLine;
	readonly start: number;
	readonly end: number;
}

/** Where a selection is in a buffer: lines `first` to `last`, from column `start` of the first to `end` of the last. */
export interface Range {
	readonly first: number;
	readonly start: number;
	readonly last: number;
	readonly end: number;
	/** The same columns of each line in between, as an Alt+drag selects them. */
	readonly block: boolean;
}

/** Where `line` is in `buffer`, looked for from `hint` outward, as lines move a little at a time; -1 once it is gone. */
export function locate(buffer: BufferView, line: BufferLine, hint: number): number {
	const length = buffer.length;
	const from = Math.max(0, Math.min(length - 1, hint));
	for (let distance = 0; distance < length; distance++) {
		const below = from + distance;
		const above = from - distance;
		if (below >= length && above < 0) break;
		if (below < length && buffer.getLine(below) === line) return below;
		if (above >= 0 && buffer.getLine(above) === line) return above;
	}
	return -1;
}

/** The columns of the character at `col` of `line`: both of a wide one. */
function cellAt(line: BufferLine, col: number): [number, number] {
	const width = line.cells[col]?.width ?? 1;
	if (width === 0) return [col - 1, col + 1];
	return [col, col + Math.max(1, width)];
}

/** The span of `unit` at column `col` of `line`: the character there, its word, or the whole line. */
export function spanAt(line: BufferLine, col: number, unit: Unit): Span {
	if (unit === "line") return { line, start: 0, end: line.length };
	const [start, end] = cellAt(line, Math.max(0, Math.min(line.length - 1, col)));
	if (unit === "cell") return { line, start, end };
	// The line's text, and where in it the character of each column begins.
	let text = "";
	const offsets: number[] = [];
	for (const [column, cell] of line.cells.entries()) {
		offsets[column] = cell.width === 0 && column > 0 ? offsets[column - 1]! : text.length;
		if (cell.width !== 0) text += cell.chars || " ";
	}
	offsets[line.length] = text.length;
	const [first, after] = wordAt(text, offsets[start]!);
	let left = start;
	while (left > 0 && offsets[left - 1]! >= first) left--;
	let right = end;
	while (right < line.length && offsets[right]! < after) right = cellAt(line, right)[1];
	return { line, start: left, end: right };
}

/** The range from `anchor` to `focus`, lines `a` and `f` of the buffer, whichever comes first; with `block`, columns. */
export function rangeOf(anchor: Span, a: number, focus: Span, f: number, block: boolean): Range {
	if (block || a === f)
		return {
			first: Math.min(a, f),
			last: Math.max(a, f),
			start: Math.min(anchor.start, focus.start),
			end: Math.max(anchor.end, focus.end),
			block,
		};
	return a < f
		? { first: a, start: anchor.start, last: f, end: focus.end, block }
		: { first: f, start: focus.start, last: a, end: anchor.end, block };
}

/** The columns of line `index` that `range` covers, whole wide characters; none when it covers none. */
export function markOf(range: Range, index: number, line: BufferLine): [number, number] | undefined {
	if (index < range.first || index > range.last) return undefined;
	const start = range.block || index === range.first ? range.start : 0;
	const end = range.block || index === range.last ? range.end : line.length;
	if (start >= end) return undefined;
	// A block edge may cut a wide character of this line: it is in, as a whole.
	return [cellAt(line, start)[0], cellAt(line, end - 1)[1]];
}

/**
 * The text `range` covers, as tmux copies it: the blanks at the end of each line go, a line the program wrote wider
 * than the pane is one line again, and a wide character is one character.
 */
export function textOf(lineAt: (index: number) => BufferLine | undefined, range: Range): string {
	let text = "";
	for (let index = range.first; index <= range.last; index++) {
		const line = lineAt(index);
		const columns = line && markOf(range, index, line);
		const piece = columns ? line.translateToString(false, columns[0], columns[1]) : "";
		const next = lineAt(index + 1);
		const wraps = !range.block && index < range.last && next?.isWrapped === true && columns?.[1] === line?.length;
		if (wraps) text += piece;
		else text += `${piece.replace(/ +$/, "")}${index < range.last ? "\n" : ""}`;
	}
	return text;
}
