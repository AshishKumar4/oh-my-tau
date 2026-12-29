/**
 * A tmux window open in Home: a screen for each of its panes, where tmux lays them out, the pane tmux has active taking
 * what is typed. Panes come and go as tmux lists them; a pane whose program ends takes only itself away.
 */
import { type Accessor, type KeyEvent, type Signal, signal } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import type { MouseTracking } from "@oh-my-pi/pi-tui/driver/io";
import { padTo, sliceColumns } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { type PanePlace, panePlaces } from "../../../home/tmux-layout";
import type { OpenPane, TerminalPane, TerminalWindow } from "../../../home/workspace";
import { PaneScreen, type PaneView, type Selections } from "./pane-screen";

const RESET = "\x1b[0m";

type Room = { readonly columns: number; readonly rows: number };

/** A pane and what it runs: another process in it is another terminal. */
const keyOf = (pane: Pick<TerminalPane, "id" | "pid">) => `${pane.id} ${pane.pid}`;

/** tmux's own name of a pane listed in Home, such as `%3` of `default.4242@1%3`. */
export function tmuxPaneId(id: string): string {
	return id.slice(id.lastIndexOf("%"));
}

/** What the window shows: its rows, the active pane's cursor, and where each pane stands in it. */
export interface WindowView extends PaneView {
	readonly places: readonly PanePlace[];
}

/** A press on the edge between panes, dragged to size them: the pane left of it or above it. */
interface EdgeDrag {
	readonly pane: string;
	readonly axis: "x" | "y";
	readonly from: number;
}

export class WindowScreen {
	/** Settles when no pane of it is open any more; fails, saying why, when none ever showed. */
	readonly closed: Promise<void>;
	readonly #open: (pane: TerminalPane, room: Room) => OpenPane;
	readonly #selections: Selections;
	readonly #screens = signal<ReadonlyMap<string, PaneScreen>>(new Map());
	readonly #window: Signal<TerminalWindow>;
	readonly #done = Promise.withResolvers<void>();
	/** Panes that ended, kept from opening again while tmux still lists them, as one held by remain-on-exit. */
	readonly #ended = new Set<string>();
	/** The pane whose client sizes the window: the active one when it opened, then another when it ends. */
	#lead: string | undefined;
	#inside = false;
	#room: Room;
	#showed = false;
	/** The pane Home made active, until tmux lists it so. */
	readonly #choosing = signal<string | undefined>(undefined);
	#edge: EdgeDrag | undefined;
	/** Where the panes stood in the last view; and in the one the user saw, by which a point is in a pane or not. */
	#composed: readonly PanePlace[] = [];
	#seen: readonly PanePlace[] = [];
	/** Told what tmux would not do of what a click or a drag asked. */
	readonly #failed: (error: unknown) => void;

	constructor(
		window: TerminalWindow,
		room: Room,
		open: (pane: TerminalPane, room: Room) => OpenPane,
		selections: Selections,
		failed: (error: unknown) => void,
	) {
		this.#open = open;
		this.#selections = selections;
		this.#failed = failed;
		this.#room = room;
		this.#window = signal(window);
		this.closed = this.#done.promise;
		this.follow(window);
	}

	/** The window as tmux listed it last. */
	get window(): TerminalWindow {
		return this.#window.peek();
	}

	/** The screens of its panes, by pane and program. */
	get screens(): Accessor<ReadonlyMap<string, PaneScreen>> {
		return this.#screens;
	}

	/** Follows the window as tmux lists it now: panes that came open, those that went close. */
	follow(window: TerminalWindow): void {
		this.#window.set(window);
		const screens = new Map(this.#screens.peek());
		// The active pane first: its picture is the one the user waits for.
		const panes = [...window.panes].sort((a, b) => Number(b.active) - Number(a.active));
		const listed = new Set(panes.map(keyOf));
		for (const [key, screen] of screens) {
			if (listed.has(key)) continue;
			screens.delete(key);
			screen.pane.close();
		}
		for (const pane of panes) {
			const key = keyOf(pane);
			if (screens.has(key) || this.#ended.has(key)) continue;
			const opened = this.#open(pane, this.#room);
			screens.set(key, new PaneScreen(opened, this.#selections));
			opened.closed.then(
				() => this.#gone(key),
				(error: unknown) => this.#gone(key, error),
			);
		}
		this.#screens.set(screens);
		const choosing = this.#choosing.peek();
		const active = window.panes.find(pane => pane.active);
		if (choosing && active && tmuxPaneId(active.id) === choosing) this.#choosing.set(undefined);
		// A new lead, when the one that sized it went, takes the room in its place.
		if (!this.#lead || !screens.has(this.#lead)) {
			this.#lead = this.#keyOfActive() ?? screens.keys().next().value;
			if (this.#inside) this.#leadScreen()?.pane.takeRoom();
		}
		if (screens.size === 0) this.#done.resolve();
	}

	/** The screen of the pane tmux has active, or the one Home just made so. */
	active(): PaneScreen | undefined {
		const screens = this.#screens();
		const key = this.#keyOfActive();
		return key === undefined ? undefined : screens.get(key);
	}

	/** Whether the active pane shows a picture of it. */
	hasPicture(): boolean {
		const active = this.active();
		return active !== undefined && active.pane.version() > 0 && active.pane.terminal !== undefined;
	}

	/** The user went in: the window takes the room's size, by its lead pane, and follows it. */
	takeRoom(): void {
		this.#inside = true;
		this.#leadScreen()?.pane.takeRoom();
	}

	/** Whether the window holds Home's size, as the latest to take it. */
	sizing(): boolean {
		this.#screens();
		return this.#leadScreen()?.pane.sizing() === true;
	}

	resize(columns: number, rows: number): void {
		this.#room = { columns, rows };
		for (const screen of this.#screens.peek().values()) screen.pane.resize(columns, rows);
	}

	/** The user leaves the window: what still waits for a frame reaches each pane first. */
	close(): void {
		for (const screen of this.#screens.peek().values()) screen.close();
	}

	/** The last view went to the terminal: what the mouse points at, and in which pane, is of it from now on. */
	commit(): void {
		this.#seen = this.#composed;
		for (const screen of this.#screens.peek().values()) screen.commit();
	}

	/**
	 * Runs one command of tmux on the active pane, its target put in, after what was typed before it. What it changes
	 * of the window's layout is Home's doing: a window Home sizes goes on at Home's size, laid out anew.
	 */
	async run(command: string, on = this.active()): Promise<boolean> {
		if (!on) return false;
		const ran = await on.pane.run(command);
		if (ran && this.#inside) this.#leadScreen()?.pane.takeRoom();
		return ran;
	}

	/** Makes the pane tmux names `id` the active one, in tmux as a click there does; what is typed after goes to it. */
	select(id: string): void {
		const screen = this.screenOf(id);
		const active = this.#activePane();
		if (!screen || (active && tmuxPaneId(active.id) === id)) return;
		this.#choosing.set(id);
		const chosen = (ran: boolean) => {
			if (!ran && this.#choosing.peek() === id) this.#choosing.set(undefined);
		};
		screen.pane.run("select-pane").then(chosen, (error: unknown) => {
			chosen(false);
			this.#failed(error);
		});
	}

	/** The next or previous pane of the window, in tmux's order, made the active one. */
	selectNext(step: 1 | -1): void {
		const places = this.places();
		const active = this.#activePane();
		const at = places.findIndex(place => active !== undefined && place.id === tmuxPaneId(active.id));
		const next = places[(at + step + places.length) % places.length];
		if (next) this.select(next.id);
	}

	/** The pane of `screen`, as tmux names it. */
	idOf(screen: PaneScreen): string | undefined {
		const key = [...this.#screens.peek()].find(([, each]) => each === screen)?.[0];
		const pane = key && this.#window.peek().panes.find(each => keyOf(each) === key);
		return pane ? tmuxPaneId(pane.id) : undefined;
	}

	/** The pane at `row`, `col` of the window as the user saw it, as tmux names it. */
	paneAt(row: number, col: number): string | undefined {
		return this.#seen.find(place => isInside(place, row, col))?.id;
	}

	/** Where its panes stand, as tmux shows them now: one alone while tmux zooms it. */
	places(): PanePlace[] {
		const layout = this.#leadScreen(true)?.pane.layout() || this.#window().layout;
		return panePlaces(layout);
	}

	/**
	 * The window in `columns` by `rows` from its top left, each pane where tmux has it, the active one with an edge
	 * drawn by `edge`, the rest of the space between them blank.
	 */
	view(columns: number, rows: number, theme: Theme, edge: (text: string) => string): WindowView {
		const places = this.places();
		this.#composed = places;
		const screens = this.#screens();
		const activeKey = this.#keyOfActive();
		const active = places.find(place => this.#keyOf(place.id) === activeKey);
		const views = new Map<string, PaneView>();
		for (const place of places) {
			const screen = screens.get(this.#keyOf(place.id) ?? "");
			if (screen) views.set(place.id, screen.view(place.columns, place.rows, theme));
		}
		const width = Math.max(0, ...places.map(place => place.left + place.columns));
		const height = Math.min(rows, Math.max(0, ...places.map(place => place.top + place.rows)));
		const drawn: string[] = [];
		for (let y = 0; y < height; y++) {
			let row = "";
			let x = 0;
			const across = places
				.filter(each => y >= each.top && y < each.top + each.rows)
				.sort((a, b) => a.left - b.left);
			for (const place of across) {
				row += between(x, place.left, y, places.length > 1 ? active : undefined, edge);
				const text = views.get(place.id)?.rows[y - place.top] ?? "";
				row += `${padTo(text, place.columns)}${RESET}`;
				x = place.left + place.columns;
			}
			row += between(x, width, y, places.length > 1 ? active : undefined, edge);
			drawn.push(width > columns ? sliceColumns(row, 0, columns) : row);
		}
		const activeView = active && views.get(active.id);
		const isLive = [...views.values()].every(view => view.isLive);
		// A picture is there of the pane that takes what is typed.
		const hasPicture = activeView?.hasPicture === true;
		const at = activeView?.cursor;
		if (!active || !at) return { rows: drawn, isLive, hasPicture, places };
		const cursor = { row: at.row + active.top, col: at.col + active.left };
		return cursor.row < rows && cursor.col < columns
			? { rows: drawn, cursor, isLive, hasPicture, places }
			: { rows: drawn, isLive, hasPicture, places };
	}

	/** Whether a press goes on, in a pane or on an edge: what follows is its own wherever the mouse goes. */
	get isHolding(): boolean {
		return this.#edge !== undefined || [...this.#screens.peek().values()].some(screen => screen.isHolding);
	}

	/** The mouse reports Home needs: all motion when a program asked for it. */
	mouseTracking(): MouseTracking {
		return [...this.#screens().values()].some(screen => screen.mouseTracking() === "any") ? "any" : "drag";
	}

	cursorStyle(): number {
		return this.active()?.cursorStyle() ?? 0;
	}

	/**
	 * A mouse event at `row`, `col` of the window: the pane's under it, or the one a press goes on in. A press on
	 * another pane makes it the active one; one on the edge between two drags it.
	 */
	mouse(event: MouseEvent, row: number, col: number): void {
		const places = this.#seen;
		const holding = [...this.#screens.peek()].find(([, screen]) => screen.isHolding);
		if (holding) {
			const place = places.find(each => this.#keyOf(each.id) === holding[0]);
			return holding[1].mouse(event, row - (place?.top ?? 0), col - (place?.left ?? 0));
		}
		if (this.#edge) return this.#dragEdge(event, row, col);
		const place = places.find(each => isInside(each, row, col));
		if (!place) {
			if (event.action === "press" && event.button === "left") this.#edge = edgeAt(places, row, col);
			return;
		}
		const screen = this.screenOf(place.id);
		if (!screen) return;
		if (event.action === "press" && !event.button.startsWith("wheel")) this.select(place.id);
		screen.mouse(event, row - place.top, col - place.left);
	}

	/** A key or a paste goes to the active pane. */
	key(event: Pick<KeyEvent, "id" | "text" | "kind">): void {
		this.active()?.key(event);
	}

	paste(text: string): void {
		this.active()?.paste(text);
	}

	#gone(key: string, error?: unknown): void {
		this.#ended.add(key);
		const screens = new Map(this.#screens.peek());
		if (!screens.delete(key)) return;
		this.#screens.set(screens);
		this.#showed ||= error === undefined;
		if (screens.size > 0) {
			if (this.#lead === key) {
				this.#lead = this.#keyOfActive() ?? screens.keys().next().value;
				if (this.#inside) this.#leadScreen()?.pane.takeRoom();
			}
			return;
		}
		if (!this.#showed && error !== undefined) this.#done.reject(error);
		else this.#done.resolve();
	}

	/** The lead pane's screen; `tracked` reads it as painters do. */
	#leadScreen(tracked = false): PaneScreen | undefined {
		const screens = tracked ? this.#screens() : this.#screens.peek();
		return this.#lead === undefined ? undefined : screens.get(this.#lead);
	}

	/**
	 * The pane that takes what is typed: the one Home just made active; else the one tmux says is, as soon as it does;
	 * else the active one of the list.
	 */
	#activePane(): TerminalPane | undefined {
		const { panes } = this.#window();
		const choosing = this.#choosing();
		const screens = this.#screens();
		const told = [...screens].find(([, screen]) => screen.pane.active())?.[0];
		return (
			panes.find(pane => tmuxPaneId(pane.id) === choosing) ??
			panes.find(pane => keyOf(pane) === told) ??
			panes.find(pane => pane.active) ??
			panes[0]
		);
	}

	/** Whether tmux shows panes the list has not named yet, as one just split off. */
	hasUnlisted(): boolean {
		const listed = new Set(this.#window().panes.map(pane => tmuxPaneId(pane.id)));
		return this.places().some(place => !listed.has(place.id));
	}

	#keyOfActive(): string | undefined {
		const pane = this.#activePane();
		return pane && keyOf(pane);
	}

	/** The key of the open pane tmux names `id`. */
	#keyOf(id: string): string | undefined {
		const pane = this.#window.peek().panes.find(each => tmuxPaneId(each.id) === id);
		return pane && keyOf(pane);
	}

	/** The screen of the pane tmux names `id`. */
	screenOf(id: string): PaneScreen | undefined {
		const key = this.#keyOf(id);
		return key === undefined ? undefined : this.#screens.peek().get(key);
	}

	/** The dragged edge goes where the mouse is, as tmux's `resize-pane` takes it. */
	#dragEdge(event: MouseEvent, row: number, col: number): void {
		const edge = this.#edge!;
		if (event.action === "release") this.#edge = undefined;
		if (event.action !== "drag" && event.action !== "release") return;
		const size = Math.max(1, (edge.axis === "x" ? col : row) - edge.from);
		this.run(`resize-pane ${edge.axis === "x" ? "-x" : "-y"} ${size}`, this.screenOf(edge.pane)).catch(this.#failed);
	}
}

function isInside(place: PanePlace, row: number, col: number): boolean {
	return row >= place.top && row < place.top + place.rows && col >= place.left && col < place.left + place.columns;
}

/** The edge at `row`, `col` between panes, as the pane left of it or above it. */
function edgeAt(places: readonly PanePlace[], row: number, col: number): EdgeDrag | undefined {
	const left = places.find(each => each.left + each.columns === col && row >= each.top && row < each.top + each.rows);
	if (left) return { pane: left.id, axis: "x", from: left.left };
	const above = places.find(
		each => each.top + each.rows === row && col >= each.left && col < each.left + each.columns,
	);
	return above && { pane: above.id, axis: "y", from: above.top };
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
