/**
 * A pane a client looks at. It is opened as Home opens a pane (`TmuxPane`), which keeps its screen and passes on what
 * the user does, by its rules: to this pane only, while it runs what was listed. The screen goes to the client as
 * steps (`screen.ts`), with the newest state, never more than 60 a second, and only as fast as the network takes
 * them: two may always be on the way; more while the oldest of them is younger than the shortest round trip the acks
 * measured, and a little. A network that queues delays the acks, and the steps wait for it: so a slow network shows
 * the newest screen within about a round trip, not a backlog. A client that acknowledges nothing for {@link STALL_MS}
 * is gone, as a phone whose app went to sleep: the view ends with `stalled`, and its window gets its size back.
 *
 * With `sizes`, the window takes the size of the client's room, as Home gives it when the user goes in: the latest
 * view to ask has it, here or in any other Home or service; one that lost it goes on looking and hears `sizes:false`.
 *
 *   client {v, op:"view", pane:{id, pid}, columns, rows, sizes}
 *   hub    {v, n, ...step}                              the last one has `end`
 *   client {v, ack:n}   {v, input:[...]}   {v, size:[columns, rows]}   {v, sizes:true}   {v, close:true}
 */
import { createRoot, effect, untrack } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { isRecord, toError } from "@oh-my-pi/pi-utils";
import type { TmuxWorkspace } from "../home/tmux";
import type { TmuxPane } from "../home/tmux-pane";
import { ChangedError } from "../home/tmux-server";
import type { TerminalPane } from "../home/workspace";
import { ScreenEncoder, type Step } from "./screen";
import { paneNamed } from "./terminals";

/** At most 60 steps a second. */
const STEP_MS = 1000 / 60;
/** Steps that may always be on the way to the client at once. */
const ON_THE_WAY = 2;
/** The round trips the acks measured in this long stand for the network: a phone moves from one to another. */
const ROUND_TRIP_MS = 10_000;
/**
 * No ack for this long, with steps on the way: the client is gone without a word, as a phone whose app iOS suspended.
 * By then TCP itself has sent again four times (after 1, 2, 4 and 8 s).
 */
export const STALL_MS = 15_000;
/** The largest frame of the paired transport, in bytes of JSON (`gateway.ts`). */
export const FRAME_BYTES = 16 * 1024 * 1024;
/** Room in a frame for what is around a paste: the frame's own fields and the view's name. */
const ENVELOPE_BYTES = 64 * 1024;
/**
 * Bytes of input that may wait to reach the panes of one client's views. A paste of this much reaches its pane over
 * every transport: in one frame of the paired one, with its envelope, even where each of its bytes takes two in JSON,
 * as line ends and quotes do. 8 MiB less 32 KiB.
 */
export const WAITING_INPUT = (FRAME_BYTES - ENVELOPE_BYTES) / 2;
/** tmux's own bound of a window's side (`WINDOW_MAXIMUM`, tmux.h): `resize-window` refuses more. */
const WINDOW_MAXIMUM = 10_000;
/** The fewest columns: the screen kept of a pane has two at least. */
const COLUMNS_FEWEST = 2;

/** The client's name of a view. */
export type ViewName = string | number;

const ACTIONS: ReadonlySet<string> = new Set(["press", "release", "move", "drag"]);
const BUTTONS: ReadonlySet<string> = new Set([
	"left",
	"middle",
	"right",
	"wheel-up",
	"wheel-down",
	"wheel-left",
	"wheel-right",
	"none",
]);
const MODIFIERS: Readonly<Record<string, MouseEvent["mods"][number]>> = { S: "shift", M: "alt", C: "ctrl" };

function isAction(value: unknown): value is MouseEvent["action"] {
	return typeof value === "string" && ACTIONS.has(value);
}

function isButton(value: unknown): value is MouseEvent["button"] {
	return typeof value === "string" && BUTTONS.has(value);
}

function isCount(value: unknown): value is number {
	return Number.isInteger(value) && Number(value) > 0;
}

/** The room `columns` x `rows`, when tmux can give a window that size and a screen of it can be kept. */
function roomOf(columns: unknown, rows: unknown): { columns: number; rows: number } | undefined {
	if (!isCount(columns) || !isCount(rows)) return undefined;
	if (columns < COLUMNS_FEWEST || columns > WINDOW_MAXIMUM || rows > WINDOW_MAXIMUM) return undefined;
	return { columns, rows };
}

const ROOM = `Give the room as ${COLUMNS_FEWEST} to ${WINDOW_MAXIMUM} columns and 1 to ${WINDOW_MAXIMUM} rows`;
const TOO_MUCH = `More was typed than waits at once: ${WAITING_INPUT} bytes`;

/** How a view reaches its client. */
export interface ViewLink {
	send(frame: object): void;
	/** Whether the client's transport takes more now; once it does again, {@link PaneView.drained} is called. */
	readonly flowing: boolean;
	/** Bytes of input that wait to reach the panes of all the client's views. */
	readonly waiting: number;
}

/** What an input item takes while it waits, in bytes: its text, or the few of a key or a click. */
function bytesOf(input: Record<string, unknown>): number {
	const text = typeof input.t === "string" ? input.t : typeof input.p === "string" ? input.p : undefined;
	if (text !== undefined) return Buffer.byteLength(text);
	return typeof input.k === "string" ? input.k.length : 16;
}

function isCell(value: unknown): value is number {
	return Number.isInteger(value) && Number(value) >= 0;
}

/**
 * The steps of a view on their way, and when the next may go, from the acks alone: two always; more while the oldest
 * on the way left less than a round trip ago, and a quarter more; the round trip is the shortest of the last
 * {@link ROUND_TRIP_MS}. Times are `performance.now()`.
 */
export class StepWindow {
	/** Steps on the way, oldest first: their numbers, and when they left. */
	readonly #unacked: { n: number; at: number }[] = [];
	/** A rolling minimum: each round trip is shorter than those after it, so the first is the shortest of all. */
	readonly #roundTrips: { ms: number; at: number }[] = [];
	/** When the client acknowledged a step last, or the window began. */
	#ackedAt: number;

	constructor(now: number) {
		this.#ackedAt = now;
	}

	/** Step `n` left at `now`. */
	sent(n: number, now: number): void {
		this.#unacked.push({ n, at: now });
	}

	/** The client has every step up to `n`, at `now`. */
	ack(n: number, now: number): void {
		let acked = false;
		while (this.#unacked.length > 0 && this.#unacked[0]!.n <= n) {
			const step = this.#unacked.shift()!;
			acked = true;
			// The client acknowledges each step on its arrival: the last one acknowledged measures the round trip.
			if (step.n === n) this.#measured(now - step.at, now);
		}
		if (acked) this.#ackedAt = now;
	}

	/** Whether one more step may go at `now`: the network takes it without a queue, as far as the acks tell. */
	mayGo(now: number): boolean {
		const oldest = this.#unacked[0];
		if (!oldest || this.#unacked.length < ON_THE_WAY) return true;
		const roundTrip = this.roundTrip(now);
		return roundTrip !== undefined && now - oldest.at < roundTrip + Math.max(STEP_MS, roundTrip / 4);
	}

	/** The shortest round trip of the last {@link ROUND_TRIP_MS}; none when none came in that time. */
	roundTrip(now: number): number | undefined {
		const trips = this.#roundTrips;
		while (trips.length > 0 && now - trips[0]!.at > ROUND_TRIP_MS) trips.shift();
		return trips[0]?.ms;
	}

	/**
	 * When the client is gone unless an ack comes: {@link STALL_MS} after its last ack, or after the oldest step on
	 * the way when that left later; none while nothing is on the way.
	 */
	stallAt(): number | undefined {
		const oldest = this.#unacked[0];
		return oldest && Math.max(this.#ackedAt, oldest.at) + STALL_MS;
	}

	/** One more round trip: those it is shorter than will never be the shortest again. */
	#measured(ms: number, now: number): void {
		const trips = this.#roundTrips;
		while (trips.length > 0 && trips.at(-1)!.ms >= ms) trips.pop();
		trips.push({ ms, at: now });
	}
}

export class PaneView {
	/** The pane, as the list names it. */
	readonly pane: Pick<TerminalPane, "id" | "pid">;
	readonly #v: ViewName;
	readonly #link: ViewLink;
	readonly #pane: TmuxPane;
	readonly #encoder = new ScreenEncoder();
	readonly #stopWatching: () => void;
	/** Settles once the pane closed and gave back what it changed. */
	readonly closed: Promise<void>;
	#n = 0;
	readonly #window = new StepWindow(performance.now());
	#stall: NodeJS.Timeout | undefined;
	/** The screen changed since the last step. */
	#changed = true;
	#sentAt = -STEP_MS;
	#timer: NodeJS.Timeout | undefined;
	/** What the program copied since the last step. */
	#clip: string | undefined;
	/** Whether the client last heard that this view sizes the window; not yet, after it asked to. */
	#sizing: boolean | undefined;
	/** Why it ends, when not because the pane did. */
	#why: string | undefined;
	/** The client closed it: it hears nothing more. */
	#closing = false;
	#ended = false;

	/**
	 * Opens `pane` in a room of `columns` x `rows` for `link`, and gives its window that size if `sizes`; `gone` hears
	 * that nothing more comes.
	 */
	constructor(
		workspace: TmuxWorkspace,
		v: ViewName,
		pane: Pick<TerminalPane, "id" | "pid">,
		room: { columns: number; rows: number },
		sizes: boolean,
		link: ViewLink,
		gone: () => void,
	) {
		this.#v = v;
		this.pane = pane;
		this.#link = link;
		this.#pane = workspace.open(pane, room, text => {
			this.#clip = text;
			this.#changes();
		});
		if (sizes) this.#pane.takeRoom();
		else this.#sizing = false;
		this.#stopWatching = createRoot(dispose => {
			effect(() => {
				this.#pane.version();
				this.#pane.sizing();
				this.#pane.title();
				untrack(() => this.#changes());
			});
			return dispose;
		});
		this.closed = this.#pane.closed.then(
			() => this.#end(this.#why ?? "closed"),
			(error: unknown) => this.#end(error instanceof ChangedError ? "changed" : toError(error).message),
		);
		void this.closed.finally(gone);
	}

	/**
	 * The view a `{v, op:"view", pane:{id, pid}, columns, rows, sizes}` request asks for, or why it cannot be opened, as
	 * the client hears it in `end`.
	 */
	static open(
		workspace: TmuxWorkspace,
		v: ViewName,
		request: Record<string, unknown>,
		link: ViewLink,
		gone: () => void,
	): PaneView | string {
		const pane = paneNamed(request.pane);
		if (!pane) return "Name the pane and its pid";
		const room = roomOf(request.columns, request.rows);
		if (!room) return ROOM;
		try {
			return new PaneView(workspace, v, pane, room, request.sizes === true, link, gone);
		} catch (error) {
			return toError(error).message;
		}
	}

	/** One frame of the client for this view. */
	receive(frame: Record<string, unknown>): void {
		const pane = this.#pane;
		if (typeof frame.ack === "number") this.#ack(frame.ack);
		if (Array.isArray(frame.input)) for (const input of frame.input) if (isRecord(input)) this.#input(input);
		if (Array.isArray(frame.size)) {
			const room = roomOf(frame.size[0], frame.size[1]);
			if (!room) return this.#stop(ROOM);
			pane.resize(room.columns, room.rows);
		}
		if (frame.sizes === true) void pane.takeRoom().then(() => this.#heardSizing());
		if (frame.close === true) this.close();
	}

	/** It asked to size the window again: once that is settled, it hears so also when it could not. */
	#heardSizing(): void {
		if (this.#pane.sizing()) return;
		this.#sizing = undefined;
		this.#changes();
	}

	/** The client's transport takes more again. */
	drained(): void {
		this.#next();
	}

	/**
	 * Runs a command bound to a key of the user's on the pane: where its session has the keys then, undefined when the
	 * pane is not the one opened any more.
	 */
	run(command: string): ReturnType<TmuxPane["run"]> {
		if (this.#link.waiting + Buffer.byteLength(command) > WAITING_INPUT) {
			this.#stop(TOO_MUCH);
			return Promise.resolve(undefined);
		}
		return this.#pane.run(command);
	}

	/** Whether it is open and runs what the client sends: not closing, not ended. */
	get open(): boolean {
		return !this.#closing && !this.#ended && this.#why === undefined;
	}

	/** Bytes of input that wait to reach the pane. */
	get waiting(): number {
		return this.#pane.waiting;
	}

	/** History lines `[from, to)` as the client numbers them. */
	lines(from: number, to: number): Pick<Step, "rows" | "styles"> {
		return this.#encoder.lines(from, to);
	}

	/** The client is done with it: what it typed still reaches the pane, and it hears nothing more. */
	close(): void {
		this.#closing = true;
		this.#pane.close();
	}

	/** Ends it for `why`, which the client hears; the pane gives back what it changed. */
	#stop(why: string): void {
		this.#why ??= why;
		this.#pane.close();
	}

	#ack(n: number): void {
		this.#window.ack(n, performance.now());
		this.#watchStall();
		this.#next();
	}

	/** The client is gone once it acknowledged nothing for {@link STALL_MS} while steps are on the way. */
	#watchStall(): void {
		clearTimeout(this.#stall);
		const at = this.#window.stallAt();
		if (at === undefined || this.#ended) return;
		this.#stall = setTimeout(() => this.#stop("stalled"), at - performance.now());
	}

	#input(input: Record<string, unknown>): void {
		const pane = this.#pane;
		if (this.#link.waiting + bytesOf(input) > WAITING_INPUT) return this.#stop(TOO_MUCH);
		if (typeof input.t === "string") pane.key({ id: "", kind: "press", text: input.t });
		else if (typeof input.k === "string") pane.tmuxKey(input.k);
		else if (typeof input.p === "string") pane.paste(input.p);
		else if (Array.isArray(input.m)) {
			const [action, button, y, x, mods] = input.m;
			if (!isAction(action) || !isButton(button) || !isCell(y) || !isCell(x)) return;
			const held = typeof mods === "string" ? [...mods].flatMap(mod => MODIFIERS[mod] ?? []) : [];
			pane.mouse({ action, button, row: y, col: x, mods: held }, x, y);
		}
	}

	#changes(): void {
		this.#changed = true;
		this.#next();
	}

	/** Sends what changed as soon as a step may go. */
	#next(): void {
		if (!this.#changed || this.#timer || this.#ended) return;
		const now = performance.now();
		if (!this.#link.flowing || !this.#window.mayGo(now)) return;
		const wait = this.#sentAt + STEP_MS - now;
		if (wait > 0) {
			this.#timer = setTimeout(() => {
				this.#timer = undefined;
				this.#next();
			}, wait);
			return;
		}
		const terminal = this.#pane.terminal;
		// Before the first picture there is nothing to show; the picture changes the version.
		if (!terminal) return;
		this.#changed = false;
		const step = this.#encoder.step(terminal, this.#pane.title() || undefined);
		if (this.#clip !== undefined) step.clip = this.#clip;
		this.#clip = undefined;
		// A client that asked to size the window hears whether it does, also when it cannot.
		const sizing = this.#pane.sizing();
		if (sizing !== this.#sizing) step.sizes = this.#sizing = sizing;
		if (Object.keys(step).length === 0) return;
		this.#sentAt = now;
		const n = ++this.#n;
		this.#window.sent(n, now);
		this.#watchStall();
		this.#link.send({ v: this.#v, n, ...step });
	}

	#end(reason: string): void {
		this.#ended = true;
		clearTimeout(this.#timer);
		clearTimeout(this.#stall);
		this.#stopWatching();
		if (!this.#closing) this.#link.send({ v: this.#v, n: ++this.#n, end: reason });
	}
}
