/**
 * What one client does in tmux windows, as one stream in the order it came (CONTRACT 3b): each entry goes to a pane
 * named with its process, or to the pane where tmux has the keys after a command before it, in whatever window that
 * is. One entry at a time, across panes and windows: what comes after a command waits for its answer. What cannot reach
 * where it was meant to go is dropped, and the one it came from hears of it; nothing goes anywhere else in its place.
 */
import { type Answer, isSamePane, type PaneRef, type Typed, type WindowPort } from "./workspace";

/** A command in the stream, as what comes behind it names it. */
export interface Ticket {
	/** Its outcome: where tmux has the keys after the command. */
	readonly ran: Promise<Answer>;
	/** Where what stands behind it goes: where tmux has the keys after it; none when it failed or went nowhere. */
	readonly keys: Promise<PaneRef | undefined>;
}

/** Where an entry goes: to a pane, or to the pane tmux answers for a command before it. */
export type Recipient = { readonly pane: PaneRef } | { readonly behind: Ticket };

/** A command, as the stream runs it on the pane its recipient resolves to; `signal` gives it up. */
export type Run = (pane: PaneRef, signal: AbortSignal) => Promise<Answer>;

/** What a command that stood behind one that failed hears: it went nowhere, as what was typed there does. */
export class LostError extends Error {
	constructor() {
		super("This was behind a command that did not run, so it went nowhere");
	}
}

/** What a command of a client that left hears: it was given up, or never ran. */
export class LeftError extends Error {
	constructor() {
		super("Given up, as its window was left");
	}
}

/** How much of a mouse event waits, as the bytes of its report at most. */
const MOUSE_BYTES = 16;

/** A ticket's resolvers, as the stream tells it. */
interface Told {
	readonly ran: PromiseWithResolvers<Answer>;
	readonly keys: PromiseWithResolvers<PaneRef | undefined>;
}

/** What was typed, a command, whose ticket hears through `told` how it ran, or a mark, which `reached` hears of. */
type Body =
	| { readonly kind: "typed"; readonly typed: Typed }
	| { readonly kind: "mark"; readonly reached: () => void }
	| { readonly kind: "command"; readonly run: Run; readonly told: Told };

interface Entry<Origin> {
	readonly to: Recipient;
	readonly origin: Origin;
	readonly body: Body;
	readonly bytes: number;
	/** Its client left before it ran: a command of it runs no more. */
	left?: boolean;
}

function bytesOf(typed: Typed): number {
	return typed.kind === "key"
		? typed.name.length
		: typed.kind === "mouse"
			? MOUSE_BYTES
			: Buffer.byteLength(typed.text);
}

function toldOf(): { told: Told; ticket: Ticket } {
	const told: Told = { ran: Promise.withResolvers<Answer>(), keys: Promise.withResolvers<PaneRef | undefined>() };
	// Who waits for it hears how it went; what stands behind it hears through the stream.
	told.ran.promise.catch(() => undefined);
	return { told, ticket: { ran: told.ran.promise, keys: told.keys.promise } };
}

export class InputStream<Origin> {
	readonly #port: (pane: PaneRef) => WindowPort;
	readonly #dropped: (origin: Origin) => void;
	readonly #queue: Entry<Origin>[] = [];
	readonly #drained = Promise.withResolvers<void>();
	/** The command that runs now, and its client, which can give it up. */
	#running: { readonly origin: Origin; readonly controller: AbortController } | undefined;
	#waiting = 0;
	#pumping = false;
	#idle: PromiseWithResolvers<void> | undefined;
	#closing = false;

	/** Delivers through `port`, the window of the pane; tells `dropped` of each entry that went nowhere. */
	constructor(port: (pane: PaneRef) => WindowPort, dropped: (origin: Origin) => void) {
		this.#port = port;
		this.#dropped = dropped;
	}

	/** How much waits to go out, in bytes: of text, pastes, names of keys, reports of the mouse. */
	get waiting(): number {
		return this.#waiting;
	}

	input(typed: Typed, to: Recipient, origin: Origin): void {
		this.#push({ body: { kind: "typed", typed }, to, origin, bytes: bytesOf(typed) });
	}

	/** `reached` hears once all that `origin` sent before went out, was answered or was dropped. */
	mark(reached: () => void, to: Recipient, origin: Origin): void {
		this.#push({ body: { kind: "mark", reached }, to, origin, bytes: 0 });
	}

	/** Runs `run`, a command, on the pane `on` resolves to, in its place in the stream. */
	act(run: Run, on: Recipient, origin: Origin): Ticket {
		const { told, ticket } = toldOf();
		this.#push({ body: { kind: "command", run, told }, to: on, origin, bytes: 0 });
		return ticket;
	}

	/**
	 * `origin` left, or every client without one: a command of its that runs is given up, and those that wait run no
	 * more; what it typed still goes where it was meant to.
	 */
	leave(origin?: Origin): void {
		const isOf = (of: Origin) => origin === undefined || of === origin;
		for (const entry of this.#queue) if (isOf(entry.origin)) entry.left = true;
		if (this.#running && isOf(this.#running.origin)) this.#running.controller.abort(new LeftError());
	}

	/** Whether nothing it took waits or is on its way. */
	get isIdle(): boolean {
		return !this.#pumping && this.#queue.length === 0;
	}

	/** Settles once all it took so far, and what it takes meanwhile, went out, was answered or was dropped. */
	idle(): Promise<void> {
		if (this.isIdle) return Promise.resolve();
		this.#idle ??= Promise.withResolvers<void>();
		return this.#idle.promise;
	}

	/** Takes nothing more; settles once all it took went out, was answered or was dropped. */
	close(): Promise<void> {
		this.#closing = true;
		if (this.isIdle) this.#drained.resolve();
		return this.#drained.promise;
	}

	#push(entry: Entry<Origin>): void {
		if (this.#closing) throw new Error("The stream of this client has ended");
		this.#queue.push(entry);
		this.#waiting += entry.bytes;
		void this.#pump();
	}

	/** Where `to` goes now: none when it stands behind what failed. What it stands behind came before, so it went. */
	async #paneOf(to: Recipient): Promise<PaneRef | undefined> {
		return "pane" in to ? to.pane : to.behind.keys;
	}

	async #pump(): Promise<void> {
		if (this.#pumping) return;
		this.#pumping = true;
		try {
			for (let head = this.#queue[0]; head; head = this.#queue[0]) {
				const { body } = head;
				if (body.kind === "mark") {
					this.#queue.shift();
					body.reached();
					continue;
				}
				const pane = await this.#paneOf(head.to);
				if (body.kind === "command") {
					this.#queue.shift();
					await this.#runCommand(head, body, pane);
					continue;
				}
				// What follows it and goes to the same pane goes with it, and the marks between.
				let count = 1;
				while (true) {
					const next = this.#queue[count];
					if (!next || next.body.kind === "command") break;
					if (next.body.kind === "typed" && !(await this.#isSameRecipient(next.to, head.to, pane))) break;
					count++;
				}
				const batch = this.#queue.splice(0, count);
				const typed = batch.flatMap(entry => (entry.body.kind === "typed" ? [entry.body.typed] : []));
				// A pane no port reaches, as no window of it is open, takes nothing, as one that ended.
				const delivered =
					pane !== undefined &&
					(await Promise.try(() => this.#port(pane).deliver(pane, typed)).catch(() => false));
				for (const entry of batch) this.#waiting -= entry.bytes;
				if (!delivered) {
					// Each it came from hears of it once.
					const typedBy = batch.flatMap(entry => (entry.body.kind === "typed" ? [entry.origin] : []));
					for (const origin of new Set(typedBy)) this.#dropped(origin);
					// Without what came before it, what waits for the same pane would mean something else: half a line.
					if (pane) this.#dropFor(pane);
				}
				for (const entry of batch) if (entry.body.kind === "mark") entry.body.reached();
			}
		} finally {
			this.#pumping = false;
			if (this.#queue.length === 0) {
				this.#idle?.resolve();
				this.#idle = undefined;
				if (this.#closing) this.#drained.resolve();
			}
		}
	}

	/** Whether `to` goes where `head` goes, `pane`: to the same pane, by name or by the same command's answer. */
	async #isSameRecipient(to: Recipient, head: Recipient, pane: PaneRef | undefined): Promise<boolean> {
		if ("behind" in to && "behind" in head) return to.behind === head.behind;
		const other = await this.#paneOf(to);
		return pane !== undefined && other !== undefined && other.id === pane.id && other.pid === pane.pid;
	}

	/** What waits for `pane`, named so, goes nowhere. */
	#dropFor(pane: PaneRef): void {
		const kept: Entry<Origin>[] = [];
		for (const entry of this.#queue) {
			const isFor = entry.body.kind === "typed" && "pane" in entry.to && isSamePane(entry.to.pane, pane);
			if (!isFor) {
				kept.push(entry);
				continue;
			}
			this.#waiting -= entry.bytes;
			this.#dropped(entry.origin);
		}
		this.#queue.splice(0, this.#queue.length, ...kept);
	}

	/**
	 * Runs a command on `pane`. One behind a command that failed is dropped, as typing there is; one tmux refuses, that
	 * finds its pane changed, or whose client left, says so through its ticket alone.
	 */
	async #runCommand(
		entry: Entry<Origin>,
		{ run, told }: Extract<Body, { kind: "command" }>,
		pane: PaneRef | undefined,
	): Promise<void> {
		const fail = (error: unknown) => {
			told.ran.reject(error);
			told.keys.resolve(undefined);
		};
		if (!pane) {
			fail(new LostError());
			return this.#dropped(entry.origin);
		}
		if (entry.left) return fail(new LeftError());
		const controller = new AbortController();
		this.#running = { origin: entry.origin, controller };
		try {
			const answer = await Promise.try(() => run(pane, controller.signal));
			told.ran.resolve(answer);
			told.keys.resolve(answer.pane);
		} catch (error) {
			fail(error);
		} finally {
			this.#running = undefined;
		}
	}
}
