/**
 * A screen over the wire: what changed of a pane's screen since the client last had it, as the steps of
 * `docs/remote-protocol.md` carry it, never the program's bytes. It reads the terminal Home's view keeps of the pane
 * (`@oh-my-pi/pi-utils/vterm`, equal to tmux cell by cell), and remembers what the client has: rows, styles, cursor,
 * modes, line numbers and bells.
 */
import type { BufferLine, BufferView, CellAttributes, CellData, Terminal } from "@oh-my-pi/pi-utils/vterm";

/** A color: an index of the 256, or `#rrggbb`. */
export type Color = number | string;

export interface Style {
	f?: Color;
	b?: Color;
	/** Of the underline. */
	u?: Color;
	/** Letters: bold, dim, italic, underline, reverse, strikethrough, overline, blink (`k`), hidden (`h`). */
	a?: string;
	/** Of the underline: 2 double, 3 curly, 4 dotted, 5 dashed. */
	l?: number;
	/** Each cell of the text is two columns wide. */
	w?: 2;
}

/** Texts and styles: a string is one cell a code point, an array one cell an element; a number styles the text before. */
export type Run = string | string[] | number;

/** `[y, runs]`, with `true` after when the row goes on from the row above; `y` is a line number in history. */
export type Row = [number, Run[]] | [number, Run[], true];

export interface Modes {
	mouse?: "click" | "drag" | "any";
	alternate?: true;
	title?: string;
}

/** One step of a screen: only what changed is in it. */
export interface Step {
	size?: [number, number];
	scroll?: number;
	styles?: Record<string, Style>;
	rows?: Row[];
	cursor?: [number, number, number, boolean];
	modes?: Modes;
	lines?: [number, number];
	clip?: string;
	bell?: true;
	sizes?: boolean;
	/** The pane the view shows from now on: tmux made it the active one after the one before ended. */
	pane?: { id: string; pid: number };
	/** Something the client sent since the step before went nowhere. */
	lost?: true;
	/**
	 * This picture is complete up to the client's input of that number: it holds what the program made of it, and
	 * nothing that came after. 0 in the first step; then once for each number that is newest for a moment.
	 */
	typed?: number;
	end?: string;
}

/** A row as the client has it. */
interface Shown {
	/** The cells it was made of, which the terminal replaces, never changes, when the screen changes. */
	readonly cells: readonly CellData[];
	readonly wrapped: boolean;
	readonly runs: Run[];
	/** Of the runs and the wrap: two rows look the same when it is the same. */
	readonly key: string;
}

/** What a client has after `size`, and in the rows a `scroll` brings in. */
const BLANK: Shown = { cells: [], wrapped: false, runs: [], key: "[]" };

/** At most how many history lines one answer holds. */
export const LINES_AT_ONCE = 500;

/**
 * Styles a view's dictionary holds before it starts anew, about a megabyte: a program that keeps changing true
 * colors, such as a gradient, would grow it for as long as the view is open.
 */
export const STYLES_AT_MOST = 4096;

function colorOf(mode: number, value: number): Color | undefined {
	if (mode === 1) return value;
	if (mode === 2) return `#${value.toString(16).padStart(6, "0")}`;
	return undefined;
}

function styleOf(attrs: Readonly<CellAttributes>, width: number): Style {
	const style: Style = {};
	const f = colorOf(attrs.fgMode, attrs.fg);
	const b = colorOf(attrs.bgMode, attrs.bg);
	const u = colorOf(attrs.ulMode, attrs.ul);
	if (f !== undefined) style.f = f;
	if (b !== undefined) style.b = b;
	if (u !== undefined) style.u = u;
	const letters = [
		attrs.bold && "b",
		attrs.dim && "d",
		attrs.italic && "i",
		attrs.underline > 0 && "u",
		attrs.inverse && "r",
		attrs.strikethrough && "s",
		attrs.overline && "o",
		attrs.blink && "k",
		attrs.invisible && "h",
	].filter(Boolean);
	if (letters.length > 0) style.a = letters.join("");
	if (attrs.underline > 1) style.l = attrs.underline;
	if (width === 2) style.w = 2;
	return style;
}

/** Whether the text of a cell is one code point. */
function single(chars: string): boolean {
	return chars.length === 1 || (chars.length === 2 && chars.codePointAt(0)! > 0xffff);
}

function sameCells(a: readonly CellData[], b: readonly CellData[]): boolean {
	if (a.length !== b.length) return false;
	for (let at = 0; at < a.length; at++) if (a[at] !== b[at]) return false;
	return true;
}

export class ScreenEncoder {
	/** By id; 0 is the plain style, which the client knows. */
	readonly #styles: Style[] = [{}];
	readonly #byKey = new Map<string, number>([["{}", 0]]);
	/** The ids of each rendition, narrow and wide: renditions are shared by the cells that have them. */
	#ids = new WeakMap<Readonly<CellAttributes>, number[]>();
	/** Styles the client has not heard of yet. */
	#fresh: number[] = [];
	/** The terminal the client's line numbers are of, and what is added to its own to get them. */
	#terminal: Terminal | undefined;
	#base = 0;
	#size: [number, number] | undefined;
	#shown: Shown[] = [];
	#alternate = false;
	#cursor = "";
	#modes = "";
	#lines: [number, number] = [0, 0];
	#bells = 0;

	/** What differs of `terminal` from what the client has, which it has once it got this step. */
	step(terminal: Terminal, title: string | undefined): Step {
		const step: Step = {};
		const { active, normal } = terminal.buffer;
		const alternate = active === terminal.buffer.alternate;
		const { cols: columns, rows } = terminal;
		// Styles start anew as a new picture does: the client's screen starts blank again, at its size, and gets every
		// row that is not; the history lines it has, of the old styles, are no longer the ones of their numbers.
		const forgets = this.#styles.length > STYLES_AT_MOST;
		if (forgets) this.#forget();
		const renewed = terminal !== this.#terminal || forgets;
		if (renewed) {
			// A new picture, of a history tmux may have wrapped anew: its numbers go on past all the old ones.
			if (this.#terminal) this.#base = this.#lines[1] - normal.trimmed;
			this.#terminal = terminal;
		}
		const first = this.#base + normal.trimmed;
		const top = first + normal.baseY;

		let shown = this.#shown;
		if (this.#size?.[0] !== columns || this.#size[1] !== rows) {
			this.#size = [columns, rows];
			step.size = [columns, rows];
			shown = Array.from({ length: rows }, () => BLANK);
		}
		const now = Array.from({ length: rows }, (_, y) => this.#row(active.getLine(active.baseY + y), shown[y]));
		const scroll = step.size
			? 0
			: !alternate && !this.#alternate && !renewed
				? this.#history(normal, top - this.#lines[1], rows)
				: alternate && this.#alternate
					? this.#moved(now, shown)
					: 0;
		if (scroll > 0) {
			step.scroll = scroll;
			shown = [...shown.slice(scroll), ...Array.from({ length: scroll }, () => BLANK)];
		}
		const changed = now.flatMap((row, y): Row[] =>
			row.key === shown[y]!.key ? [] : [row.wrapped ? [y, row.runs, true] : [y, row.runs]],
		);
		if (changed.length > 0) step.rows = changed;
		this.#shown = now;
		this.#alternate = alternate;

		const cursor: [number, number, number, boolean] = [
			active.cursorY,
			active.cursorX,
			terminal.modes.cursorStyle,
			terminal.modes.cursorVisible,
		];
		if (JSON.stringify(cursor) !== this.#cursor) {
			step.cursor = cursor;
			this.#cursor = JSON.stringify(cursor);
		}
		const modes: Modes = {};
		const tracking = terminal.modes.mouseTrackingMode;
		if (tracking === "x10" || tracking === "vt200") modes.mouse = "click";
		else if (tracking !== "none") modes.mouse = tracking;
		if (alternate) modes.alternate = true;
		if (title) modes.title = title;
		if (JSON.stringify(modes) !== this.#modes) {
			step.modes = modes;
			this.#modes = JSON.stringify(modes);
		}
		if (first !== this.#lines[0] || top !== this.#lines[1]) {
			this.#lines = [first, top];
			step.lines = [first, top];
		}
		if (terminal.bells > this.#bells) step.bell = true;
		this.#bells = terminal.bells;
		this.#tell(step);
		return step;
	}

	/**
	 * History lines `[from, to)` as the client numbers them, of the terminal it has: at most {@link LINES_AT_ONCE}, of
	 * those its last step told of and the terminal still keeps. The terminal may have dropped its oldest lines since,
	 * which moves where each number is, never what it names.
	 */
	lines(from: number, to: number): Pick<Step, "rows" | "styles"> {
		const normal = this.#terminal?.buffer.normal;
		if (!normal) return { rows: [] };
		const kept = this.#base + normal.trimmed;
		const start = Math.max(from, this.#lines[0], kept);
		const end = Math.min(to, this.#lines[1], kept + normal.baseY, start + LINES_AT_ONCE);
		const rows: Row[] = [];
		for (let number = start; number < end; number++) {
			const row = this.#row(normal.getLine(number - kept), BLANK);
			rows.push(row.wrapped ? [number, row.runs, true] : [number, row.runs]);
		}
		const answer: Pick<Step, "rows" | "styles"> = { rows };
		this.#tell(answer);
		return answer;
	}

	/** Forgets every style but the plain one, and the screen the client has, which `size` blanks: ids start from 1. */
	#forget(): void {
		this.#styles.length = 1;
		this.#byKey.clear();
		this.#byKey.set("{}", 0);
		this.#ids = new WeakMap();
		this.#fresh = [];
		this.#size = undefined;
	}

	/** Styles that came since: before the rows that use them, in the same frame. */
	#tell(frame: Pick<Step, "styles">): void {
		if (this.#fresh.length === 0) return;
		frame.styles = Object.fromEntries(this.#fresh.map(id => [String(id), this.#styles[id]!]));
		this.#fresh = [];
	}

	/**
	 * How far the normal screen moved up into history since the client had it, when that many lines came: as long as
	 * the rows it had are what history holds now, it keeps them there; else it gets the screen anew.
	 */
	#history(normal: BufferView, came: number, rows: number): number {
		const scroll = Math.min(came, rows);
		if (scroll <= 0) return 0;
		const [, before] = this.#lines;
		const first = this.#base + normal.trimmed;
		for (let at = 0; at < scroll; at++) {
			const index = before + at - first;
			// Gone from history already: nobody asks for it any more.
			if (index < 0) continue;
			if (this.#row(normal.getLine(index), BLANK).key !== this.#shown[at]!.key) return 0;
		}
		return scroll;
	}

	/**
	 * How far the rows moved up, as a program on the alternate screen scrolls: the move most rows agree on, of the rows
	 * that the client has once. A row it has many times, as a line of a frame, tells nothing of a move, and it is
	 * where it was already: so each row votes once at most.
	 */
	#moved(now: readonly Shown[], shown: readonly Shown[]): number {
		const at = new Map<string, number>();
		for (const [y, row] of shown.entries()) {
			if (row.runs.length === 0) continue;
			// -1: more than once.
			at.set(row.key, at.has(row.key) ? -1 : y);
		}
		const votes = new Map<number, number>();
		for (const [y, row] of now.entries()) {
			const was = at.get(row.key) ?? -1;
			if (was > y) votes.set(was - y, (votes.get(was - y) ?? 0) + 1);
		}
		let best = 0;
		for (const [move, count] of votes) if (count > (votes.get(best) ?? 0)) best = move;
		return best;
	}

	/** A row of the terminal as the client gets it, the same as `before` when its cells are. */
	#row(line: BufferLine | undefined, before: Shown | undefined): Shown {
		const cells = line?.cells ?? [];
		const wrapped = line?.isWrapped ?? false;
		if (before && before.wrapped === wrapped && sameCells(before.cells, cells)) return before;
		const runs: Run[] = [];
		let style = -1;
		let text = "";
		let apart: string[] | undefined;
		const flush = () => {
			if (apart) runs.push(apart);
			else if (text) runs.push(text);
			else return;
			if (style > 0) runs.push(style);
		};
		for (const cell of cells) {
			// The right half of a wide character.
			if (cell.width === 0) continue;
			const chars = cell.chars || " ";
			const id = this.#styleId(cell.attrs, cell.width);
			const own = !single(chars);
			if (id !== style || own !== (apart !== undefined)) {
				flush();
				style = id;
				text = "";
				apart = own ? [] : undefined;
			}
			if (apart) apart.push(chars);
			else text += chars;
		}
		// Blanks at the end of a plain row show nothing.
		if (!apart && style === 0) text = text.replace(/ +$/, "");
		flush();
		return { cells: cells.slice(), wrapped, runs, key: JSON.stringify(wrapped ? [runs, 1] : runs) };
	}

	#styleId(attrs: Readonly<CellAttributes>, width: number): number {
		const slot = width === 2 ? 1 : 0;
		let ids = this.#ids.get(attrs);
		const known = ids?.[slot];
		if (known !== undefined) return known;
		const style = styleOf(attrs, width);
		const key = JSON.stringify(style);
		let id = this.#byKey.get(key);
		if (id === undefined) {
			id = this.#styles.length;
			this.#styles.push(style);
			this.#byKey.set(key, id);
			this.#fresh.push(id);
		}
		if (!ids) {
			ids = [];
			this.#ids.set(attrs, ids);
		}
		ids[slot] = id;
		return id;
	}
}
