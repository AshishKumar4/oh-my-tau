/**
 * A stand-in agent for the session's tests: it does what a test tells it, reports what it was asked, and keeps its
 * conversation as a program would across starts.
 */
import * as fs from "node:fs";
import { isRecord } from "@oh-my-pi/pi-utils";
import { WentBack } from "../src/history";
import type { SavedSource } from "../src/saved";
import type {
	Agent,
	AgentCapabilities,
	AgentCommand,
	AgentConversation,
	AgentEvent,
	AgentInput,
	AgentModel,
	AgentReply,
	AgentSettings,
	HeldInput,
	TurnEndReason,
} from "../src/agent";
import { Refused } from "../src/agent";

/**
 * What the stand-in program keeps: its conversations and the inputs each holds; in a file too, where it is given one,
 * so that it outlives the session's process as a program's own store does. Each change is read from the file and
 * written back whole, so that two processes of the program share it as one store.
 */
export class StandInStore {
	readonly conversations = new Map<string, HeldInput[]>();
	/** What each conversation keeps besides its inputs: its answers, when each input came, the inputs of a turn that runs. */
	readonly #told = new Map<string, Told>();
	/** Every input any start of the program took, in order. */
	readonly taken: AgentInput[] = [];
	readonly #file: string | undefined;

	constructor(file?: string) {
		this.#file = file;
		this.#read();
	}

	/** What the file holds now, in place of what this process read before. */
	#read(): void {
		const file = this.#file;
		if (!file || !fs.existsSync(file)) return;
		const saved: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		if (!isRecord(saved) || !isRecord(saved.conversations) || !Array.isArray(saved.taken)) return;
		this.conversations.clear();
		for (const [id, inputs] of Object.entries(saved.conversations)) {
			if (Array.isArray(inputs)) this.conversations.set(id, inputs.filter(isHeld));
		}
		this.#told.clear();
		if (isRecord(saved.told)) {
			for (const [id, told] of Object.entries(saved.told)) if (isTold(told)) this.#told.set(id, told);
		}
		this.taken.splice(
			0,
			this.taken.length,
			...saved.taken.filter(isHeld).map(input => ({ id: input.id ?? "", text: input.text })),
		);
	}

	/** The inputs `conversation` holds now. */
	held(conversation: string): HeldInput[] | undefined {
		this.#read();
		return this.conversations.get(conversation);
	}

	create(): string {
		this.#read();
		const id = `conversation-${this.conversations.size + 1}`;
		this.conversations.set(id, []);
		this.#save();
		return id;
	}

	/** Takes `input` into `conversation`, at once on disk: its turn runs until {@link ended}. */
	hold(conversation: string, input: AgentInput): void {
		this.#read();
		this.#keep(conversation, { id: input.id, text: input.text }, Date.now());
		this.taken.push(input);
		this.#save();
	}

	/** The turn that runs in `conversation` ended. */
	ended(conversation: string): void {
		this.#read();
		this.#toldOf(conversation).running = [];
		this.#save();
	}

	/**
	 * A turn in the program's own window, as a person types there: it runs until {@link answer}ed, or it is whole
	 * with `answer`. `at`: when it was typed.
	 */
	outside(conversation: string, text: string, answer?: string, at = Date.now()): void {
		this.#read();
		const index = this.#keep(conversation, { text }, at);
		if (answer !== undefined) this.#finish(conversation, index, answer);
		this.#save();
	}

	/**
	 * The turn that runs ends with `answer`: its words, or its steps in order, as the program keeps them; the one the
	 * session sent too, as a program goes on with a turn the session stopped hearing.
	 */
	answer(conversation: string, answer: string | readonly Step[]): void {
		this.#read();
		const last = this.#toldOf(conversation).running.at(-1);
		if (last === undefined) throw new Error(`No turn runs in ${conversation}`);
		this.#finish(conversation, last, answer);
		this.#save();
	}

	/** Its file cannot be read now: history and cursor throw. */
	unreadable = false;

	/** The record of the input at `index` of `conversation`. */
	entryAt(conversation: string, index: number): string | undefined {
		return this.#toldOf(conversation).turns[index];
	}

	/** Where the conversation stands: its last whole turn. */
	standsAt(conversation: string): string | undefined {
		const held = this.held(conversation) ?? [];
		const told = this.#toldOf(conversation);
		const whole = told.running.length > 0 ? Math.min(...told.running) : held.length;
		return whole > 0 ? told.turns[whole - 1] : undefined;
	}

	/** The user goes back in the program's own window to after its first `kept` inputs: the rest is gone. */
	rewind(conversation: string, kept: number): void {
		this.#read();
		this.conversations.get(conversation)?.splice(kept);
		const told = this.#toldOf(conversation);
		told.turns.splice(kept);
		told.running = told.running.filter(index => index < kept);
		this.#save();
	}

	/** The program's conversations as its history tells them, each input a turn of its own; ids where it keeps them. */
	source(keepsIds = true): Pick<SavedSource, "history" | "cursor"> {
		const store = this;
		return {
			async *history(conversation, _cwd, after) {
				if (store.unreadable) throw new Error("The stand-in's file cannot be read now");
				const held = store.held(conversation);
				if (!held) throw new Error(`The stand-in keeps no conversation ${conversation}`);
				const told = store.#toldOf(conversation);
				const from = after === undefined ? 0 : told.turns.indexOf(after) + 1;
				if (from === 0 && after !== undefined) throw new WentBack("The stand-in");
				for (const [index, input] of held.entries()) {
					if (index < from) continue;
					const at = told.times[index] ?? 0;
					const cursor = told.turns[index];
					yield { at, event: { type: "turn_start", turn: `held-${index}` } };
					yield {
						at,
						// As a program keeps it: its own record, and the id it was sent with only where the program keeps that.
						event: {
							type: "user_message",
							text: input.text,
							entry: told.turns[index],
							...(told.origins?.[index] !== undefined && { origin: told.origins[index] }),
							...(keepsIds && input.id !== undefined && { id: input.id }),
						},
					};
					const answer = told.answers[index];
					const steps = typeof answer === "string" ? [{ text: answer }] : (answer ?? []);
					for (const [place, step] of steps.entries()) {
						const when = at + 1 + place;
						if ("text" in step) {
							yield { at: when, event: { type: "text", delta: step.text } };
							continue;
						}
						yield { at: when, event: { type: "tool_start", call: step.call, tool: step.tool, args: {} } };
						yield { at: when, event: { type: "tool_end", call: step.call, output: step.output, isError: false } };
					}
					// A turn that runs is told as far as it went, and nothing after it.
					if (told.running.includes(index)) return;
					yield {
						at: at + 1 + steps.length,
						cursor,
						event: { type: "turn_end", turn: `held-${index}`, reason: "done" },
					};
				}
			},
			async cursor(conversation) {
				if (store.unreadable) throw new Error("The stand-in's file cannot be read now");
				return store.standsAt(conversation);
			},
		};
	}

	#keep(conversation: string, input: HeldInput, at: number): number {
		const held = this.conversations.get(conversation);
		if (!held) throw new Error(`No conversation ${conversation}`);
		held.push(input);
		const index = held.length - 1;
		const told = this.#toldOf(conversation);
		told.times[index] = at;
		told.turns[index] = crypto.randomUUID();
		told.running.push(index);
		return index;
	}

	#finish(conversation: string, index: number, answer: string | readonly Step[]): void {
		const told = this.#toldOf(conversation);
		told.answers[index] = answer;
		told.running = told.running.filter(running => running !== index);
	}

	#toldOf(conversation: string): Told {
		let told = this.#told.get(conversation);
		if (!told) {
			told = { answers: {}, times: {}, turns: [], running: [] };
			this.#told.set(conversation, told);
		}
		return told;
	}

	/** A new conversation holding what `conversation` holds. */
	/**
	 * A new conversation holding what `conversation` holds; `anew`: each record of the copy is a new one, naming the
	 * one it was copied from, as Claude Code copies.
	 */
	copy(conversation: string, anew = false): string {
		const held = this.held(conversation);
		if (!held) throw new Error(`No conversation ${conversation}`);
		const copy = this.create();
		this.conversations.set(copy, [...held]);
		const told = this.#toldOf(conversation);
		this.#told.set(copy, {
			answers: { ...told.answers },
			times: { ...told.times },
			turns: anew ? told.turns.map(() => crypto.randomUUID()) : [...told.turns],
			...(anew && { origins: [...told.turns] }),
			running: [...told.running],
		});
		this.#save();
		return copy;
	}

	#save(): void {
		if (!this.#file) return;
		const conversations = Object.fromEntries(this.conversations);
		const told = Object.fromEntries(this.#told);
		const taken = this.taken.map(({ id, text }) => ({ id, text }));
		fs.writeFileSync(this.#file, JSON.stringify({ conversations, told, taken }));
	}
}

/** A step of a turn as the stand-in program keeps it: words, or a call with its output. */
export type Step =
	| { readonly text: string }
	| { readonly call: string; readonly tool: string; readonly output: string };

interface Told {
	answers: Record<number, string | readonly Step[]>;
	times: Record<number, number>;
	/** Each turn's id: where the history stands once it ended. */
	turns: string[];
	/** In a copy made anew, the turn each was copied from. */
	origins?: string[];
	running: number[];
}

function isTold(value: unknown): value is Told {
	return (
		isRecord(value) &&
		isRecord(value.answers) &&
		isRecord(value.times) &&
		Array.isArray(value.turns) &&
		value.turns.every(turn => typeof turn === "string") &&
		Array.isArray(value.running) &&
		value.running.every(index => typeof index === "number")
	);
}

function isHeld(value: unknown): value is HeldInput & { id?: string } {
	return isRecord(value) && typeof value.text === "string" && (value.id === undefined || typeof value.id === "string");
}

/** What the program does with the next input it is sent, instead of taking it and telling so. */
export type Mishap =
	/** Takes it into its conversation and hangs, as a program does that is killed then. */
	| "hangs"
	/** Hangs before it takes it. */
	| "hangsBefore"
	/** Refuses it, and takes nothing. */
	| "refuses"
	/** Answers that it does not take it, in words, and takes nothing. */
	| "declines"
	/** Prepares it (a token to fetch) until it is stopped, then refuses it: nothing went to the program. */
	| "prepares";

export const MODELS: readonly AgentModel[] = [
	{ id: "fast", name: "Fast", efforts: ["low", "high"], defaultEffort: "low", images: true, isDefault: true },
	{ id: "deep", name: "Deep", efforts: ["medium", "xhigh"], defaultEffort: "medium", images: false, isDefault: false },
];

export interface StandInOptions {
	capabilities?: Partial<AgentCapabilities>;
	/** The program keeps no record of its inputs: `open` tells none. */
	tellsNoInputs?: boolean;
	/** The program keeps only the words of its inputs. */
	keepsNoIds?: boolean;
	/** Settles when `open` may answer: the program is slow to open its conversation. */
	opens?: Promise<void>;
	/** `open` refuses, with this reason: the program cannot go on with a conversation. */
	refusesOpen?: string;
	/** Hears of each input a mishap left hanging. */
	onHung?: (input: AgentInput) => void;
	/** Its copy of a conversation never ends, as one the process is stopped in. */
	forkHangs?: boolean;
	/** Its copy of a conversation names each record anew, as Claude Code's does. */
	copiesAnew?: boolean;
}

export class StandIn implements Agent {
	readonly kind = "stand-in";
	readonly name = "Stand-in";
	readonly capabilities: AgentCapabilities;
	readonly prompts: AgentInput[] = [];
	readonly steers: AgentInput[] = [];
	readonly answers: { request: string; reply: AgentReply }[] = [];
	readonly configured: AgentSettings[] = [];
	closed = false;
	conversation: string | undefined;
	#turn = 0;
	#running: string | undefined;
	readonly #store: StandInStore;
	readonly #onEvent: (event: AgentEvent) => void;
	readonly #options: StandInOptions;
	/** Calls that wait for the program, rejected when it ends. */
	readonly #waiting = new Set<(error: Error) => void>();
	readonly #answerWaiters = new Set<() => void>();
	/** The next prompt or steer takes its input and then ends before it tells so. */
	dropsNextTold = false;
	/** The next prompt ends the program before it takes its input. */
	diesBeforeTaking = false;
	/** What befalls the next inputs sent, in order. */
	readonly mishaps: Mishap[] = [];

	constructor(store: StandInStore, onEvent: (event: AgentEvent) => void, options: StandInOptions = {}) {
		this.#store = store;
		this.#onEvent = onEvent;
		this.#options = options;
		this.capabilities = {
			steer: true,
			resume: true,
			fork: false,
			rewind: false,
			images: true,
			models: true,
			efforts: true,
			movesAccounts: false,
			compact: false,
			plan: false,
			approvals: true,
			...options.capabilities,
		};
	}

	get running(): string | undefined {
		return this.#running;
	}

	emit(event: AgentEvent): void {
		this.#onEvent(event);
	}

	async open(conversation: string | undefined, settings: AgentSettings): Promise<AgentConversation> {
		await this.#options.opens;
		if (this.#options.refusesOpen !== undefined) throw new Error(this.#options.refusesOpen);
		const id = conversation !== undefined && this.#store.held(conversation) ? conversation : this.#store.create();
		this.conversation = id;
		const held = this.#store.held(id) ?? [];
		const inputs = this.#options.tellsNoInputs
			? undefined
			: held.map(input => (this.#options.keepsNoIds ? { text: input.text } : input));
		return { id, model: settings.model ?? "fast", effort: settings.effort ?? "low", inputs, inputsFrom: 0 };
	}

	prompt(input: AgentInput): Promise<void> {
		if (this.diesBeforeTaking) {
			this.diesBeforeTaking = false;
			return this.#die();
		}
		const mishap = this.#mishap(input);
		if (mishap) return mishap;
		this.prompts.push(input);
		this.#running = `turn-${++this.#turn}`;
		this.#onEvent({ type: "turn_start", turn: this.#running });
		return this.#take(input);
	}

	steer(input: AgentInput): Promise<boolean> {
		if (!this.#running) return Promise.resolve(false);
		const mishap = this.#mishap(input);
		if (mishap) return mishap.then(() => false);
		this.steers.push(input);
		return this.#take(input).then(() => true);
	}

	/** What befalls `input`, where a mishap is due; undefined when it goes as usual. */
	#mishap(input: AgentInput): Promise<never> | undefined {
		const mishap = this.mishaps.shift();
		if (mishap === undefined) return undefined;
		if (mishap === "refuses") return Promise.reject(new Error("The stand-in refuses this input"));
		if (mishap === "declines") return Promise.reject(new Refused("Free usage limit reached"));
		if (mishap === "prepares") {
			const { promise, reject } = Promise.withResolvers<never>();
			this.#preparing = () => reject(new Error("Stopped before it went to the stand-in"));
			this.hung.push(input);
			this.#options.onHung?.(input);
			return promise;
		}
		if (mishap === "hangs" && this.conversation !== undefined) this.#store.hold(this.conversation, input);
		this.hung.push(input);
		this.#options.onHung?.(input);
		return new Promise<never>(() => {});
	}

	/** Inputs a mishap left hanging. */
	readonly hung: AgentInput[] = [];
	/** Refuses the input being prepared, as a stop before it went does. */
	#preparing: (() => void) | undefined;

	/** Takes `input` into the conversation, and tells so unless it dies first. */
	#take(input: AgentInput): Promise<void> {
		const conversation = this.conversation;
		if (conversation === undefined) throw new Error("No conversation is open");
		// A command leaves nothing in the conversation; where the program keeps no ids, it counts its inputs instead.
		const isCommand = input.text.startsWith("/");
		if (!isCommand) this.#store.hold(conversation, input);
		if (this.dropsNextTold) {
			this.dropsNextTold = false;
			return this.#die();
		}
		const position = (this.#store.held(conversation)?.length ?? 0) - 1;
		const entry = isCommand ? undefined : this.#store.entryAt(conversation, position);
		this.#onEvent({
			type: "input",
			id: input.id,
			...(this.#options.keepsNoIds && !isCommand && { position }),
			...(entry !== undefined && { entry }),
		});
		return Promise.resolve();
	}

	/** The program ends: a call it had fails, and the session hears of it. */
	#die(): Promise<never> {
		const { promise, reject } = Promise.withResolvers<never>();
		this.#waiting.add(reject);
		queueMicrotask(() => this.exit());
		return promise;
	}

	exit(): void {
		this.closed = true;
		this.#running = undefined;
		for (const reject of this.#waiting) reject(new Error("The stand-in ended"));
		this.#waiting.clear();
		this.#onEvent({ type: "exit", error: "The stand-in ended" });
	}

	/** Ends the running turn. */
	end(reason: TurnEndReason = "done", error?: string): void {
		const turn = this.#running;
		if (!turn) throw new Error("No turn runs");
		this.#running = undefined;
		const conversation = this.conversation;
		if (conversation !== undefined) this.#store.ended(conversation);
		// Where its history stands now.
		const cursor = conversation === undefined ? undefined : this.#store.standsAt(conversation);
		this.#onEvent({ type: "turn_end", turn, reason, error, ...(cursor !== undefined && { cursor }) });
	}

	async stop(): Promise<void> {
		this.#preparing?.();
		this.#preparing = undefined;
		if (this.#running) this.end("stopped");
	}

	answer(request: string, reply: AgentReply): void {
		this.answers.push({ request, reply });
		for (const waiter of this.#answerWaiters) waiter();
	}

	/** Settles once `count` answers came. */
	async answered(count: number): Promise<void> {
		while (this.answers.length < count) {
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#answerWaiters.add(resolve);
			await promise;
			this.#answerWaiters.delete(resolve);
		}
	}

	async configure(settings: AgentSettings): Promise<void> {
		this.configured.push(settings);
	}

	async models(): Promise<readonly AgentModel[]> {
		return MODELS;
	}

	async commands(): Promise<readonly AgentCommand[]> {
		return [{ name: "review", description: "Review the changes" }];
	}

	/** How many times it was asked to compact. */
	compactions = 0;

	/** Begins to compact, where it can: its end is the test's to tell. */
	compact(): Promise<void> {
		if (!this.capabilities.compact) return Promise.reject(new Error("The stand-in does not compact"));
		this.compactions++;
		this.#onEvent({ type: "compaction", phase: "start" });
		return Promise.resolve();
	}

	/** A copy of the conversation, as its store keeps it; the stand-in that runs it is not asked. */
	async fork(conversation: string): Promise<string> {
		if (!this.capabilities.fork) throw new Error("The stand-in cannot copy a conversation");
		if (this.#options.forkHangs) return new Promise<never>(() => {});
		return this.#store.copy(conversation, this.#options.copiesAnew);
	}

	rewind(): Promise<void> {
		return Promise.reject(new Error("The stand-in does not rewind"));
	}

	async close(): Promise<void> {
		this.closed = true;
	}
}
