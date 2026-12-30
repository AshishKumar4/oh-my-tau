/**
 * A tmux window on Home's screen: a screen for each pane tmux shows of it, where tmux lays them out, the active one
 * with an edge. What the user does there is of the frame they saw, and goes into Home's stream (`input-stream.ts`) as
 * Home takes it, where Home says: typing to the pane that frame showed active, or behind a command of theirs whose
 * outcome no frame showed yet; the mouse to the pane under it in that frame, which a press makes the active one.
 */
import { type KeyEvent, signal } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import type { MouseTracking } from "@oh-my-pi/pi-tui/driver/io";
import { padTo, sliceColumns } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import type { InputStream, Ticket } from "../../../home/input-stream";
import { keyName } from "../../../home/tmux-input";
import { type PanePlace, panePlaces } from "../../../home/tmux-layout";
import {
	isSamePane,
	type OpenWindow,
	type PaneRef,
	type ShownPane,
	type Typed,
	type WindowLayout,
} from "../../../home/workspace";
import { PaneScreen, type PaneView, type Selections } from "./pane-screen";

const RESET = "\x1b[0m";

/** A pane and what it runs: another process in it is another terminal. */
const keyOf = (pane: PaneRef) => `${pane.id} ${pane.pid}`;

/** tmux's own name of a pane listed in Home, such as `%3` of `default.4242@1%3`. */
export function tmuxPaneId(id: string): string {
	return id.slice(id.lastIndexOf("%"));
}

/** Where a pane stands in the window as drawn, and which pane with which process it is. */
export interface Place extends PanePlace {
	readonly ref: PaneRef;
}

/** What the window shows: its rows, the active pane's cursor, and where each pane stands in it. */
export interface WindowView extends PaneView {
	readonly places: readonly Place[];
}

/** Home's stream of what the user does, which tells a window of what of it went nowhere. */
export type HomeStream = InputStream<WindowScreen>;

/** What a frame drew of the window: where the panes stood in it, which one was active, and of which layout. */
interface Frame {
	readonly places: readonly Place[];
	readonly active: PaneRef | undefined;
	readonly layout: WindowLayout | undefined;
}

const NO_FRAME: Frame = { places: [], active: undefined, layout: undefined };

/** A press on the edge between panes, dragged to size them: the pane left of it or above it. */
interface EdgeDrag {
	readonly pane: PaneRef;
	readonly axis: "x" | "y";
	readonly from: number;
	/** The size the drag asks for, until a frame sends it. */
	to?: number;
}

/** A mouse event of a press, at its cell of the pane the frame the user saw showed under that press. */
export interface PaneMouse {
	readonly event: MouseEvent;
	readonly row: number;
	readonly col: number;
}

/** A key as the stream takes it: its text, or its name as tmux has it; none for what tmux has no name for. */
export function typedOf(event: Pick<KeyEvent, "id" | "text">): Typed | undefined {
	if (event.text !== undefined) return { kind: "text", text: event.text };
	const name = keyName(event.id);
	return name === undefined ? undefined : { kind: "key", name };
}

export class WindowScreen {
	readonly window: OpenWindow;
	readonly closed: Promise<void>;
	readonly #stream: HomeStream;
	readonly #selections: Selections;
	readonly #screens = new Map<string, PaneScreen>();
	#composed = NO_FRAME;
	#seen = NO_FRAME;
	/** Asks for a frame: one that shows the outcome of a command, changed or not. */
	readonly #redraws = signal(0);
	/** The place a press went on in, as the frame showed it: what follows of it goes there, wherever the mouse is. */
	#pressed: Place | undefined;
	#edge: EdgeDrag | undefined;
	/** Where the part of a window larger than the room begins, as the last view showed it. */
	#offset = { left: 0, top: 0 };
	#isClosed = false;

	constructor(window: OpenWindow, stream: HomeStream, selections: Selections) {
		this.window = window;
		this.#stream = stream;
		this.#selections = selections;
		this.closed = window.closed;
	}

	/** The screen of `pane`, while it runs the process it ran when Home saw it. */
	screenOf(pane: PaneRef): PaneScreen | undefined {
		return this.#screens.get(keyOf(pane));
	}

	/** The panes Home shows of the window, a screen each: those tmux shows, once a picture of each came. */
	#sync(panes: ReadonlyMap<string, ShownPane>): void {
		const shown = new Set<string>();
		for (const pane of panes.values()) {
			const key = keyOf(pane.ref);
			shown.add(key);
			if (this.#screens.has(key)) continue;
			const ref = pane.ref;
			this.#screens.set(
				key,
				new PaneScreen(pane, this.#selections, (event, x, y) =>
					this.#stream.input({ kind: "mouse", event, x, y }, { pane: ref }, this),
				),
			);
		}
		for (const [key, screen] of this.#screens)
			if (!shown.has(key)) {
				screen.close();
				this.#screens.delete(key);
			}
	}

	/** Where tmux shows the panes now, each with its process: one alone while tmux zooms it. */
	places(layout = this.window.layout()): Place[] {
		const byTmux = new Map(layout.panes.map(pane => [tmuxPaneId(pane.id), pane]));
		return panePlaces(layout.visible).flatMap(place => {
			const ref = byTmux.get(place.id);
			return ref ? [{ ...place, ref }] : [];
		});
	}

	/** Whether the pane tmux has active shows a picture of it: until then, what is typed waits. */
	hasPicture(): boolean {
		const { active } = this.window.layout();
		const pane = active && this.window.panes().get(active.id);
		return pane !== undefined && isSamePane(pane.ref, active) && pane.version() > 0 && pane.terminal !== undefined;
	}

	/**
	 * The window in `columns` by `rows`: each pane where tmux has it, the active one with an edge drawn by `edge`, the
	 * rest between them blank. A window larger than that shows the part where the active pane's cursor is.
	 */
	view(columns: number, rows: number, theme: Theme, edge: (text: string) => string): WindowView {
		this.#redraws();
		const layout = this.window.layout();
		this.#sync(this.window.panes());
		const whole = this.places(layout);
		const active = whole.find(place => isSamePane(place.ref, layout.active));
		const views = new Map<string, PaneView>();
		for (const place of whole) {
			const screen = this.#screens.get(keyOf(place.ref));
			if (screen) views.set(place.id, screen.view(place.columns, place.rows, theme));
		}
		const width = Math.max(0, ...whole.map(place => place.left + place.columns));
		const height = Math.max(0, ...whole.map(place => place.top + place.rows));
		// The part of a window larger than the room that the active pane's cursor is in, as a terminal would follow it,
		// whether the program shows its cursor or not.
		const at = active && views.get(active.id)?.focus;
		const fit = (offset: number, cursor: number, room: number, size: number) =>
			Math.max(
				0,
				Math.min(size - room, cursor < offset ? cursor : cursor >= offset + room ? cursor - room + 1 : offset),
			);
		const left = fit(this.#offset.left, at ? at.col + active!.left : this.#offset.left, columns, width);
		const top = fit(this.#offset.top, at ? at.row + active!.top : this.#offset.top, rows, height);
		this.#offset = { left, top };
		const drawn: string[] = [];
		for (let y = top; y < Math.min(height, top + rows); y++) {
			let row = "";
			let x = 0;
			const across = whole.filter(each => y >= each.top && y < each.top + each.rows).sort((a, b) => a.left - b.left);
			for (const place of across) {
				row += between(x, place.left, y, whole.length > 1 ? active : undefined, edge);
				const text = views.get(place.id)?.rows[y - place.top] ?? "";
				row += `${padTo(text, place.columns)}${RESET}`;
				x = place.left + place.columns;
			}
			row += between(x, width, y, whole.length > 1 ? active : undefined, edge);
			drawn.push(left > 0 || width > columns ? sliceColumns(row, left, left + columns) : row);
		}
		const places = whole.map(place => ({ ...place, left: place.left - left, top: place.top - top }));
		this.#composed = { places, active: layout.active, layout };
		const isLive = [...views.values()].every(view => view.isLive);
		const hasPicture = active !== undefined && views.get(active.id)?.hasPicture === true;
		const cursor = active && at && { row: at.row + active.top - top, col: at.col + active.left - left };
		return cursor && cursor.row >= 0 && cursor.row < rows && cursor.col >= 0 && cursor.col < columns
			? { rows: drawn, cursor, isLive, hasPicture, places }
			: { rows: drawn, isLive, hasPicture, places };
	}

	/**
	 * The last view went to the terminal: what the mouse points at and which pane typing goes to are of it from now on;
	 * a drag of an edge sends its size, once a frame.
	 */
	commit(): void {
		this.#seen = this.#composed;
		for (const screen of this.#screens.values()) screen.commit();
		const edge = this.#edge;
		if (edge?.to !== undefined) {
			const size = edge.to;
			edge.to = undefined;
			this.#stream.act(pane => this.window.resizePane(pane, edge.axis, size), { pane: edge.pane }, this);
		}
	}

	/**
	 * A frame went to the terminal that shows none of the window, as the sidebar covers all of it: nothing the mouse
	 * points at is of it, and typing goes to the pane tmux has active.
	 */
	commitCovered(): void {
		const layout = this.window.layout();
		this.#seen = { places: [], active: layout.active, layout };
	}

	/** Whether the frame the user saw last shows `pane`, with the process it runs. */
	shows(pane: PaneRef): boolean {
		return this.#seen.places.some(place => isSamePane(place.ref, pane));
	}

	/** Whether the frame the user saw last shows the window as tmux has it now: its panes, and the active one. */
	isCurrent(): boolean {
		return this.#seen.layout === this.window.layout();
	}

	/** Whether a frame of it went to the terminal: what the user does can be of it. */
	get isSeen(): boolean {
		return this.#seen !== NO_FRAME;
	}

	/** The pane the frame the user saw showed active, which typing goes to; none before a frame of it. */
	activeSeen(): PaneRef | undefined {
		return this.#seen.active;
	}

	/** A frame, which shows how a command went, changed or not. */
	redraw(): void {
		this.#redraws.set(this.#redraws.peek() + 1);
	}

	/** Runs `written`, commands of a key of the user's tmux, as it is written, for `pane`. */
	run(written: string, pane: PaneRef): Ticket {
		return this.#stream.act((target, signal) => this.window.run(written, target, signal), { pane }, this);
	}

	/** Zooms `pane`, or lets go of the zoom. */
	zoom(pane: PaneRef): Ticket {
		return this.#stream.act(target => this.window.zoom(target), { pane }, this);
	}

	/** Ends `pane` alone, as the user was asked about it. */
	killPane(pane: PaneRef): Ticket {
		return this.#stream.act(target => this.window.killPane(target), { pane }, this);
	}

	key(event: Pick<KeyEvent, "id" | "text" | "kind">, pane: PaneRef): void {
		const typed = event.kind === "release" ? undefined : typedOf(event);
		if (typed) this.#send(typed, pane);
	}

	paste(text: string, pane: PaneRef): void {
		if (text) this.#send({ kind: "paste", text }, pane);
	}

	#send(typed: Typed, pane: PaneRef): void {
		// What is typed lets go of a selection there, and brings the view back to what the pane shows now.
		this.screenOf(pane)?.typing();
		this.#stream.input(typed, { pane }, this);
	}

	/** Where the pane at `row`, `col` of the window stood as the user saw it, which pane with which process. */
	placeAt(row: number, col: number): Place | undefined {
		return this.#seen.places.find(place => isInside(place, row, col));
	}

	/**
	 * A press the user made on `pane`, and what followed of it, as it goes now, each at its cell of that pane: it makes
	 * the pane the active one, whose ticket it gives, as {@link select} does, and what follows of it goes on there.
	 */
	press(pane: PaneRef, events: readonly PaneMouse[]): Ticket | undefined {
		const place = this.#seen.places.find(each => isSamePane(each.ref, pane));
		const screen = this.screenOf(pane);
		if (!place || !screen) return undefined;
		const selected = this.select(pane);
		this.#pressed = place;
		for (const { event, row, col } of events) screen.mouse(event, row, col);
		return selected;
	}

	/**
	 * Makes `pane` the active one, as a click there does: what is typed after it goes there. Nothing when the frame the
	 * user saw shows it active.
	 */
	select(pane: PaneRef): Ticket | undefined {
		if (isSamePane(pane, this.#seen.active)) return undefined;
		return this.#stream.act(target => this.window.select(target), { pane }, this);
	}

	/**
	 * Whether a press goes on, in a pane or on an edge: what follows is its own wherever the mouse goes. Motion alone
	 * holds nothing.
	 */
	get isHolding(): boolean {
		if (this.#edge) return true;
		const pressed = this.#pressed;
		if (pressed && this.screenOf(pressed.ref)?.isHolding) return true;
		this.#pressed = undefined;
		return false;
	}

	/** The mouse reports Home needs: all motion when a program asked for it. */
	mouseTracking(): MouseTracking {
		this.#sync(this.window.panes());
		return [...this.#screens.values()].some(screen => screen.mouseTracking() === "any") ? "any" : "drag";
	}

	cursorStyle(): number {
		const { active } = this.window.layout();
		return (active && this.#screens.get(keyOf(active))?.cursorStyle()) ?? 0;
	}

	/**
	 * A mouse event at `row`, `col` of the window as the user saw it, as Home takes it: the pane's under it in that
	 * frame, or the one a press goes on in, with the program it ran then; a pane another program took over since gets
	 * none of it. A press on another pane makes it the active one, whose ticket it gives, as {@link select} does; one on
	 * the edge between two drags it.
	 */
	mouse(event: MouseEvent, row: number, col: number): Ticket | undefined {
		const places = this.#seen.places;
		const holding = this.isHolding ? this.#pressed : undefined;
		if (!holding && this.#edge) return void this.#dragEdge(event, row, col);
		const place = holding ?? places.find(each => isInside(each, row, col));
		if (!place) {
			if (event.action === "press" && event.button === "left") this.#edge = edgeAt(places, row, col);
			return undefined;
		}
		const screen = this.screenOf(place.ref);
		if (!screen) return undefined;
		const isPress = !holding && event.action === "press" && !event.button.startsWith("wheel");
		const selected = isPress ? this.select(place.ref) : undefined;
		if (isPress) this.#pressed = place;
		screen.mouse(event, row - place.top, col - place.left);
		return selected;
	}

	/** The dragged edge goes where the mouse is, as tmux's `resize-pane` takes it, sent once a frame. */
	#dragEdge(event: MouseEvent, row: number, col: number): void {
		const edge = this.#edge!;
		if (event.action !== "drag" && event.action !== "release") return;
		edge.to = Math.max(1, (edge.axis === "x" ? col : row) - edge.from);
		if (event.action === "release") {
			this.#edge = undefined;
			const size = edge.to;
			edge.to = undefined;
			this.#stream.act(pane => this.window.resizePane(pane, edge.axis, size), { pane: edge.pane }, this);
		}
	}

	resize(columns: number, rows: number): void {
		this.window.resize(columns, rows);
	}

	/** The user went in: the window takes Home's size. */
	takeRoom(): void {
		void this.window.takeRoom();
	}

	/** Whether the window holds Home's size, as the latest to take it. */
	sizing(): boolean {
		return this.window.sizing();
	}

	/**
	 * The user leaves the window: a command of theirs that runs on is given up, and the window closes once all else the
	 * user did there went out.
	 */
	close(): void {
		if (this.#isClosed) return;
		this.#isClosed = true;
		for (const screen of this.#screens.values()) screen.close();
		this.#screens.clear();
		this.#stream.leave(this);
		if (this.#stream.isIdle) this.window.close();
		else void this.#stream.idle().then(() => this.window.close());
	}
}

function isInside(place: PanePlace, row: number, col: number): boolean {
	return row >= place.top && row < place.top + place.rows && col >= place.left && col < place.left + place.columns;
}

/** The edge at `row`, `col` between panes, as the pane left of it or above it. */
function edgeAt(places: readonly Place[], row: number, col: number): EdgeDrag | undefined {
	const left = places.find(each => each.left + each.columns === col && row >= each.top && row < each.top + each.rows);
	if (left) return { pane: left.ref, axis: "x", from: left.left };
	const above = places.find(
		each => each.top + each.rows === row && col >= each.left && col < each.left + each.columns,
	);
	return above && { pane: above.ref, axis: "y", from: above.top };
}

/** The cells from `from` to `to` of row `y` between panes: blank, but along the active pane, its edge. */
function between(
	from: number,
	to: number,
	y: number,
	active: PanePlace | undefined,
	edge: (text: string) => string,
): string {
	let cells = "";
	for (let x = from; x < to; x++) {
		const glyph = active && edgeGlyph(active, x, y);
		cells += glyph ? edge(glyph) : " ";
	}
	return cells;
}

/** The line drawn at `x`, `y` along the edge of `place`, if it is next to it. */
function edgeGlyph(place: PanePlace, x: number, y: number): string | undefined {
	const right = place.left + place.columns;
	const bottom = place.top + place.rows;
	const besideX = x === place.left - 1 || x === right;
	const besideY = y === place.top - 1 || y === bottom;
	const alongX = x >= place.left - 1 && x <= right;
	const alongY = y >= place.top - 1 && y <= bottom;
	if (besideX && besideY) {
		if (y === place.top - 1) return x === right ? "┐" : "┌";
		return x === right ? "┘" : "└";
	}
	if (besideX && alongY) return "│";
	if (besideY && alongX) return "─";
	return undefined;
}
