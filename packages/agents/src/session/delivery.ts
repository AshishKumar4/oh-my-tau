/**
 * The way of the user's messages to the agent: the line they wait in, what is on its way, what is in doubt, and the
 * record of it all in the transcript (see line.ts). Every taking, change, removal, stop and send goes through one
 * queue, whole, its record on disk before anyone hears of it; after a crash what was outstanding is taken up again
 * and settled by the one comparison with the conversation as it opens, before the session serves anyone.
 */
import type { ImageContent, UserMessage } from "@oh-my-pi/pi-ai";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { queueChipText } from "@oh-my-pi/pi-coding-agent/session/queued-messages";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { TakenMessages } from "@oh-my-pi/pi-coding-agent/session/taken-messages";
import type { Agent, AgentConversation, AgentInput } from "../agent";
import type { TimedEvent } from "../history";
import { Front } from "./front";
import {
	agreed,
	cutTurn,
	freshInputs,
	LINE_ENTRY,
	type LineMessage,
	type LineRecord,
	lineData,
	outstanding,
	type ReadInput,
	since,
	settle,
	type Words,
} from "./line";
import type { Steps } from "./steps";
import { userContent } from "./steps";

/** A message that waits for the agent, or is on its way there; `input.id` is its number. */
export interface Waiting {
	readonly input: AgentInput;
	readonly kind: "steering" | "followUp";
	/** The client's number, where it gave one. */
	readonly submission?: string;
	readonly sentBy?: string;
	message: UserMessage;
}

export interface Submission {
	readonly text: string;
	readonly images?: readonly ImageContent[];
	readonly submission?: string;
	readonly sentBy?: string;
	/** `steer`: into the running turn where the agent can; `followUp`: after it. */
	readonly behavior: "steer" | "followUp";
}

/** The running turn; `steers` false once it refused a steer, which then goes as the next turn's. */
export interface Turn {
	id: string | undefined;
	steers?: false;
}

/** A message sent and not yet settled. */
interface Held {
	readonly waiting: Waiting;
	readonly release: () => void;
}

/** A message begun on its way: the call settles in {@link Delivery.sent}. */
export interface Sent {
	readonly waiting: Waiting;
	readonly steers: boolean;
	readonly call: Promise<boolean>;
}

/**
 * The program's conversation read back (see `SavedSource.history`): after what the transcript last read of it, or
 * `all` of it, where it went back before that.
 */
export interface Reading {
	readonly events: readonly TimedEvent[];
	readonly all: boolean;
}

/** What the way of the messages needs of the session. */
export interface DeliveryHost {
	readonly sessionManager: SessionManager;
	readonly taken: TakenMessages;
	readonly steps: Steps;
	/**
	 * A writer of what is read back from the program's conversation, each step at the time `now` tells: it only
	 * appends, and no client hears it as live.
	 */
	readBack(now: () => number): Steps;
	/** Whether the message `label` names arrived, as the user tells (see `Dialogs.doubt`). */
	doubt(label: string, signal: AbortSignal): Promise<"again" | "arrived" | undefined>;
	/** The program that runs now. */
	program(): Agent | undefined;
	/** The running turn, which a send begins and the agent's events end. */
	turn(): Turn | undefined;
	setTurn(turn: Turn | undefined): void;
	/** A turn begins with the input about to go: what the session keeps of a turn begins anew. */
	turnBegins(): void;
	/** The line, or what waits in it, changed. */
	changed(): void;
	/** Why the agent did not take a message, as the session's problem. */
	refused(problem: string): void;
	/** A user entry was written. */
	written(): void;
	closed(): boolean;
	/** Something may go now. */
	pump(): void;
}

export class Delivery {
	readonly #host: DeliveryHost;
	/** The line: what waits for the agent, in the order it was taken. */
	#line: Waiting[] = [];
	/** What was sent and not yet taken, by input id; each keeps its place in `taken` until it is written or back in line. */
	readonly #sending = new Map<string, Held>();
	/** Messages a crash left on their way: whether they arrived is read from the conversation when it opens again. */
	#inDoubt: Held[] = [];
	/**
	 * Messages nothing tells of whether they arrived: the user is asked, and until they answer the line waits and each
	 * keeps its place in `taken`, so that no client sends it again by itself.
	 */
	readonly #doubts = new Map<string, Held & { asking?: AbortController }>();
	/** Inputs the session sends in its own name, until the agent took them: the words it goes on with, or one sent again. */
	readonly #own = new Map<string, AgentInput>();
	/** The input the agent took last in the running turn, as the record knows it. */
	#lastTaken: { id: string; position?: number; input: AgentInput } | undefined;
	/** What was outstanding when the session started is settled: until then it serves nobody and sends nothing. */
	#recovered = false;
	readonly #ready = Promise.withResolvers<void>();
	#queue: Promise<unknown> = Promise.resolve();
	/** The user stopped the agent: what waits goes with their next message. Noted on disk, so a restart keeps it. */
	#held = false;

	constructor(host: DeliveryHost) {
		this.#host = host;
	}

	/** Settles once what was outstanding at the start is settled: no client is served before. */
	get ready(): Promise<void> {
		return this.#ready.promise;
	}

	/** Whether the user's stop holds the line. */
	get held(): boolean {
		return this.#held;
	}

	/** Whether the line may go to the agent now, as far as the messages go. */
	get sends(): boolean {
		return this.#recovered && !this.#held && this.#doubts.size === 0;
	}

	/** What was on its way, or in doubt, is to be settled by the conversation. */
	get unsettled(): boolean {
		return this.#inDoubt.length > 0 || this.#doubts.size > 0;
	}

	/** Whether the program is needed: something waits, or what was on its way is to be settled. */
	get needed(): boolean {
		return this.#line.length > 0 || this.#inDoubt.length > 0;
	}

	get waiting(): boolean {
		return this.#line.length > 0;
	}

	/** The input the agent took last in the running turn, as the record knows it. */
	get lastTaken(): { id: string; position?: number; input: AgentInput } | undefined {
		return this.#lastTaken;
	}

	/** The messages `taken` looks into: in the line, on their way, and left on their way by a crash. */
	queued(): UserMessage[] {
		return [
			...this.#line.map(waiting => waiting.message),
			...[...this.#sending.values()].map(({ waiting }) => waiting.message),
			...this.#inDoubt.map(({ waiting }) => waiting.message),
		];
	}

	/** What waits, in the order it goes: steering first, into the running turn or as the next one, then the rest. */
	ordered(): Waiting[] {
		return [
			...this.#line.filter(item => item.kind === "steering"),
			...this.#line.filter(item => item.kind === "followUp"),
		];
	}

	/** What waits as omp's session tells it. */
	waitingMessages(): { message: AgentMessage; kind: "steering" | "followUp" }[] {
		return this.ordered().map(({ message, kind }) => ({ message, kind }));
	}

	/** The labels of what waits of `kind`, in the order it goes. */
	labels(kind: Waiting["kind"]): string[] {
		return this.#line.filter(item => item.kind === kind).map(item => queueChipText(item.message));
	}

	/** Takes up what the transcript's record left outstanding: the line as it was, what was on its way, the doubts. */
	restore(): void {
		const { items, held } = outstanding(this.#host.sessionManager.getBranch());
		this.#held = held;
		for (const { message, standing } of items) {
			const waiting = waitingOf(message);
			const release =
				message.submission === undefined ? () => {} : this.#host.taken.take(message.submission, message.text);
			if (standing === "sent") this.#inDoubt.push({ waiting, release });
			else if (standing === "doubt") this.#doubts.set(waiting.input.id, { waiting, release });
			else {
				this.#line.push(waiting);
				release();
			}
		}
	}

	/** What was outstanding is settled as far as it can be: the session serves from now on. */
	recover(): void {
		this.#recovered = true;
		this.#ready.resolve();
		this.#host.changed();
		this.askDoubts();
	}

	/**
	 * Takes a message into the line; it goes to the agent as soon as the agent can take it. It is on disk when this
	 * settles, before the client hears it was taken. A numbered one is taken once: one the session has, in the line,
	 * on its way or in the transcript, is not taken again; one without a number gets one of the session's own.
	 */
	async submit(submission: Submission): Promise<void> {
		await this.serial(async () => {
			const { taken } = this.#host;
			if (submission.submission !== undefined && taken.knows(submission.submission)) return;
			const message: LineMessage = {
				id: submission.submission ?? crypto.randomUUID(),
				text: submission.text,
				kind: submission.behavior === "steer" ? "steering" : "followUp",
				...(submission.images && { images: submission.images }),
				...(submission.submission !== undefined && { submission: submission.submission }),
				...(submission.sentBy !== undefined && { sentBy: submission.sentBy }),
			};
			await this.#note({ op: "take", message });
			const waiting = waitingOf(message);
			const release = message.submission === undefined ? () => {} : taken.take(message.submission, message.text);
			this.#line.push(waiting);
			release();
			this.#held = false;
			this.#host.changed();
		});
		this.#host.pump();
	}

	/** Changes a waiting numbered message where it stands; false once the agent has it. */
	edit(submission: string, text: string, images: readonly ImageContent[] | undefined): Promise<boolean> {
		return this.serial(async () => {
			const waiting = this.#line.find(item => item.submission === submission);
			if (!waiting) return false;
			const input: AgentInput = { id: waiting.input.id, text, images: images ?? waiting.input.images };
			await this.#note({ op: "edit", id: input.id, text, ...(input.images && { images: input.images }) });
			const replaced: Waiting = { ...waiting, input, message: userMessage(input, input.id, waiting.sentBy) };
			this.#line = this.#line.map(item => (item === waiting ? replaced : item));
			this.#host.taken.relabel(submission, text);
			this.#host.changed();
			return true;
		});
	}

	/** Takes a waiting numbered message out of the line: its words, or undefined once the agent has it. */
	remove(submission: string): Promise<{ text: string; images?: ImageContent[] } | undefined> {
		return this.serial(async () => {
			const waiting = this.#line.find(item => item.submission === submission);
			if (!waiting) return undefined;
			await this.#note({ op: "remove", id: waiting.input.id });
			this.#line = this.#line.filter(item => item !== waiting);
			this.#host.taken.check();
			this.#host.changed();
			return { text: waiting.input.text, images: waiting.input.images ? [...waiting.input.images] : undefined };
		});
	}

	/** The user stopped the agent: nothing goes until their next message, across a restart too. */
	async hold(): Promise<void> {
		await this.#note({ op: "hold" });
		this.#held = true;
	}

	/**
	 * Runs `operation` after every one queued before it, whole, its record on disk included: what clients ask of the
	 * line and what the session sends from it happen one after another, in the order they came.
	 */
	serial<T>(operation: () => Promise<T>): Promise<T> {
		const run = this.#queue.then(operation);
		this.#queue = run.catch(() => undefined);
		return run;
	}

	/** Writes a step of a message's way in the transcript, on disk before the caller goes on. */
	async #note(record: LineRecord): Promise<void> {
		this.#noteNow(record);
		await this.durable();
	}

	/** Writes a step of a message's way now; it reaches the disk with the next write that waits for it. */
	#noteNow(record: LineRecord): void {
		this.#host.sessionManager.appendCustomEntry(LINE_ENTRY, lineData(record));
	}

	/** What the transcript holds is on disk: the file is made on the first need, and each write reaches it. */
	async durable(): Promise<void> {
		const { sessionManager } = this.#host;
		await sessionManager.ensureOnDisk();
		sessionManager.flushSync();
	}

	/**
	 * Asks the user of each message in doubt that nobody is asked of now: at the start, whenever a client comes, and
	 * again at once when the user put the question away unanswered, as the line waits for the answer.
	 */
	askDoubts(): void {
		for (const [id, doubt] of this.#doubts) {
			if (doubt.asking || this.#host.closed()) continue;
			const asking = new AbortController();
			doubt.asking = asking;
			void this.#host
				.doubt(queueChipText(doubt.waiting.message), asking.signal)
				.catch(() => undefined)
				.then(answer =>
					this.serial(async () => {
						doubt.asking = undefined;
						if (answer === undefined || this.#host.closed() || this.#doubts.get(id) !== doubt) return;
						this.#doubts.delete(id);
						if (answer === "arrived") {
							// The user says it arrived; where it stands in the conversation, and what followed it, the next reading finds.
							this.#write(doubt.waiting);
							this.#noteNow({ op: "arrived", ...wordsOf(doubt.waiting.input) });
						} else {
							await this.#note({ op: "again", id });
							this.#line.unshift(doubt.waiting);
							this.#held = false;
						}
						doubt.release();
						this.#host.changed();
					}),
				)
				.then(() => {
					this.askDoubts();
					this.#host.pump();
				});
		}
	}

	/** The session ends: nobody is asked any more. */
	stopAsking(): void {
		for (const doubt of this.#doubts.values()) doubt.asking?.abort();
	}

	/**
	 * The program does not start: what was on its way stays unsettled, and the user is asked of it rather than left
	 * waiting for a program that may not come.
	 */
	async doubtWhatWasSent(): Promise<void> {
		const doubts = this.#inDoubt;
		this.#inDoubt = [];
		for (const doubt of doubts) {
			await this.#note({ op: "doubt", id: doubt.waiting.input.id });
			this.#doubts.set(doubt.waiting.input.id, doubt);
		}
		if (doubts.length > 0 && this.#recovered) this.askDoubts();
	}

	/**
	 * Brings the transcript up to the conversation as it opened, by the one comparison of the two (see `settle`):
	 * `reading`, the conversation after what the transcript last read of it, as the program's history tells it; where
	 * the program keeps none the session reads, the inputs the conversation holds tell what it holds. Each whole turn
	 * the transcript lacks comes in whole, each step at its time: one typed in the program's own window, and the answer
	 * to a message that was on its way. A turn still running there comes with the next reading, as what a crash left
	 * that the user settled. What was on its way and the conversation lacks waits in line again; where nothing tells,
	 * the user is asked. Steps come with the time they happened in their messages; their entries carry this one's.
	 */
	async reconcile(opened: AgentConversation, read: Reading | undefined): Promise<void> {
		const reading = read?.events;
		const asked = [...this.#doubts.values()];
		for (const doubt of asked) doubt.asking?.abort();
		this.#doubts.clear();
		const doubts = [...this.#inDoubt, ...asked.map(({ waiting, release }) => ({ waiting, release }))];
		this.#inDoubt = [];
		const recorded = new Set(asked.map(doubt => doubt.waiting.input.id));
		const byId = new Map(doubts.map(doubt => [doubt.waiting.input.id, doubt]));
		const branch = this.#host.sessionManager.getBranch();
		const record = agreed(branch);
		const inputs = reading ? readInputs(reading) : freshInputs(opened, record);
		const told: readonly Pick<TimedEvent, "at" | "event">[] = reading ?? heldEvents(inputs);
		const settled = settle(inputs, record, onWayOf(doubts), {
			keepsNumbers: [...(opened.inputs ?? []), ...(inputs ?? []).map(({ input }) => input)].some(
				input => input.id !== undefined,
			),
			ours: read ? since(branch, opened.id, record, read.all) : [],
		});
		// What a turn that runs still holds comes with the next reading; what was told whole, here.
		const whole = reading ? reading.findLastIndex(({ event }) => event.type === "turn_end") + 1 : told.length;
		let time = Date.now();
		const writer = this.#host.readBack(() => time);
		// What follows an input: written whole, not at all, or, of the session's own turn a crash cut, what the
		// transcript lacks after the front it holds.
		let writing: boolean | Front = false;
		let next = 0;
		for (const [index, { at, event }] of told.entries()) {
			const isWhole = index < whole;
			if (event.type !== "user_message") {
				if (!writing) continue;
				const out = writing === true ? [event] : writing.take(event);
				if (out.length === 0) continue;
				if (writing !== true) {
					for (const [call, tool] of writing.unfinished()) writer.resume(call, tool);
					writing = true;
				}
				time = at;
				for (const told of out) writer.write(told);
				continue;
			}
			const input = settled.inputs[next];
			const entry = inputs?.[next]?.input.entry;
			next++;
			writing = isWhole && input !== undefined && !("known" in input);
			if (!input) continue;
			const place = {
				...(input.position !== undefined && { position: input.position }),
				...(entry !== undefined && { entry }),
			};
			if ("known" in input) {
				const id =
					input.id ??
					(event.id !== undefined && record.ids.has(event.id) ? event.id : undefined) ??
					(entry === undefined ? undefined : record.byEntry.get(entry));
				// Its record in the program's conversation is noted where the transcript lacked it.
				if (entry !== undefined && !record.entries.has(entry) && id !== undefined)
					this.#noteNow({ op: "took", id, entry });
				// A turn of its own the session never saw end is completed from what the program holds of it.
				const cut = isWhole && id !== undefined ? cutTurn(branch, opened.id, id) : undefined;
				if (cut) writing = new Front(cut);
				continue;
			}
			time = at;
			if ("arrived" in input) {
				const doubt = byId.get(input.arrived);
				if (!doubt) continue;
				writer.user(doubt.waiting.message);
				this.#host.written();
				// What followed it comes where its turn is whole; else with the next reading.
				this.#noteNow(
					isWhole
						? { op: "took", id: input.arrived, ...place }
						: { op: "arrived", ...wordsOf(doubt.waiting.input), ...(entry !== undefined && { entry }) },
				);
				doubt.release();
			} else if (!isWhole) {
				continue;
			} else if ("placed" in input) {
				this.#noteNow({ op: "took", id: input.placed, ...place });
			} else {
				// Typed in the agent's own window while the session did not hear it.
				writer.write(event);
				this.#host.written();
				if (entry !== undefined || input.position !== undefined) this.#noteNow({ op: "took", ...place });
			}
		}
		const through = reading?.[whole - 1]?.cursor;
		if (through !== undefined) this.#noteNow({ op: "read", conversation: opened.id, cursor: through });
		for (const id of settled.lacking) {
			const doubt = byId.get(id);
			if (!doubt) continue;
			await this.#note({ op: "back", id });
			this.#line.unshift(doubt.waiting);
			doubt.release();
		}
		for (const id of settled.unknown) {
			const doubt = byId.get(id);
			if (!doubt) continue;
			if (!recorded.has(id)) await this.#note({ op: "doubt", id });
			this.#doubts.set(id, doubt);
		}
		await this.durable();
		if (doubts.length > 0) this.#host.changed();
		if (this.#recovered) this.askDoubts();
	}

	/**
	 * The transcript holds the program's conversation through `cursor`: the agent told so as a turn ended. Without it,
	 * the conversation begins now.
	 */
	readTo(conversation: string, cursor?: string): void {
		this.#noteNow({ op: "read", conversation, ...(cursor !== undefined && { cursor }) });
	}

	/**
	 * In the queue: the next message goes, noted on disk first, once nothing holds the line. The call is begun here and
	 * settled in {@link sent}.
	 */
	async next(program: Agent, sends: boolean): Promise<Sent | undefined> {
		if (!sends || this.#host.program() !== program) return undefined;
		const turn = this.#host.turn();
		if (turn && (!program.capabilities.steer || turn.steers === false)) return undefined;
		const waiting = turn ? this.#line.find(item => item.kind === "steering") : this.ordered()[0];
		if (!waiting) return undefined;
		const steers = turn !== undefined;
		const { id } = waiting.input;
		await this.#note({ op: "send", id });
		const release = this.#host.taken.hold(waiting.submission);
		this.#line = this.#line.filter(item => item !== waiting);
		this.#sending.set(id, { waiting, release });
		this.#host.changed();
		if (!steers) {
			this.#host.setTurn({ id: undefined });
			this.#lastTaken = undefined;
			this.#host.turnBegins();
		}
		const call = steers ? program.steer(waiting.input) : program.prompt(waiting.input).then(() => true);
		return { waiting, steers, call };
	}

	/**
	 * The agent took the message once it tells `input`: from then on a turn that fails keeps it. One it did not take
	 * waits again where it stood: refused, with the reason as the session's problem until the user's next message; a
	 * refusal after the user's stop is the stop; a steer the turn ended before goes as the next turn's. One the program
	 * had when it ended is settled when it opens again.
	 */
	async sent(program: Agent, sent: Sent): Promise<void> {
		const { waiting, steers } = sent;
		const { id } = waiting.input;
		let error: unknown;
		let taken = true;
		try {
			taken = await sent.call;
		} catch (failure) {
			error = failure;
		}
		await this.serial(async () => {
			const unsent = this.#sending.get(id);
			if (!unsent) return;
			this.#sending.delete(id);
			if (this.#host.program() !== program) {
				this.#inDoubt.push(unsent);
				return;
			}
			await this.#note({ op: "back", id });
			this.#line.unshift(waiting);
			unsent.release();
			if (!steers && this.#host.turn()?.id === undefined) this.#host.setTurn(undefined);
			if (error !== undefined && !this.#held) {
				this.#host.refused(
					`${program.name} did not take the message: ${error instanceof Error ? error.message : String(error)}`,
				);
				await this.hold();
			} else if (error === undefined && !taken) {
				const turn = this.#host.turn();
				if (turn) turn.steers = false;
			}
			this.#host.changed();
		});
	}

	/**
	 * The agent took the input `id`, at `position` where it counts: a message of the line is written, one of the
	 * session's own is not; the record notes it either way.
	 */
	took(id: string, position: number | undefined, entry: string | undefined): void {
		const sent = this.#sending.get(id);
		const own = this.#own.get(id);
		const input = sent?.waiting.input ?? own;
		if (!input) return;
		if (sent) {
			this.#sending.delete(id);
			this.#write(sent.waiting);
			sent.release();
		}
		this.#own.delete(id);
		this.#noteNow({
			op: "took",
			id,
			...(position !== undefined && { position }),
			...(entry !== undefined && { entry }),
		});
		this.#lastTaken = { id, input, ...(position !== undefined && { position }) };
	}

	/** The program's record of the input `id` it took, learned after. */
	named(id: string, entry: string): void {
		this.#noteNow({ op: "took", id, entry });
	}

	/** An input typed in the agent's own window, at `position` where it counts, as its record `entry`. */
	typed(position: number | undefined, entry: string | undefined): void {
		if (position !== undefined || entry !== undefined)
			this.#noteNow({
				op: "took",
				...(position !== undefined && { position }),
				...(entry !== undefined && { entry }),
			});
	}

	/** The session sends `input` in its own name: its taking writes no user entry. */
	own(input: AgentInput): void {
		this.#own.set(input.id, input);
	}

	/** The agent took `waiting`: its entry goes after what the agent wrote before it. */
	#write(waiting: Waiting): void {
		this.#host.steps.user(waiting.message);
		this.#host.written();
	}
}

/** An input as the program may hold it without its id. */
function wordsOf(input: AgentInput): Words {
	return { id: input.id, text: input.text, images: input.images?.length ?? 0 };
}

function onWayOf(doubts: readonly Held[]): Words[] {
	return doubts.map(({ waiting }) => wordsOf(waiting.input));
}

/** The inputs a reading tells, in its order. */
function readInputs(reading: readonly TimedEvent[]): ReadInput[] {
	return reading.flatMap(({ event }) =>
		event.type === "user_message"
			? [
					{
						input: {
							...(event.id !== undefined && { id: event.id }),
							...(event.entry !== undefined && { entry: event.entry }),
							text: event.text,
							...(event.images?.length && { images: event.images.length }),
						},
						...(event.position !== undefined && { position: event.position }),
					},
				]
			: [],
	);
}

/** Held inputs as a reading without answers tells them, each now. */
function heldEvents(held: readonly ReadInput[] | undefined): Pick<TimedEvent, "at" | "event">[] {
	const now = Date.now();
	return (held ?? []).map(({ input, position }) => ({
		at: now,
		event: {
			type: "user_message",
			text: input.text,
			...(input.id !== undefined && { id: input.id }),
			...(position !== undefined && { position }),
		},
	}));
}

function waitingOf(message: LineMessage): Waiting {
	const input: AgentInput = { id: message.id, text: message.text, images: message.images };
	return {
		input,
		kind: message.kind,
		submission: message.submission,
		sentBy: message.sentBy,
		// Its entry carries its number, the client's or the session's own: the number settles its way (see line.ts).
		message: userMessage(input, message.id, message.sentBy),
	};
}

/** The user entry of `input`. */
export function userMessage(
	input: AgentInput,
	submission: string | undefined,
	sentBy: string | undefined,
): UserMessage {
	return {
		role: "user",
		content: userContent(input.text, input.images),
		...(submission !== undefined && { submission }),
		...(sentBy !== undefined && { sentBy }),
		timestamp: Date.now(),
	};
}
