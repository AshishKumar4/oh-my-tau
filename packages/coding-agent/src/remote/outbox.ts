/**
 * What goes out to one phone, in the order that serves the user on any line. Frames wait here instead of in the
 * network's buffers, and only about one round trip's worth of them is on the way: so a word, a keystroke's screen or
 * the answer to what the user sent never waits behind pages still crossing a slow line.
 *
 * - Frames keep their order within their stream (a session, a view, the list, the rest). A small frame goes before
 *   large ones of other streams; the list goes after small frames and before large ones; a large one goes as the line
 *   takes it. A stream whose frame waits holds its later frames behind it.
 * - A stream the phone follows ahead of need (a session it warms, not on screen) gets what the line has left: its
 *   frames go after all others, until the phone looks at it.
 * - A change of the list or the terminals that still waits takes the next one in: what is sent is the newest state, so
 *   on a slow line those lines come less often.
 * - What waits is bounded as the socket bounds what it holds: more than 16 MiB waiting, as for a phone that reads
 *   nothing for long while much is said, ends the connection rather than drop a frame that what follows builds on.
 * - The line's pace comes from WebSocket pings: the phone's pong for a ping comes after every byte before it arrived,
 *   so the pongs tell the round trip and what the line delivers while it is kept busy, with no help from the app. On
 *   the way are twice the bytes the line holds (its best rate of late times its shortest round trip, as BBR keeps
 *   it): enough to keep it full, and a frame that waits waits about two round trips at most. A phone that answers no
 *   ping gets frames as they come, as before.
 * - A transport without pings of its own, as `omp remote stdio` over ssh, sends them as frames, `{t:"ping", n}`, once
 *   its client said it answers them with `{op:"pong", n:0}`; the client answers each as it reads it, `{op:"pong", n}`.
 *   Until then its frames go as they come, at the pace of the pipe.
 */

/** How many bytes may be on their way before the line's pace is known, and at least. */
const FIRST_WINDOW = 64 * 1024;
/** Bytes on the way, in round trips of the line's best rate. */
const GAIN = 2;
/** A frame this large or larger waits for the frames of other streams. */
export const LARGE_FRAME = 4 * 1024;
/**
 * The largest frame a stream that has much to send makes at a time, as a file in pieces: a word waits behind what is on
 * the way, at most a window and one frame, so one of these never holds it longer than half the least window does.
 */
export const PIECE = FIRST_WINDOW / 2;
/** Round trips and rates are those of this long. */
const MEMORY_MS = 10_000;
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
}

interface Waiting {
	text: string;
	stream: string;
	merge?: Merge;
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
	/** Round trips and delivery rates seen lately, with when. */
	#trips: { at: number; ms: number }[] = [];
	/** The line's best delivery rates of late, bytes a millisecond, with when; and the last pong, with whether the line
	 * was kept busy since it. */
	#rates: { at: number; perMs: number }[] = [];
	#lastPong: { at: number; busy: boolean } | undefined;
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

	/** Whether more may be queued without growing a backlog: the hub's views and lines wait while not. */
	get flowing(): boolean {
		return !this.#held && this.#queued < this.window;
	}

	/** Bytes that may be on their way now: twice what the line holds, once its pace is known. */
	get window(): number {
		const now = this.#now();
		const trip = Math.min(...this.#trips.filter(t => now - t.at < MEMORY_MS).map(t => t.ms));
		const rate = Math.max(...this.#rates.filter(r => now - r.at < MEMORY_MS).map(r => r.perMs));
		if (!Number.isFinite(trip) || !Number.isFinite(rate)) return FIRST_WINDOW;
		return Math.max(FIRST_WINDOW, Math.ceil(GAIN * trip * rate));
	}

	/** Streams followed ahead of need. */
	readonly #later = new Set<string>();
	/** Who waits for a stream to have nothing waiting here, by stream. */
	readonly #whenSent = new Map<string, (() => void)[]>();

	/**
	 * Calls `then` once nothing of `stream` waits here any more: all of it went to the socket. A stream that sends one
	 * frame at a time so has at most one waiting, and the line's pace is its pace.
	 */
	whenSent(stream: string, then: () => void): void {
		if (!this.#queue.some(waiting => waiting.stream === stream)) return queueMicrotask(then);
		const waiting = this.#whenSent.get(stream);
		if (waiting) waiting.push(then);
		else this.#whenSent.set(stream, [then]);
	}

	/** The phone follows `stream` ahead of need, or looks at it now: what of it waits goes as that says. */
	later(stream: string, later: boolean): void {
		if (later) this.#later.add(stream);
		else this.#later.delete(stream);
		for (const waiting of this.#queue) if (waiting.stream === stream) waiting.later = later;
		if (!later) this.#pump();
	}

	/** Queues `text` of `stream`. */
	send(text: string, stream: string, { merge, barrier }: How = {}): boolean {
		if (this.#closed) return false;
		const last = merge ? this.#lastBefore(stream) : undefined;
		if (last?.merge && last.merge === merge) {
			const merged = merge!(last.text, text);
			this.#queued += merged.length - last.text.length;
			last.text = merged;
		} else {
			this.#queue.push({ text, stream, merge, barrier, later: this.#later.has(stream) || undefined });
			this.#queued += text.length;
		}
		if (this.#queued > MOST_WAITING) {
			this.close();
			this.#wire.end();
			return false;
		}
		this.#pump();
		const flowing = this.flowing;
		// Told it takes nothing more: the hub's views and lines wait until told otherwise.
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
		const bytes = confirmed.upTo - this.#confirmed;
		this.#confirmed = confirmed.upTo;
		this.#trips = [...this.#trips.filter(t => now - t.at < MEMORY_MS), { at: now, ms: now - confirmed.at }];
		// A rate counts only of a stretch the line was kept busy all along: one with gaps tells of the app, not the line.
		const last = this.#lastPong;
		if (last?.busy && now > last.at)
			this.#rates = [
				...this.#rates.filter(r => now - r.at < MEMORY_MS),
				{ at: now, perMs: bytes / (now - last.at) },
			];
		this.#pump();
		this.#lastPong = { at: now, busy: this.#queue.length > 0 || this.#inFlight >= this.window / 2 };
	}

	close(): void {
		this.#closed = true;
		clearTimeout(this.#patience);
		this.#queue.length = 0;
		this.#queued = 0;
		// Nothing goes any more: who waited for a stream hears it from the end of the connection.
		this.#whenSent.clear();
	}

	/** A frame of `stream` went: who waited for the stream hears it once none of it waits. */
	#sentAll(stream: string): void {
		const waiting = this.#whenSent.get(stream);
		if (!waiting || this.#queue.some(each => each.stream === stream)) return;
		this.#whenSent.delete(stream);
		for (const then of waiting) queueMicrotask(then);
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
		while (!this.#held && this.#queue.length > 0) {
			const paced = this.#paced();
			if (paced && this.#inFlight >= this.window) {
				this.#awaitPong();
				break;
			}
			const at = this.#next();
			// What is followed ahead of need fills half the window at most: what the user asks next waits less.
			if (paced && this.#queue[at]!.later && this.#inFlight >= this.window / 2) {
				this.#awaitPong();
				break;
			}
			const [waiting] = this.#queue.splice(at, 1);
			this.#queued -= waiting!.text.length;
			const sent = this.#wire.send(waiting!.text);
			if (sent === 0) return this.close();
			this.#sent += waiting!.text.length;
			if (sent < 0) this.#held = true;
			this.#sentAll(waiting!.stream);
		}
		this.#mark();
		// After the sender heard that it takes nothing more, and only then: it hears so once its own send returned.
		if (this.#stuck && this.flowing) {
			this.#stuck = false;
			queueMicrotask(this.#onFlowing);
		}
	}

	/**
	 * The frame to send next, of those whose stream has nothing before it: the first small one, then the oldest change
	 * of a list, then the oldest large one; those of streams followed ahead of need after all others.
	 */
	#next(): number {
		const blocked = new Set<string>();
		let [list, large, later] = [-1, -1, -1];
		for (let at = 0; at < this.#queue.length; at++) {
			const waiting = this.#queue[at]!;
			if (!blocked.has(waiting.stream)) {
				if (waiting.later) {
					if (later < 0) later = at;
				} else if (waiting.merge) {
					if (list < 0) list = at;
				} else if (waiting.text.length < LARGE_FRAME) return at;
				else if (large < 0) large = at;
			}
			blocked.add(waiting.stream);
			if (waiting.barrier) break;
		}
		return [list, large, later].find(at => at >= 0) ?? 0;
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
		this.#marks.push({ mark, upTo, at: this.#now() });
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
