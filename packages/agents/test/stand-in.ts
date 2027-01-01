/**
 * A stand-in agent for the session's tests: it does what a test tells it, reports what it was asked, and keeps its
 * conversation as a program would across starts.
 */
import * as fs from "node:fs";
import { isRecord } from "@oh-my-pi/pi-utils";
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

/**
 * What the stand-in program keeps: its conversations and the inputs each holds; in a file too, where it is given one,
 * so that it outlives the session's process as a program's own store does. Each change is read from the file and
 * written back whole, so that two processes of the program share it as one store.
 */
export class StandInStore {
	readonly conversations = new Map<string, HeldInput[]>();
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

	/** Takes `input` into `conversation`, at once on disk. */
	hold(conversation: string, input: AgentInput): void {
		this.#read();
		this.conversations.get(conversation)?.push({ id: input.id, text: input.text });
		this.taken.push(input);
		this.#save();
	}

	/** A new conversation holding what `conversation` holds. */
	copy(conversation: string): string {
		const held = this.held(conversation);
		if (!held) throw new Error(`No conversation ${conversation}`);
		const copy = this.create();
		this.conversations.set(copy, [...held]);
		this.#save();
		return copy;
	}

	#save(): void {
		if (!this.#file) return;
		const conversations = Object.fromEntries(this.conversations);
		const taken = this.taken.map(({ id, text }) => ({ id, text }));
		fs.writeFileSync(this.#file, JSON.stringify({ conversations, taken }));
	}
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
	/** Hears of each input a mishap left hanging. */
	onHung?: (input: AgentInput) => void;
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
		this.#onEvent({ type: "input", id: input.id, ...(this.#options.keepsNoIds && !isCommand && { position }) });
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
		this.#onEvent({ type: "turn_end", turn, reason, error });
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

	compact(): Promise<void> {
		return Promise.reject(new Error("The stand-in does not compact"));
	}

	/** A copy of the conversation, as its store keeps it; the stand-in that runs it is not asked. */
	async fork(conversation: string): Promise<string> {
		return this.#store.copy(conversation);
	}

	rewind(): Promise<void> {
		return Promise.reject(new Error("The stand-in does not rewind"));
	}

	async close(): Promise<void> {
		this.closed = true;
	}
}
