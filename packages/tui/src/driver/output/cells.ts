/**
 * A normalized row as the cells it puts on screen, and the bytes that turn one such row into another by drawing only
 * the columns between the first and the last that differ.
 */
import { tmuxWidth } from "@oh-my-pi/pi-utils/vterm/tmux-text";
import { SgrState, sgrParams } from "../../text/ansi";
import { pieces, widthEpoch } from "../../text/width";
import { ERASE_LINE_RIGHT, SGR_RESET } from "./ansi";

/** The second column of a wide grapheme. */
const TAIL = "\u0001";
/** A column the row leaves erased: past its text, or a blank it ends in that nothing makes visible. */
const ERASED = "";
/** A regional indicator, of which two make a flag. */
const REGIONAL = /^[\u{1F1E6}-\u{1F1FF}]/u;
const HYPERLINK_OPEN = "\x1b]8;";
const HYPERLINK_CLOSE = "\x1b]8;;\x1b\\";

/** What a row shows in each of its columns, and where in its text each column's grapheme is. */
export interface RowCells {
	readonly text: string;
	/** The grapheme of each column, `TAIL` for the second of a wide one, `ERASED` for one the row leaves erased. */
	readonly glyphs: readonly string[];
	/**
	 * How each column looks: the style and link in effect there, as the escapes that set them again. A blank that
	 * nothing makes visible looks as no style at all, which is how an erased cell looks.
	 */
	readonly looks: readonly string[];
	/** The escapes in effect at each column, which draw the text from there on as the whole row would. */
	readonly opens: readonly string[];
	/** The link open where each column's grapheme ends in `text`, escapes within it counted; "" for none. */
	readonly links: readonly string[];
	/** Where each column's grapheme starts in `text`, and where it ends. */
	readonly starts: readonly number[];
	readonly ends: readonly number[];
	/** Whether some terminal draws the grapheme of each column wider or narrower than it is counted here. */
	readonly unsure: readonly boolean[];
}

/** Marks that every terminal puts on the character before them: those that space nothing, but variation selectors. */
const MARKS = /^(?:(?![\u{fe00}-\u{fe0f}\u{e0100}-\u{e01ef}])\p{Mn})*$/u;

/**
 * Whether every terminal draws `glyph` `width` columns wide: one codepoint, with marks on it at most, of a width the
 * tables of terminals and tmux agree on (not one tmux widens, nor a soft hyphen). Joined emoji and skin tones are not,
 * nor characters of ambiguous width, which count narrow here as all widths do, but which a terminal set so draws wide:
 * what follows one on its row is drawn from it on, as the whole row would.
 */
function isSure(glyph: string, width: number, ambiguousNarrow: boolean): boolean {
	if (glyph.length === 1 && glyph < "\u00a0") return true;
	const codepoint = glyph.codePointAt(0)!;
	const base = String.fromCodePoint(codepoint);
	const isAmbiguous =
		!ambiguousNarrow &&
		Bun.stringWidth(base, { ambiguousIsNarrow: false }) !== Bun.stringWidth(base, { ambiguousIsNarrow: true });
	return !isAmbiguous && MARKS.test(glyph.slice(base.length)) && tmuxWidth(codepoint) === width;
}

/** The link an OSC 8 sequence opens, as the sequence itself, or "" for one that closes it. */
function linkOf(sequence: string): string {
	const params = sequence.indexOf(";", HYPERLINK_OPEN.length);
	const terminator = sequence.endsWith("\x07") ? 1 : 2;
	return params >= 0 && params + 1 < sequence.length - terminator ? sequence : "";
}

/**
 * The cells of normalized row `text`, `width` wide; undefined for one holding escapes other than SGR and OSC 8,
 * whose effects only the whole row redraws as they were.
 */
export function rowCells(text: string, width: number, ambiguousNarrow = false): RowCells | undefined {
	const glyphs: string[] = [];
	const looks: string[] = [];
	const opens: string[] = [];
	const links: string[] = [];
	const starts: number[] = [];
	const ends: number[] = [];
	const state = new SgrState();
	let link = "";
	let open = "";
	let blank = "";
	let at = 0;
	for (const piece of pieces(text)) {
		const start = at;
		at += piece.text.length;
		if (piece.escape) {
			const params = sgrParams(piece.text);
			// What the state cannot tell, only the whole row draws as it was.
			if (params !== undefined) {
				if (!state.apply(params)) return undefined;
			} else if (piece.text.startsWith(HYPERLINK_OPEN)) link = linkOf(piece.text);
			else return undefined;
			open = `${state.open()}${link}`;
			blank = state.marksBlank || link ? open : "";
			continue;
		}
		if (piece.width === 0 || piece.text.startsWith("\x1b")) {
			// A mark that joins the grapheme before it; one with none before, or sized text, is drawn whole.
			const last = glyphs.length - 1;
			if (last < 0 || piece.text.startsWith("\x1b") || glyphs[last] === TAIL) return undefined;
			// Escapes between the two are within the grapheme's text now: so is a link they open. A blank with a mark on
			// it is a blank no more: its colors show.
			glyphs[last] += piece.text;
			looks[last] = opens[last]!;
			links[last] = link;
			ends[last] = at;
			continue;
		}
		if (piece.width > 2) return undefined;
		glyphs.push(piece.text);
		looks.push(piece.text === " " ? blank : open);
		opens.push(open);
		links.push(link);
		starts.push(start);
		ends.push(at);
		if (piece.width === 2) {
			glyphs.push(TAIL);
			looks.push(open);
			opens.push(open);
			links.push(link);
			starts.push(start);
			ends.push(at);
		}
	}
	const unsure = glyphs.map(
		(glyph, column) => glyph !== TAIL && !isSure(glyph, glyphs[column + 1] === TAIL ? 2 : 1, ambiguousNarrow),
	);
	// As the whole row is drawn: the blanks it ends in that show nothing are erased, with what is past its text.
	let end = glyphs.length;
	while (end > 0 && glyphs[end - 1] === " " && looks[end - 1] === "") end--;
	for (let column = end; column < width; column++) {
		glyphs[column] = ERASED;
		looks[column] = "";
		opens[column] = links[column] = "";
		unsure[column] = false;
		starts[column] = ends[column] = text.length;
	}
	return { text, glyphs, looks, opens, links, starts, ends, unsure };
}

const same = (before: RowCells, after: RowCells, column: number) =>
	before.glyphs[column] === after.glyphs[column] && before.looks[column] === after.looks[column];

/**
 * The bytes that turn row `before` into `after` where the cursor's row shows it: `at` moves the cursor to a column of
 * that row, then the columns from the first that differs to the last are drawn as the whole row would draw them, then
 * an erase where only blanks follow. "" when they look the same.
 */
export function changedColumns(before: RowCells, after: RowCells, at: (column: number) => string): string {
	const width = after.glyphs.length;
	let first = 0;
	while (first < width && same(before, after, first)) first++;
	if (first === width) return "";
	// Both columns of a wide grapheme look alike, so neither end parts one: what is drawn holds it whole.
	let last = width - 1;
	while (same(before, after, last)) last--;
	// A terminal may draw a grapheme wider or narrower than counted, which moves all after it, past the screen's edge
	// too, where the last column holds what came last: what changed is drawn from the first such on, where the columns
	// before it are sure. One within what changed may move all after it otherwise than before; and what is drawn may
	// reach the edge, moved as far as the graphemes before it may move it, each of its characters two columns at most:
	// then on to the end of the row, as the whole row would. Else what follows stays where it was drawn, moved as it was.
	const isUnsure = (column: number) => after.unsure[column] === true || before.unsure[column] === true;
	const unsure = after.unsure.findIndex((_, column) => isUnsure(column));
	if (unsure >= 0 && unsure <= last) {
		let moves = false;
		let reach = last;
		for (let column = unsure; column <= last; column++) {
			if (column >= first) moves ||= isUnsure(column);
			const glyph = after.glyphs[column]!;
			if (after.unsure[column]) reach += 2 * [...glyph].length - (after.glyphs[column + 1] === TAIL ? 2 : 1);
		}
		first = Math.min(first, unsure);
		if (moves || reach >= width - 1) last = width - 1;
	}
	// A flag joins into one grapheme only after a cell drawn just before it (kitty leaves it two after an erased
	// cell): it is drawn after the column before it, as in the whole row.
	if (first > 0 && REGIONAL.test(after.glyphs[first]!)) first -= after.glyphs[first - 1] === TAIL ? 2 : 1;
	// The columns the row leaves erased are erased all, as the whole row would, when what changed reaches them.
	let blanks = width;
	while (blanks > 0 && after.glyphs[blanks - 1] === ERASED) blanks--;
	const erases = last >= blanks;
	const end = erases ? blanks - 1 : last;
	let out = at(erases ? Math.min(first, blanks) : first);
	if (end >= first) {
		const drawn = `${after.opens[first]}${after.text.slice(after.starts[first], after.ends[end])}`;
		out += drawn;
		if (drawn.includes("\x1b[")) out += SGR_RESET;
		if (after.links[end]) out += HYPERLINK_CLOSE;
	}
	return erases ? `${out}${ERASE_LINE_RIGHT}` : out;
}

/**
 * The cells of the rows a screen shows, by normalized text: a row that stays from one frame to the next is read once.
 * Only the rows of the frame before are kept, and only while the width, the probe of ambiguous widths and the width
 * tables ({@link widthEpoch}) hold.
 */
export class RowCellCache {
	#rows = new Map<string, RowCells | undefined>();
	#previous = new Map<string, RowCells | undefined>();
	#width = -1;
	#ambiguousNarrow = false;
	#epoch = -1;

	/** A frame `width` wide, drawn on a terminal that draws characters of ambiguous width narrow or not. */
	begin(width: number, ambiguousNarrow: boolean): void {
		const epoch = widthEpoch();
		const holds = width === this.#width && ambiguousNarrow === this.#ambiguousNarrow && epoch === this.#epoch;
		this.#previous = holds ? this.#rows : new Map();
		this.#rows = new Map();
		this.#width = width;
		this.#ambiguousNarrow = ambiguousNarrow;
		this.#epoch = epoch;
	}

	/** The cells of normalized row `text`, as {@link rowCells} reads them. */
	of(text: string): RowCells | undefined {
		if (this.#rows.has(text)) return this.#rows.get(text);
		const cells = this.#previous.has(text)
			? this.#previous.get(text)
			: rowCells(text, this.#width, this.#ambiguousNarrow);
		this.#rows.set(text, cells);
		return cells;
	}

	/**
	 * Row `after` drawn where the cursor's row shows `before`: only the columns that changed ({@link changedColumns},
	 * `at` placing the cursor on that row) where that is shorter than `whole`, the row drawn whole.
	 */
	over(before: string, after: string, whole: string, at: (column: number) => string): string {
		const from = this.of(before);
		const to = from && this.of(after);
		const changed = to ? changedColumns(from, to, at) : whole;
		return changed.length < whole.length ? changed : whole;
	}
}
