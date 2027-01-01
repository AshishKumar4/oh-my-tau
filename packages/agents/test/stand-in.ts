/**
 * A stand-in agent for the session's tests: it does what a test tells it, reports what it was asked, and keeps its
 * conversation as a program would across starts.
 */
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
} from "../src/agent";

/** What the stand-in program keeps on disk: its conversations and the inputs each holds. */
export class StandInStore {
	readonly conversations = new Map<string, HeldInput[]>();
	/** Every input any start of the program took, in order. */
	readonly taken: AgentInput[] = [];
	#next = 0;

	create(): string {
		const id = `conversation-${++this.#next}`;
		this.conversations.set(id, []);
		return id;
	}
}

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
		const id =
			conversation !== undefined && this.#store.conversations.has(conversation) ? conversation : this.#store.create();
		this.conversation = id;
		const held = this.#store.conversations.get(id) ?? [];
		const inputs = this.#options.tellsNoInputs
			? undefined
			: held.map(input => (this.#options.keepsNoIds ? { text: input.text } : input));
		return { id, model: settings.model ?? "fast", effort: settings.effort ?? "low", inputs };
	}

	prompt(input: AgentInput): Promise<void> {
		if (this.diesBeforeTaking) {
			this.diesBeforeTaking = false;
			return this.#die();
		}
		this.prompts.push(input);
		this.#running = `turn-${++this.#turn}`;
		this.#onEvent({ type: "turn_start", turn: this.#running });
		return this.#take(input);
	}

	steer(input: AgentInput): Promise<boolean> {
		if (!this.#running) return Promise.resolve(false);
		this.steers.push(input);
		return this.#take(input).then(() => true);
	}

	/** Takes `input` into the conversation, and tells so unless it dies first. */
	#take(input: AgentInput): Promise<void> {
		const conversation = this.conversation;
		if (conversation === undefined) throw new Error("No conversation is open");
		this.#store.conversations.get(conversation)?.push({ id: input.id, text: input.text });
		this.#store.taken.push(input);
		if (this.dropsNextTold) {
			this.dropsNextTold = false;
			return this.#die();
		}
		this.#onEvent({ type: "input", id: input.id });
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
	end(reason: "done" | "stopped" | "failed" = "done", error?: string): void {
		const turn = this.#running;
		if (!turn) throw new Error("No turn runs");
		this.#running = undefined;
		this.#onEvent({ type: "turn_end", turn, reason, error });
	}

	async stop(): Promise<void> {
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

	fork(): Promise<string> {
		return Promise.reject(new Error("The stand-in does not fork"));
	}

	rewind(): Promise<void> {
		return Promise.reject(new Error("The stand-in does not rewind"));
	}

	async close(): Promise<void> {
		this.closed = true;
	}
}
