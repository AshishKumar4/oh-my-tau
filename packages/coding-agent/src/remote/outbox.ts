/**
 * What goes out to one phone, in the order that serves the user on any line. Frames wait here instead of in the
 * network's buffers, and only about one round trip's worth of them is on the way: so a word, a keystroke's screen or
 * the answer to what the user sent never waits behind pages still crossing a slow line.
 *
 * - Frames keep their order within their stream (a session, a view, the list, the rest). A small frame goes before
 *   large ones of other streams; the list goes after small frames and before large ones; a large one goes as the line
 *   takes it. A stream whose frame waits holds its later frames behind it.
 * - A change of the list or the terminals that still waits takes the next one in: what is sent is the newest state, so
 *   on a slow line those lines come less often.
 * - The line's pace comes from WebSocket pings: the phone's pong for a ping comes after every byte before it arrived,
 *   so the pings measure the round trip and what the line delivers, with no help from the app. A phone that answers no
 *   ping gets frames as they come, as before.
 */

/** How many bytes may be on their way before the line's pace is known, and at least. */
const FIRST_WINDOW = 64 * 1024;
const LEAST_WINDOW = 16 * 1024;
/** A frame this large or larger waits for the frames of other streams. */
export const LARGE_FRAME = 4 * 1024;
/** Round trips and rates are those of this long. */
const MEMORY_MS = 10_000;
/** A phone that answered no ping in this long gets frames as they come. */
const PONG_PATIENCE_MS = 5_000;
const MAX_PINGS = 8;

/** The ways out of the outbox: the phone's socket. */
export interface Wire {
	/** Bytes handed over, or -1 when the socket holds them back until `drain`, or 0 when it dropped them. */
	send(text: string): number;
	ping(mark: number): void;
}

/** Takes a newer change of a list into an older one that still waits. */
export type Merge = (older: string, newer: string) => string;

interface Waiting {
	text: string;
	stream: string;
	merge?: Merge;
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
	#rates: { at: number; perMs: number }[] = [];
	#lastConfirm: { at: number; bytes: number } | undefined;
	/** Whether the phone answers pings; undefined until it did or the patience ran out. */
	#pongs: boolean | undefined;
	#firstPingAt: number | undefined;
	/** The socket holds bytes back until it drains. */
	#held = false;
	#closed = false;
	readonly #onFlowing: () => void;

	constructor(wire: Wire, onFlowing: () => void) {
		this.#wire = wire;
		this.#onFlowing = onFlowing;
	}

	/** Whether more may be queued without growing a backlog: the hub's views and lines wait while not. */
	get flowing(): boolean {
		return !this.#held && this.#queued < this.window;
	}

	/** Bytes that may be on their way now: one and a half round trips of what the line delivers. */
	get window(): number {
		const now = performance.now();
		const trip = Math.min(...this.#trips.filter(t => now - t.at < MEMORY_MS).map(t => t.ms));
		const rate = Math.max(...this.#rates.filter(r => now - r.at < MEMORY_MS).map(r => r.perMs));
		if (!Number.isFinite(trip) || !Number.isFinite(rate)) return FIRST_WINDOW;
		return Math.max(LEAST_WINDOW, Math.ceil(1.5 * trip * rate));
	}

	/** Queues `text` of `stream`; with `merge`, a change that still waits there takes it in instead. */
	send(text: string, stream: string, merge?: Merge): boolean {
		if (this.#closed) return false;
		const last = merge ? this.#queue.findLast(waiting => waiting.stream === stream) : undefined;
		if (last?.merge) {
			const merged = merge!(last.text, text);
			this.#queued += merged.length - last.text.length;
			last.text = merged;
		} else {
			this.#queue.push({ text, stream, merge });
			this.#queued += text.length;
		}
		this.#pump();
		return this.flowing;
	}

	/** The socket takes more again. */
	drained(): void {
		this.#held = false;
		this.#pump();
	}

	/** The phone's pong for `mark`: everything sent before it arrived. */
	pong(mark: number): void {
		const now = performance.now();
		const at = this.#marks.findIndex(m => m.mark === mark);
		if (at < 0) return;
		this.#pongs = true;
		const confirmed = this.#marks[at]!;
		this.#marks = this.#marks.slice(at + 1);
		const bytes = confirmed.upTo - this.#confirmed;
		this.#confirmed = confirmed.upTo;
		this.#trips = [...this.#trips.filter(t => now - t.at < MEMORY_MS), { at: now, ms: now - confirmed.at }];
		// What the line delivered since the confirmation before, while bytes were on their way all the time.
		const last = this.#lastConfirm;
		if (last && now > last.at && this.#sent - this.#confirmed + bytes > 0)
			this.#rates = [
				...this.#rates.filter(r => now - r.at < MEMORY_MS),
				{ at: now, perMs: bytes / (now - last.at) },
			];
		this.#lastConfirm = { at: now, bytes };
		this.#pump();
	}

	close(): void {
		this.#closed = true;
		this.#queue.length = 0;
		this.#queued = 0;
	}

	get #inFlight(): number {
		return this.#sent - this.#confirmed;
	}

	#paced(): boolean {
		if (this.#pongs !== undefined) return this.#pongs;
		if (this.#firstPingAt !== undefined && performance.now() - this.#firstPingAt > PONG_PATIENCE_MS)
			this.#pongs = false;
		return this.#pongs !== false;
	}

	#pump(): void {
		const wasFlowing = this.flowing;
		while (!this.#held && this.#queue.length > 0) {
			const paced = this.#paced();
			if (paced && this.#inFlight >= this.window) break;
			const at = this.#next();
			const [waiting] = this.#queue.splice(at, 1);
			this.#queued -= waiting!.text.length;
			const sent = this.#wire.send(waiting!.text);
			if (sent === 0) return this.close();
			this.#sent += waiting!.text.length;
			if (sent < 0) this.#held = true;
		}
		this.#mark();
		if (!wasFlowing && this.flowing) this.#onFlowing();
	}

	/**
	 * The frame to send next: the first small one whose stream has nothing before it, then the oldest change of a
	 * list, then the oldest frame.
	 */
	#next(): number {
		const blocked = new Set<string>();
		let list = -1;
		for (let at = 0; at < this.#queue.length; at++) {
			const { text, stream, merge } = this.#queue[at]!;
			if (blocked.has(stream)) continue;
			if (merge) {
				if (list < 0) list = at;
			} else if (text.length < LARGE_FRAME) return at;
			blocked.add(stream);
		}
		return list >= 0 ? list : 0;
	}

	/** A ping after the bytes sent since the last one, so the phone's pong confirms them. */
	#mark(): void {
		const upTo = this.#sent;
		const lastUpTo = this.#marks.at(-1)?.upTo ?? this.#confirmed;
		if (upTo === lastUpTo || this.#pongs === false) return;
		// While much waits, a mark per half window is enough; the last bytes before a pause always get one.
		if (this.#queue.length > 0 && upTo - lastUpTo < this.window / 2) return;
		if (this.#marks.length >= MAX_PINGS) return;
		const mark = this.#nextMark++;
		this.#marks.push({ mark, upTo, at: performance.now() });
		this.#firstPingAt ??= performance.now();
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
