/**
 * What one client does in tmux windows, as one stream in the order it came (CONTRACT 3b): each entry goes to a pane
 * named with its process, or to the pane where tmux has the keys after a command before it, in whatever window that
 * is. One entry at a time, across panes and windows: what comes after a command waits for its answer. What cannot reach
 * where it was meant to go is dropped, and the one it came from hears of it; nothing goes anywhere else in its place.
 *
 * Every entry takes its place, and where it goes, as the client hands it over: something whose meaning the client
 * learns only later, such as a key after tmux's prefix while the keys are read, takes a place reserved for it, which
 * the client fills. So no entry ever waits for one behind it.
 */
import { type Answer, isSamePane, type PaneRef, type Typed, type WindowPort } from "./workspace";

/** A command in the stream, or a place reserved for what the client does, as what comes behind it names it. */
export interface Ticket {
	/** Its outcome: where tmux has the keys after the command. Fails with {@link NoCommandError} for what was none. */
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

/** The outcome of a reserved place that held no command. */
export class NoCommandError extends Error {
	constructor() {
		super("No command ran there");
	}
}

/** A place in the stream reserved for what the client does, which it fills once, when it knows what that is. */
export interface Slot {
	readonly ticket: Ticket;
	input(typed: Typed): void;
	command(written: string): void;
	act(run: Run): void;
	/** Nothing goes there: what stands behind it goes where it would have gone. */
	skip(): void;
}

/** How much of a mouse event waits, as the bytes of its report at most. */
const MOUSE_BYTES = 16;

/** A ticket's resolvers, as the stream tells it. */
interface Told {
	readonly ran: PromiseWithResolvers<Answer>;
	readonly keys: PromiseWithResolvers<PaneRef | undefined>;
}

type Body =
	| { readonly kind: "typed"; readonly typed: Typed }
	| { readonly kind: "command"; readonly run: Run }
	| { readonly kind: "skip" }
	| { readonly kind: "slot"; readonly filled: PromiseWithResolvers<void> }
	/** Withdrawn while it waited: it goes nowhere, and was told so. */
	| { readonly kind: "dropped" };

interface Entry<Origin> {
	readonly to: Recipient;
	readonly origin: Origin;
	body: Body;
	bytes: number;
	/** The ticket that stands for it, if one does, and how the stream tells it. */
	readonly ticket?: Ticket;
	readonly told?: Told;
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
	/** What it took off the queue and is on its way: a batch going out, or a command that runs. */
	#onTheWay: readonly Entry<Origin>[] = [];
	#idle: PromiseWithResolvers<void> | undefined;
	/** Who waits until nothing of an origin waits or is on its way. */
	#idleOf: { readonly origin: Origin; readonly settle: () => void }[] = [];
	#closing = false;

	/** Delivers through `port`, the window of the pane; tells `dropped` of each entry that went nowhere. */
	constructor(port: (pane: PaneRef) => WindowPort, dropped: (origin: Origin) => void) {
		this.#port = port;
		this.#dropped = dropped;
	}

	/** How much waits to go out, in bytes: of text, pastes and commands, names of keys, reports of the mouse. */
	get waiting(): number {
		return this.#waiting;
	}

	input(typed: Typed, to: Recipient, origin: Origin): void {
		this.#push({ body: { kind: "typed", typed }, to, origin, bytes: bytesOf(typed) });
	}

	/** Runs `written`, commands of a key as `list-keys` writes them, on the pane `on` resolves to. */
	command(written: string, on: Recipient, origin: Origin): Ticket {
		return this.#withTicket(this.#written(written), Buffer.byteLength(written), on, origin);
	}

	/** Runs a step of Home's own, `run`, on the pane `on` resolves to, in its place in the stream. */
	act(run: Run, on: Recipient, origin: Origin): Ticket {
		return this.#withTicket({ kind: "command", run }, 0, on, origin);
	}

	/** A place for what the client did now, going to `on`, which it fills once it knows what that is. */
	reserve(on: Recipient, origin: Origin): Slot {
		const filled = Promise.withResolvers<void>();
		const { told, ticket } = toldOf();
		const entry: Entry<Origin> = { body: { kind: "slot", filled }, to: on, origin, bytes: 0, ticket, told };
		this.#push(entry);
		const fill = (body: Body, bytes: number) => {
			// Its client left, which skipped it.
			if (entry.left) return;
			if (entry.body.kind !== "slot") throw new Error("This place in the stream was filled already");
			entry.body = body;
			entry.bytes = bytes;
			this.#waiting += bytes;
			filled.resolve();
		};
		return {
			ticket,
			input: typed => fill({ kind: "typed", typed }, bytesOf(typed)),
			command: written => fill(this.#written(written), Buffer.byteLength(written)),
			act: run => fill({ kind: "command", run }, 0),
			skip: () => fill({ kind: "skip" }, 0),
		};
	}

	/**
	 * `origin` left, or every client without one: a command of its that runs is given up, and those that wait run no
	 * more; what it typed still goes where it was meant to.
	 */
	leave(origin?: Origin): void {
		const isOf = (of: Origin) => origin === undefined || of === origin;
		for (const entry of this.#queue) {
			if (!isOf(entry.origin)) continue;
			// A place it never filled goes, what stands behind it going where it would have gone.
			if (entry.body.kind === "slot") {
				const { filled } = entry.body;
				entry.body = { kind: "skip" };
				filled.resolve();
			}
			entry.left = true;
		}
		if (this.#running && isOf(this.#running.origin)) this.#running.controller.abort(new LeftError());
		this.#settleIdleOf();
	}

	/**
	 * What of `origin` still waits goes nowhere, what it typed too: each entry is told to it as dropped, as one whose pane
	 * ended is, a command fails as given up, and who waits until nothing of it is left hears so. What is on its way goes on.
	 */
	withdraw(origin: Origin): void {
		for (const entry of this.#queue) {
			if (entry.origin !== origin || entry.body.kind === "dropped") continue;
			const was = entry.body;
			entry.body = { kind: "dropped" };
			this.#waiting -= entry.bytes;
			entry.bytes = 0;
			if (was.kind === "slot") was.filled.resolve();
			if (was.kind === "command") {
				entry.told?.ran.reject(new LeftError());
				entry.told?.keys.resolve(undefined);
				continue;
			}
			this.#settleTyped([entry], undefined);
			if (was.kind !== "skip") this.#dropped(origin);
		}
		this.#settleIdleOf();
	}

	/** Whether nothing it took waits or is on its way. */
	get isIdle(): boolean {
		return !this.#pumping && this.#queue.length === 0;
	}

	/**
	 * Settles once all it took so far, and what it takes meanwhile, went out, was answered or was dropped; of `origin`,
	 * once nothing of that origin waits or is on its way, whatever others' does.
	 */
	idle(origin?: Origin): Promise<void> {
		if (origin !== undefined) {
			if (!this.#holds(origin)) return Promise.resolve();
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#idleOf.push({ origin, settle: resolve });
			return promise;
		}
		if (this.isIdle) return Promise.resolve();
		this.#idle ??= Promise.withResolvers<void>();
		return this.#idle.promise;
	}

	/**
	 * Whether something of `origin` waits, or is on its way: what it typed, also after it left, as that still goes; not
	 * a command or a place of an origin that left, which runs or holds nothing more.
	 */
	#holds(origin: Origin): boolean {
		const isOf = (entry: Entry<Origin>) =>
			entry.origin === origin && entry.body.kind !== "dropped" && (!entry.left || entry.body.kind === "typed");
		return this.#queue.some(isOf) || this.#onTheWay.some(entry => entry.origin === origin);
	}

	/** Those who wait for an origin of which nothing is left hear of it. */
	#settleIdleOf(): void {
		this.#idleOf = this.#idleOf.filter(waiter => {
			if (this.#holds(waiter.origin)) return true;
			waiter.settle();
			return false;
		});
	}

	/** Takes nothing more; settles once all it took went out, was answered or was dropped. */
	close(): Promise<void> {
		this.#closing = true;
		if (this.isIdle) this.#drained.resolve();
		return this.#drained.promise;
	}

	#written(written: string): Body {
		return { kind: "command", run: (pane, signal) => this.#port(pane).run(written, pane, signal) };
	}

	#withTicket(body: Body, bytes: number, on: Recipient, origin: Origin): Ticket {
		const { told, ticket } = toldOf();
		this.#push({ body, to: on, origin, bytes, ticket, told });
		return ticket;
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
				// A place the client has not filled yet: what stands behind it waits with it.
				if (head.body.kind === "slot") await head.body.filled.promise;
				const pane = head.body.kind === "dropped" ? undefined : await this.#paneOf(head.to);
				const { body } = head;
				// Withdrawn, as it waited or meanwhile: it was told so already.
				if (body.kind === "dropped") {
					this.#queue.shift();
					continue;
				}
				if (body.kind === "command") {
					this.#queue.shift();
					this.#onTheWay = [head];
					await this.#runCommand(head, body.run, pane).finally(() => this.#went([head]));
					continue;
				}
				if (body.kind === "skip") {
					this.#queue.shift();
					this.#settleTyped([head], pane);
					this.#settleIdleOf();
					continue;
				}
				// What follows it and goes to the same pane goes with it; not what goes where one of them leads, which is
				// known once they went.
				let count = 1;
				while (true) {
					const next = this.#queue[count];
					if (next?.body.kind !== "typed") break;
					const { to } = next;
					const isBehindBatch =
						"behind" in to && this.#queue.slice(0, count).some(each => each.ticket === to.behind);
					if (isBehindBatch || !(await this.#isSameRecipient(to, head.to, pane))) break;
					count++;
				}
				const batch = this.#queue.splice(0, count);
				this.#onTheWay = batch;
				const typed = batch.flatMap(entry => (entry.body.kind === "typed" ? [entry.body.typed] : []));
				// A pane no port reaches, as no window of it is open, takes nothing, as one that ended.
				const delivered =
					pane !== undefined &&
					(await Promise.try(() => this.#port(pane).deliver(pane, typed)).catch(() => false));
				this.#went(batch);
				this.#settleTyped(batch, delivered ? pane : undefined);
				if (delivered) continue;
				// Each it came from hears of it once.
				for (const origin of new Set(batch.map(entry => entry.origin))) this.#dropped(origin);
				// Without what came before it, what waits for the same pane would mean something else: half a line.
				if (pane) this.#dropFor(pane);
				this.#settleIdleOf();
			}
		} finally {
			this.#pumping = false;
			this.#onTheWay = [];
			this.#settleIdleOf();
			if (this.#queue.length === 0) {
				this.#idle?.resolve();
				this.#idle = undefined;
				if (this.#closing) this.#drained.resolve();
			}
		}
	}

	/** What was typed, or nothing, in places reserved for it: what stands behind them goes to `pane`, or nowhere. */
	#settleTyped(entries: readonly Entry<Origin>[], pane: PaneRef | undefined): void {
		for (const { told } of entries) {
			told?.ran.reject(new NoCommandError());
			told?.keys.resolve(pane);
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
			this.#settleTyped([entry], undefined);
			this.#dropped(entry.origin);
		}
		this.#queue.splice(0, this.#queue.length, ...kept);
	}

	/** `entries` went out, or nowhere: they wait no more, and are on their way no more. */
	#went(entries: readonly Entry<Origin>[]): void {
		for (const entry of entries) this.#waiting -= entry.bytes;
		this.#onTheWay = [];
		this.#settleIdleOf();
	}

	/**
	 * Runs a command on `pane`. One behind a command that failed is dropped, as typing there is; one tmux refuses, that
	 * finds its pane changed, or whose client left, says so through its ticket alone.
	 */
	async #runCommand(entry: Entry<Origin>, run: Run, pane: PaneRef | undefined): Promise<void> {
		const told = entry.told!;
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
