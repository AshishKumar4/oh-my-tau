import { segmentGraphemes } from "../graphemes";
import { HANGUL_FILLER, joining, tmuxWidth } from "./tmux-text";
import {
	BufferCell,
	BufferLine,
	type BufferState,
	BufferView,
	type CellAttributes,
	type CellData,
	DEFAULT_CELL_ATTRIBUTES,
	sharedBlankCell,
} from "./buffer";
import { cellSgr } from "./sgr";

/** Construction options supported by the headless virtual terminal. */
export interface TerminalOptions {
	cols?: number;
	rows?: number;
	scrollback?: number;
	/** Treat `\n` as `\r\n`, as xterm does: output that no PTY line discipline translated starts each line at column 0. */
	convertEol?: boolean;
	/**
	 * Whose ways to follow where terminals differ: xterm's, with text in grapheme clusters as modern terminals draw it
	 * (the default); or tmux's, for the screen of a tmux pane: text one codepoint at a time, joined as tmux joins it
	 * (`tmux-text.ts`), the cursor homed to the screen's corner by margins, and lines inserted or deleted outside the
	 * margins down to the bottom.
	 */
	emulate?: "xterm" | "tmux";
	/**
	 * As tmux's `scroll-on-clear` (on by default): whether clearing the whole normal screen moves what it shows into
	 * history first. Only where tmux's ways are followed.
	 */
	scrollOnClear?: boolean;
	allowProposedApi?: boolean;
	disableStdin?: boolean;
}

/** Disposable event subscription. */
export interface Disposable {
	dispose(): void;
}

/** What the program asked of the terminal: how keys, the mouse and pastes reach it, and how its cursor looks. */
export interface TerminalModes {
	applicationCursorKeysMode: boolean;
	applicationKeypadMode: boolean;
	bracketedPasteMode: boolean;
	sendFocusMode: boolean;
	/** The mouse events it wants: presses (`x10`), presses and releases (`vt200`), and drags or all motion too. */
	mouseTrackingMode: "none" | "x10" | "vt200" | "drag" | "any";
	/** How it wants them written. */
	mouseEncoding: "default" | "utf8" | "sgr" | "urxvt";
	cursorVisible: boolean;
	/** DECSCUSR: 0 the terminal's own; 1 and 2 a block, 3 and 4 an underline, 5 and 6 a bar, the odd ones blinking. */
	cursorStyle: number;
}

function initialModes(): TerminalModes {
	return {
		applicationCursorKeysMode: false,
		applicationKeypadMode: false,
		bracketedPasteMode: false,
		sendFocusMode: false,
		mouseTrackingMode: "none",
		mouseEncoding: "default",
		cursorVisible: true,
		cursorStyle: 0,
	};
}

/** DEC special graphics as tmux draws them (`tty-acs.c`): what these characters print as after `ESC ( 0`. */
const LINE_DRAWING: Readonly<Record<string, string>> = {
	"+": "→",
	",": "←",
	"-": "↑",
	".": "↓",
	"0": "▮",
	"`": "◆",
	a: "▒",
	b: "␉",
	c: "␌",
	d: "␍",
	e: "␊",
	f: "°",
	g: "±",
	h: "␤",
	i: "␋",
	j: "┘",
	k: "┐",
	l: "┌",
	m: "└",
	n: "┼",
	o: "⎺",
	p: "⎻",
	q: "─",
	r: "⎼",
	s: "⎽",
	t: "├",
	u: "┤",
	v: "┴",
	w: "┬",
	x: "│",
	y: "≤",
	z: "≥",
	"{": "π",
	"|": "≠",
	"}": "£",
	"~": "·",
};

const MOUSE_TRACKING: Readonly<Record<number, TerminalModes["mouseTrackingMode"]>> = {
	9: "x10",
	1000: "vt200",
	1002: "drag",
	1003: "any",
};

const MOUSE_ENCODING: Readonly<Record<number, TerminalModes["mouseEncoding"]>> = {
	1005: "utf8",
	1006: "sgr",
	1015: "urxvt",
};

/** Buffer collection exposed by the virtual terminal. */
export interface TerminalBuffers {
	readonly active: BufferView;
	readonly normal: BufferView;
	readonly alternate: BufferView;
}

interface SavedCursor {
	x: number;
	y: number;
	attrs: Readonly<CellAttributes>;
	charsets: readonly [string, string];
	shifted: boolean;
	/** DECSC keeps origin mode too. */
	origin: boolean;
}

/** Tab stops every eight columns, as a terminal starts with. */
function defaultTabs(columns: number): boolean[] {
	return Array.from({ length: columns }, (_, column) => column > 0 && column % 8 === 0);
}

/** A blank screen; `trimmed` numbers its lines past those of a buffer it takes the place of. */
function createState(columns: number, rows: number, trimmed = 0): BufferState {
	return {
		lines: Array.from({ length: rows }, () => new BufferLine(columns)),
		trimmed,
		baseY: 0,
		viewportY: 0,
		cursorX: 0,
		cursorY: 0,
	};
}

function sameAttributes(a: Readonly<CellAttributes>, b: Readonly<CellAttributes>): boolean {
	return (
		a.bold === b.bold &&
		a.dim === b.dim &&
		a.italic === b.italic &&
		a.underline === b.underline &&
		a.blink === b.blink &&
		a.inverse === b.inverse &&
		a.invisible === b.invisible &&
		a.strikethrough === b.strikethrough &&
		a.overline === b.overline &&
		a.fgMode === b.fgMode &&
		a.fg === b.fg &&
		a.bgMode === b.bgMode &&
		a.bg === b.bg &&
		a.ulMode === b.ulMode &&
		a.ul === b.ul
	);
}

/** The parts of a CSI sequence: its private marker, its parameters with their `:` sub-parameters, its intermediates. */
interface ControlSequence {
	marker: string;
	params: number[][];
	intermediates: string;
}

/** Parses what stands between `CSI` and the final byte; null when the parameters hold anything but digits. */
function parseControl(raw: string): ControlSequence | null {
	const marker = /^[<=>?]/.test(raw) ? raw[0]! : "";
	let end = raw.length;
	while (end > marker.length && raw.charCodeAt(end - 1) >= 0x20 && raw.charCodeAt(end - 1) <= 0x2f) end--;
	const body = raw.slice(marker.length, end);
	if (!/^[\d;:]*$/.test(body)) return null;
	// An empty parameter is 0, which each sequence takes for its default.
	const params = body === "" ? [] : body.split(";").map(param => param.split(":").map(Number));
	return { marker, params, intermediates: raw.slice(end) };
}

/** A color of SGR 38, 48 or 58 from its sub-parameters (`5:n` or `2:[space:]r:g:b`), and how many it took. */
function colorOf(values: readonly number[]): { mode: 1 | 2; color: number } | undefined {
	if (values[0] === 5 && values[1] !== undefined) return { mode: 1, color: values[1] & 0xff };
	if (values[0] !== 2) return undefined;
	// The colon form may name a color space before the channels.
	const channels = values.length >= 5 ? values.slice(values.length - 3) : values.slice(1, 4);
	if (channels.length < 3) return undefined;
	const [r = 0, g = 0, b = 0] = channels;
	return { mode: 2, color: ((r & 0xff) << 16) | ((g & 0xff) << 8) | (b & 0xff) };
}

/** Behavior-compatible reimplementation of @xterm/headless's used surface. */
export class Terminal {
	/** Current terminal column count. */
	cols: number;
	/** Current terminal row count. */
	rows: number;
	/** Normal, alternate, and active buffer views. */
	readonly buffer: TerminalBuffers;
	/** What the program asked of the terminal. */
	readonly modes: TerminalModes = initialModes();
	/** See {@link TerminalOptions.scrollOnClear}: tmux reads the option of the pane anew each time. */
	scrollOnClear: boolean;

	#scrollback: number;
	readonly #convertEol: boolean;
	readonly #tmux: boolean;
	#normal: BufferState;
	#alternate: BufferState;
	#active: BufferState;
	#usingAlternate = false;
	// Renditions are immutable and shared by every cell printed with them;
	// SGR builds a new frozen object instead of mutating this one.
	#attrs: Readonly<CellAttributes> = DEFAULT_CELL_ATTRIBUTES;
	// Frozen printable-ASCII cells for #attrs, indexed by char code - 0x20.
	#asciiCells: CellData[] = [];
	#asciiCellsAttrs: Readonly<CellAttributes> | undefined;
	#blankAttrs: Readonly<CellAttributes> = DEFAULT_CELL_ATTRIBUTES;
	#scrollTop = 0;
	#scrollBottom: number;
	#originMode = false;
	#autowrap = true;
	#insertMode = false;
	#pendingWrap = false;
	#saved: SavedCursor | undefined;
	/** Where 1049 saved the cursor, and the rendition any switch to the alternate screen saved, as tmux keeps them. */
	#alternateSaved: { x: number; y: number } | undefined;
	#alternateAttrs: Readonly<CellAttributes> = DEFAULT_CELL_ATTRIBUTES;
	/** G0 and G1: `B` ASCII, `0` line drawing; SO shifts to G1 and SI back. */
	#charsets: [string, string] = ["B", "B"];
	#shifted = false;
	#tabs: boolean[];
	/** The character printed last, which REP repeats while nothing else came between. */
	#last: string | undefined;
	#state: "ground" | "escape" | "intermediate" | "csi" | "string" = "ground";
	#sequence = "";
	#stringEscape = false;
	/** What began the string: `]` an OSC, `P` a DCS, `_` an APC, `^` a PM. */
	#stringKind = "";
	/** The string so far, for those who asked for strings, while it is within what one of them takes. */
	#stringBody: string | undefined;
	#stringListeners = new Set<{
		readonly listener: (kind: "osc" | "dcs", body: string) => void;
		readonly limit: number;
	}>();
	/** The most any of them takes: past it, the string is dropped as it comes. */
	#stringLimit = 0;
	#bells = 0;
	#decoder = new TextDecoder();
	#dataListeners = new Set<(data: string) => void>();
	#disposed = false;

	constructor(options: TerminalOptions = {}) {
		this.cols = Math.max(2, Math.floor(options.cols ?? 80));
		this.rows = Math.max(1, Math.floor(options.rows ?? 24));
		this.#scrollback = Math.max(0, Math.floor(options.scrollback ?? 1_000));
		this.#convertEol = options.convertEol ?? false;
		this.#tmux = options.emulate === "tmux";
		this.scrollOnClear = options.scrollOnClear ?? true;
		this.#scrollBottom = this.rows - 1;
		this.#tabs = defaultTabs(this.cols);
		this.#normal = createState(this.cols, this.rows);
		this.#alternate = createState(this.cols, this.rows);
		this.#active = this.#normal;
		const normal = new BufferView(() => this.#normal);
		const alternate = new BufferView(() => this.#alternate);
		const thisTerminal = this;
		this.buffer = {
			get active() {
				return thisTerminal.#usingAlternate ? alternate : normal;
			},
			normal,
			alternate,
		};
	}

	/** Parses terminal output and invokes the callback after the write is committed. */
	write(data: string | Uint8Array, callback?: () => void): void {
		if (this.#disposed) return;
		const text = typeof data === "string" ? data : this.#decoder.decode(data, { stream: true });
		this.#parse(text);
		if (callback) queueMicrotask(callback);
	}

	/** How many times the program rang the bell (BEL outside a string); a reader that saw fewer has news. */
	get bells(): number {
		return this.#bells;
	}

	/** The SGR that gives text written now its rendition, after a reset; "" for the plain one. */
	get rendition(): string {
		return cellSgr(new BufferCell().setFrom({ chars: "", width: 1, attrs: this.#attrs }), { styledUnderlines: true });
	}

	/**
	 * Goes on from `previous`, a terminal of the same output that this one shows a picture of: takes what no screen
	 * shows, the rendition, character sets, saved cursors and bells rung, and, unless output went missing between the
	 * two, the character REP repeats and a sequence or character only part of which came. `previous` reads no further.
	 */
	continueFrom(previous: Terminal, gap = false): void {
		this.#attrs = previous.#attrs;
		this.#bells = previous.#bells;
		this.#charsets = [...previous.#charsets];
		this.#shifted = previous.#shifted;
		this.#saved = previous.#saved;
		this.#alternateAttrs = previous.#alternateAttrs;
		// A picture of the alternate screen tells where the cursor of the normal one is saved.
		if (!this.#usingAlternate) this.#alternateSaved = previous.#alternateSaved;
		previous.dispose();
		if (gap) return;
		this.#last = previous.#last;
		this.#state = previous.#state;
		this.#sequence = previous.#sequence;
		this.#stringEscape = previous.#stringEscape;
		this.#stringKind = previous.#stringKind;
		this.#stringBody = this.#stringListeners.size > 0 ? previous.#stringBody : undefined;
		this.#decoder = previous.#decoder;
	}

	/**
	 * Drops the normal buffer's scrollback rows, leaving the screen, the cursor and the parser
	 * mid-sequence as they are. Not in xterm: a reader that copies rows out as they scroll off the
	 * screen calls it to keep the buffer from trimming rows it has not read.
	 */
	discardScrollback(): void {
		const normal = this.#normal;
		if (normal.baseY === 0) return;
		normal.lines = normal.lines.slice(normal.baseY);
		normal.trimmed += normal.baseY;
		normal.baseY = 0;
		normal.viewportY = 0;
	}

	/** Changes the terminal grid and reflows wrapped normal-buffer lines. */
	resize(columns: number, rows: number): void {
		if (this.#disposed) return;
		const nextColumns = Math.max(2, Math.floor(columns));
		const nextRows = Math.max(1, Math.floor(rows));
		if (nextColumns === this.cols && nextRows === this.rows) return;
		this.#normal = this.#reflow(this.#normal, nextColumns, nextRows, true);
		this.#alternate = this.#reflow(this.#alternate, nextColumns, nextRows, false);
		this.#tabs = Array.from({ length: nextColumns }, (_, column) =>
			column < this.cols ? this.#tabs[column]! : column % 8 === 0,
		);
		this.cols = nextColumns;
		this.rows = nextRows;
		this.#scrollTop = 0;
		this.#scrollBottom = nextRows - 1;
		this.#active = this.#usingAlternate ? this.#alternate : this.#normal;
		this.#pendingWrap = this.#active.cursorX >= this.cols;
	}

	/** Subscribes to terminal-generated input replies. */
	onData(listener: (data: string) => void): Disposable {
		this.#dataListeners.add(listener);
		return { dispose: () => this.#dataListeners.delete(listener) };
	}

	/**
	 * Tells `listener` of each OSC and DCS string the program writes, without its introducer and terminator, as of a
	 * clipboard write; one longer than `limit` characters is dropped, as a terminal with a buffer of that size does.
	 */
	onString(listener: (kind: "osc" | "dcs", body: string) => void, limit: number): Disposable {
		const entry = { listener, limit };
		this.#stringListeners.add(entry);
		this.#stringLimit = Math.max(this.#stringLimit, limit);
		return {
			dispose: () => {
				this.#stringListeners.delete(entry);
				this.#stringLimit = Math.max(0, ...[...this.#stringListeners].map(other => other.limit));
			},
		};
	}

	/** Releases parser state and event listeners. */
	dispose(): void {
		this.#disposed = true;
		this.#dataListeners.clear();
		this.#stringListeners.clear();
		this.#stringLimit = 0;
	}

	/** The end of a string, whose last `trim` characters began its terminator. */
	#endString(trim: number): void {
		this.#state = "ground";
		this.#stringEscape = false;
		const body = this.#stringBody?.slice(0, trim || undefined);
		this.#stringBody = undefined;
		if (body === undefined) return;
		const kind = this.#stringKind === "]" ? "osc" : "dcs";
		for (const { listener, limit } of this.#stringListeners) if (body.length <= limit) listener(kind, body);
	}

	#emitData(data: string): void {
		for (const listener of this.#dataListeners) listener(data);
	}

	#parse(text: string): void {
		const length = text.length;
		let index = 0;
		while (index < length) {
			if (this.#state === "ground") {
				let end = index;
				while (end < length) {
					const code = text.charCodeAt(end);
					if (code < 0x20 || code === 0x7f) break;
					end++;
				}
				if (end > index) {
					this.#printRun(text, index, end);
					index = end;
					continue;
				}
				const char = text[index]!;
				index++;
				if (char === "\x1b") this.#state = "escape";
				else this.#handleControl(char);
				continue;
			}
			const code = text.codePointAt(index)!;
			const char = code > 0xffff ? text.slice(index, index + 2) : text[index]!;
			index += char.length;
			if (this.#state === "string") {
				// ST ends any string; BEL an OSC only, and is a byte of any other.
				if ((this.#stringEscape && char === "\\") || (char === "\x07" && this.#stringKind === "]")) {
					this.#endString(this.#stringEscape ? -1 : 0);
				} else {
					this.#stringEscape = char === "\x1b";
					if (this.#stringBody !== undefined) {
						this.#stringBody += char;
						// One more for the terminator that may be beginning.
						if (this.#stringBody.length > this.#stringLimit + 1) this.#stringBody = undefined;
					}
				}
				continue;
			}
			if (this.#state === "escape") {
				this.#handleEscape(char);
				continue;
			}
			if (this.#state === "intermediate") {
				this.#state = "ground";
				this.#handleDesignation(this.#sequence, char);
				this.#sequence = "";
				continue;
			}
			if (char >= "@" && char <= "~") {
				this.#handleCsi(this.#sequence, char);
				this.#sequence = "";
				this.#state = "ground";
			} else if (char === "\x1b") {
				this.#state = "escape";
				this.#sequence = "";
			} else {
				this.#sequence += char;
			}
		}
	}

	/**
	 * Prints a run of non-control text. Printable ASCII is one cell wide and
	 * every boundary between two ASCII characters is a grapheme break, so ASCII
	 * stretches skip segmentation; the last ASCII character before non-ASCII text
	 * may start a cluster (combining mark, keycap) and goes to the segmenter.
	 */
	#printRun(text: string, start: number, end: number): void {
		if (this.#tmux) {
			for (let index = start; index < end;) {
				const code = text.codePointAt(index)!;
				if (code < 0x80) this.#putAscii(code);
				else this.#printCodepoint(code);
				index += code > 0xffff ? 2 : 1;
			}
			return;
		}
		let index = start;
		while (index < end) {
			let asciiEnd = index;
			while (asciiEnd < end && text.charCodeAt(asciiEnd) < 0x80) asciiEnd++;
			if (asciiEnd < end && asciiEnd > index) asciiEnd--;
			for (; index < asciiEnd; index++) this.#putAscii(text.charCodeAt(index));
			if (index >= end) return;
			// Segment up to the first break between two ASCII characters.
			let clusterEnd = index + 1;
			while (clusterEnd < end && !(text.charCodeAt(clusterEnd) < 0x80 && text.charCodeAt(clusterEnd - 1) < 0x80)) {
				clusterEnd++;
			}
			for (const part of segmentGraphemes(text.slice(index, clusterEnd))) this.#print(part.segment);
			index = clusterEnd;
		}
	}

	#handleControl(char: string): void {
		this.#last = undefined;
		switch (char) {
			case "\b":
				this.#active.cursorX = Math.max(0, this.#active.cursorX - 1);
				this.#pendingWrap = false;
				break;
			case "\t":
				this.#tabForward(1);
				break;
			case "\x0e":
				this.#shifted = true;
				break;
			case "\x0f":
				this.#shifted = false;
				break;
			case "\n":
			case "\v":
			case "\f":
				if (this.#convertEol) this.#active.cursorX = 0;
				this.#lineFeed(false);
				break;
			case "\x07":
				this.#bells++;
				break;
			case "\r":
				this.#active.cursorX = 0;
				this.#pendingWrap = false;
				break;
		}
	}

	#handleEscape(char: string): void {
		this.#state = "ground";
		// A CSI sequence forgets the last character only once it ran: REP is one.
		if (char !== "[") this.#last = undefined;
		switch (char) {
			case "(":
			case ")":
			case "#":
				this.#state = "intermediate";
				this.#sequence = char;
				break;
			case "=":
				this.modes.applicationKeypadMode = true;
				break;
			case ">":
				this.modes.applicationKeypadMode = false;
				break;
			case "H":
				this.#tabs[Math.min(this.cols - 1, this.#active.cursorX)] = true;
				break;
			case "[":
				this.#state = "csi";
				this.#sequence = "";
				break;
			case "]":
			case "P":
			case "_":
			case "^":
				this.#state = "string";
				this.#stringEscape = false;
				this.#stringKind = char;
				this.#stringBody = this.#stringListeners.size > 0 && (char === "]" || char === "P") ? "" : undefined;
				break;
			case "7":
				this.#saveCursor();
				break;
			case "8":
				this.#restoreCursor(this.#saved ?? this.#home());
				break;
			case "D":
				this.#lineFeed(false);
				break;
			case "E":
				this.#active.cursorX = 0;
				this.#lineFeed(false);
				break;
			case "M":
				this.#reverseIndex();
				break;
			case "c":
				this.#reset();
				break;
		}
	}

	/** `ESC ( c`, `ESC ) c` and `ESC # c`: a character set for G0 or G1, or the alignment test. */
	#handleDesignation(intermediate: string, char: string): void {
		if (intermediate === "#") {
			if (char === "8") this.#alignmentTest();
			return;
		}
		this.#charsets[intermediate === "(" ? 0 : 1] = char === "0" ? "0" : "B";
	}

	/**
	 * Dispatches a CSI sequence on its whole identifier (private prefix,
	 * intermediates, final), dropping the ones without a handler as xterm does:
	 * `CSI < u` pops the kitty keyboard stack rather than restoring the cursor,
	 * and `CSI > 4;1 m` sets modifyOtherKeys rather than SGR.
	 */
	#handleCsi(raw: string, final: string): void {
		const last = this.#last;
		this.#last = undefined;
		const sequence = parseControl(raw);
		if (!sequence) return;
		const { marker, intermediates } = sequence;
		const params = sequence.params.map(param => param[0] ?? 0);
		const first = params[0] ?? 0;
		if (marker === "?" && !intermediates) {
			switch (final) {
				case "h":
				case "l":
					this.#setModes(params, true, final === "h");
					break;
				// DECSED/DECSEL: no cell is ever protected, so selective erase is plain erase.
				case "J":
					this.#eraseDisplay(first);
					break;
				case "K":
					this.#eraseLine(first);
					break;
			}
			return;
		}
		if (marker) return;
		if (intermediates) {
			if (intermediates === " " && final === "q") this.modes.cursorStyle = first <= 6 ? first : 0;
			return;
		}
		const amount = Math.max(1, first);
		switch (final) {
			case "A":
				this.#moveVertical(-amount);
				break;
			case "B":
			case "e":
				this.#moveVertical(amount);
				break;
			case "C":
			case "a":
				this.#active.cursorX = Math.min(this.cols - 1, this.#active.cursorX + amount);
				this.#pendingWrap = false;
				break;
			case "D":
				this.#active.cursorX = Math.max(0, this.#active.cursorX - amount);
				this.#pendingWrap = false;
				break;
			case "E":
				this.#moveVertical(amount);
				this.#active.cursorX = 0;
				break;
			case "F":
				this.#moveVertical(-amount);
				this.#active.cursorX = 0;
				break;
			case "G":
			case "`":
				this.#active.cursorX = Math.min(this.cols - 1, Math.max(0, amount - 1));
				this.#pendingWrap = false;
				break;
			case "H":
			case "f":
				this.#setCursor((params[0] || 1) - 1, (params[1] || 1) - 1);
				break;
			case "d":
				// tmux keeps a cursor waiting to wrap past the last column, where xterm's stops waiting.
				if (this.#tmux) this.#setRow((first || 1) - 1);
				else this.#setCursor((first || 1) - 1, this.#active.cursorX);
				break;
			case "J":
				this.#eraseDisplay(first);
				break;
			case "K":
				this.#eraseLine(first);
				break;
			case "L":
				this.#insertLines(amount);
				break;
			case "M":
				this.#deleteLines(amount);
				break;
			case "@":
				this.#insertCells(amount);
				break;
			case "P":
				this.#deleteCells(amount);
				break;
			case "X":
				this.#eraseCells(amount);
				break;
			// tmux moves a region by its height at most (`screen_write_scrollup`, `screen_write_scrolldown`).
			case "S":
				for (let index = 0; index < this.#regionBound(amount); index++) this.#scrollUp();
				break;
			case "T":
				for (let index = 0; index < this.#regionBound(amount); index++) this.#scrollDown();
				break;
			case "m":
				this.#setRendition(sequence.params);
				break;
			case "b":
				if (last !== undefined) this.#repeat(last, Math.min(amount, this.cols - this.#active.cursorX));
				break;
			case "g":
				if (first === 0) this.#tabs[Math.min(this.cols - 1, this.#active.cursorX)] = false;
				else if (first === 3) this.#tabs.fill(false);
				break;
			case "Z":
				this.#tabBackward(amount);
				break;
			case "r":
				this.#setScrollRegion(params);
				break;
			case "s":
				this.#saveCursor();
				break;
			case "u":
				this.#restoreCursor(this.#saved ?? this.#home());
				break;
			case "h":
			case "l":
				this.#setModes(params, false, final === "h");
				break;
			case "n":
				if (first === 6) this.#emitData(`\x1b[${this.#active.cursorY + 1};${this.#active.cursorX + 1}R`);
				break;
			case "c":
				this.#emitData("\x1b[?1;2c");
				break;
		}
	}

	#print(grapheme: string): void {
		this.#last = grapheme;
		const width = Bun.stringWidth(grapheme);
		if (width === 0) {
			this.#appendCombining(grapheme);
			return;
		}
		const cellWidth = Math.min(2, width);
		this.#placeCell(Object.freeze({ chars: grapheme, width: cellWidth, attrs: this.#attrs }), cellWidth);
	}

	/** What erasing and scrolling leave: the background of the rendition and nothing else of it, as tmux and xterm do. */
	#blank(): Readonly<CellAttributes> {
		const { bgMode, bg } = this.#attrs;
		if (bgMode === 0) return DEFAULT_CELL_ATTRIBUTES;
		if (this.#blankAttrs.bgMode !== bgMode || this.#blankAttrs.bg !== bg)
			this.#blankAttrs = Object.freeze({ ...DEFAULT_CELL_ATTRIBUTES, bgMode, bg });
		return this.#blankAttrs;
	}

	#putAscii(code: number): void {
		this.#last = String.fromCharCode(code);
		if (this.#charsets[this.#shifted ? 1 : 0] === "0") {
			const drawn = LINE_DRAWING[this.#last];
			if (drawn) {
				this.#placeCell(Object.freeze({ chars: drawn, width: 1, attrs: this.#attrs }), 1);
				return;
			}
		}
		if (this.#asciiCellsAttrs !== this.#attrs) {
			this.#asciiCells = [];
			this.#asciiCellsAttrs = this.#attrs;
		}
		const slot = code - 0x20;
		let cell = this.#asciiCells[slot];
		if (!cell) {
			cell = Object.freeze({ chars: String.fromCharCode(code), width: 1, attrs: this.#attrs });
			this.#asciiCells[slot] = cell;
		}
		this.#placeCell(cell, 1);
	}

	#placeCell(cell: CellData, width: number): void {
		const x = this.#active.cursorX;
		if (this.#tmux) {
			// tmux keeps no flag: a cursor past the last column is one waiting to wrap, after any move up or down too.
			if (x >= this.cols) this.#pendingWrap = true;
			// Without autowrap it drops a wide character that has no room, before anything else.
			if (!this.#autowrap && width > 1 && x !== this.cols && x > this.cols - width) return;
		}
		// tmux makes room in insert mode before it wraps: on the row the cursor is on, even past its end.
		const shifted = this.#tmux && this.#insertMode;
		if (shifted && x < this.cols) this.#shiftCells(this.#currentLine(), x, width);
		if (this.#pendingWrap || (width === 2 && x === this.cols - 1)) {
			if (!this.#autowrap) {
				// A narrow character takes the last column again.
				this.#active.cursorX = this.cols - width;
			} else {
				this.#lineFeed(true);
				this.#active.cursorX = 0;
			}
		}
		const line = this.#currentLine();
		const column = Math.min(this.#active.cursorX, this.cols - 1);
		if (this.#insertMode && !shifted) this.#shiftCells(line, column, width);
		this.#clearWideAt(line, column);
		if (width === 2 && column + 1 < this.cols) this.#clearWideAt(line, column + 1);
		line.cells[column] = cell;
		if (width === 2 && column + 1 < this.cols) {
			line.cells[column + 1] = Object.freeze({ chars: "", width: 0, attrs: cell.attrs });
		}
		const end = column + width;
		line.used = Math.max(line.used, Math.min(this.cols, end));
		// Past the last column the cursor waits to wrap; without autowrap it stays on the last one.
		this.#active.cursorX = this.#autowrap ? end : Math.min(end, this.cols - 1);
		this.#pendingWrap = end >= this.cols;
	}

	/** One codepoint of text, as tmux puts it into cells (see `tmux-text.ts`). */
	#printCodepoint(code: number): void {
		if (code === HANGUL_FILLER) return;
		const char = String.fromCodePoint(code);
		this.#last = char;
		const width = tmuxWidth(code);
		const target = this.#cellBefore();
		const how = joining(code, width, target && (target.line.cells[target.column]!.chars || " "));
		if (how === "drop") return;
		if (how === "apart") {
			this.#placeCell(Object.freeze({ chars: char, width, attrs: this.#attrs }), width);
			return;
		}
		const { line, column } = target!;
		const cell = line.cells[column]!;
		const widen = how === "widen" && cell.width === 1;
		line.cells[column] = Object.freeze({
			chars: (cell.chars || " ") + char,
			width: widen ? 2 : cell.width,
			attrs: cell.attrs,
		});
		if (!widen) return;
		if (column + 1 < this.cols) line.cells[column + 1] = Object.freeze({ chars: "", width: 0, attrs: cell.attrs });
		line.used = Math.max(line.used, Math.min(this.cols, column + 2));
		this.#active.cursorX = column + 2;
		this.#pendingWrap = this.#active.cursorX >= this.cols;
	}

	/** The cell left of the cursor, a wide one whole, as tmux joins to it; none at the start of a row. */
	#cellBefore(): { line: BufferLine; column: number } | undefined {
		const x = this.#active.cursorX;
		if (x === 0) return undefined;
		const line = this.#currentLine();
		const column = x > 1 && line.cells[x - 1]?.width === 0 ? x - 2 : x - 1;
		const cell = line.cells[column];
		return cell && cell.width === x - column ? { line, column } : undefined;
	}

	#appendCombining(mark: string): void {
		let column = this.#active.cursorX - 1;
		let row = this.#active.baseY + this.#active.cursorY;
		if (column < 0 && row > 0) {
			row -= 1;
			column = this.cols - 1;
		}
		const line = this.#active.lines[row];
		if (!line) return;
		while (column >= 0 && line.cells[column]?.width === 0) column--;
		const cell = line.cells[column];
		// Cells are frozen and may be shared; replace instead of mutating.
		if (cell?.chars)
			line.cells[column] = Object.freeze({ chars: cell.chars + mark, width: cell.width, attrs: cell.attrs });
	}

	#lineFeed(wrapped: boolean): void {
		this.#pendingWrap = false;
		if (this.#active.cursorY === this.#scrollBottom) {
			this.#scrollUp();
		} else if (this.#active.cursorY < this.rows - 1) {
			this.#active.cursorY += 1;
		}
		if (wrapped) this.#currentLine().isWrapped = true;
	}

	#scrollUp(): void {
		const whole = this.#scrollTop === 0 && this.#scrollBottom === this.rows - 1;
		// tmux keeps the top line of any scroll region of the normal screen (`grid_scroll_history_region`).
		if (!this.#usingAlternate && (whole || (this.#tmux && this.#scrollback > 0)))
			return this.#scrollIntoHistory(this.#scrollTop, this.#scrollBottom);
		const top = this.#active.baseY + this.#scrollTop;
		const bottom = this.#active.baseY + this.#scrollBottom;
		this.#active.lines.splice(top, 1);
		this.#active.lines.splice(bottom, 0, new BufferLine(this.cols, this.#blank()));
	}

	/**
	 * The top line of the rows `top` to `bottom` of the normal screen goes into history, the rows below it move up, and a
	 * blank one comes at `bottom`.
	 */
	#scrollIntoHistory(top = 0, bottom = this.rows - 1): void {
		const normal = this.#normal;
		const followedBottom = normal.viewportY === normal.baseY;
		const history = normal.lines.length - this.rows;
		// tmux drops a tenth of a full history at once (`grid_collect_history`), xterm a line at a time.
		const over =
			this.#tmux && this.#scrollback > 0
				? history < this.#scrollback
					? 0
					: Math.min(history, Math.max(1, Math.floor(this.#scrollback / 10)))
				: history + 1 - this.#scrollback;
		const blank = new BufferLine(this.cols, this.#blank());
		if (top === 0 && bottom === this.rows - 1) normal.lines.push(blank);
		else {
			const [leaving] = normal.lines.splice(normal.baseY + top, 1);
			normal.lines.splice(normal.baseY, 0, leaving!);
			normal.lines.splice(normal.baseY + 1 + bottom, 0, blank);
		}
		if (over > 0) {
			normal.lines.splice(0, over);
			normal.trimmed += over;
		}
		normal.baseY = Math.max(0, normal.lines.length - this.rows);
		if (followedBottom) normal.viewportY = normal.baseY;
		else normal.viewportY = Math.min(normal.viewportY, normal.baseY);
	}

	/** A count of lines to scroll the region by, as tmux bounds it: no further than the region is high. */
	#regionBound(amount: number): number {
		return this.#tmux ? Math.min(amount, this.#scrollBottom - this.#scrollTop + 1) : amount;
	}

	#scrollDown(): void {
		const top = this.#active.baseY + this.#scrollTop;
		const bottom = this.#active.baseY + this.#scrollBottom;
		this.#active.lines.splice(bottom, 1);
		this.#active.lines.splice(top, 0, new BufferLine(this.cols, this.#blank()));
	}

	#reverseIndex(): void {
		if (this.#active.cursorY === this.#scrollTop) this.#scrollDown();
		else this.#active.cursorY = Math.max(0, this.#active.cursorY - 1);
		this.#pendingWrap = false;
	}

	#currentLine(): BufferLine {
		return this.#active.lines[this.#active.baseY + this.#active.cursorY]!;
	}

	/** Up or down, stopping at a margin the cursor is not beyond yet, else at the edge of the screen. */
	#moveVertical(delta: number): void {
		const y = this.#active.cursorY;
		const top = y >= this.#scrollTop ? this.#scrollTop : 0;
		const bottom = y <= this.#scrollBottom ? this.#scrollBottom : this.rows - 1;
		this.#active.cursorY = Math.min(bottom, Math.max(top, y + delta));
		this.#pendingWrap = false;
	}

	#setRow(row: number): void {
		const top = this.#originMode ? this.#scrollTop : 0;
		const bottom = this.#originMode ? this.#scrollBottom : this.rows - 1;
		this.#active.cursorY = Math.min(bottom, Math.max(top, row + top));
	}

	#setCursor(row: number, column: number): void {
		const top = this.#originMode ? this.#scrollTop : 0;
		const bottom = this.#originMode ? this.#scrollBottom : this.rows - 1;
		this.#active.cursorY = Math.min(bottom, Math.max(top, row + top));
		this.#active.cursorX = Math.min(this.cols - 1, Math.max(0, column));
		this.#pendingWrap = false;
	}

	#eraseDisplay(mode: number): void {
		if (mode === 3 && !this.#usingAlternate) {
			this.#active.lines = this.#active.lines.slice(this.#active.baseY);
			this.#active.trimmed += this.#active.baseY;
			this.#active.baseY = 0;
			this.#active.viewportY = 0;
			return;
		}
		const home = this.#active.cursorX === 0 && this.#active.cursorY === 0;
		// tmux moves what the screen holds into history as it clears the whole of it (`scroll-on-clear`).
		if (
			(mode === 2 || (mode === 0 && home)) &&
			this.#tmux &&
			this.scrollOnClear &&
			!this.#usingAlternate &&
			this.#scrollback > 0
		) {
			this.#clearIntoHistory();
			return;
		}
		if (mode === 2) {
			for (let row = 0; row < this.rows; row++)
				this.#active.lines[this.#active.baseY + row] = new BufferLine(this.cols, this.#blank());
			return;
		}
		if (mode === 0) {
			this.#eraseRange(this.#currentLine(), this.#active.cursorX, this.cols);
			for (let row = this.#active.cursorY + 1; row < this.rows; row++)
				this.#active.lines[this.#active.baseY + row] = new BufferLine(this.cols, this.#blank());
		} else if (mode === 1) {
			for (let row = 0; row < this.#active.cursorY; row++)
				this.#active.lines[this.#active.baseY + row] = new BufferLine(this.cols, this.#blank());
			this.#eraseRange(this.#currentLine(), 0, this.#active.cursorX + 1);
		}
	}

	/** tmux's `grid_view_clear_history`: the rows up to the last one written go into history, and the screen is blank. */
	#clearIntoHistory(): void {
		const screen = this.#normal;
		let last = 0;
		for (let row = 0; row < this.rows; row++) if (screen.lines[screen.baseY + row]!.used > 0) last = row + 1;
		for (let row = 0; row < last; row++) this.#scrollIntoHistory();
		for (let row = 0; row < this.rows - last; row++)
			screen.lines[screen.baseY + row] = new BufferLine(this.cols, this.#blank());
	}

	#eraseLine(mode: number): void {
		const line = this.#currentLine();
		if (mode === 0) this.#eraseRange(line, this.#active.cursorX, this.cols);
		else if (mode === 1) this.#eraseRange(line, 0, this.#active.cursorX + 1);
		else if (mode === 2) this.#eraseRange(line, 0, this.cols);
	}

	#eraseRange(line: BufferLine, start: number, end: number): void {
		const blank = sharedBlankCell(this.#blank());
		for (let column = Math.max(0, start); column < Math.min(this.cols, end); column++) line.cells[column] = blank;
		this.#repairWideCells(line);
		// The whole line: tmux frees it, as never written, and the line above no longer wraps into it.
		if (this.#tmux && start <= 0 && end >= this.cols) {
			line.used = 0;
			line.isWrapped = false;
		}
	}

	/** The last row lines inserted or deleted at the cursor move within; none outside the margins, as xterm has it. */
	#linesBottom(): number | undefined {
		const y = this.#active.cursorY;
		if (y >= this.#scrollTop && y <= this.#scrollBottom) return this.#scrollBottom;
		return this.#tmux ? this.rows - 1 : undefined;
	}

	#insertLines(count: number): void {
		const last = this.#linesBottom();
		if (last === undefined) return;
		const start = this.#active.baseY + this.#active.cursorY;
		const bottom = this.#active.baseY + last;
		for (let index = 0; index < Math.min(count, bottom - start + 1); index++) {
			this.#active.lines.splice(bottom, 1);
			this.#active.lines.splice(start, 0, new BufferLine(this.cols, this.#blank()));
		}
	}

	#deleteLines(count: number): void {
		const last = this.#linesBottom();
		if (last === undefined) return;
		const start = this.#active.baseY + this.#active.cursorY;
		const bottom = this.#active.baseY + last;
		for (let index = 0; index < Math.min(count, bottom - start + 1); index++) {
			this.#active.lines.splice(start, 1);
			this.#active.lines.splice(bottom, 0, new BufferLine(this.cols, this.#blank()));
		}
	}

	#insertCells(count: number): void {
		const line = this.#currentLine();
		this.#shiftCells(line, this.#active.cursorX, count);
		this.#repairWideCells(line);
	}

	#shiftCells(line: BufferLine, column: number, count: number): void {
		// Inserting more than a row's worth only pushes everything past the edge.
		const blank = sharedBlankCell(this.#blank());
		const blanks = Array.from({ length: Math.min(count, this.cols) }, () => blank);
		line.cells.splice(column, 0, ...blanks);
		line.cells.length = this.cols;
		// tmux moves the cells after it to the end of the row (`grid_move_cells`), which counts the row as written.
		if (column < this.cols - 1 && this.cols - column - count > 0) line.used = this.cols;
	}

	#deleteCells(count: number): void {
		const line = this.#currentLine();
		const x = this.#active.cursorX;
		line.cells.splice(x, count);
		const blank = sharedBlankCell(this.#blank());
		while (line.cells.length < this.cols) line.cells.push(blank);
		this.#repairWideCells(line);
		// As tmux counts what it moved and cleared (`grid_view_delete_cells`).
		const deleted = Math.min(count, this.cols - x);
		if (this.cols - x - deleted > 0) line.used = Math.max(line.used, this.cols - deleted);
		if (this.#tmux && x === 0 && deleted >= this.cols) {
			line.used = 0;
			line.isWrapped = false;
		}
	}

	#eraseCells(count: number): void {
		this.#eraseRange(this.#currentLine(), this.#active.cursorX, this.#active.cursorX + count);
	}

	#clearWideAt(line: BufferLine, column: number): void {
		const width = line.cells[column]?.width;
		if (width === 0 && column > 0) line.cells[column - 1] = sharedBlankCell(this.#blank());
		if (width === 2 && column + 1 < this.cols) line.cells[column + 1] = sharedBlankCell(this.#blank());
	}

	#repairWideCells(line: BufferLine): void {
		for (let column = 0; column < this.cols; column++) {
			const cell = line.cells[column]!;
			if (cell.width === 0 && (column === 0 || line.cells[column - 1]?.width !== 2))
				line.cells[column] = sharedBlankCell(this.#blank());
			if (cell.width === 2 && (column === this.cols - 1 || line.cells[column + 1]?.width !== 0))
				line.cells[column] = sharedBlankCell(this.#blank());
		}
	}

	#setRendition(groups: readonly number[][]): void {
		const params = groups.length === 0 ? [[0]] : groups;
		// Copy-on-write: cells keep referencing the previous rendition object.
		const attrs: CellAttributes = { ...this.#attrs };
		for (let index = 0; index < params.length; index++) {
			const [code = 0, ...subs] = params[index]!;
			if (code === 38 || code === 48 || code === 58) {
				// `38:5:n` carries its color; `38;5;n` takes the parameters after it.
				const values = subs.length > 0 ? subs : params.slice(index + 1, index + 5).map(param => param[0] ?? 0);
				const color = colorOf(values);
				if (subs.length === 0) index += values[0] === 5 ? 2 : values[0] === 2 ? 4 : 0;
				if (!color) continue;
				if (code === 38) [attrs.fgMode, attrs.fg] = [color.mode, color.color];
				else if (code === 48) [attrs.bgMode, attrs.bg] = [color.mode, color.color];
				else [attrs.ulMode, attrs.ul] = [color.mode, color.color];
			} else if (code === 4) attrs.underline = subs.length > 0 ? Math.min(5, subs[0]!) : 1;
			else this.#setAttribute(attrs, code);
		}
		if (sameAttributes(attrs, this.#attrs)) return;
		this.#attrs = sameAttributes(attrs, DEFAULT_CELL_ATTRIBUTES) ? DEFAULT_CELL_ATTRIBUTES : Object.freeze(attrs);
	}

	/** One SGR code without parameters of its own, as tmux reads it. */
	#setAttribute(attrs: CellAttributes, code: number): void {
		if (code === 0) Object.assign(attrs, DEFAULT_CELL_ATTRIBUTES);
		else if (code === 1) attrs.bold = true;
		else if (code === 2) attrs.dim = true;
		else if (code === 3) attrs.italic = true;
		else if (code === 5 || code === 6) attrs.blink = true;
		else if (code === 7) attrs.inverse = true;
		else if (code === 8) attrs.invisible = true;
		else if (code === 9) attrs.strikethrough = true;
		else if (code === 21) attrs.underline = 2;
		else if (code === 22) {
			attrs.bold = false;
			attrs.dim = false;
		} else if (code === 23) attrs.italic = false;
		else if (code === 24) attrs.underline = 0;
		else if (code === 25) attrs.blink = false;
		else if (code === 27) attrs.inverse = false;
		else if (code === 28) attrs.invisible = false;
		else if (code === 29) attrs.strikethrough = false;
		else if (code === 53) attrs.overline = true;
		else if (code === 55) attrs.overline = false;
		else if (code >= 30 && code <= 37) [attrs.fgMode, attrs.fg] = [1, code - 30];
		else if (code >= 40 && code <= 47) [attrs.bgMode, attrs.bg] = [1, code - 40];
		else if (code >= 90 && code <= 97) [attrs.fgMode, attrs.fg] = [1, code - 82];
		else if (code >= 100 && code <= 107) [attrs.bgMode, attrs.bg] = [1, code - 92];
		// A default color keeps no value: renditions that look the same are the same.
		else if (code === 39) [attrs.fgMode, attrs.fg] = [0, 0];
		else if (code === 49) [attrs.bgMode, attrs.bg] = [0, 0];
		else if (code === 59) [attrs.ulMode, attrs.ul] = [0, 0];
	}

	#setScrollRegion(params: number[]): void {
		const top = Math.max(0, (params[0] || 1) - 1);
		const bottom = Math.min(this.rows - 1, (params[1] || this.rows) - 1);
		if (top >= bottom) return;
		this.#scrollTop = top;
		this.#scrollBottom = bottom;
		if (!this.#tmux) {
			this.#setCursor(0, 0);
			return;
		}
		this.#active.cursorX = 0;
		this.#active.cursorY = 0;
		this.#pendingWrap = false;
	}

	#setModes(params: number[], privateMode: boolean, enabled: boolean): void {
		for (const mode of params) {
			if (!privateMode && mode === 4) this.#insertMode = enabled;
			else if (!privateMode) continue;
			else if (mode === 1) this.modes.applicationCursorKeysMode = enabled;
			else if (mode === 25) this.modes.cursorVisible = enabled;
			else if (mode === 1004) this.modes.sendFocusMode = enabled;
			else if (mode === 2004) this.modes.bracketedPasteMode = enabled;
			// One tracking mode at a time: setting one replaces the other, resetting any ends tracking.
			else if (MOUSE_TRACKING[mode]) this.modes.mouseTrackingMode = enabled ? MOUSE_TRACKING[mode]! : "none";
			else if (MOUSE_ENCODING[mode]) {
				if (enabled) this.modes.mouseEncoding = MOUSE_ENCODING[mode]!;
				else if (this.modes.mouseEncoding === MOUSE_ENCODING[mode]) this.modes.mouseEncoding = "default";
			} else if (privateMode && mode === 6) {
				this.#originMode = enabled;
				this.#setCursor(0, 0);
			} else if (privateMode && mode === 7) this.#autowrap = enabled;
			else if (privateMode && (mode === 47 || mode === 1047 || mode === 1049)) {
				if (enabled) this.#enterAlternate(mode === 1049);
				else this.#leaveAlternate(mode === 1049);
			} else if (privateMode && mode === 1048) {
				if (enabled) this.#saveCursor();
				else this.#restoreCursor(this.#saved);
			}
		}
	}

	#saveCursor(): void {
		this.#saved = this.#cursorState(this.#active.cursorX, this.#active.cursorY);
	}

	#cursorState(x: number, y: number): SavedCursor {
		return {
			x,
			y,
			attrs: this.#attrs,
			charsets: [...this.#charsets],
			shifted: this.#shifted,
			origin: this.#originMode,
		};
	}

	/** What DECRC restores when nothing was saved: the top left, and the rendition and character sets of a reset. */
	#home(): SavedCursor {
		return { x: 0, y: 0, attrs: DEFAULT_CELL_ATTRIBUTES, charsets: ["B", "B"], shifted: false, origin: false };
	}

	#restoreCursor(saved: SavedCursor | undefined): void {
		if (!saved) return;
		this.#active.cursorX = Math.min(this.cols - 1, saved.x);
		this.#active.cursorY = Math.min(this.rows - 1, saved.y);
		this.#attrs = saved.attrs;
		this.#charsets = [...saved.charsets];
		this.#shifted = saved.shifted;
		this.#originMode = saved.origin;
		this.#pendingWrap = false;
	}

	/**
	 * 1049 saves the cursor first. As tmux has it, the cursor stays where it is, the margins as they are, and any switch
	 * saves the rendition; as xterm has it, the alternate screen starts at its top left, without margins.
	 */
	#enterAlternate(saveCursor: boolean): void {
		if (this.#usingAlternate) return;
		if (saveCursor) this.#alternateSaved = { x: this.#normal.cursorX, y: this.#normal.cursorY };
		if (saveCursor || this.#tmux) this.#alternateAttrs = this.#attrs;
		this.#alternate = createState(this.cols, this.rows);
		if (this.#tmux) {
			this.#alternate.cursorX = this.#normal.cursorX;
			this.#alternate.cursorY = this.#normal.cursorY;
		} else this.#unsetMargins();
		this.#active = this.#alternate;
		this.#usingAlternate = true;
	}

	/**
	 * 1049 restores the saved cursor. As tmux has it, also when the alternate screen was not on, and else the cursor
	 * stays where it is; as xterm has it, the normal screen's cursor comes back, without margins.
	 */
	#leaveAlternate(restoreCursor: boolean): void {
		if (!this.#tmux && !this.#usingAlternate) return;
		if (this.#usingAlternate) {
			if (this.#tmux) {
				this.#normal.cursorX = this.#alternate.cursorX;
				this.#normal.cursorY = this.#alternate.cursorY;
			} else this.#unsetMargins();
			this.#active = this.#normal;
			this.#usingAlternate = false;
		}
		// The cursor stops waiting to wrap, also when the alternate screen was not on.
		this.#active.cursorX = Math.min(this.cols - 1, this.#active.cursorX);
		this.#pendingWrap = false;
		const saved = this.#alternateSaved;
		if (!restoreCursor || !saved) return;
		this.#active.cursorX = Math.min(this.cols - 1, saved.x);
		this.#active.cursorY = Math.min(this.rows - 1, saved.y);
		this.#attrs = this.#alternateAttrs;
	}

	#unsetMargins(): void {
		this.#scrollTop = 0;
		this.#scrollBottom = this.rows - 1;
		this.#pendingWrap = false;
	}

	#reset(): void {
		if (this.#tmux) return this.#resetAsTmux();
		this.#attrs = DEFAULT_CELL_ATTRIBUTES;
		this.#normal = createState(this.cols, this.rows, this.#normal.trimmed + this.#normal.lines.length);
		this.#alternate = createState(this.cols, this.rows);
		this.#usingAlternate = false;
		this.#active = this.#normal;
		this.#scrollTop = 0;
		this.#scrollBottom = this.rows - 1;
		this.#originMode = false;
		this.#autowrap = true;
		this.#insertMode = false;
		this.#pendingWrap = false;
		this.#charsets = ["B", "B"];
		this.#shifted = false;
		this.#tabs = defaultTabs(this.cols);
		this.#saved = undefined;
		this.#alternateSaved = undefined;
		this.#alternateAttrs = DEFAULT_CELL_ATTRIBUTES;
		Object.assign(this.modes, initialModes());
	}

	/**
	 * tmux's RIS (`input_reset_cell`, `screen_write_reset`): rendition, character sets, saved cursor, tabs, margins and
	 * modes as new, but the cursor's shape; the screen cleared as `ED 2` clears it, and the cursor home. History stays,
	 * and so does the alternate screen.
	 */
	#resetAsTmux(): void {
		this.#attrs = DEFAULT_CELL_ATTRIBUTES;
		this.#charsets = ["B", "B"];
		this.#shifted = false;
		this.#saved = undefined;
		this.#tabs = defaultTabs(this.cols);
		this.#scrollTop = 0;
		this.#scrollBottom = this.rows - 1;
		this.#originMode = false;
		this.#autowrap = true;
		this.#insertMode = false;
		Object.assign(this.modes, initialModes(), { cursorStyle: this.modes.cursorStyle });
		this.#eraseDisplay(2);
		this.#setCursor(0, 0);
	}

	#tabForward(count: number): void {
		let column = this.#active.cursorX;
		for (let left = count; left > 0 && column < this.cols - 1; left--) {
			column++;
			while (column < this.cols - 1 && !this.#tabs[column]) column++;
		}
		this.#active.cursorX = column;
		this.#pendingWrap = false;
	}

	#tabBackward(count: number): void {
		let column = this.#active.cursorX;
		for (let left = count; left > 0 && column > 0; left--) {
			column--;
			while (column > 0 && !this.#tabs[column]) column--;
		}
		this.#active.cursorX = column;
		this.#pendingWrap = false;
	}

	/** REP: the last character again, `count` times, in the rendition and character set of now. */
	#repeat(char: string, count: number): void {
		for (let index = 0; index < count; index++) {
			if (char.length === 1 && char.charCodeAt(0) < 0x80) this.#putAscii(char.charCodeAt(0));
			else this.#print(char);
		}
	}

	/** DECALN: the screen full of `E`, the margins and the cursor at home. */
	#alignmentTest(): void {
		const cell = Object.freeze({ chars: "E", width: 1, attrs: DEFAULT_CELL_ATTRIBUTES });
		for (let row = 0; row < this.rows; row++) {
			const line = new BufferLine(this.cols);
			line.cells.fill(cell);
			line.used = this.cols;
			this.#active.lines[this.#active.baseY + row] = line;
		}
		this.#scrollTop = 0;
		this.#scrollBottom = this.rows - 1;
		this.#setCursor(0, 0);
	}

	#reflow(state: BufferState, columns: number, rows: number, retainHistory: boolean): BufferState {
		const absoluteCursor = state.baseY + state.cursorY;
		const groups: Array<{ cells: CellData[]; cursorOffset?: number }> = [];
		for (let row = 0; row < state.lines.length; row++) {
			const line = state.lines[row]!;
			if (!line.isWrapped || groups.length === 0) groups.push({ cells: [] });
			const group = groups.at(-1)!;
			const used = line.isWrapped || state.lines[row + 1]?.isWrapped ? line.cells.length : this.#usedColumns(line);
			if (row === absoluteCursor) group.cursorOffset = group.cells.length + state.cursorX;
			// Cells are immutable, so the reflowed grid reuses them.
			for (let column = 0; column < used; column++) group.cells.push(line.cells[column]!);
		}
		const lines: BufferLine[] = [];
		let cursorAbsolute = 0;
		let cursorX = 0;
		for (const group of groups) {
			const start = lines.length;
			if (group.cells.length === 0) lines.push(new BufferLine(columns));
			else {
				let source = 0;
				while (source < group.cells.length) {
					const line = new BufferLine(columns);
					line.isWrapped = source > 0;
					let target = 0;
					while (source < group.cells.length && target < columns) {
						const cell = group.cells[source]!;
						if (cell.width === 0) {
							source++;
							continue;
						}
						if (cell.width === 2 && target === columns - 1) break;
						line.cells[target] = cell;
						if (cell.width === 2)
							line.cells[target + 1] = Object.freeze({ chars: "", width: 0, attrs: cell.attrs });
						target += cell.width;
						source += cell.width;
					}
					line.used = target;
					lines.push(line);
				}
			}
			if (group.cursorOffset !== undefined) {
				const offset = group.cursorOffset;
				const onBoundary = offset > 0 && offset % columns === 0;
				cursorAbsolute = start + Math.floor(offset / columns) - Number(onBoundary);
				cursorX = onBoundary ? columns - 1 : offset % columns;
			}
		}
		while (
			lines.length > rows &&
			cursorAbsolute < lines.length - 1 &&
			!lines.at(-1)!.isWrapped &&
			this.#usedColumns(lines.at(-1)!) === 0
		) {
			lines.pop();
		}
		while (lines.length < rows) lines.push(new BufferLine(columns));
		const capacity = rows + (retainHistory ? this.#scrollback : 0);
		const removed = Math.max(0, lines.length - capacity);
		if (removed > 0) lines.splice(0, removed);
		cursorAbsolute = Math.max(0, cursorAbsolute - removed);
		const baseY = Math.max(0, lines.length - rows);
		return {
			lines,
			// Lines of another width: numbered past those they take the place of.
			trimmed: state.trimmed + state.lines.length,
			baseY,
			viewportY: baseY,
			cursorX,
			cursorY: Math.min(rows - 1, Math.max(0, cursorAbsolute - baseY)),
		};
	}

	#usedColumns(line: BufferLine): number {
		for (let column = line.cells.length - 1; column >= 0; column--) {
			const cell = line.cells[column]!;
			if (cell.chars || cell.width === 0) return column + 1;
		}
		return 0;
	}
}
