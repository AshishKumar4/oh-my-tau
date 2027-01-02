/**
 * A pane a client looks at, in a view of its tmux window that shows it alone (`WindowView`). What the user does there
 * goes into the client's one stream (`hub.ts`, CONTRACT 3b), which delivers it where tmux says. When the pane ends,
 * the view goes on with the pane tmux made active, and its next step says which; it ends when its window does. The
 * screen goes to the client as steps (`screen.ts`), with the newest state, never more than 60 a second, and only as
 * fast as the network takes them: two may always be on the way; more while the oldest of them is younger than the
 * shortest round trip the acks measured, and a little. A network that queues delays the acks, and the steps wait for
 * it: so a slow network shows the newest screen within about a round trip, not a backlog. A client that acknowledges
 * nothing for {@link STALL_MS} is gone, as a phone whose app went to sleep: the view ends with `stalled`, and its
 * window gets its size back.
 *
 * With `sizes`, the window takes the size of the client's room, as Home gives it when the user goes in: the latest
 * view to ask has it, here or in any other Home or service; one that lost it goes on looking and hears `sizes:false`.
 *
 *   client {v, op:"view", pane:{id, pid}, columns, rows, sizes}
 *   hub    {v, n, ...step, pane?, lost?}                 the last one has `end`
 *   client {v, ack:n}   {v, input:[...], seen}   {v, size:[columns, rows]}   {v, sizes:true}   {v, close:true}
 *   hub    {v, ran:{n, terminal, pane:{id, pid}}}   {v, ran:{n, error}}
 */
import { createRoot, effect, untrack } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { toError } from "@oh-my-pi/pi-utils";
import type { TmuxWorkspace } from "../home/tmux";
import { isTmuxKey } from "../home/tmux-input";
import { ChangedError } from "../home/tmux-server";
import type { WindowView } from "../home/tmux-window";
import { isSamePane, type PaneRef, type Typed } from "../home/workspace";
import { ScreenEncoder, type Step } from "./screen";
import { paneNamed } from "./terminals";

/** At most 60 steps a second. */
export const STEP_MS = 1000 / 60;
/** How long a program has to show what was typed before a picture counts as complete with it. */
export const ANSWER_MS = 50;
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

export function isCount(value: unknown): value is number {
	return Number.isInteger(value) && Number(value) > 0;
}

/** The room `columns` x `rows`, when tmux can give a window that size and a screen of it can be kept. */
function roomOf(columns: unknown, rows: unknown): { columns: number; rows: number } | undefined {
	if (!isCount(columns) || !isCount(rows)) return undefined;
	if (columns < COLUMNS_FEWEST || columns > WINDOW_MAXIMUM || rows > WINDOW_MAXIMUM) return undefined;
	return { columns, rows };
}

const ROOM = `Give the room as ${COLUMNS_FEWEST} to ${WINDOW_MAXIMUM} columns and 1 to ${WINDOW_MAXIMUM} rows`;
export const TOO_MUCH = `More was typed than waits at once: ${WAITING_INPUT} bytes`;

/** How a view reaches its client. */
export interface ViewLink {
	send(frame: object): void;
	/** A step; `sent` is called once it is on its way, unless the connection ends before. */
	step(frame: object, sent: () => void): void;
	/**
	 * No step goes now: a command of the client runs, a step at most, since what it did shows only after the client heard
	 * how it went; or the transport takes no more. Once one may go, {@link PaneView.released} is called.
	 */
	readonly holding: boolean;
	/**
	 * What the user did in `view`, in order, and the last command whose outcome they could see: for the stream. `done`
	 * hears once all of it went out, was answered or was dropped.
	 */
	input(view: PaneView, input: readonly unknown[], seen: unknown, done: () => void): void;
	/** Settles once all the client's stream took so far went out, was answered or was dropped. */
	idle(): Promise<void>;
}

/** What an input item takes while it waits, in bytes: its text or command, or the few of a key or a click. */
export function bytesOf(input: Record<string, unknown>): number {
	for (const text of [input.t, input.p, input.c]) if (typeof text === "string") return Buffer.byteLength(text);
	return typeof input.k === "string" ? input.k.length : 16;
}

/** What one item of `input` does, as the stream takes it; none for one it does not know, or that does nothing. */
export function typedOf(input: Record<string, unknown>): Typed | undefined {
	if (typeof input.t === "string") return input.t ? { kind: "text", text: input.t } : undefined;
	if (typeof input.k === "string") return isTmuxKey(input.k) ? { kind: "key", name: input.k } : undefined;
	if (typeof input.p === "string") return input.p ? { kind: "paste", text: input.p } : undefined;
	if (!Array.isArray(input.m)) return undefined;
	const [action, button, y, x, mods] = input.m;
	if (!isAction(action) || !isButton(button) || !isCell(y) || !isCell(x)) return undefined;
	const held = typeof mods === "string" ? [...mods].flatMap(mod => MODIFIERS[mod] ?? []) : [];
	return { kind: "mouse", event: { action, button, row: y, col: x, mods: held }, x, y };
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

/** A call that can be taken back: what it would reach is let go then, however long the call is kept. */
interface Revocable {
	readonly call: () => void;
	readonly revoke: () => void;
}

function revocable(call: () => void): Revocable {
	let then: (() => void) | undefined = call;
	return {
		call: () => then?.(),
		revoke: () => {
			then = undefined;
		},
	};
}

export class PaneView {
	readonly v: ViewName;
	readonly #link: ViewLink;
	readonly #view: WindowView;
	readonly #encoder = new ScreenEncoder();
	readonly #stopWatching: () => void;
	/** Settles once the view ended, and its window gave back what it changed. */
	readonly closed: Promise<void>;
	/** Settles once the client is done with it and all it sent went out; rejects when its pane was not the one named. */
	readonly #over = Promise.withResolvers<void>();
	/** The pane it shows: the one opened, or the one tmux made active after that one ended. */
	#pane: PaneRef;
	/** The pane of the newest step the client acknowledged, or the one it named: what the user types is for that one. */
	#seen: PaneRef;
	/** The steps on the way that go on with another pane, oldest first. */
	#moves: { readonly n: number; readonly pane: PaneRef }[] = [];
	#showed = false;
	/** The pane changed since the last step, which says so. */
	#moved = false;
	/** Something the client sent since the last step went nowhere. */
	#lost = false;
	/** The newest input that is done with, by the client's number, and when it was: its pane may still be at it. */
	#typed = { n: 0, at: -ANSWER_MS };
	/** The newest input that came: until it is done with, no picture is known to be without it. */
	#came = 0;
	/** The number the client was told last. */
	#toldTyped: number | undefined;
	#answer: NodeJS.Timeout | undefined;
	#n = 0;
	readonly #window = new StepWindow(performance.now());
	#stall: NodeJS.Timeout | undefined;
	/** The screen changed since the last step. */
	#changed = true;
	#sentAt = -STEP_MS;
	/** The last step, while it waits for the line. */
	#waiting: Revocable | undefined;
	#timer: NodeJS.Timeout | undefined;
	/** What the program copied since the last step. */
	#clip: string | undefined;
	/** Whether the client last heard that this view sizes the window; not yet, after it asked to. */
	#sizing: boolean | undefined;
	/** Why it ends, when not because its window did. */
	#why: string | undefined;
	/** The client closed it: it hears nothing more. */
	#closing = false;
	/** Its window is gone, or it closed: nothing more shows, and its end says what went nowhere. */
	#isOver = false;
	#ended = false;

	/**
	 * Opens `pane` in a room of `columns` x `rows` for `link`, and gives its window that size if `sizes`; `gone` hears
	 * that nothing more comes.
	 */
	constructor(
		workspace: TmuxWorkspace,
		v: ViewName,
		pane: PaneRef,
		room: { columns: number; rows: number },
		sizes: boolean,
		link: ViewLink,
		gone: () => void,
	) {
		this.v = v;
		[this.#pane, this.#seen] = [pane, pane];
		this.#link = link;
		this.#view = workspace.view(pane, room, text => {
			this.#clip = text;
			this.#changes();
		});
		if (sizes) void this.#view.takeRoom();
		else this.#sizing = false;
		this.#stopWatching = createRoot(dispose => {
			effect(() => {
				const shown = this.#view.panes().get(this.#pane.id);
				shown?.version();
				shown?.title();
				this.#view.sizing();
				const { panes, active } = this.#view.layout();
				untrack(() => {
					if (shown) this.#showed = true;
					if (panes.length > 0 && !panes.some(each => isSamePane(each, this.#pane))) this.#paneEnded(active);
					this.#changes();
				});
			});
			return dispose;
		});
		this.#over.promise.catch(() => undefined);
		void Promise.allSettled([this.#view.closed]).then(() => {
			this.#isOver = true;
		});
		this.closed = Promise.race([this.#view.closed, this.#over.promise])
			.then(
				() => this.#why ?? "closed",
				(error: unknown) => (error instanceof ChangedError ? "changed" : toError(error).message),
			)
			.then(async reason => {
				// What the client sent before it went out or went nowhere: its end says which.
				await this.#link.idle();
				this.#end(reason);
				this.#view.close();
				await Promise.allSettled([this.#view.closed]);
			});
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

	/** The pane it shows. */
	get pane(): PaneRef {
		return this.#pane;
	}

	/**
	 * The pane the user has seen, which what they type goes to unless a command before decides otherwise. While the step
	 * with another one is on its way, that is still the one that ended: what was typed for it goes nowhere.
	 */
	get seen(): PaneRef {
		return this.#seen;
	}

	/**
	 * Its pane ended, or runs another process: the view goes on with the one tmux made active, once tmux said which. One
	 * that never showed was not the pane named.
	 */
	#paneEnded(active: PaneRef | undefined): void {
		if (!this.#showed) return this.#over.reject(new ChangedError());
		if (!active || isSamePane(active, this.#pane)) return;
		this.#pane = active;
		this.#moved = true;
		this.#view.show(active);
	}

	/** One frame of the client for this view. */
	receive(frame: Record<string, unknown>): void {
		if (typeof frame.ack === "number") this.#ack(frame.ack);
		const { typed } = frame;
		if (Array.isArray(frame.input) && this.open) {
			if (isCount(typed)) this.#came = typed;
			this.#link.input(this, frame.input, frame.seen, () => {
				if (isCount(typed)) this.#reached(typed);
			});
		}
		if (Array.isArray(frame.size)) {
			const room = roomOf(frame.size[0], frame.size[1]);
			if (!room) return this.#stop(ROOM);
			this.#view.resize(room.columns, room.rows);
		}
		if (frame.sizes === true) void this.#view.takeRoom().then(() => this.#heardSizing());
		if (frame.close === true) this.close();
	}

	/** It asked to size the window again: once that is settled, it hears so also when it could not. */
	#heardSizing(): void {
		if (this.#view.sizing()) return;
		this.#sizing = undefined;
		this.#changes();
	}

	/** Nothing holds the client's steps any more. */
	released(): void {
		this.#next();
	}

	/** Input `n` is at its pane: once the program had time for it, and none came since, a step says so. */
	#reached(n: number): void {
		this.#typed = { n, at: performance.now() };
		clearTimeout(this.#answer);
		if (!this.#ended) this.#answer = setTimeout(() => this.#changes(), ANSWER_MS);
	}

	/** Something the client sent in this view went nowhere: its next step, or its end, says so. */
	dropped(): void {
		this.#lost = true;
		this.#changes();
	}

	/** The client sent more than may wait: the view ends, saying so. */
	tooMuch(): void {
		this.#stop(TOO_MUCH);
	}

	/** Whether it is open and runs what the client sends: not closing, not ended. */
	get open(): boolean {
		return !this.#closing && !this.#ended && this.#why === undefined;
	}

	/** History lines `[from, to)` as the client numbers them. */
	lines(from: number, to: number): Pick<Step, "rows" | "styles"> {
		return this.#encoder.lines(from, to);
	}

	/** The client is done with it: what it sent still reaches the panes, and it hears nothing more. */
	close(): void {
		this.#closing = true;
		this.#finish();
	}

	/** Ends it for `why`, which the client hears, once what it sent went out; its window gives back what it changed. */
	#stop(why: string): void {
		this.#why ??= why;
		this.#finish();
	}

	#finish(): void {
		void this.#link.idle().then(() => this.#over.resolve());
	}

	#ack(n: number): void {
		for (let next = this.#moves[0]; next && next.n <= n; next = this.#moves[0]) {
			this.#seen = next.pane;
			this.#moves.shift();
		}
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

	#changes(): void {
		this.#changed = true;
		this.#next();
	}

	/** Sends what changed as soon as a step may go. */
	#next(): void {
		if (!this.#changed || this.#timer || this.#waiting || this.#ended || this.#isOver || this.#link.holding) return;
		const now = performance.now();
		if (!this.#window.mayGo(now)) return;
		const wait = this.#sentAt + STEP_MS - now;
		if (wait > 0) {
			this.#timer = setTimeout(() => {
				this.#timer = undefined;
				this.#next();
			}, wait);
			return;
		}
		const shown = this.#view.panes().get(this.#pane.id);
		// Before the first picture of its pane there is nothing to show, and what is there can still be of the program
		// before; the picture changes the version.
		if (!shown?.terminal || !isSamePane(shown.ref, this.#pane)) return;
		this.#changed = false;
		const step = this.#encoder.step(shown.terminal, shown.title() || undefined);
		if (this.#clip !== undefined) step.clip = this.#clip;
		this.#clip = undefined;
		// A client that asked to size the window hears whether it does, also when it cannot.
		const sizing = this.#view.sizing();
		if (sizing !== this.#sizing) step.sizes = this.#sizing = sizing;
		if (this.#moved) {
			step.pane = { id: this.#pane.id, pid: this.#pane.pid };
			// What the client knew was of the other pane.
			this.#toldTyped = undefined;
		}
		if (this.#lost) step.lost = true;
		[this.#moved, this.#lost] = [false, false];
		const { n: typed, at } = this.#typed;
		// The timer can come a little early.
		if (typed === this.#came && typed !== this.#toldTyped && now - at >= ANSWER_MS - 1)
			step.typed = this.#toldTyped = typed;
		if (Object.keys(step).length === 0) return;
		this.#sentAt = now;
		const n = ++this.#n;
		if (step.pane) this.#moves.push({ n, pane: this.#pane });
		// The client has it to answer from when it is on its way: until then the line has other things to carry, and the
		// next step shows what changed meanwhile.
		const waiting = revocable(() => {
			this.#waiting = undefined;
			this.#window.sent(n, performance.now());
			this.#watchStall();
			this.#next();
		});
		this.#waiting = waiting;
		this.#link.step({ v: this.v, n, ...step }, waiting.call);
	}

	#end(reason: string): void {
		this.#ended = true;
		clearTimeout(this.#timer);
		clearTimeout(this.#answer);
		clearTimeout(this.#stall);
		this.#waiting?.revoke();
		this.#stopWatching();
		if (!this.#closing)
			this.#link.send({ v: this.v, n: ++this.#n, end: reason, ...(this.#lost ? { lost: true } : {}) });
	}
}
