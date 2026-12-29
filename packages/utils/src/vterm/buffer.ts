/** Cell rendition tracked by the virtual terminal. */
export interface CellAttributes {
	bold: boolean;
	dim: boolean;
	italic: boolean;
	/** 0 none, 1 single, 2 double, 3 curly, 4 dotted, 5 dashed. */
	underline: number;
	blink: boolean;
	inverse: boolean;
	invisible: boolean;
	strikethrough: boolean;
	overline: boolean;
	/** Colors: mode 0 the default, 1 a palette index, 2 packed RGB. */
	fgMode: 0 | 1 | 2;
	fg: number;
	bgMode: 0 | 1 | 2;
	bg: number;
	/** The underline's own color; mode 0 draws it in the text's. */
	ulMode: 0 | 1 | 2;
	ul: number;
}

/**
 * A terminal grid cell. Cells written by the terminal are frozen and may be
 * shared between grid positions (blank cells, repeated ASCII glyphs), so the
 * type is readonly: replace a cell instead of mutating it.
 */
export interface CellData {
	readonly chars: string;
	readonly width: number;
	readonly attrs: Readonly<CellAttributes>;
}

/** Creates the default rendition. */
export function defaultAttributes(): CellAttributes {
	return {
		bold: false,
		dim: false,
		italic: false,
		underline: 0,
		blink: false,
		inverse: false,
		invisible: false,
		strikethrough: false,
		overline: false,
		fgMode: 0,
		fg: 0,
		bgMode: 0,
		bg: 0,
		ulMode: 0,
		ul: 0,
	};
}

/** Frozen default rendition shared by every unstyled cell. */
export const DEFAULT_CELL_ATTRIBUTES: Readonly<CellAttributes> = Object.freeze(defaultAttributes());

const sharedBlankCells = new WeakMap<Readonly<CellAttributes>, CellData>();

/**
 * Returns the frozen empty cell shared by every blank position with `attrs`.
 * Frozen renditions are interned; a mutable one is snapshotted first.
 */
export function sharedBlankCell(attrs: Readonly<CellAttributes> = DEFAULT_CELL_ATTRIBUTES): CellData {
	if (!Object.isFrozen(attrs)) return Object.freeze({ chars: "", width: 1, attrs: Object.freeze({ ...attrs }) });
	let cell = sharedBlankCells.get(attrs);
	if (!cell) {
		cell = Object.freeze({ chars: "", width: 1, attrs });
		sharedBlankCells.set(attrs, cell);
	}
	return cell;
}

/** Proposed xterm-compatible cell readback object. */
export class BufferCell {
	#cell: CellData = sharedBlankCell();

	/** Reuses this object for another grid cell. */
	setFrom(cell: CellData): this {
		this.#cell = cell;
		return this;
	}

	/** Returns the grapheme stored in this cell. */
	getChars(): string {
		return this.#cell.chars;
	}

	/** Returns the cell width, with zero denoting a wide-cell continuation. */
	getWidth(): number {
		return this.#cell.width;
	}

	/** Returns the packed foreground palette index or RGB value. */
	getFgColor(): number {
		return this.#cell.attrs.fg;
	}

	/** Returns the packed background palette index or RGB value. */
	getBgColor(): number {
		return this.#cell.attrs.bg;
	}

	/** Reports bold rendition. */
	isBold(): number {
		return Number(this.#cell.attrs.bold);
	}

	/** Reports dim rendition. */
	isDim(): number {
		return Number(this.#cell.attrs.dim);
	}

	/** Reports italic rendition. */
	isItalic(): number {
		return Number(this.#cell.attrs.italic);
	}

	/** Reports underline rendition: 0 none, else its style (1 single, 2 double, 3 curly, 4 dotted, 5 dashed). */
	isUnderline(): number {
		return this.#cell.attrs.underline;
	}

	/** Reports blink rendition. */
	isBlink(): number {
		return Number(this.#cell.attrs.blink);
	}

	/** Reports concealed (invisible) rendition. */
	isInvisible(): number {
		return Number(this.#cell.attrs.invisible);
	}

	/** Returns the packed underline palette index or RGB value. */
	getUnderlineColor(): number {
		return this.#cell.attrs.ul;
	}

	/** Reports an underline color of its own: 0 none, 1 palette, 2 RGB. */
	getUnderlineColorMode(): number {
		return this.#cell.attrs.ulMode;
	}

	/** Reports inverse rendition. */
	isInverse(): number {
		return Number(this.#cell.attrs.inverse);
	}

	/** Reports strikethrough rendition. */
	isStrikethrough(): number {
		return Number(this.#cell.attrs.strikethrough);
	}

	/** Reports overline rendition. */
	isOverline(): number {
		return Number(this.#cell.attrs.overline);
	}

	/** Reports a true-color foreground. */
	isFgRGB(): boolean {
		return this.#cell.attrs.fgMode === 2;
	}

	/** Reports a true-color background. */
	isBgRGB(): boolean {
		return this.#cell.attrs.bgMode === 2;
	}

	/** Reports a palette foreground. */
	isFgPalette(): boolean {
		return this.#cell.attrs.fgMode === 1;
	}

	/** Reports a palette background. */
	isBgPalette(): boolean {
		return this.#cell.attrs.bgMode === 1;
	}
}

/** One physical row in a terminal buffer. */
export class BufferLine {
	cells: CellData[];
	isWrapped = false;
	/**
	 * How many columns from the left were ever written, as tmux counts them (`cellused`): erasing a whole line resets
	 * it, erasing part of one does not. tmux moves only lines written so into history as it clears the screen.
	 */
	used = 0;

	constructor(columns: number, attrs: Readonly<CellAttributes> = DEFAULT_CELL_ATTRIBUTES) {
		const blank = sharedBlankCell(attrs);
		this.cells = Array.from({ length: columns }, () => blank);
	}

	/** The line as it is now, which later output leaves alone. */
	snapshot(): BufferLine {
		const line = new BufferLine(0);
		line.cells = this.cells.slice();
		line.isWrapped = this.isWrapped;
		line.used = this.used;
		return line;
	}

	/** Number of grid columns in the line. */
	get length(): number {
		return this.cells.length;
	}

	/** Reads a cell, optionally reusing the caller's object. */
	getCell(column: number, cell = new BufferCell()): BufferCell | undefined {
		const value = this.cells[column];
		return value ? cell.setFrom(value) : undefined;
	}

	/** Converts a column range to text. */
	translateToString(trimRight = false, startColumn = 0, endColumn = this.cells.length): string {
		const start = Math.max(0, startColumn);
		let end = Math.min(endColumn, this.cells.length);
		if (trimRight) {
			while (end > start && !this.cells[end - 1]!.chars) end--;
		}
		let text = "";
		for (let column = start; column < end; column++) {
			const cell = this.cells[column]!;
			if (cell.width !== 0) text += cell.chars || " ";
		}
		return text;
	}
}

/** Storage backing one terminal screen and its history. */
export interface BufferState {
	lines: BufferLine[];
	/** Lines dropped from the top since the buffer began: `lines[i]` is the `trimmed + i`th line it held. */
	trimmed: number;
	baseY: number;
	viewportY: number;
	cursorX: number;
	cursorY: number;
}

/** Public xterm-compatible view over a buffer state. */
export class BufferView {
	constructor(private readonly state: () => BufferState) {}

	/** Number of physical lines, including scrollback. */
	get length(): number {
		return this.state().lines.length;
	}

	/**
	 * Lines dropped from the top since the buffer began, as history ran over or was cleared: line `getLine(i)` is the
	 * `trimmed + i`th the buffer ever held. Not in xterm: a reader that numbers lines keeps them apart by it.
	 */
	get trimmed(): number {
		return this.state().trimmed;
	}

	/** First row of the live screen in the full buffer. */
	get baseY(): number {
		return this.state().baseY;
	}

	/** First row currently exposed by the viewport. */
	get viewportY(): number {
		return this.state().viewportY;
	}

	/** Cursor column in the live screen. */
	get cursorX(): number {
		return this.state().cursorX;
	}

	/** Cursor row in the live screen. */
	get cursorY(): number {
		return this.state().cursorY;
	}

	/** Reads a physical buffer line. */
	getLine(row: number): BufferLine | undefined {
		return this.state().lines[row];
	}

	/** Creates a reusable empty cell readback object. */
	getNullCell(): BufferCell {
		return new BufferCell();
	}
}
