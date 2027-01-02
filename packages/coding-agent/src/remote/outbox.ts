/**
 * What goes out to one phone, in the order that serves the user on any line. Frames wait here instead of in the
 * network's buffers, and only about one round trip's worth of them is on the way: so a word, a keystroke's screen or
 * the answer to what the user sent never waits behind pages still crossing a slow line.
 *
 * - Frames keep their order within their stream (a session, a view, the list, the rest). A small frame goes before
 *   large ones of other streams, and so does a terminal's screen of any size, which the user types into; the list goes
 *   after those and before large ones; a large one goes as the line takes it. A stream whose frame waits holds its later
 *   frames behind it. Screens that never stop, as of a program that draws all the time, leave the others their turn:
 *   a frame goes before them once as many of their bytes as it has went before it.
 * - A stream the phone follows ahead of need (a session it warms, not on screen) gets what the line has left: its
 *   frames go after all others, until the phone looks at it.
 * - A change of the list or the terminals that still waits takes the next one in: what is sent is the newest state, so
 *   on a slow line those lines come less often.
 * - What waits is bounded as the socket bounds what it holds: more than 16 MiB waiting, as for a phone that reads
 *   nothing for long while much is said, ends the connection rather than drop a frame that what follows builds on.
 * - How much is on the way comes from WebSocket pings: the phone's pong for a ping comes after every byte before it
 *   arrived. A pong that takes longer than the shortest of late tells of a queue on the line, and less goes; one that does
 *   not, while more waited, lets more go. So what is on its way fills the line with hardly a queue, and a letter's screen
 *   waits some tenths of a second behind it on a far line. Bytes a second are not measured: a page is a fifth of its size
 *   on the line, a film all of it, and pongs a dropout held back come all at once. A phone that answers no ping gets
 *   frames as they come, as before.
 * - A transport without pings of its own, as `omp remote stdio` over ssh, sends them as frames, `{t:"ping", n}`, once
 *   its client said it answers them with `{op:"pong", n:0}`; the client answers each as it reads it, `{op:"pong", n}`.
 *   Until then its frames go as they come, at the pace of the pipe.
 */

/** How many bytes may be on their way at first. */
const FIRST_WINDOW = 64 * 1024;
/** And at least, however slow the line: the next frame always goes once this much is there. */
const LEAST_WINDOW = 16 * 1024;
const MOST_WINDOW = 4 * 1024 * 1024;
/**
 * What may queue on the line, in its round trips, and at least: little while the user types in a terminal, whose letters
 * wait behind it, and while only streams ahead of need go, which what the user asks next waits behind; more else, which
 * keeps an uneven line full for what is loaded.
 */
const QUEUE_LITTLE = 1 / 4;
const QUEUE_LOADING = 2;
const QUEUE_MS = 40;
/** The user types for this long after what they last did in a terminal. */
const TYPING_MS = 3_000;
/** A frame this large or larger waits for the frames of other streams. */
export const LARGE_FRAME = 4 * 1024;
/**
 * The largest frame a stream that has much to send makes at a time, as a file in pieces: a word waits behind what is on
 * the way, at most a window and one frame, so one of these never holds it longer than half the least window does.
 */
export const PIECE = LEAST_WINDOW;
/** The shortest round trip is that of this long: a phone moves from one network to another. */
const MEMORY_MS = 30_000;
/** A phone that answered no ping in this long gets frames as they come. */
const PONG_PATIENCE_MS = 5_000;
const MAX_PINGS = 8;
/** What may wait for one phone: what Bun holds for a socket before it drops (its `backpressureLimit`). */
const MOST_WAITING = 16 * 1024 * 1024;

/** The ways out of the outbox: the phone's socket. */
export interface Wire {
	/** Bytes handed over, or -1 when the socket holds them back until `drain`, or 0 when it dropped them. */
	send(text: string): number;
	ping(mark: number): void;
	/** More waits than a phone that reads would ever leave: the connection ends. */
	end(): void;
}

/** Takes a newer change of a list into an older one that still waits. */
export type Merge = (older: string, newer: string) => string;

/** How a frame goes besides its stream. */
export interface How {
	/** A change that still waits in its stream, made with the same merge, takes this one in instead. */
	merge?: Merge;
	/** Nothing queued behind it goes before it, of any stream. */
	barrier?: boolean;
	/** It goes as a small frame does, however large: the screen of a terminal. */
	urgent?: boolean;
	/** Called once it went to the socket, and never when the connection ends before. */
	sent?: () => void;
}

interface Waiting {
	text: string;
	stream: string;
	merge?: Merge;
	urgent?: boolean;
	sent?: () => void;
	/** Bytes of urgent frames that went before it while it was next of its kind. */
	overtaken: number;
	/** Of a stream followed ahead of need. */
	later?: boolean;
	/** Nothing queued behind it goes before it, of any stream: a session's end, which the list after it builds on. */
	barrier?: boolean;
}

interface Mark {
	mark: number;
	/** Bytes sent up to and with this mark. */
	upTo: number;
	at: number;
	/** Bytes that were on their way with it. */
	flight: number;
	/** What waited behind it that the window did not let go, if anything did: what the user asked for, or only streams ahead. */
	waits?: "asked" | "ahead";
}

export class Outbox {
	readonly #wire: Wire;
	readonly #queue: Waiting[] = [];
	#queued = 0;
	/** Bytes handed to the socket, and how many of them the phone confirmed. */
	#sent = 0;
	#confirmed = 0;
	#marks: Mark[] = [];
	#nextMark = 1;
	/** Round trips seen lately, with when: each is shorter than those after it, so the first is the shortest of all. */
	readonly #trips: { at: number; ms: number }[] = [];
	#window = FIRST_WINDOW;
	/** The newest mark that was out when it changed last: those up to it tell of the line as it was before. */
	#changedAt = 0;
	/** Whether the phone answers pings; undefined until it did or the patience ran out. */
	#pongs: boolean | undefined;
	/** Pings go as frames of a client that did not say yet that it answers them: none go, and frames as they come. */
	#quiet: boolean;
	#firstPingAt: number | undefined;
	/** The socket holds bytes back until it drains. */
	#held = false;
	#closed = false;
	/** A send was answered that nothing more is taken, and no word that it is came since. */
	#stuck = false;
	/** Looks again once the patience for a first pong is over, so a queue never waits on a phone that answers none. */
	#patience: NodeJS.Timeout | undefined;
	/** When a screen of a terminal came last. */
	#typedAt = Number.NEGATIVE_INFINITY;
	readonly #onFlowing: () => void;
	readonly #now: () => number;

	/** `quiet`: no ping goes until the client's pong for none, `n` 0, said that it answers them. */
	constructor(wire: Wire, onFlowing: () => void, now: () => number = () => performance.now(), quiet = false) {
		this.#wire = wire;
		this.#onFlowing = onFlowing;
		this.#now = now;
		this.#quiet = quiet;
		if (quiet) this.#pongs = false;
	}

	/**
	 * Whether more may be queued without growing a backlog: the hub's lines wait while not. What is followed ahead of need
	 * goes after all of it, and is no backlog of theirs.
	 */
	get flowing(): boolean {
		if (this.#held) return false;
		const window = this.window;
		if (this.#queued < window) return true;
		return this.#queue.reduce((bytes, { later, text }) => (later ? bytes : bytes + text.length), 0) < window;
	}

	/** Bytes that may be on their way now. */
	get window(): number {
		return this.#window;
	}

	/** Streams followed ahead of need. */
	readonly #later = new Set<string>();

	/** The phone follows `stream` ahead of need, or looks at it now: what of it waits goes as that says. */
	later(stream: string, later: boolean): void {
		if (later) this.#later.add(stream);
		else this.#later.delete(stream);
		for (const waiting of this.#queue) if (waiting.stream === stream) waiting.later = later;
		if (!later) this.#pump();
	}

	/** The user typed in a terminal. A terminal that only draws, as a clock or a spinner, takes nothing from a file. */
	typed(): void {
		this.#typedAt = this.#now();
	}

	/** Queues `text` of `stream`. */
	send(text: string, stream: string, { merge, barrier, urgent, sent }: How = {}): boolean {
		if (this.#closed) return false;
		const last = merge ? this.#lastBefore(stream) : undefined;
		if (last?.merge && last.merge === merge) {
			const merged = merge!(last.text, text);
			this.#queued += merged.length - last.text.length;
			last.text = merged;
		} else {
			this.#queue.push({
				text,
				stream,
				merge,
				barrier,
				urgent,
				sent,
				overtaken: 0,
				later: this.#later.has(stream) || undefined,
			});
			this.#queued += text.length;
		}
		if (this.#queued > MOST_WAITING) {
			this.close();
			this.#wire.end();
			return false;
		}
		this.#pump();
		const flowing = this.flowing;
		// Told it takes nothing more: the hub's lines wait until told otherwise.
		if (!flowing) this.#stuck = true;
		return flowing;
	}

	/** The newest frame of `stream` that waits with no barrier after it: what a change may still be merged into. */
	#lastBefore(stream: string): Waiting | undefined {
		for (let at = this.#queue.length - 1; at >= 0; at--) {
			const waiting = this.#queue[at]!;
			if (waiting.stream === stream) return waiting;
			// A change merged before a session's end would go before it.
			if (waiting.barrier) return undefined;
		}
		return undefined;
	}

	/** The socket takes more again. */
	drained(): void {
		this.#held = false;
		this.#pump();
	}

	/** The phone's pong for `mark`: everything sent before it arrived. */
	pong(mark: number): void {
		if (this.#quiet && mark === 0) {
			// It answers pings from now on: what went before it said so counts as arrived.
			this.#quiet = false;
			this.#pongs = undefined;
			this.#confirmed = this.#sent;
			return this.#pump();
		}
		const now = this.#now();
		const at = this.#marks.findIndex(m => m.mark === mark);
		if (at < 0) return;
		this.#pongs = true;
		const confirmed = this.#marks[at]!;
		this.#marks = this.#marks.slice(at + 1);
		this.#confirmed = confirmed.upTo;
		this.#fit(confirmed, now);
		this.#pump();
	}

	/** More may be on its way, or less, as the trip of `confirmed` tells. */
	#fit(confirmed: Mark, now: number): void {
		const ms = now - confirmed.at;
		const trips = this.#trips;
		while (trips.length > 0 && trips.at(-1)!.ms >= ms) trips.pop();
		trips.push({ at: now, ms });
		while (now - trips[0]!.at > MEMORY_MS) trips.shift();
		// What is on its way now was sent under another window: it tells nothing of this one.
		if (confirmed.mark <= this.#changedAt) return;
		const shortest = trips[0]!.ms;
		const little = now - this.#typedAt < TYPING_MS || confirmed.waits === "ahead";
		const allowed = shortest + Math.max(QUEUE_MS, shortest * (little ? QUEUE_LITTLE : QUEUE_LOADING));
		const before = this.#window;
		// As much as would be there just in time. One trip alone may be a dropout's: it halves the window at most.
		const fits =
			ms > allowed
				? Math.max(before / 2, Math.min(before, (confirmed.flight * allowed) / ms))
				: confirmed.waits
					? before * Math.min(2, allowed / ms)
					: before;
		this.#window = Math.round(Math.min(MOST_WINDOW, Math.max(LEAST_WINDOW, fits)));
		if (this.#window !== before) this.#changedAt = this.#nextMark - 1;
	}

	close(): void {
		this.#closed = true;
		clearTimeout(this.#patience);
		this.#queue.length = 0;
		this.#queued = 0;
	}

	get #inFlight(): number {
		return this.#sent - this.#confirmed;
	}

	/**
	 * Held back for a pong: a phone that never answered one is given everything once its patience is over, so nothing
	 * waits on a pong that never comes. One that answered before is waited for, as a silent line is.
	 */
	#awaitPong(): void {
		if (this.#pongs !== undefined || this.#firstPingAt === undefined || this.#patience !== undefined) return;
		const left = PONG_PATIENCE_MS - (this.#now() - this.#firstPingAt);
		this.#patience = setTimeout(() => this.#pump(), Math.max(0, left) + 1);
	}

	#paced(): boolean {
		if (this.#pongs !== undefined) return this.#pongs;
		if (this.#firstPingAt !== undefined && this.#now() - this.#firstPingAt > PONG_PATIENCE_MS) this.#pongs = false;
		return this.#pongs !== false;
	}

	#pump(): void {
		let waits: Mark["waits"];
		while (!this.#held && this.#queue.length > 0) {
			if (this.#paced() && this.#inFlight >= this.window) {
				this.#awaitPong();
				waits = this.#queue.every(waiting => waiting.later) ? "ahead" : "asked";
				break;
			}
			const at = this.#next();
			const [waiting] = this.#queue.splice(at, 1);
			this.#queued -= waiting!.text.length;
			const sent = this.#wire.send(waiting!.text);
			if (sent === 0) return this.close();
			this.#sent += waiting!.text.length;
			if (sent < 0) this.#held = true;
			if (waiting!.sent) queueMicrotask(waiting!.sent);
		}
		this.#mark();
		// Told once something waits, not as the mark goes: a file makes its next piece only when the one before went.
		const newest = this.#marks.at(-1);
		if (waits && newest) newest.waits = waits;
		// After the sender heard that it takes nothing more, and only then: it hears so once its own send returned.
		if (this.#stuck && this.flowing) {
			this.#stuck = false;
			queueMicrotask(this.#onFlowing);
		}
	}

	/**
	 * The frame to send next, of those whose stream has nothing before it: the first small or urgent one, then the oldest
	 * change of a list, then the oldest large one; those of streams followed ahead of need after all others. A list or a
	 * large one goes first once urgent ones of its size went before it.
	 */
	#next(): number {
		const blocked = new Set<string>();
		let [first, list, large, later] = [-1, -1, -1, -1];
		for (let at = 0; at < this.#queue.length; at++) {
			const waiting = this.#queue[at]!;
			if (!blocked.has(waiting.stream)) {
				if (waiting.later) {
					if (later < 0) later = at;
				} else if (waiting.merge) {
					if (list < 0) list = at;
				} else if (waiting.urgent || waiting.text.length < LARGE_FRAME) {
					if (first < 0) first = at;
				} else if (large < 0) large = at;
			}
			blocked.add(waiting.stream);
			if (waiting.barrier) break;
		}
		const next = first >= 0 ? this.#queue[first]! : undefined;
		if (!next?.urgent) return [first, list, large, later].find(at => at >= 0) ?? 0;
		// Each by itself: a list that changes all the time takes no turn of a large frame's.
		const others = [large, list].filter(at => at >= 0);
		const due = others.find(at => this.#queue[at]!.overtaken >= this.#queue[at]!.text.length);
		if (due !== undefined) return due;
		for (const at of others) this.#queue[at]!.overtaken += next.text.length;
		return first;
	}

	/** A ping after the bytes sent since the last one, so the phone's pong confirms them. */
	#mark(): void {
		const upTo = this.#sent;
		const lastUpTo = this.#marks.at(-1)?.upTo ?? this.#confirmed;
		if (upTo === lastUpTo || this.#pongs === false) return;
		// One mark on its way at a time, or one more per half window: what a mark leaves out gets the next once its pong
		// came, so a frame alone, as a word of a reply, costs no ping of its own.
		if (this.#marks.length > 0 && upTo - lastUpTo < this.window / 2) return;
		if (this.#marks.length >= MAX_PINGS) return;
		const mark = this.#nextMark++;
		this.#marks.push({ mark, upTo, at: this.#now(), flight: this.#inFlight });
		this.#firstPingAt ??= this.#now();
		this.#wire.ping(mark);
	}
}

/** Merges changes of a list (`{t, changed?, gone?}`, items named by `key`): what the newer says wins. */
export function mergeChanges(key: string): Merge {
	return (older, newer) => {
		const a = JSON.parse(older) as Record<string, unknown>;
		const b = JSON.parse(newer) as Record<string, unknown>;
		const changed = new Map<unknown, Record<string, unknown>>();
		const gone = new Set<unknown>();
		for (const frame of [a, b]) {
			for (const id of (frame.gone as unknown[] | undefined) ?? []) {
				changed.delete(id);
				gone.add(id);
			}
			for (const item of (frame.changed as Record<string, unknown>[] | undefined) ?? []) {
				gone.delete(item[key]);
				changed.set(item[key], item);
			}
		}
		const { changed: _a, gone: _b, ...restA } = a;
		const { changed: _c, gone: _d, ...restB } = b;
		return JSON.stringify({
			...restA,
			...restB,
			...(changed.size > 0 ? { changed: [...changed.values()] } : {}),
			...(gone.size > 0 ? { gone: [...gone] } : {}),
		});
	};
}
