/**
 * An ACP agent as an agent of Omoi: agy, or any program that speaks ACP over stdio. One process runs the agent's
 * conversations. What differs between ACP agents (their command, their tools' names, steering, how they say a turn
 * failed) comes in an {@link AcpAgentSpec}; everything else is here once.
 */
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import {
	type AvailableCommand,
	type ContentBlock,
	type CreateElicitationRequest,
	type CreateElicitationResponse,
	type ElicitationContentValue,
	type ElicitationPropertySchema,
	type PromptResponse,
	RequestError,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionConfigOption,
	type SessionModeState,
	type SessionNotification,
	type SessionUpdate,
	type ToolCall,
	type ToolCallContent,
	type ToolCallUpdate,
	type ToolKind,
} from "@oh-my-pi/pi-utils/acp";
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
	AgentStart,
	AgentToolCall,
	FileChange,
	HeldInput,
	Question,
	TurnEndReason,
} from "../agent";
import { Refused } from "../agent";
import { diffTexts, sessionPath } from "../diff";
import { TurnLife } from "../turn";
import { AcpClient } from "../wire/acp/client";

/** How a turn ended, as the agent's own words told it where ACP has no field for it. */
export type AcpTurnNotice = { kind: "limit"; message: string; until?: number } | { kind: "failed"; message: string };

/** What sets one ACP agent apart from another. */
export interface AcpAgentSpec {
	readonly kind: string;
	readonly name: string;
	/** The program and its environment, for the account's home (`AgentStart.home`). */
	readonly command: readonly string[];
	readonly env: Record<string, string | undefined>;
	/** The omp tool a call stands for; `update` carries what the agent told of it so far. */
	tool(update: ToolCall): AgentToolCall;
	/** A prompt sent during a turn goes into that turn, which then answers for both (agy). */
	readonly steersByPrompt: boolean;
	/** The agent refused a steer because it waits for the user's answer: it goes again once answered. */
	isBusy(error: unknown): boolean;
	/** The error says the agent is signed out. */
	isSignedOut(error: unknown): boolean;
	/** What the user does when it is: one sentence. */
	readonly signIn: string;
	/** Reads the last line the agent wrote in a turn for how the turn ended. */
	turnNotice(lastLine: string): AcpTurnNotice | undefined;
	/** Every account's home sees the same conversations. */
	readonly movesAccounts: boolean;
	/** The keys of Omoi Agent's store it takes in place of its own sign-in; none where it takes none. */
	readonly keys?: AcpKeys;
}

/** How an agent that speaks ACP takes a key of Omoi Agent's store. */
export interface AcpKeys {
	/** The provider whose key runs the agent's model `model`, where it takes one of it. */
	provider(model: string): string | undefined;
	/** The environment the agent starts in to run on `key`. */
	env(key: string): Promise<Record<string, string>>;
}

interface Tracked {
	call: ToolCall;
	/** The output told so far. */
	output: string;
	/** The pictures it put out so far. */
	images: ImageContent[];
}

interface Ask {
	resolve(reply: AgentReply): void;
}

/** Updates only a turn tells: the first one says the agent took the prompt. Others tell the session's state. */
const TURN_UPDATES: Record<string, true> = {
	user_message_chunk: true,
	agent_message_chunk: true,
	agent_thought_chunk: true,
	tool_call: true,
	tool_call_update: true,
	plan: true,
};

/** The agent's answer to a prompt, an error, told before any of a turn. */
class Answered {
	constructor(readonly error: RequestError) {}
}

/**
 * The user's messages of a conversation an ACP agent tells again as it loads it, a chunk (a picture, words, a file)
 * after another, in the order they were said. The chunks of one message share its id where the agent tells one; then
 * each id is one message, whatever came between its chunks. Without ids nothing groups chunks surely: chunks side by
 * side are one message, or two where the agent ended a turn saying nothing; chunks with something of the agent
 * between are two messages, or one where the agent told something between them. So the messages are counted only
 * where every chunk names its own, or where there is at most one chunk.
 */
class Replay {
	readonly #inputs: HeldInput[] = [];
	readonly #byId = new Map<string, number>();
	#chunks = 0;
	#unnamed = false;

	take(update: SessionUpdate): void {
		if (update.sessionUpdate !== "user_message_chunk") return;
		this.#chunks++;
		const id = update.messageId ?? undefined;
		if (id === undefined) this.#unnamed = true;
		const at = id === undefined ? undefined : this.#byId.get(id);
		const held = at === undefined ? undefined : this.#inputs[at];
		const { content } = update;
		const next: HeldInput =
			content.type === "text"
				? { ...held, text: (held?.text ?? "") + content.text }
				: content.type === "image"
					? { ...held, text: held?.text ?? "", images: (held?.images ?? 0) + 1 }
					: { ...held, text: held?.text ?? "" };
		if (at !== undefined) {
			this.#inputs[at] = next;
			return;
		}
		if (id !== undefined) this.#byId.set(id, this.#inputs.length);
		this.#inputs.push(next);
	}

	/** The messages, oldest first; undefined where they cannot be counted surely. */
	inputs(): HeldInput[] | undefined {
		return this.#unnamed && this.#chunks > 1 ? undefined : this.#inputs;
	}
}

interface Turn {
	/**
	 * Begins once the agent took the first prompt: at the first update of the turn, a request of it, or the prompt's
	 * answer; ends once.
	 */
	life: TurnLife;
	/** The prompt whose answer ends the turn: the last one sent into it. */
	prompt: number;
	/** The last line of text the agent wrote. */
	line: string;
	reason?: TurnEndReason;
	error?: string;
}

function textOfContent(content: readonly ToolCallContent[] | null | undefined): string {
	return (content ?? [])
		.map(item => (item.type === "content" && item.content.type === "text" ? item.content.text : ""))
		.join("");
}

function imagesOfContent(content: readonly ToolCallContent[]): ImageContent[] {
	return content.flatMap(item =>
		item.type === "content" && item.content.type === "image"
			? [{ type: "image" as const, data: item.content.data, mimeType: item.content.mimeType }]
			: [],
	);
}

/**
 * The omp card a call of any ACP agent stands for, from what ACP says of every call: its kind, its title and the files
 * it touches. An agent's own names for its tools are its own; where its kind tells nothing, the card is its title's.
 */
export function acpTool(call: ToolCall): AgentToolCall {
	const file = call.locations?.[0]?.path;
	const raw = isRecord(call.rawInput) ? call.rawInput : {};
	switch (call.kind) {
		case "execute":
			return { tool: "bash", args: { command: typeof raw.command === "string" ? raw.command : call.title } };
		case "read":
			if (file) return { tool: "read", args: { path: file } };
			break;
		case "edit":
		case "delete":
		case "move":
			if (file) return { tool: "edit", args: { path: file } };
			break;
		case "search":
			return { tool: "grep", args: { pattern: call.title } };
		case "fetch":
			return { tool: "fetch", args: { url: typeof raw.url === "string" ? raw.url : call.title } };
	}
	return { tool: call.title, args: raw };
}

/** ACP's own word for a prompt the agent refused as it is not signed in: `auth_required`. */
const AUTH_REQUIRED = -32000;

/** The agent refused as it is not signed in, as ACP says it. */
export function acpSignedOut(error: unknown): boolean {
	return error instanceof RequestError && error.code === AUTH_REQUIRED;
}

const ACTIONS: Partial<Record<ToolKind, "command" | "edit" | "fetch" | "plan">> = {
	execute: "command",
	edit: "edit",
	delete: "edit",
	move: "edit",
	fetch: "fetch",
	switch_mode: "plan",
};

/** Starts the program and answers the agent once it took ACP's handshake. */
export async function startAcpAgent(spec: AcpAgentSpec, start: AgentStart): Promise<Agent> {
	const agent = new AcpAgent(spec, start);
	await agent.begin();
	return agent;
}

class AcpAgent implements Agent {
	readonly #spec: AcpAgentSpec;
	readonly #start: AgentStart;
	#client: AcpClient | undefined;
	#session: string | undefined;
	#settings: AgentSettings = { mode: { approval: "ask", plan: false } };
	#config: SessionConfigOption[] = [];
	#modes: SessionModeState | undefined;
	#turn: Turn | undefined;
	/** The inputs the conversation holds, as the agent counts them: the next one's position; undefined where its
	 * loading could not count them surely. */
	#held: number | undefined = 0;
	#prompts = 0;
	/** The user's messages of the conversation loading now, as the agent tells them again. */
	#replay: Replay | undefined;
	/** The key of Omoi Agent's store it runs on; none on its own sign-in. */
	#key: string | undefined;
	/** The conversation loads again only to count its inputs. */
	#recounting = false;
	readonly #calls = new Map<string, Tracked>();
	readonly #asks = new Map<string, Ask>();
	/** Resolves when no question or permission waits for the user. */
	#answered = Promise.withResolvers<void>();
	/** The agent's cost so far, in US dollars, as its usage updates tell it. */
	#cost: number | undefined;
	/** Updates and prompt answers, handled one after the other in the order they came. */
	#work: Promise<void> = Promise.resolve();
	/** Prompts a steer replaced: the agent took the steer when the replaced one answers. */
	readonly #replacements = new Map<number, { taken(): void; failed(): void }>();
	#capabilities: AgentCapabilities | undefined;
	#commands: AvailableCommand[] = [];

	constructor(spec: AcpAgentSpec, start: AgentStart) {
		this.#spec = spec;
		this.#start = start;
		this.#answered.resolve();
	}

	get kind(): string {
		return this.#spec.kind;
	}

	get name(): string {
		return this.#spec.name;
	}

	get capabilities(): AgentCapabilities {
		if (!this.#capabilities) throw new Error(`${this.#spec.name} has not started`);
		// Its modes, models and efforts come with a conversation, where it offers them.
		return {
			...this.#capabilities,
			plan: this.#modes?.availableModes.some(mode => mode.id === "plan") ?? false,
			models: this.#option("model")?.type === "select",
			efforts: this.#option("thought_level")?.type === "select",
		};
	}

	async begin(): Promise<void> {
		await this.#spawn(undefined);
	}

	/** Starts the program, on `key` where one is given, else on its own sign-in. */
	async #spawn(key: string | undefined): Promise<void> {
		const keys = this.#spec.keys;
		this.#client = await AcpClient.start({
			command: this.#spec.command,
			cwd: this.#start.cwd,
			env: { ...this.#spec.env, ...(keys && key !== undefined && (await keys.env(key))) },
			onUpdate: notification => this.#queue(() => this.#update(notification)),
			onPermission: (request, signal) => this.#permission(request, signal),
			onElicitation: (request, signal) => this.#elicitation(request, signal),
			onExit: code =>
				this.#queue(async () => {
					const error = code === 0 ? undefined : `${this.#spec.name} exited with code ${code}`;
					if (this.#turn) this.#endTurn("failed", error ?? `${this.#spec.name} ended during the turn`);
					this.#client = undefined;
					this.#emit({ type: "exit", ...(error && { error }) });
				}),
		});
		this.#key = key;
		const info = this.#client.info.agentCapabilities ?? {};
		const sessions = isRecord(info.sessionCapabilities) ? info.sessionCapabilities : {};
		const prompts = isRecord(info.promptCapabilities) ? info.promptCapabilities : {};
		this.#capabilities = {
			steer: this.#spec.steersByPrompt,
			resume: info.loadSession === true,
			fork: isRecord(sessions.fork),
			rewind: false,
			images: prompts.image === true,
			models: false,
			efforts: false,
			movesAccounts: this.#spec.movesAccounts,
			compact: false,
			plan: false,
			approvals: true,
		};
	}

	async open(conversation: string | undefined, settings: AgentSettings): Promise<AgentConversation> {
		// On the key of the session's model, where it takes one; of its own model, once it tells it, where none is set.
		await this.#onKey(settings.model);
		const { connection } = this.#open();
		this.#settings = settings;
		const setup = { cwd: this.#start.cwd, mcpServers: [] };
		if (conversation && !this.capabilities.resume) {
			throw new Error(`${this.#spec.name} cannot go on with a conversation it had before: it loads none again.`);
		}
		if (conversation) {
			this.#replay = new Replay();
			const loaded = await this.#call(() => connection.loadSession({ ...setup, sessionId: conversation }));
			// Updates told while loading are queued before the answer.
			await this.#work;
			this.#session = conversation;
			this.#config = loaded.configOptions ?? [];
			this.#modes = loaded.modes ?? undefined;
		} else {
			const created = await this.#call(() => connection.newSession(setup));
			this.#session = created.sessionId;
			this.#config = created.configOptions ?? [];
			this.#modes = created.modes ?? undefined;
		}
		// A conversation whose inputs cannot be counted surely has none known: a message in doubt is the user's to tell.
		const inputs = this.#replay?.inputs();
		this.#replay = undefined;
		this.#held = conversation ? inputs?.length : 0;
		await this.#configure(settings);
		const model = this.#option("model");
		if (settings.model === undefined && model?.type === "select" && (await this.#onKey(model.currentValue))) {
			return this.open(this.#session, settings);
		}
		const effort = this.#option("thought_level");
		return {
			id: this.#session,
			...(model?.type === "select" && { model: model.currentValue }),
			...(effort?.type === "select" && { effort: effort.currentValue }),
			// An ACP agent tells the whole conversation again as it loads it.
			...(inputs && { inputs, inputsFrom: 0 }),
		};
	}

	async prompt(input: AgentInput): Promise<void> {
		if (this.#turn) throw new Error(`${this.#spec.name} is in a turn; steer it or wait for its end`);
		const turn: Turn = {
			life: new TurnLife(crypto.randomUUID(), input.id, event => this.#emit(event)),
			prompt: 0,
			line: "",
		};
		this.#turn = turn;
		const held = this.#held;
		const outcome = await this.#send(turn, input);
		if (outcome === "taken") return;
		if (outcome === "refused") throw new Error(`${this.#spec.name} did not take the prompt now`);
		if (!(outcome instanceof Answered)) throw outcome;
		// It answered the prompt with an error, before any of a turn: the conversation holds the prompt or not.
		const signedOut = this.#spec.isSignedOut(outcome.error);
		if (signedOut) this.#emit({ type: "signed_out", message: this.#spec.signIn });
		const words = signedOut ? this.#spec.signIn : outcome.error.message;
		if ((await this.#kept(held)) && this.#turn === turn) {
			// It holds it: the turn it began failed, in the agent's words.
			turn.life.begin(held);
			this.#endTurn(signedOut ? "signed_out" : "failed", words);
			return;
		}
		this.#endTurn(signedOut ? "signed_out" : "failed", words);
		// Signed out, the prompt waits for the sign-in; anything else is the agent's answer to it.
		if (signedOut) throw new Error(words);
		throw new Refused(words);
	}

	async steer(input: AgentInput): Promise<boolean> {
		if (!this.#spec.steersByPrompt) throw new Error(`${this.#spec.name} takes no input during a turn`);
		for (;;) {
			const turn = this.#turn;
			if (!turn) return false;
			// The agent refuses a prompt while it waits for the user's answer.
			await this.#answered.promise;
			if (this.#turn !== turn) return false;
			const held = this.#held;
			const outcome = await this.#send(turn, input);
			if (outcome instanceof Answered) {
				// Its answer to the steer, an error: the turn goes on, holding it or not.
				if (!(await this.#kept(held))) throw new Refused(outcome.error.message);
				this.#emit({ type: "input", id: input.id, ...(held !== undefined && { position: held }) });
				return true;
			}
			if (outcome !== "refused") return outcome === "taken";
			// It asks for the prompt again once the answer it waited on reached it.
			await Bun.sleep(STEER_AGAIN_MS);
		}
	}

	async stop(): Promise<void> {
		if (!this.#turn || !this.#session) return;
		await this.#open().connection.cancel({ sessionId: this.#session });
	}

	answer(request: string, reply: AgentReply): void {
		const ask = this.#asks.get(request);
		if (!ask) return;
		this.#asks.delete(request);
		if (this.#asks.size === 0) this.#answered.resolve();
		ask.resolve(reply);
	}

	async configure(settings: AgentSettings): Promise<void> {
		this.#settings = settings;
		const conversation = this.#session;
		if (conversation !== undefined && (await this.#onKey(settings.model))) {
			// Started again on the key of the model's provider: the conversation is opened again in it.
			await this.open(conversation, settings);
			return;
		}
		await this.#configure(settings);
	}

	/**
	 * Runs the program on the key of `model`'s provider, where it takes one and Omoi Agent's store keeps one, else on
	 * its own sign-in: started again when that is another than it runs on. True when it started again. The store's
	 * picking holds (its holds of the model's family too); where it keeps keys of the provider and serves none, this
	 * throws.
	 */
	async #onKey(model: string | undefined): Promise<boolean> {
		const provider = model === undefined ? undefined : this.#spec.keys?.provider(model);
		const credentials = this.#start.credentials;
		const key = provider === undefined || !credentials ? undefined : await credentials.apiKey(provider);
		if (key === this.#key) return false;
		if (this.#session !== undefined && !this.capabilities.resume) {
			throw new Error(
				`${this.#spec.name} cannot go on with its conversation on another account: it loads none again.`,
			);
		}
		const client = this.#client;
		this.#client = undefined;
		await client?.close();
		await this.#spawn(key);
		return true;
	}

	async models(): Promise<readonly AgentModel[]> {
		const model = this.#option("model");
		if (model?.type !== "select") return [];
		const effort = this.#option("thought_level");
		const efforts = effort?.type === "select" ? effort.options.map(option => option.value) : [];
		return model.options.map(option => ({
			id: option.value,
			name: option.name,
			efforts,
			...(effort?.type === "select" && { defaultEffort: effort.currentValue }),
			images: this.capabilities.images,
			isDefault: option.value === model.currentValue,
		}));
	}

	async commands(): Promise<readonly AgentCommand[]> {
		return this.#commands.map(command => ({ name: command.name, description: command.description }));
	}

	async compact(): Promise<void> {
		throw new Error(`${this.#spec.name} compacts its conversation by itself`);
	}

	async fork(conversation: string, turn?: string): Promise<string> {
		if (turn !== undefined) throw new Error(`${this.#spec.name} copies a conversation only whole`);
		const { connection } = this.#open();
		const forked = await this.#call(() =>
			connection.unstable_forkSession({ sessionId: conversation, cwd: this.#start.cwd, mcpServers: [] }),
		);
		return forked.sessionId;
	}

	async rewind(): Promise<void> {
		throw new Error(`${this.#spec.name} cannot go back to a turn`);
	}

	async close(): Promise<void> {
		for (const request of this.#asks.keys()) this.answer(request, { type: "cancel" });
		const client = this.#client;
		this.#client = undefined;
		await client?.close();
	}

	#open(): AcpClient {
		if (!this.#client) throw new Error(`${this.#spec.name} is not running`);
		return this.#client;
	}

	#conversation(): string {
		if (!this.#session) throw new Error("No conversation is open");
		return this.#session;
	}

	#emit(event: AgentEvent): void {
		this.#start.onEvent(event);
	}

	#queue(work: () => Promise<void> | void): void {
		this.#work = this.#work.then(work).catch(error => {
			this.#emit({ type: "notice", level: "error", message: `${this.#spec.name}: ${String(error)}` });
		});
	}

	/** Runs a request; a signed-out agent says so. */
	async #call<T>(request: () => Promise<T>): Promise<T> {
		try {
			return await request();
		} catch (error) {
			if (this.#spec.isSignedOut(error)) this.#emit({ type: "signed_out", message: this.#spec.signIn });
			throw error;
		}
	}

	#option(category: "model" | "thought_level"): SessionConfigOption | undefined {
		return this.#config.find(option => (option.category ?? option.id) === category);
	}

	async #configure(settings: AgentSettings): Promise<void> {
		const { connection } = this.#open();
		const sessionId = this.#conversation();
		for (const [category, value] of [
			["model", settings.model],
			["thought_level", settings.effort],
		] as const) {
			const option = this.#option(category);
			if (value === undefined || option?.type !== "select" || option.currentValue === value) continue;
			const response = await connection.setSessionConfigOption({ sessionId, configId: option.id, value });
			this.#config = response.configOptions;
		}
		const plan = this.#modes?.availableModes.find(mode => mode.id === "plan");
		const wanted = settings.mode.plan ? plan?.id : this.#modes?.availableModes.find(mode => mode.id !== "plan")?.id;
		if (this.#modes && wanted && this.#modes.currentModeId !== wanted) {
			await connection.setSessionMode({ sessionId, modeId: wanted });
			this.#modes = { ...this.#modes, currentModeId: wanted };
		}
	}

	/**
	 * Sends `input` as the turn's prompt. Resolves `taken` once the agent took it (`input` told): for the turn's first
	 * prompt when the turn begins ({@link Turn.life}), for a steer when the prompt it replaced answers. `refused` when
	 * the agent would not take it now; {@link Answered} when it answered it with an error before any of a turn, which
	 * leaves the turn to the caller; the error when the prompt went nowhere.
	 */
	#send(turn: Turn, input: AgentInput): Promise<"taken" | "refused" | Answered | Error> {
		const { connection } = this.#open();
		const prompt = ++this.#prompts;
		const replaced = turn.prompt;
		turn.prompt = prompt;
		const blocks: ContentBlock[] = [
			...(input.images ?? []).map(image => ({ type: "image" as const, data: image.data, mimeType: image.mimeType })),
			{ type: "text", text: input.text },
		];
		const outcome = Promise.withResolvers<"taken" | "refused" | Answered | Error>();
		if (replaced === 0) {
			turn.life.taken.then(
				() => outcome.resolve("taken"),
				(error: unknown) => outcome.resolve(error instanceof Error ? error : new Error(String(error))),
			);
		} else {
			this.#replacements.set(replaced, {
				taken: () => {
					this.#emit({ type: "input", id: input.id, ...this.#place() });
					outcome.resolve("taken");
				},
				failed: () => outcome.resolve(new Error(`The turn ended before ${this.#spec.name} took it`)),
			});
		}
		connection.prompt({ sessionId: this.#conversation(), prompt: blocks }).then(
			response => this.#queue(() => this.#answeredPrompt(turn, prompt, response)),
			error =>
				this.#queue(() => {
					const said = error instanceof Error ? error : new Error(`${this.#spec.name} refused the prompt`);
					const answered = error instanceof RequestError && !this.#spec.isBusy(error);
					if (replaced !== 0 && this.#replacements.delete(replaced)) {
						turn.prompt = replaced;
						outcome.resolve(this.#spec.isBusy(error) ? "refused" : answered ? new Answered(error) : said);
						return;
					}
					if (this.#turn !== turn || turn.prompt !== prompt) return;
					// Its answer, before any of a turn: the prompt's caller tells what it was.
					if (answered && !turn.life.running) {
						outcome.resolve(new Answered(error));
						return;
					}
					// The prompt went nowhere (the agent ended), or the turn it began failed so.
					const signedOut = this.#spec.isSignedOut(error);
					if (signedOut) this.#emit({ type: "signed_out", message: this.#spec.signIn });
					this.#endTurn(signedOut ? "signed_out" : "failed", signedOut ? this.#spec.signIn : said.message);
				}),
		);
		return outcome.promise;
	}

	async #answeredPrompt(turn: Turn, prompt: number, response: PromptResponse): Promise<void> {
		const replacement = this.#replacements.get(prompt);
		if (replacement) {
			this.#replacements.delete(prompt);
			replacement.taken();
			return;
		}
		if (this.#turn !== turn || turn.prompt !== prompt) return;
		this.#begin();
		const usage = response.usage;
		if (usage) {
			this.#emit({
				type: "usage",
				spent: {
					input: usage.inputTokens,
					output: usage.outputTokens,
					cacheRead: usage.cachedReadTokens ?? 0,
					cacheWrite: usage.cachedWriteTokens ?? 0,
					...(usage.thoughtTokens != null && { reasoning: usage.thoughtTokens }),
				},
			});
		}
		const notice = this.#spec.turnNotice(turn.line);
		if (notice?.kind === "limit") {
			this.#emit({ type: "rate_limited", message: notice.message, ...(notice.until && { until: notice.until }) });
			this.#endTurn("limit", notice.message);
			return;
		}
		if (notice) {
			this.#endTurn("failed", notice.message);
			return;
		}
		const reason: TurnEndReason =
			response.stopReason === "cancelled"
				? "stopped"
				: response.stopReason === "max_tokens"
					? "length"
					: response.stopReason === "end_turn"
						? "done"
						: "failed";
		this.#endTurn(reason, reason === "failed" ? `${this.#spec.name} stopped: ${response.stopReason}` : undefined);
	}

	/** The agent took the turn's first prompt: it begins, the prompt the next input the conversation holds. */
	#begin(): void {
		const held = this.#held;
		if (this.#turn?.life.begin(held) && held !== undefined) this.#held = held + 1;
	}

	#endTurn(reason: TurnEndReason, error: string | undefined): void {
		const turn = this.#turn;
		if (!turn) return;
		this.#turn = undefined;
		for (const request of this.#asks.keys()) {
			this.#emit({ type: "request_closed", request });
			this.answer(request, { type: "cancel" });
		}
		for (const replacement of this.#replacements.values()) replacement.failed();
		this.#replacements.clear();
		this.#calls.clear();
		turn.life.end(reason, error);
	}

	async #update({ update }: SessionNotification): Promise<void> {
		// A conversation loading replays its turns; what it tells of the session itself (its commands, settings, title)
		// stands as told, but where it is loaded again only to be counted: that is known already.
		const turns = Object.hasOwn(TURN_UPDATES, update.sessionUpdate);
		if (this.#replay && (turns || this.#recounting)) {
			this.#replay.take(update);
			return;
		}
		if (turns) this.#begin();
		switch (update.sessionUpdate) {
			case "agent_message_chunk":
				if (update.content.type === "text" && update.content.text) {
					if (this.#turn) this.#turn.line = lastLine(this.#turn.line + update.content.text);
					this.#emit({ type: "text", delta: update.content.text });
				} else if (update.content.type === "image") {
					// Our messages hold no pictures: one the agent says is a step of its own that put it out.
					const call = `image-${crypto.randomUUID()}`;
					const { data, mimeType } = update.content;
					this.#emit({ type: "tool_start", call, tool: "image", args: {} });
					this.#emit({
						type: "tool_end",
						call,
						output: "",
						isError: false,
						images: [{ type: "image", data, mimeType }],
					});
				}
				return;
			case "agent_thought_chunk":
				if (update.content.type === "text" && update.content.text) {
					this.#emit({ type: "thinking", delta: update.content.text });
				}
				return;
			case "tool_call":
				this.#calls.set(update.toolCallId, { call: update, output: "", images: [] });
				this.#emit({ type: "tool_start", call: update.toolCallId, ...this.#spec.tool(update) });
				await this.#progress(update.toolCallId, update);
				return;
			case "tool_call_update":
				await this.#progress(update.toolCallId, update);
				return;
			case "plan":
				this.#emit({
					type: "plan",
					todos: update.entries.map(entry => ({ text: entry.content, status: entry.status })),
				});
				return;
			case "usage_update": {
				const cost = update.cost?.currency === "USD" ? update.cost.amount : undefined;
				const spent = cost !== undefined && this.#cost !== undefined ? Math.max(0, cost - this.#cost) : undefined;
				if (cost !== undefined) this.#cost = cost;
				this.#emit({
					type: "usage",
					contextTokens: update.used,
					contextWindow: update.size,
					...(spent !== undefined && { cost: spent }),
				});
				return;
			}
			case "config_option_update":
				this.#config = update.configOptions;
				return;
			case "available_commands_update":
				this.#commands = update.availableCommands;
				this.#emit({ type: "commands" });
				return;
			case "session_info_update":
				if (update.title) this.#emit({ type: "title", title: update.title });
				return;
			case "current_mode_update":
				if (this.#modes) this.#modes = { ...this.#modes, currentModeId: update.currentModeId };
				return;
			default:
				return;
		}
	}

	/**
	 * Whether the conversation holds a prompt the agent answered with an error, `held` its inputs before it: counted
	 * again by loading the conversation anew, which tells its inputs again. False too where that cannot be counted (the
	 * agent loads no conversation, or tells it without naming its messages): then what it holds is not known after it.
	 */
	async #kept(held: number | undefined): Promise<boolean> {
		const count = await this.#recount();
		this.#held = count;
		return count !== undefined && held !== undefined && count > held;
	}

	/** How many inputs the conversation holds now, as the agent tells it again; undefined where it cannot tell. */
	async #recount(): Promise<number | undefined> {
		if (!this.capabilities.resume) return undefined;
		const { connection } = this.#open();
		const replay = new Replay();
		this.#replay = replay;
		this.#recounting = true;
		try {
			await this.#call(() =>
				connection.loadSession({ cwd: this.#start.cwd, mcpServers: [], sessionId: this.#conversation() }),
			);
			// Updates told while loading are queued before the answer.
			await this.#work;
			return replay.inputs()?.length;
		} catch (error) {
			logger.warn("An ACP agent's conversation could not be counted again", {
				agent: this.#spec.name,
				error: String(error),
			});
			return undefined;
		} finally {
			this.#replay = undefined;
			this.#recounting = false;
		}
	}

	/** The next input's position, where the conversation's inputs are counted: it is taken. */
	#place(): { position?: number } {
		const held = this.#held;
		if (held === undefined) return {};
		this.#held = held + 1;
		return { position: held };
	}

	async #progress(id: string, update: ToolCallUpdate): Promise<void> {
		const tracked = this.#calls.get(id);
		if (!tracked) return;
		const output = textOfContent(update.content);
		if (output.startsWith(tracked.output) && output.length > tracked.output.length) {
			this.#emit({ type: "tool_output", call: id, delta: output.slice(tracked.output.length) });
		}
		if (update.content) {
			tracked.output = output;
			tracked.images = imagesOfContent(update.content);
		}
		if (update.status !== "completed" && update.status !== "failed") return;
		this.#calls.delete(id);
		const changes: FileChange[] = [];
		for (const item of update.content ?? []) {
			if (item.type !== "diff") continue;
			const file = sessionPath(this.#start.cwd, item.path);
			changes.push({
				path: file,
				kind: item.oldText == null ? "add" : "update",
				diff: await diffTexts(file, item.oldText ?? "", item.newText),
			});
		}
		const raw = update.rawOutput;
		this.#emit({
			type: "tool_end",
			call: id,
			output: tracked.output || (typeof raw === "string" ? raw : raw == null ? "" : JSON.stringify(raw)),
			isError: update.status === "failed",
			...(changes.length > 0 && { changes }),
			...(tracked.images.length > 0 && { images: tracked.images }),
		});
	}

	async #permission(
		request: RequestPermissionRequest,
		signal: AbortSignal | undefined,
	): Promise<RequestPermissionResponse> {
		// The updates told before the request come first: the call it is for among them.
		await this.#work;
		// A request of the turn says the agent took its prompt.
		this.#begin();
		const pick = (kinds: readonly string[]): RequestPermissionResponse => {
			for (const kind of kinds) {
				const option = request.options.find(candidate => candidate.kind === kind);
				if (option) return { outcome: { outcome: "selected", optionId: option.optionId } };
			}
			return { outcome: { outcome: "cancelled" } };
		};
		const kind = request.toolCall.kind ?? "other";
		const action = ACTIONS[kind] ?? "other";
		if (this.#settings.mode.approval === "yolo" && action !== "plan") return pick(["allow_once", "allow_always"]);
		const id = crypto.randomUUID();
		const known = this.#calls.get(request.toolCall.toolCallId);
		this.#emit({
			type: "permission",
			request: id,
			...(known && { call: request.toolCall.toolCallId }),
			action,
			title: request.toolCall.title ?? known?.call.title ?? this.#spec.name,
		});
		const reply = await this.#ask(id, signal);
		if (reply.type === "allow")
			return pick(reply.always ? ["allow_always", "allow_once"] : ["allow_once", "allow_always"]);
		if (reply.type === "deny") return pick(["reject_once", "reject_always"]);
		return { outcome: { outcome: "cancelled" } };
	}

	async #elicitation(
		request: CreateElicitationRequest,
		signal: AbortSignal | undefined,
	): Promise<CreateElicitationResponse> {
		await this.#work;
		this.#begin();
		const properties = "requestedSchema" in request ? request.requestedSchema?.properties : undefined;
		if (request.mode !== "form" || !properties) {
			const url = "url" in request ? request.url : undefined;
			this.#emit({ type: "notice", level: "info", message: url ? `${request.message} ${url}` : request.message });
			return { action: "decline" };
		}
		const questions = Object.entries(properties).map(([key, schema]) => question(key, schema, request.message));
		const id = crypto.randomUUID();
		this.#emit({ type: "question", request: id, questions });
		const reply = await this.#ask(id, signal);
		if (reply.type !== "answers") return { action: reply.type === "deny" ? "decline" : "cancel" };
		const content: Record<string, ElicitationContentValue> = {};
		for (const [key, schema] of Object.entries(properties)) {
			const answer = reply.answers[key];
			if (!answer?.length) continue;
			content[key] =
				schema.type === "array"
					? [...answer]
					: schema.type === "boolean"
						? answer[0] === "Yes"
						: schema.type === "number" || schema.type === "integer"
							? Number(answer[0])
							: (answer[0] ?? "");
		}
		return { action: "accept", content };
	}

	#ask(id: string, signal: AbortSignal | undefined): Promise<AgentReply> {
		const { promise, resolve } = Promise.withResolvers<AgentReply>();
		if (this.#asks.size === 0) this.#answered = Promise.withResolvers<void>();
		this.#asks.set(id, { resolve });
		signal?.addEventListener(
			"abort",
			() => {
				if (!this.#asks.has(id)) return;
				this.#emit({ type: "request_closed", request: id });
				this.answer(id, { type: "cancel" });
			},
			{ once: true },
		);
		return promise;
	}
}

/** After the agent refused a steer because it waited on an answer, time for that answer to reach it. */
const STEER_AGAIN_MS = 50;

function lastLine(text: string): string {
	const trimmed = text.trimEnd();
	return trimmed.slice(trimmed.lastIndexOf("\n") + 1);
}

/** One field of an agent's form as a question: its choices, a yes or no, or the user's own words. */
function question(key: string, schema: ElicitationPropertySchema, message: string): Question {
	const items = isRecord(schema.items) ? schema.items : undefined;
	const choices = Array.isArray(schema.enum) ? schema.enum : Array.isArray(items?.enum) ? items.enum : undefined;
	const options =
		schema.type === "boolean"
			? [{ label: "Yes" }, { label: "No" }]
			: (choices ?? []).flatMap(choice => (typeof choice === "string" ? [{ label: choice }] : []));
	return {
		id: key,
		...(schema.title && { header: schema.title }),
		question: schema.description ?? schema.title ?? message,
		options,
		multiple: schema.type === "array",
		other: options.length === 0,
		secret: schema.format === "password",
	};
}
