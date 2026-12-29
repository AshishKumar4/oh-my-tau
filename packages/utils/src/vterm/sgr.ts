/** Cells of the virtual terminal back as styled text: SGR sequences and characters. */
import { BufferCell, type BufferLine, type CellAttributes } from "./buffer";

export interface SgrOptions {
	/** The terminal draws `CSI 4:3 m` curly underlines and `CSI 58` underline colors; else every underline is plain. */
	readonly styledUnderlines?: boolean;
}

const RESET = "\x1b[0m";

function colorCodes(codes: string[], base: number, mode: number, color: number): void {
	if (mode === 2) codes.push(`${base};2;${(color >> 16) & 0xff};${(color >> 8) & 0xff};${color & 0xff}`);
	else if (mode === 1) codes.push(`${base};5;${color}`);
}

/** The SGR that draws a cell's rendition after a reset; "" for a plain cell. */
export function cellSgr(cell: BufferCell, options: SgrOptions = {}): string {
	const codes: string[] = [];
	if (cell.isBold()) codes.push("1");
	if (cell.isDim()) codes.push("2");
	if (cell.isItalic()) codes.push("3");
	const underline = cell.isUnderline();
	if (underline) codes.push(underline > 1 && options.styledUnderlines ? `4:${underline}` : "4");
	if (cell.isBlink()) codes.push("5");
	if (cell.isInverse()) codes.push("7");
	if (cell.isInvisible()) codes.push("8");
	if (cell.isStrikethrough()) codes.push("9");
	if (cell.isOverline()) codes.push("53");
	colorCodes(codes, 38, cell.isFgRGB() ? 2 : cell.isFgPalette() ? 1 : 0, cell.getFgColor());
	colorCodes(codes, 48, cell.isBgRGB() ? 2 : cell.isBgPalette() ? 1 : 0, cell.getBgColor());
	// The underline color is the rendition's also while no underline shows it.
	if (options.styledUnderlines) colorCodes(codes, 58, cell.getUnderlineColorMode(), cell.getUnderlineColor());
	return codes.length > 0 ? `\x1b[${codes.join(";")}m` : "";
}

/** {@link cellSgr} of each rendition, which cells share: a screen holds few of them, and draws them again and again. */
const sgrs = [new WeakMap<Readonly<CellAttributes>, string>(), new WeakMap<Readonly<CellAttributes>, string>()];

function renditionSgr(attrs: Readonly<CellAttributes>, cell: BufferCell, options: SgrOptions): string {
	const known = sgrs[Number(options.styledUnderlines ?? false)]!;
	let sgr = known.get(attrs);
	if (sgr === undefined) {
		sgr = cellSgr(cell, options);
		if (Object.isFrozen(attrs)) known.set(attrs, sgr);
	}
	return sgr;
}

/** Whether a blank cell still shows: a background, reverse video or a line through or along it. */
function showsBlank(cell: BufferCell): boolean {
	return (
		cell.isBgRGB() ||
		cell.isBgPalette() ||
		cell.isInverse() !== 0 ||
		cell.isUnderline() !== 0 ||
		cell.isStrikethrough() !== 0 ||
		cell.isOverline() !== 0
	);
}

/** Columns `[start, end)` of a row drawn in the rendition `sgr` in place of their own, as a selection is. */
export interface RowMark {
	readonly start: number;
	readonly end: number;
	readonly sgr: string;
}

/**
 * The cells `[start, end)` of a row as styled text, each change of style after a reset, the first too, and the cells
 * at the end that show nothing dropped. A wide character counts its two columns; one cut at either edge is a blank.
 * Cells of `mark` take its rendition, and show even blank.
 */
export function styledRow(
	line: BufferLine,
	options: SgrOptions = {},
	start = 0,
	end = line.length,
	cell = new BufferCell(),
	mark?: RowMark,
): string {
	let rendered = "";
	let pending = "";
	// Each row begins with a reset: it carries nothing of the row before.
	let style: string | undefined;
	for (let column = start; column < end;) {
		const data = line.cells[column];
		if (!data) break;
		cell.setFrom(data);
		const width = data.width;
		// A wide character's right half, or one whose right half the end cuts off.
		const cut = width === 0 || (width === 2 && column + 1 >= end);
		const chars = cut ? " " : cell.getChars() || " ";
		const marked = mark !== undefined && column >= mark.start && column < mark.end;
		const next = marked ? mark.sgr : renditionSgr(data.attrs, cell, options);
		if (next !== style) {
			pending += `${RESET}${next}`;
			style = next;
		}
		pending += chars;
		if (chars !== " " || marked || showsBlank(cell)) {
			rendered += pending;
			pending = "";
		}
		column += cut ? 1 : Math.max(1, width);
	}
	return rendered;
}
