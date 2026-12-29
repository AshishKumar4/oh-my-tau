/**
 * A tmux window on Home's screen: a screen for each pane tmux shows of it, where tmux lays them out, the active one
 * with an edge. What the user does there is of the frame they saw, and goes into Home's stream (`input-stream.ts`):
 * typing to the pane that frame showed active, or, after a command of theirs, to where tmux answered the keys are,
 * until a frame showed that; the mouse to the pane under it, which a press makes the active one.
 */
import { type KeyEvent, signal } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import type { MouseTracking } from "@oh-my-pi/pi-tui/driver/io";
import { padTo, sliceColumns } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { type InputStream, LostError, type Recipient, type Ticket } from "../../../home/input-stream";
import { keyName } from "../../../home/tmux-input";
import { type PanePlace, panePlaces } from "../../../home/tmux-layout";
import {
	type Answer,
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

/** A key as the stream takes it: its text, or its name as tmux has it; none for what tmux has no name for. */
function typedOf(event: Pick<KeyEvent, "id" | "text">): Typed | undefined {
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
	/**
	 * The user's last command here, until a frame drawn after its answer went out: what they type meanwhile goes where
	 * tmux answered the keys are.
	 */
	#command: { readonly ticket: Ticket; settled: boolean; drawn: boolean } | undefined;
	/** Counts the user's commands here that settled: each asks for a frame, which shows its outcome, changed or not. */
	readonly #settled = signal(0);
	/** What the user did on a picture replaced since, and all that came after it: it waits for a frame of the new one. */
	#held: { readonly place?: Place; readonly mouse?: MouseEvent; readonly pass: () => void }[] = [];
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
		this.#settled();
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
		// The part of a window larger than the room that the active pane's cursor is in, as a terminal would follow it.
		const at = active && views.get(active.id)?.cursor;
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
		if (this.#command?.settled) this.#command.drawn = true;
		const isLive = [...views.values()].every(view => view.isLive);
		const hasPicture = active !== undefined && views.get(active.id)?.hasPicture === true;
		const cursor = active && at && { row: at.row + active.top - top, col: at.col + active.left - left };
		return cursor && cursor.row >= 0 && cursor.row < rows && cursor.col >= 0 && cursor.col < columns
			? { rows: drawn, cursor, isLive, hasPicture, places }
			: { rows: drawn, isLive, hasPicture, places };
	}

	/**
	 * The last view went to the terminal: what the mouse points at, which pane typing goes to, and what was held for a
	 * picture of it are of it from now on; a drag of an edge sends its size, once a frame.
	 */
	commit(): void {
		this.#seen = this.#composed;
		for (const screen of this.#screens.values()) screen.commit();
		if (this.#command?.drawn) this.#command = undefined;
		this.#passHeld();
		const edge = this.#edge;
		if (edge?.to !== undefined) {
			const size = edge.to;
			edge.to = undefined;
			this.#act(pane => this.window.resizePane(pane, edge.axis, size), { pane: edge.pane });
		}
	}

	/** What was held for a picture that is now the one the user sees goes on, in its order, until one waits again. */
	#passHeld(): void {
		while (this.#held.length > 0) {
			const first = this.#held[0]!;
			const screen = first.place && this.screenOf(first.place.ref);
			if (screen?.isReplaced && !this.#isClosed) return;
			this.#held.shift();
			first.pass();
		}
	}

	/** Where what is typed now goes: behind the last command until a frame showed its outcome; else the active pane. */
	#recipient(): Recipient | undefined {
		if (this.#command) return { behind: this.#command.ticket };
		const active = this.#seen.active;
		return active && { pane: active };
	}

	/** Keeps `ticket` as the user's last command here, the one typing goes behind until a frame showed its outcome. */
	#track(ticket: Ticket): Ticket {
		const command = { ticket, settled: false, drawn: false };
		this.#command = command;
		const settle = () => {
			command.settled = true;
			this.#settled.set(this.#settled.peek() + 1);
		};
		ticket.ran.then(settle, settle);
		return ticket;
	}

	/**
	 * `make`'s ticket for `on`, made now, or once what is held went on and a frame showed where typing goes: what stands
	 * behind it waits for it either way.
	 */
	#enqueue(make: (on: Recipient) => Ticket, on = this.#recipient()): Ticket {
		if (this.#held.length === 0 && on) return this.#track(make(on));
		const later = Promise.withResolvers<Answer>();
		later.promise.catch(() => undefined);
		this.#held.push({
			pass: () => {
				const at = on ?? this.#recipient();
				if (at) make(at).ran.then(later.resolve, later.reject);
				else later.reject(new LostError());
			},
		});
		return this.#track({ ran: later.promise });
	}

	/** Runs `written`, commands of a key of the user's tmux, as it is written, where typing goes now. */
	run(written: string): Ticket {
		return this.#enqueue(on => this.#stream.command(written, on, this));
	}

	/** Zooms the pane typing goes to, or lets go of the zoom. */
	zoom(): Ticket {
		return this.#act(pane => this.window.zoom(pane));
	}

	/** Ends `pane` alone, as the user was asked about it. */
	killPane(pane: PaneRef): Ticket {
		return this.#act(target => this.window.killPane(target), { pane });
	}

	#act(run: (pane: PaneRef) => Promise<Answer>, on?: Recipient): Ticket {
		return this.#enqueue(at => this.#stream.act(run, at, this), on ?? this.#recipient());
	}

	/** The pane typing goes to now, as the frame the user saw drew it; none behind a command. */
	paneOfTyping(): PaneRef | undefined {
		return this.#command ? undefined : this.#seen.active;
	}

	key(event: Pick<KeyEvent, "id" | "text" | "kind">): void {
		if (event.kind === "release") return;
		const typed = typedOf(event);
		if (typed) this.#input(typed);
	}

	paste(text: string): void {
		if (text) this.#input({ kind: "paste", text });
	}

	/** What is typed waits behind what is held, and for the first frame that shows where it goes. */
	#input(typed: Typed): void {
		if (this.#held.length > 0 || !this.#recipient()) return void this.#held.push({ pass: () => this.#send(typed) });
		this.#send(typed);
	}

	#send(typed: Typed): void {
		const to = this.#recipient();
		if (!to) return;
		if ("pane" in to) this.screenOf(to.pane)?.typing();
		this.#stream.input(typed, to, this);
	}

	/** The pane at `row`, `col` of the window as the user saw it. */
	paneAt(row: number, col: number): PaneRef | undefined {
		return this.#seen.places.find(place => isInside(place, row, col))?.ref;
	}

	/** Makes `pane` the active one, as a click there does; what is typed after it goes there. */
	select(pane: PaneRef): void {
		if (!isSamePane(pane, this.#seen.active)) this.#act(target => this.window.select(target), { pane });
	}

	/**
	 * Whether a press goes on, in a pane or on an edge, or waits for its picture with its release not after it: what
	 * follows is its own wherever the mouse goes. Motion alone holds nothing.
	 */
	get isHolding(): boolean {
		return this.#edge !== undefined || this.#holdingPlace() !== undefined;
	}

	/** The pane a press goes on in: one that waits for its picture, its release not after it, or one it reached. */
	#holdingPlace(): Place | undefined {
		const last = this.#held.findLast(
			({ mouse }) =>
				mouse && (mouse.action === "press" || mouse.action === "release") && !mouse.button.startsWith("wheel"),
		);
		if (last) return last.mouse?.action === "press" ? last.place : undefined;
		return this.#seen.places.find(place => this.screenOf(place.ref)?.isHolding);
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
	 * A mouse event at `row`, `col` of the window as the user saw it: the pane's under it, or the one a press goes on
	 * in. A press on another pane makes it the active one; one on the edge between two drags it.
	 */
	mouse(event: MouseEvent, row: number, col: number): void {
		const places = this.#seen.places;
		const holding = this.#holdingPlace();
		const place = holding ?? places.find(each => isInside(each, row, col));
		if (!holding && this.#edge) return this.#dragEdge(event, row, col);
		if (!place) {
			if (event.action === "press" && event.button === "left") this.#edge = edgeAt(places, row, col);
			return;
		}
		const screen = this.screenOf(place.ref);
		if (!screen) return;
		const pass = () => {
			if (!holding && event.action === "press" && !event.button.startsWith("wheel")) this.select(place.ref);
			screen.mouse(event, row - place.top, col - place.left);
		};
		// What the user saw of it is a picture it has replaced since: the cells are where they were.
		if (this.#held.length > 0 || screen.isReplaced) return void this.#held.push({ place, mouse: event, pass });
		pass();
	}

	/** The dragged edge goes where the mouse is, as tmux's `resize-pane` takes it, sent once a frame. */
	#dragEdge(event: MouseEvent, row: number, col: number): void {
		const edge = this.#edge!;
		if (event.action !== "drag" && event.action !== "release") return;
		edge.to = Math.max(1, (edge.axis === "x" ? col : row) - edge.from);
		if (event.action === "release") {
			this.#edge = undefined;
			const size = edge.to;
			this.#act(pane => this.window.resizePane(pane, edge.axis, size), { pane: edge.pane });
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
	 * The user leaves the window: what waits for a frame goes on first, and the window closes once all the user did
	 * there went out.
	 */
	close(): void {
		if (this.#isClosed) return;
		this.#isClosed = true;
		this.#seen = this.#composed;
		this.#passHeld();
		for (const screen of this.#screens.values()) screen.close();
		this.#screens.clear();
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
