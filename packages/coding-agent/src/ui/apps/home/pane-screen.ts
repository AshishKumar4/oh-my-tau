/**
 * A pane on Home's screen: what its program shows, from its history on, and a selection of it. The mouse is the
 * program's as far as it asked for it, as in tmux; Home's for selecting and scrolling where it did not. Coordinates are
 * the pane's own, so that it can stand anywhere on the screen.
 */
import type { Accessor } from "@oh-my-pi/pi-tui";
import { signal } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import type { MouseTracking } from "@oh-my-pi/pi-tui/driver/io";
import { sgrPair } from "@oh-my-pi/pi-tui/text/ansi";
import { MULTI_CLICK_MS } from "@oh-my-pi/pi-tui/text/words";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { type BufferLine, type BufferView, type SgrOptions, styledRow, type Terminal } from "@oh-my-pi/pi-utils/vterm";
import type { ShownPane } from "../../../home/workspace";
import { locate, markOf, type Range, rangeOf, type Span, spanAt, textOf, type Unit } from "./selection";

/** How many rows one turn of the wheel scrolls. */
const WHEEL_LINES = 3;
/** How often a drag held past the top or bottom edge scrolls on by a row. */
const EDGE_MS = 50;
const RESET = "\x1b[0m";

/** What a pane shows in the room it has: styled rows, and the cursor where it is in view. */
export interface PaneView {
	rows: string[];
	/** The cursor, as the program shows it: none while it hides it, or the view shows history. */
	cursor?: { row: number; col: number };
	/** Where the cursor is, shown or not: what of the pane a view smaller than it follows. */
	focus?: { row: number; col: number };
	/** Whether it shows the pane's screen as it is now: a picture of it, not its history. */
	isLive: boolean;
	/** Whether a picture of the pane is there at all. */
	hasPicture: boolean;
}

/**
 * Where a view stands in the pane, and what it showed: the picture it is of, the lines, a row each, the buffer line of
 * its first, how far it is moved right and down, and those of the live screen as they were drawn, as output may change
 * them later.
 */
interface Geometry {
	readonly terminal: Terminal | undefined;
	readonly shown: readonly BufferLine[];
	readonly drawn: ReadonlyMap<BufferLine, BufferLine>;
	readonly first: number;
	readonly left: number;
	readonly top: number;
}

const NO_GEOMETRY: Geometry = { terminal: undefined, shown: [], drawn: new Map(), first: 0, left: 0, top: 0 };

/** What all panes of one Home share: one selection at a time, and where a copy of it goes. */
export class Selections {
	#owner: PaneScreen | undefined;

	constructor(readonly copy: (text: string) => void) {}

	/** `owner` holds the selection from now on; the pane that held it lets go of it. */
	take(owner: PaneScreen): void {
		if (this.#owner !== owner) this.#owner?.unselect();
		this.#owner = owner;
	}

	/** `owner` is gone, and holds nothing any more. */
	release(owner: PaneScreen): void {
		if (this.#owner === owner) this.#owner = undefined;
	}
}

/** Sends a mouse event to the pane's program at its cell `x`, `y`, which gets it as it asked, or not if it did not. */
export type SendMouse = (event: MouseEvent, x: number, y: number) => void;

interface Selection {
	readonly buffer: BufferView;
	readonly anchor: Span;
	focus: Span;
	readonly unit: Unit;
	readonly block: boolean;
	/** Where its ends were last found in the buffer. */
	at: { anchor: number; focus: number };
	/** Once copied, the text of its lines that were on the live screen, where output could change them. */
	kept?: Map<BufferLine, string>;
}

type Gesture =
	/** A press the program has, and what follows it up to its release. */
	| { readonly kind: "program" }
	/** A press held back: the program's if the mouse does not move before its release, a selection if it does. */
	| {
			readonly kind: "held";
			readonly press: MouseEvent;
			readonly row: number;
			readonly col: number;
			readonly x: number;
			readonly y: number;
			readonly program: boolean;
	  }
	/** A selection being made, from a cell of the view to the cell the mouse is at, in `unit`s. */
	| {
			readonly kind: "select";
			readonly from: { readonly row: number; readonly col: number };
			to: { row: number; col: number };
			readonly unit: Unit;
			readonly block: boolean;
	  };

/** Whether two spans are the same columns of the same line. */
function same(a: Span, b: Span): boolean {
	return a.line === b.line && a.start === b.start && a.end === b.end;
}

export class PaneScreen {
	readonly pane: ShownPane;
	readonly #selections: Selections;
	readonly #send: SendMouse;
	readonly #sgr: SgrOptions;
	readonly #version = signal(0);
	#terminal: Terminal | undefined;
	/** What the last view drew, and what the user sees: the view of the last frame that went to the terminal. */
	#composed = NO_GEOMETRY;
	#seen = NO_GEOMETRY;
	/** How many rows above the live screen the view shows; 0 follows the pane. Above, it stays on the same line. */
	#scroll = 0;
	#viewLine: { line: BufferLine; at: number } | undefined;
	#selection: Selection | undefined;
	#gesture: Gesture | undefined;
	#click: { span: Span; at: number; count: number } | undefined;
	#edge: { row: number; col: number } | undefined;
	#edgeTimer: Timer | undefined;

	constructor(pane: ShownPane, selections: Selections, send: SendMouse, sgr: SgrOptions = {}) {
		this.pane = pane;
		this.#selections = selections;
		this.#send = send;
		this.#sgr = sgr;
	}

	/** Changes whenever what it shows of the pane does, beyond the pane itself. */
	get version(): Accessor<number> {
		return this.#version;
	}

	/** Whether a press of the mouse is still going on: what follows it is the pane's wherever it is. */
	get isHolding(): boolean {
		return this.#gesture !== undefined;
	}

	/**
	 * Whether what the user sees of it is of a picture it has replaced since: its lines are gone, the cells are where
	 * they were, and the mouse waits for a frame of the new one.
	 */
	get isReplaced(): boolean {
		return this.pane.terminal !== undefined && this.#seen.terminal !== this.pane.terminal;
	}

	/** The mouse reports Home needs of the terminal: drags always, to select; all motion when the program asked for it. */
	mouseTracking(): MouseTracking {
		this.pane.version();
		return this.pane.terminal?.modes.mouseTrackingMode === "any" ? "any" : "drag";
	}

	/** DECSCUSR of the cursor the program asked for: 0 the terminal's own. */
	cursorStyle(): number {
		this.pane.version();
		return this.pane.terminal?.modes.cursorStyle ?? 0;
	}

	/** The pane in a room of `columns` x `rows`, its selection in the theme's colors of a selection. */
	view(columns: number, rows: number, theme: Theme): PaneView {
		this.#version();
		this.pane.version();
		const terminal = this.#follow();
		if (!terminal) return { rows: [], isLive: false, hasPicture: false };
		const buffer = terminal.buffer.active;
		const cursorX = Math.min(terminal.cols - 1, buffer.cursorX);
		const cursorY = buffer.cursorY;
		// A pane wider or taller than the room shows from its top left, moved along so that the cursor stays in view.
		const fit = (offset: number, at: number, room: number, size: number) =>
			Math.max(0, Math.min(size - room, at < offset ? at : at >= offset + room ? at - room + 1 : offset));
		const left = fit(this.#composed.left, cursorX, columns, terminal.cols);
		const top = fit(this.#composed.top, cursorY, rows, terminal.rows);
		const first = this.#firstLine(buffer, top);
		const range = this.#range(buffer);
		const [mark] = sgrPair(text => theme.bg("selectedBg", theme.fgResolved("text", text)));
		const shown: BufferLine[] = [];
		const texts: string[] = [];
		const drawn = new Map<BufferLine, BufferLine>();
		for (let row = 0; row < Math.min(rows, terminal.rows); row++) {
			const index = first + row;
			const line = buffer.getLine(index);
			if (!line) break;
			shown.push(line);
			if (index >= buffer.baseY) drawn.set(line, line.snapshot());
			const marked = range && markOf(range, index, line);
			const text = styledRow(
				line,
				this.#sgr,
				left,
				left + columns,
				undefined,
				marked && { start: marked[0], end: marked[1], sgr: mark },
			);
			texts.push(text.includes("\x1b[") ? `${text}${RESET}` : text);
		}
		this.#composed = { terminal, shown, drawn, first, left, top };
		const isLive = this.#scroll === 0;
		const focus = { row: cursorY - top, col: cursorX - left };
		const seen = isLive && terminal.modes.cursorVisible && focus.row < rows && focus.col < columns;
		return seen
			? { rows: texts, cursor: focus, focus, isLive, hasPicture: true }
			: { rows: texts, focus, isLive, hasPicture: true };
	}

	/**
	 * The last view went to the terminal: what the mouse points at and what is copied are of it from now on. A
	 * selection being made on a picture that another took the place of goes on in that one, at the same cells.
	 */
	commit(): void {
		this.#seen = this.#composed;
		const gesture = this.#gesture;
		const buffer = this.#seen.terminal?.buffer.active;
		if (gesture?.kind !== "select" || !buffer || this.#selection?.buffer === buffer) return;
		this.#select(gesture.from.row, gesture.from.col, gesture.unit, gesture.block);
		this.#extend(gesture.to.row, gesture.to.col);
	}

	/** It is not shown any more: nothing goes on of it, a drag past its edge and its selection neither. */
	close(): void {
		this.#stopEdge();
		this.#gesture = undefined;
		this.#selections.release(this);
	}

	/** What the user types goes to the pane: a press held back goes first, and the view comes back to the live screen. */
	typing(): void {
		this.#passHeld();
		this.#typed();
	}

	/**
	 * A mouse event at `row`, `col` of what {@link view} drew, which may be past its edges while a press goes on; of
	 * the picture the user sees, which a replaced one waits for.
	 */
	mouse(event: MouseEvent, row: number, col: number): void {
		const terminal = this.#follow();
		const x = col + this.#seen.left;
		const y = row + this.#seen.top;
		// Before the pane first showed, what its program asks for is not known.
		if (!terminal) return;
		const asked = terminal.modes.mouseTrackingMode !== "none";
		const gesture = this.#gesture;
		if (event.button.startsWith("wheel")) {
			if (event.action !== "press") return;
			const lines =
				event.button === "wheel-up" ? WHEEL_LINES : event.button === "wheel-down" ? -WHEEL_LINES : undefined;
			if (gesture?.kind === "select") {
				// The wheel while selecting scrolls, and the selection goes on to where the mouse is.
				if (lines) this.#scrollBy(lines);
				return this.#extend(row, col);
			}
			if (asked) {
				this.#passHeld();
				return this.#send(event, x, y);
			}
			if (lines) this.#scrollBy(lines);
			return;
		}
		if (event.action === "press") return this.#press(event, row, col, x, y, terminal);
		if (gesture) return this.#follows(gesture, event, row, col, x, y);
		// Motion with no press of Home's: of all motion, which the program asked for.
		if (asked) this.#send(event, x, y);
	}

	/** Lets go of the selection, as another pane takes it. */
	unselect(): void {
		if (!this.#selection) return;
		this.#selection = undefined;
		this.#changed();
	}

	#changed(): void {
		this.#version.set(this.#version.peek() + 1);
	}

	/** The pane's terminal; a new one, of a new picture, is of other lines than what the view and selection held. */
	#follow(): Terminal | undefined {
		const terminal = this.pane.terminal;
		if (terminal !== this.#terminal) {
			this.#terminal = terminal;
			this.#selection = undefined;
			this.#viewLine = undefined;
		}
		return terminal;
	}

	/** The buffer line a view `top` rows down begins with: the same one as before while it is above the live screen. */
	#firstLine(buffer: BufferView, top: number): number {
		const most = buffer.baseY + top;
		const held = this.#viewLine;
		if (held) {
			held.at = locate(buffer, held.line, held.at);
			if (held.at >= 0) this.#scroll = most - held.at;
		}
		this.#scroll = Math.max(0, Math.min(most, this.#scroll));
		if (this.#scroll === 0 || !held || held.at < 0) this.#viewLine = undefined;
		return most - this.#scroll;
	}

	/** Scrolls the view by `lines`, up for more; whether it moved. */
	#scrollBy(lines: number): boolean {
		const buffer = this.#terminal?.buffer.active;
		if (!buffer) return false;
		const most = buffer.baseY + this.#composed.top;
		const scroll = Math.max(0, Math.min(most, this.#scroll + lines));
		if (scroll === this.#scroll) return false;
		this.#scroll = scroll;
		// The next view shows it; until a frame of it goes out, the mouse goes by what the user sees.
		const first = most - scroll;
		const line = buffer.getLine(first);
		this.#viewLine = scroll > 0 && line ? { line, at: first } : undefined;
		this.#changed();
		return true;
	}

	/** The line shown at `row`, the nearest edge one past the view. */
	#lineAt(row: number): { line: BufferLine; at: number } | undefined {
		const { shown, first } = this.#seen;
		const at = Math.max(0, Math.min(shown.length - 1, row));
		const line = shown[at];
		return line && { line, at: first + at };
	}

	/** The span of `unit` at column `col` of the view, in `line` as the user sees it. */
	#spanAt(line: BufferLine, col: number, unit: Unit): Span {
		return { ...spanAt(this.#seen.drawn.get(line) ?? line, col + this.#seen.left, unit), line };
	}

	/** What is typed lets go of the selection, and brings the view back to the live screen. */
	#typed(): void {
		if (!this.#selection && this.#scroll === 0) return;
		this.#selection = undefined;
		this.#scroll = 0;
		this.#viewLine = undefined;
		this.#changed();
	}

	/** A press held back goes to its program now, before what comes after it. */
	#passHeld(): void {
		const gesture = this.#gesture;
		if (gesture?.kind !== "held" || !gesture.program) return;
		this.#gesture = { kind: "program" };
		this.#send(gesture.press, gesture.x, gesture.y);
	}

	#press(event: MouseEvent, row: number, col: number, x: number, y: number, terminal: Terminal): void {
		this.#passHeld();
		this.#stopEdge();
		this.#gesture = undefined;
		// A click lets go of the selection.
		this.unselect();
		const tracking = terminal.modes.mouseTrackingMode;
		const program = tracking !== "none";
		if (event.button !== "left") {
			if (!program) return;
			this.#gesture = { kind: "program" };
			return this.#send(event, x, y);
		}
		// Alt selects a block, also of a program that asked for drags; a program that asked for clicks alone cannot
		// use a drag, which selects. Either way the press waits to see whether the mouse moves.
		if (event.mods.includes("alt") || tracking === "x10" || tracking === "vt200") {
			this.#gesture = { kind: "held", press: event, row, col, x, y, program };
			return;
		}
		if (program) {
			this.#gesture = { kind: "program" };
			return this.#send(event, x, y);
		}
		// Home's own clicks: one selects from a cell on, two a word, three a line.
		const shown = this.#lineAt(row);
		if (!shown) return;
		const word = this.#spanAt(shown.line, col, "word");
		const last = this.#click;
		const now = performance.now();
		const count = last && now - last.at <= MULTI_CLICK_MS && same(last.span, word) ? (last.count % 3) + 1 : 1;
		this.#click = { span: word, at: now, count };
		this.#select(row, col, count === 1 ? "cell" : count === 2 ? "word" : "line", false);
	}

	/** What follows a press: a drag, all motion, or its release; motion with no button means its release was lost. */
	#follows(gesture: Gesture, event: MouseEvent, row: number, col: number, x: number, y: number): void {
		const released = event.action === "release" || event.button === "none";
		if (gesture.kind === "program") {
			this.#send(event, x, y);
			if (event.action === "release") this.#gesture = undefined;
			return;
		}
		if (gesture.kind === "held") {
			if (released) {
				this.#gesture = undefined;
				if (!gesture.program) return;
				this.#send(gesture.press, gesture.x, gesture.y);
				return this.#send(event, x, y);
			}
			// It moved to another cell: a selection from where it was pressed.
			if (row === gesture.row && col === gesture.col) return;
			this.#select(gesture.row, gesture.col, "cell", gesture.press.mods.includes("alt"));
			return this.#extend(row, col);
		}
		this.#extend(row, col);
		if (!released) return;
		this.#gesture = undefined;
		this.#stopEdge();
		this.#copy();
	}

	#select(row: number, col: number, unit: Unit, block: boolean): void {
		const shown = this.#lineAt(row);
		// Of the picture the user saw, a later one taking its place or not: its lines are those they pressed on.
		const buffer = this.#seen.terminal?.buffer.active;
		if (!shown || !buffer) return;
		const anchor = this.#spanAt(shown.line, col, unit);
		this.#selection = { buffer, anchor, focus: anchor, unit, block, at: { anchor: shown.at, focus: shown.at } };
		this.#gesture = { kind: "select", from: { row, col }, to: { row, col }, unit, block };
		this.#selections.take(this);
		this.#changed();
	}

	/** The selection goes on to `row`, `col`; at the top or bottom edge, the view scrolls on while it stays there. */
	#extend(row: number, col: number): void {
		if (this.#gesture?.kind === "select") this.#gesture.to = { row, col };
		const selection = this.#selection;
		const shown = this.#lineAt(row);
		if (!selection || !shown) return;
		selection.focus = this.#spanAt(shown.line, col, selection.unit);
		selection.at.focus = shown.at;
		this.#changed();
		// Its first row or past it: nothing may be above the pane on the screen.
		const up = row <= 0;
		const down = row >= this.#seen.shown.length - 1 && this.#scroll > 0;
		if (!up && !down) return this.#stopEdge();
		this.#edge = { row, col };
		this.#edgeTimer ??= setInterval(() => {
			const edge = this.#edge;
			if (!edge || this.#gesture?.kind !== "select" || !this.#scrollBy(edge.row <= 0 ? 1 : -1)) this.#stopEdge();
			else this.#extend(edge.row, edge.col);
		}, EDGE_MS);
	}

	#stopEdge(): void {
		clearInterval(this.#edgeTimer);
		this.#edgeTimer = undefined;
		this.#edge = undefined;
	}

	/** Whether the lines of `range` that were in view when last drawn still follow one another as they did. */
	#isAsDrawn(buffer: BufferView, range: Range): boolean {
		const { shown } = this.#seen;
		const first = shown.findIndex(line => line === buffer.getLine(range.first));
		const last = shown.findIndex(line => line === buffer.getLine(range.last));
		if (first < 0 && last < 0) return true;
		const top = first < 0 ? range.last - last : range.first - first;
		return shown.every(
			(line, row) => top + row < range.first || top + row > range.last || line === buffer.getLine(top + row),
		);
	}

	/** Copies what the selection covers as the user saw it, and keeps what output could change to tell when it does. */
	#copy(): void {
		const selection = this.#selection;
		const range = selection && this.#range(selection.buffer);
		if (!selection || !range || !this.#isAsDrawn(selection.buffer, range)) {
			this.unselect();
			return;
		}
		const { buffer } = selection;
		const seen = (index: number) => {
			const line = buffer.getLine(index);
			return line && (this.#seen.drawn.get(line) ?? line);
		};
		selection.kept = new Map();
		for (let index = Math.max(range.first, buffer.baseY); index <= range.last; index++) {
			const line = buffer.getLine(index);
			if (line) selection.kept.set(line, (seen(index) ?? line).translateToString());
		}
		const text = textOf(seen, range);
		if (text) this.#selections.copy(text);
	}

	/**
	 * Where the selection is now in `buffer`, the buffer shown; none while it covers nothing yet. One whose lines left
	 * the buffer, or changed under it once copied, is gone.
	 */
	#range(buffer: BufferView): Range | undefined {
		const selection = this.#selection;
		if (!selection) return undefined;
		const anchor = selection.buffer === buffer ? locate(buffer, selection.anchor.line, selection.at.anchor) : -1;
		const focus = anchor < 0 ? -1 : locate(buffer, selection.focus.line, selection.at.focus);
		const changed = [...(selection.kept ?? [])].some(([line, text]) => line.translateToString() !== text);
		if (focus < 0 || changed) {
			this.#selection = undefined;
			return undefined;
		}
		selection.at = { anchor, focus };
		// A press alone covers nothing, unless by words or lines.
		if (selection.unit === "cell" && same(selection.anchor, selection.focus)) return undefined;
		return rangeOf(selection.anchor, anchor, selection.focus, focus, selection.block);
	}
}
