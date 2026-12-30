/**
 * What one client does in tmux windows, as one stream in the order it came (CONTRACT 3b): each entry goes to a pane
 * named with its process, or to the pane where tmux has the keys after a command before it, in whatever window that
 * is. One entry at a time, across panes and windows: what comes after a command waits for its answer. What cannot reach
 * where it was meant to go is dropped, and the one it came from hears of it; nothing goes anywhere else in its place.
 */
import { type Answer, isSamePane, type PaneRef, type Typed, type WindowPort } from "./workspace";

/** A command in the stream, as what comes behind it names it: its outcome, where tmux has the keys after it. */
export interface Ticket {
	readonly ran: Promise<Answer>;
}

/** Where an entry goes: to a pane, or to the pane tmux answers for a command before it. */
export type Recipient = { readonly pane: PaneRef } | { readonly behind: Ticket };

/** What a command that stood behind one that failed hears: it went nowhere, as what was typed there does. */
export class LostError extends Error {
	constructor() {
		super("This was behind a command that did not run, so it went nowhere");
	}
}

/** How much of a mouse event waits, as the bytes of its report at most. */
const MOUSE_BYTES = 16;

interface Kept<Origin> {
	readonly to: Recipient;
	readonly origin: Origin;
	readonly bytes: number;
}

type Entry<Origin> =
	| (Kept<Origin> & { readonly kind: "typed"; readonly typed: Typed })
	| (Kept<Origin> & {
			readonly kind: "command";
			readonly run: (pane: PaneRef) => Promise<Answer>;
			readonly done: PromiseWithResolvers<Answer>;
	  });

function bytesOf(typed: Typed): number {
	return typed.kind === "key"
		? typed.name.length
		: typed.kind === "mouse"
			? MOUSE_BYTES
			: Buffer.byteLength(typed.text);
}

export class InputStream<Origin> {
	readonly #port: (pane: PaneRef) => WindowPort;
	readonly #dropped: (origin: Origin) => void;
	readonly #queue: Entry<Origin>[] = [];
	readonly #drained = Promise.withResolvers<void>();
	#waiting = 0;
	#running = false;
	#idle: PromiseWithResolvers<void> | undefined;
	#closing = false;

	/** Delivers through `port`, a window of the pane's server; tells `dropped` of each entry that went nowhere. */
	constructor(port: (pane: PaneRef) => WindowPort, dropped: (origin: Origin) => void) {
		this.#port = port;
		this.#dropped = dropped;
	}

	/** How much waits to go out, in bytes: of text, pastes and commands, names of keys, reports of the mouse. */
	get waiting(): number {
		return this.#waiting;
	}

	input(typed: Typed, to: Recipient, origin: Origin): void {
		this.#push({ kind: "typed", typed, to, origin, bytes: bytesOf(typed) });
	}

	/** Runs `written`, commands of a key as `list-keys` writes them, on the pane `on` resolves to. */
	command(written: string, on: Recipient, origin: Origin): Ticket {
		return this.#command(pane => this.#port(pane).run(written, pane), Buffer.byteLength(written), on, origin);
	}

	/** Runs a step of Home's own, `run`, on the pane `on` resolves to, in its place in the stream. */
	act(run: (pane: PaneRef) => Promise<Answer>, on: Recipient, origin: Origin): Ticket {
		return this.#command(run, 0, on, origin);
	}

	/** Whether nothing it took waits or is on its way. */
	get isIdle(): boolean {
		return !this.#running && this.#queue.length === 0;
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
		if (!this.#running && this.#queue.length === 0) this.#drained.resolve();
		return this.#drained.promise;
	}

	#command(run: (pane: PaneRef) => Promise<Answer>, bytes: number, on: Recipient, origin: Origin): Ticket {
		const done = Promise.withResolvers<Answer>();
		// Who waits for it hears how it went; what stands behind it hears through the stream.
		done.promise.catch(() => undefined);
		this.#push({ kind: "command", run, done, to: on, origin, bytes });
		return { ran: done.promise };
	}

	#push(entry: Entry<Origin>): void {
		if (this.#closing) throw new Error("The stream of this client has ended");
		this.#queue.push(entry);
		this.#waiting += entry.bytes;
		void this.#pump();
	}

	/** Where `to` goes now: none when it stands behind a command that failed. Its command came before, so it ran. */
	async #paneOf(to: Recipient): Promise<PaneRef | undefined> {
		if ("pane" in to) return to.pane;
		return to.behind.ran.then(
			answer => answer.pane,
			() => undefined,
		);
	}

	async #pump(): Promise<void> {
		if (this.#running) return;
		this.#running = true;
		try {
			for (let head = this.#queue[0]; head; head = this.#queue[0]) {
				const pane = await this.#paneOf(head.to);
				if (head.kind === "command") {
					this.#take(1);
					await this.#runCommand(head, pane).finally(() => this.#went([head]));
					continue;
				}
				// What follows it and goes to the same pane goes with it.
				let count = 1;
				while (true) {
					const next = this.#queue[count];
					if (next?.kind !== "typed" || !(await this.#isSameRecipient(next.to, head.to, pane))) break;
					count++;
				}
				const batch = this.#take(count) as Extract<Entry<Origin>, { kind: "typed" }>[];
				// A pane no port reaches, as no window of its server is open, takes nothing, as one that ended.
				const delivered =
					pane !== undefined &&
					(await Promise.try(() =>
						this.#port(pane).deliver(
							pane,
							batch.map(entry => entry.typed),
						),
					).catch(() => false));
				this.#went(batch);
				if (delivered) continue;
				for (const entry of batch) this.#dropped(entry.origin);
				// Without what came before it, what waits for the same pane would mean something else: half a line.
				if (pane) this.#dropFor(pane);
			}
		} finally {
			this.#running = false;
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
			const isFor = entry.kind === "typed" && "pane" in entry.to && isSamePane(entry.to.pane, pane);
			if (!isFor) {
				kept.push(entry);
				continue;
			}
			this.#waiting -= entry.bytes;
			this.#dropped(entry.origin);
		}
		this.#queue.splice(0, this.#queue.length, ...kept);
	}

	/** Takes `count` entries off the front, to go out now: they wait until they went. */
	#take(count: number): Entry<Origin>[] {
		return this.#queue.splice(0, count);
	}

	/** `entries` went out, or nowhere: they wait no more. */
	#went(entries: readonly Entry<Origin>[]): void {
		for (const entry of entries) this.#waiting -= entry.bytes;
	}

	/**
	 * Runs a command on `pane`. One behind a command that failed is dropped, as typing there is; one tmux refuses, or
	 * that finds its pane changed, says so through its ticket alone.
	 */
	async #runCommand(entry: Extract<Entry<Origin>, { kind: "command" }>, pane: PaneRef | undefined): Promise<void> {
		if (!pane) {
			entry.done.reject(new LostError());
			this.#dropped(entry.origin);
			return;
		}
		await Promise.try(() => entry.run(pane)).then(entry.done.resolve, entry.done.reject);
	}
}
