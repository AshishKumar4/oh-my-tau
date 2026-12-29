/**
 * A pane on Home's screen: what its program shows, from its history on, and a selection of it. The mouse is the
 * program's as far as it asked for it, as in tmux; Home's for selecting and scrolling where it did not. Coordinates are
 * the pane's own, so that it can stand anywhere on the screen.
 */
import type { Accessor, KeyEvent } from "@oh-my-pi/pi-tui";
import { signal } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import type { MouseTracking } from "@oh-my-pi/pi-tui/driver/io";
import { sgrPair } from "@oh-my-pi/pi-tui/text/ansi";
import { MULTI_CLICK_MS } from "@oh-my-pi/pi-tui/text/words";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { type BufferLine, type BufferView, type SgrOptions, styledRow, type Terminal } from "@oh-my-pi/pi-utils/vterm";
import type { OpenPane } from "../../../home/workspace";
import { locate, markOf, type Range, rangeOf, type Span, spanAt, textOf, type Unit } from "./selection";

/** How many rows one turn of the wheel scrolls. */
const WHEEL_LINES = 3;
/** How often a drag held past the top or bottom edge scrolls on by a row. */
const EDGE_MS = 50;
const RESET = "\x1b[0m";

/** What a pane shows in the room it has: styled rows, and the cursor where it is in view. */
export interface PaneView {
	rows: string[];
	cursor?: { row: number; col: number };
	/** Whether it shows the pane's screen as it is now: a picture of it, not its history. */
	isLive: boolean;
}

/** What all panes of one Home share: one selection at a time, and where a copy of it goes. */
export class Selections {
	#owner: PaneScreen | undefined;

	constructor(readonly copy: (text: string) => void) {}

	/** `owner` holds the selection from now on; the pane that held it lets go of it. */
	take(owner: PaneScreen): void {
		if (this.#owner !== owner) this.#owner?.unselect();
		this.#owner = owner;
	}
}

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
	/** A selection being made. */
	| { readonly kind: "select" };

/** Whether two spans are the same columns of the same line. */
function same(a: Span, b: Span): boolean {
	return a.line === b.line && a.start === b.start && a.end === b.end;
}

export class PaneScreen {
	readonly pane: OpenPane;
	readonly #selections: Selections;
	readonly #sgr: SgrOptions;
	readonly #version = signal(0);
	#terminal: Terminal | undefined;
	/** The lines the last view showed, a row each, the buffer line of its first, and how far it is moved right and down. */
	#shown: BufferLine[] = [];
	/** Those of the live screen as they were drawn: output may change them before the user's next move is read. */
	#drawn = new Map<BufferLine, BufferLine>();
	#first = 0;
	#left = 0;
	#top = 0;
	/** How many rows above the live screen the view shows; 0 follows the pane. Above, it stays on the same line. */
	#scroll = 0;
	#viewLine: { line: BufferLine; at: number } | undefined;
	#selection: Selection | undefined;
	#gesture: Gesture | undefined;
	#click: { span: Span; at: number; count: number } | undefined;
	#edge: { row: number; col: number } | undefined;
	#edgeTimer: Timer | undefined;

	constructor(pane: OpenPane, selections: Selections, sgr: SgrOptions = {}) {
		this.pane = pane;
		this.#selections = selections;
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
		if (!terminal) return { rows: [], isLive: false };
		const buffer = terminal.buffer.active;
		const cursorX = Math.min(terminal.cols - 1, buffer.cursorX);
		const cursorY = buffer.cursorY;
		// A pane wider or taller than the room shows from its top left, moved along so that the cursor stays in view.
		const fit = (offset: number, at: number, room: number, size: number) =>
			Math.max(0, Math.min(size - room, at < offset ? at : at >= offset + room ? at - room + 1 : offset));
		this.#left = fit(this.#left, cursorX, columns, terminal.cols);
		this.#top = fit(this.#top, cursorY, rows, terminal.rows);
		this.#first = this.#firstLine(buffer);
		const range = this.#range(buffer);
		const [mark] = sgrPair(text => theme.bg("selectedBg", theme.fgResolved("text", text)));
		const shown: BufferLine[] = [];
		const drawn: string[] = [];
		this.#drawn.clear();
		for (let row = 0; row < Math.min(rows, terminal.rows); row++) {
			const index = this.#first + row;
			const line = buffer.getLine(index);
			if (!line) break;
			shown.push(line);
			if (index >= buffer.baseY) this.#drawn.set(line, line.snapshot());
			const marked = range && markOf(range, index, line);
			const text = styledRow(
				line,
				this.#sgr,
				this.#left,
				this.#left + columns,
				undefined,
				marked && { start: marked[0], end: marked[1], sgr: mark },
			);
			drawn.push(text.includes("\x1b[") ? `${text}${RESET}` : text);
		}
		this.#shown = shown;
		const isLive = this.#scroll === 0;
		const seen = isLive && terminal.modes.cursorVisible;
		const cursor = seen ? { row: cursorY - this.#top, col: cursorX - this.#left } : undefined;
		return cursor && cursor.row < rows && cursor.col < columns
			? { rows: drawn, cursor, isLive }
			: { rows: drawn, isLive };
	}

	key(event: Pick<KeyEvent, "id" | "text" | "kind">): void {
		if (event.kind === "release") return;
		this.#passHeld();
		this.#typed();
		this.pane.key(event);
	}

	paste(text: string): void {
		this.#passHeld();
		this.#typed();
		this.pane.paste(text);
	}

	/** A mouse event at `row`, `col` of what {@link view} drew, which may be past its edges while a press goes on. */
	mouse(event: MouseEvent, row: number, col: number): void {
		const terminal = this.#follow();
		const x = col + this.#left;
		const y = row + this.#top;
		// Before the pane first showed, what its program asks for is not known: the event waits in line for it.
		if (!terminal) return this.pane.mouse(event, x, y);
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
				return this.pane.mouse(event, x, y);
			}
			if (lines) this.#scrollBy(lines);
			return;
		}
		if (event.action === "press") return this.#press(event, row, col, x, y, terminal);
		if (gesture) return this.#follows(gesture, event, row, col, x, y);
		// Motion with no press of Home's: of all motion, which the program asked for.
		if (asked) this.pane.mouse(event, x, y);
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

	/** The buffer line the view begins with: the same one as before while it is above the live screen. */
	#firstLine(buffer: BufferView): number {
		const most = buffer.baseY + this.#top;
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
		const most = buffer.baseY + this.#top;
		const scroll = Math.max(0, Math.min(most, this.#scroll + lines));
		if (scroll === this.#scroll) return false;
		this.#scroll = scroll;
		this.#first = most - scroll;
		this.#shown = this.#shown.map((_, row) => buffer.getLine(this.#first + row)!);
		this.#viewLine = scroll > 0 ? { line: this.#shown[0]!, at: this.#first } : undefined;
		this.#changed();
		return true;
	}

	/** The line shown at `row`, the nearest edge one past the view. */
	#lineAt(row: number): { line: BufferLine; at: number } | undefined {
		const at = Math.max(0, Math.min(this.#shown.length - 1, row));
		const line = this.#shown[at];
		return line && { line, at: this.#first + at };
	}

	/** The span of `unit` at column `col` of the view, in `line` as the user sees it. */
	#spanAt(line: BufferLine, col: number, unit: Unit): Span {
		return { ...spanAt(this.#drawn.get(line) ?? line, col + this.#left, unit), line };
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
		this.pane.mouse(gesture.press, gesture.x, gesture.y);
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
			return this.pane.mouse(event, x, y);
		}
		// Alt selects a block, also of a program that asked for drags; a program that asked for clicks alone cannot
		// use a drag, which selects. Either way the press waits to see whether the mouse moves.
		if (event.mods.includes("alt") || tracking === "x10" || tracking === "vt200") {
			this.#gesture = { kind: "held", press: event, row, col, x, y, program };
			return;
		}
		if (program) {
			this.#gesture = { kind: "program" };
			return this.pane.mouse(event, x, y);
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
			this.pane.mouse(event, x, y);
			if (event.action === "release") this.#gesture = undefined;
			return;
		}
		if (gesture.kind === "held") {
			if (released) {
				this.#gesture = undefined;
				if (!gesture.program) return;
				this.pane.mouse(gesture.press, gesture.x, gesture.y);
				return this.pane.mouse(event, x, y);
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
		const buffer = this.#terminal?.buffer.active;
		if (!shown || !buffer) return;
		const anchor = this.#spanAt(shown.line, col, unit);
		this.#selection = { buffer, anchor, focus: anchor, unit, block, at: { anchor: shown.at, focus: shown.at } };
		this.#gesture = { kind: "select" };
		this.#selections.take(this);
		this.#changed();
	}

	/** The selection goes on to `row`, `col`; at the top or bottom edge, the view scrolls on while it stays there. */
	#extend(row: number, col: number): void {
		const selection = this.#selection;
		const shown = this.#lineAt(row);
		if (!selection || !shown) return;
		selection.focus = this.#spanAt(shown.line, col, selection.unit);
		selection.at.focus = shown.at;
		this.#changed();
		// Its first row or past it: nothing may be above the pane on the screen.
		const up = row <= 0;
		const down = row >= this.#shown.length - 1 && this.#scroll > 0;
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
		const first = this.#shown.findIndex(line => line === buffer.getLine(range.first));
		const last = this.#shown.findIndex(line => line === buffer.getLine(range.last));
		if (first < 0 && last < 0) return true;
		const top = first < 0 ? range.last - last : range.first - first;
		return this.#shown.every(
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
			return line && (this.#drawn.get(line) ?? line);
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
