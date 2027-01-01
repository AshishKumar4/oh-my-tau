/**
 * Claude Code as an agent: the unmodified `claude` program on the user's own sign-in, or on an account's
 * `CLAUDE_CONFIG_DIR`, spoken to over its wire. One process runs one conversation; a new conversation, a rewind or a
 * fork starts another.
 */
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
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
	AgentStart,
	Question,
	StartAgent,
	TurnEndReason,
} from "../agent";
import { type ClaudeEvent, ClaudeClient, type ClaudeStartOptions } from "../wire/claude/client";
import { findClaude } from "../wire/claude/program";
import {
	type ClaudeEffort,
	type ClaudeMessage,
	type ClaudeModelInfo,
	type ClaudePermissionMode,
	type ClaudePermissionRequest,
	type ClaudePermissionResult,
	type ClaudeStreamMessage,
	type ClaudeUsage,
} from "../wire/claude/protocol";
import { endOfTurn, readConversation, readTitle, typedInputs } from "./claude-transcript";
import { ClaudeTranslator, ompTool, textOf } from "./claude-translate";

const CAPABILITIES: AgentCapabilities = {
	steer: true,
	resume: true,
	fork: true,
	rewind: true,
	images: true,
	models: true,
	efforts: true,
	// Each account's config folder links the user's conversations (see the Claude homes).
	movesAccounts: true,
	compact: true,
	plan: true,
	approvals: true,
};

/** The provider of Omoi Agent whose accounts Claude Code runs on. */
const ANTHROPIC = "anthropic";

const CLAUDE_EFFORTS: Record<string, ClaudeEffort> = {
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};

export const startClaude: StartAgent = async start => {
	const found = await findClaude();
	if (!found.found) throw new Error(found.message);
	return claudeAgent(start, found.path);
};

/** Claude Code at `program`, found beforehand. */
export function claudeAgent(start: AgentStart, program: string): Agent {
	return new ClaudeAgent(start, program);
}

const planInput = type({ plan: "string" });
const questionInput = type({
	questions: type({
		question: "string",
		"header?": "string",
		"multiSelect?": "boolean",
		options: type({ label: "string", "description?": "string" }).array(),
	}).array(),
});
/** Context the conversation fills: what the model read for its last reply. */
/**
 * What the apps call a model: "Opus 5.6", as Claude Code's description of it begins. Its default is named as the
 * model it stands for now; a model it does not describe, by its own name.
 */
function modelName(model: ClaudeModelInfo, models: readonly ClaudeModelInfo[]): string {
	const described = (info: ClaudeModelInfo) => info.description?.split(" · ")[0] || info.displayName;
	if (model !== models[0]) return described(model);
	const same = models.find(other => other !== model && other.resolvedModel === model.resolvedModel);
	return model.resolvedModel !== undefined && same ? described(same) : model.displayName;
}

/**
 * The model a choice of Claude Code's stands for now, as Anthropic names it (its default → `claude-opus-5-6`): what the
 * session holds, the account store is asked about and the transcript names. Its own name where Claude tells none.
 */
function modelOf(choice: ClaudeModelInfo): string {
	return choice.resolvedModel ?? choice.value;
}

function contextTokens(usage: ClaudeUsage | undefined): number | undefined {
	if (!usage) return undefined;
	const filled =
		(usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
	return filled > 0 ? filled : undefined;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * A v8 UUID that carries an id which is not a UUID: these four digits, the id's length in bytes, then its bytes.
 * Digit 12 is the version (8) and digit 16 the variant (8); every other digit is the id's.
 */
const PACKED_MARK = "0e1d";
const PACKED_DIGITS = [...Array(32).keys()].filter(
	digit => digit >= PACKED_MARK.length && digit !== 12 && digit !== 16,
);
/** The bytes an id that is not a UUID can have: the digits left after its length. */
const PACKED_BYTES = Math.floor((PACKED_DIGITS.length - 1) / 2);

/**
 * The UUID a message of the session goes to Claude with, so that its id reads back as it went from the saved
 * conversation ({@link inputId}): a UUID id is that UUID; a short one is carried in one.
 */
export function inputUuid(id: string): string {
	if (UUID.test(id)) return id;
	const bytes = Buffer.from(id);
	if (bytes.length > PACKED_BYTES) {
		throw new Error(`Claude Code keeps a message's id as a UUID: "${id}" is not one, nor short enough to go in one`);
	}
	const digits = [...PACKED_MARK, "8".repeat(32 - PACKED_MARK.length)].join("").split("");
	const carried = `${bytes.length.toString(16)}${bytes.toString("hex")}`.padEnd(PACKED_DIGITS.length, "0");
	PACKED_DIGITS.forEach((digit, index) => {
		digits[digit] = carried[index] ?? "0";
	});
	const hex = digits.join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The id a message went with, from the UUID Claude keeps it under ({@link inputUuid}). */
export function inputId(uuid: string): string {
	const hex = uuid.replaceAll("-", "").toLowerCase();
	if (!hex.startsWith(PACKED_MARK) || hex[12] !== "8" || hex[16] !== "8") return uuid;
	const carried = PACKED_DIGITS.map(digit => hex[digit]).join("");
	const length = Number.parseInt(carried.slice(0, 1), 16);
	if (length > PACKED_BYTES) return uuid;
	return Buffer.from(carried.slice(1, 1 + 2 * length), "hex").toString();
}

interface Pending {
	/** The session's number of the input. */
	id: string;
	/** Sent into a running turn. */
	steer: boolean;
	resolve(taken: boolean): void;
}

interface Ask {
	request: ClaudePermissionRequest;
	resolve(result: ClaudePermissionResult): void;
	/** Builds Claude's answer from the user's reply. */
	reply(reply: AgentReply): ClaudePermissionResult;
}

interface Turn {
	id: string;
	/** A turn of the agent's own command (`/compact`): the session sees its effects, not a turn. */
	quiet?: true;
	/** What ended it, once known: a limit, a sign-out. */
	reason?: TurnEndReason;
	error?: string;
	/**
	 * Its last message in Claude's transcript: the typed one, then each answer and each call's results, which Claude
	 * tells with the uuid of their record (as `claudeStep` counts them).
	 */
	cursor?: string;
}

class ClaudeAgent implements Agent {
	readonly kind = "claude";
	readonly name = "Claude Code";
	readonly capabilities = CAPABILITIES;
	readonly #start: AgentStart;
	readonly #binary: string;
	#client: ClaudeClient | undefined;
	/** Names the process whose events count; one that is being closed on purpose no longer does. */
	#live: object | undefined;
	#conversation: string | undefined;
	/** The access token the running process started on, when the session gave one. */
	#oauthToken: string | undefined;
	/** Claude has saved the conversation: a new process resumes it. */
	#saved = false;
	#settings: AgentSettings = { mode: { approval: "ask", plan: false } };
	/** Settings that wait for the running turn's end. */
	#nextSettings: AgentSettings | undefined;
	#turn: Turn | undefined;
	/**
	 * The uuids of messages taken as steers: they belong to the turn they went into. Known while this agent runs; of a
	 * conversation it went on with, each message before began a turn.
	 */
	readonly #steered = new Set<string>();
	/** The title last told. */
	#title: string | undefined;
	/** Its commands and skills, as the last turn began; undefined before one began. */
	#slashCommands: readonly string[] | undefined;
	#skills = new Set<string>();
	/** Claude's choices of models (`default`, `opus`, …), as the last process told them: its command line takes them. */
	#choices: readonly ClaudeModelInfo[] = [];
	/** The inputs the conversation holds, as Claude counts them: the next one's position. */
	#held = 0;
	/** A prompt being prepared (its account) before it goes to Claude; a stop marks it. */
	#preparing: { stopped: boolean } | undefined;
	/** Commands of Claude's own sent without a turn of the session's (`/compact`), oldest first. */
	readonly #quiet: string[] = [];
	/** Inputs sent and not taken yet, by the uuid they went with, oldest first. */
	readonly #pending = new Map<string, Pending>();
	readonly #asks = new Map<string, Ask>();
	/** Its messages as omp tells them: the calls that run, the plan. */
	readonly #translate: ClaudeTranslator;
	/** Subagents by the call that started them, and their task ids. */
	readonly #subagentOfTask = new Map<string, string>();
	/** Replies whose text and thinking came as deltas: their assistant messages repeat them. */
	readonly #streamed = new Set<string>();
	#compacting = false;
	/** A compaction ended during the command's quiet turn. */
	#compacted = false;
	/** Claude tells its cost as a running total of the process. */
	#costSoFar = 0;
	#model: string | undefined;

	constructor(start: AgentStart, binary: string) {
		this.#start = start;
		this.#binary = binary;
		this.#translate = new ClaudeTranslator(start.cwd, event => this.#emit(event));
	}

	get #configDir(): string {
		return this.#start.home ?? Bun.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude");
	}

	#emit(event: AgentEvent): void {
		this.#start.onEvent(event);
	}

	async open(conversation: string | undefined, settings: AgentSettings): Promise<AgentConversation> {
		await this.#stopProcess();
		this.#settings = settings;
		this.#steered.clear();
		const id = conversation ?? crypto.randomUUID();
		this.#conversation = id;
		this.#saved = conversation !== undefined;
		// The account the session picked; asked once, as again before each turn.
		this.#oauthToken = await this.#start.credentials?.oauthToken(ANTHROPIC);
		this.#client = await this.#run(conversation ? { resume: conversation } : { sessionId: id });
		const chain = conversation ? await readConversation(this.#configDir, this.#start.cwd, conversation) : [];
		const inputs = typedInputs(chain);
		this.#held = inputs.length;
		if (conversation) await this.#tellTitle(conversation);
		// Its models come default first.
		this.#choices = this.#client.info.models ?? [];
		const first = this.#choices[0];
		const model = settings.model ?? (first && modelOf(first));
		return {
			id,
			...(model && { model }),
			...(settings.effort && { effort: settings.effort }),
			// The whole branch, from the conversation's first message.
			inputs: inputs.map(input => ({
				id: inputId(input.uuid),
				text: input.text,
				...(input.images > 0 && { images: input.images }),
			})),
			inputsFrom: 0,
		};
	}

	async prompt(input: AgentInput): Promise<void> {
		if (this.#turn || this.#preparing) throw new Error("Claude Code is in a turn; steer it or wait for its end");
		const preparing = { stopped: false };
		this.#preparing = preparing;
		try {
			// The account the session picked for this turn. A process keeps the token it started on, whatever it asked
			// for since: another one takes a new process, and so does no account (held): its own sign-in then.
			const credentials = this.#start.credentials;
			const picked = credentials && (await credentials.oauthToken(ANTHROPIC));
			if (this.#client && credentials && picked !== this.#oauthToken) {
				const conversation = this.#conversationId();
				await this.#stopProcess();
				this.#oauthToken = picked;
				this.#client = await this.#run(this.#saved ? { resume: conversation } : { sessionId: conversation });
			}
		} finally {
			this.#preparing = undefined;
		}
		// Stopped while it was being prepared: nothing goes to Claude.
		if (preparing.stopped) throw new Error("Stopped before it went to Claude Code");
		const client = this.#open();
		if (!(await this.#send(client, input, undefined))) throw new Error("Claude Code did not take the message");
	}

	async steer(input: AgentInput): Promise<boolean> {
		const client = this.#open();
		if (!this.#turn) return false;
		return this.#send(client, input, "next");
	}

	async stop(): Promise<void> {
		if (this.#preparing) this.#preparing.stopped = true;
		// A message sent and not begun yet is stopped too: Claude drops what it holds queued.
		if ((!this.#turn && this.#pending.size === 0) || !this.#client) return;
		const { cancelled } = await this.#client.interrupt(true);
		for (const uuid of cancelled ?? []) this.#settle(uuid, false);
	}

	answer(request: string, reply: AgentReply): void {
		const ask = this.#asks.get(request);
		if (!ask) return;
		this.#asks.delete(request);
		ask.resolve(ask.reply(reply));
	}

	async configure(settings: AgentSettings): Promise<void> {
		if (this.#turn) {
			this.#nextSettings = settings;
			return;
		}
		await this.#apply(settings);
	}

	async commands(): Promise<readonly AgentCommand[]> {
		const probe = this.#client ? undefined : await this.#run({}, false);
		const client = this.#client ?? probe;
		try {
			const described = new Map((client?.info.commands ?? []).map(command => [command.name, command.description]));
			// Its commands as the last turn began (skills added since among them), described as it started.
			const names = this.#slashCommands ?? [...described.keys()];
			return names.map(name => {
				const description = described.get(name);
				return {
					name,
					...(description && { description }),
					...(this.#skills.has(name) && { kind: "skill" as const }),
				};
			});
		} finally {
			await probe?.close();
		}
	}

	async compact(): Promise<void> {
		const client = this.#open();
		if (this.#turn) throw new Error("Claude Code is in a turn; compact after it");
		const uuid = crypto.randomUUID();
		this.#quiet.push(uuid);
		await client.send({ text: "/compact", uuid });
	}

	async models(): Promise<readonly AgentModel[]> {
		const probe = this.#client ? undefined : await this.#run({}, false);
		const client = this.#client ?? probe;
		try {
			const models = client?.info.models ?? [];
			this.#choices = models;
			// One row per model Claude runs: its choices that stand for the same one (its default and the alias of
			// that model) are that one.
			const listed = new Set<string>();
			return models.flatMap(model => {
				const id = modelOf(model);
				if (listed.has(id)) return [];
				listed.add(id);
				return [
					{
						id,
						name: modelName(model, models),
						efforts: model.supportedEffortLevels ?? [],
						images: true,
						isDefault: model === models[0],
					},
				];
			});
		} finally {
			await probe?.close();
		}
	}

	async fork(conversation: string, turn?: string): Promise<string> {
		const from = conversation;
		const id = crypto.randomUUID();
		// The steers this agent saw taken are known of the conversation it has open.
		const steered = conversation === this.#conversation ? this.#steered : new Set<string>();
		const at = turn
			? endOfTurn(await readConversation(this.#configDir, this.#start.cwd, from), turn, steered)
			: undefined;
		await this.#keep({ resume: from, fork: true, sessionId: id, ...(at && { resumeAt: at }) });
		if ((await readConversation(this.#configDir, this.#start.cwd, id)).length === 0) {
			throw new Error("Claude Code did not save the copy of the conversation");
		}
		return id;
	}

	async rewind(turn: string): Promise<void> {
		const conversation = this.#conversationId();
		const at = endOfTurn(await readConversation(this.#configDir, this.#start.cwd, conversation), turn, this.#steered);
		if (!at) return;
		await this.#stopProcess();
		await this.#keep({ resume: conversation, resumeAt: at });
		this.#client = await this.#run({ resume: conversation });
	}

	async close(): Promise<void> {
		await this.#stopProcess();
	}

	/** Closes the running process on purpose: what it still tells does not count, and no `exit` is told. */
	async #stopProcess(): Promise<void> {
		for (const ask of this.#asks.values()) ask.resolve(ask.reply({ type: "cancel" }));
		this.#asks.clear();
		if (this.#turn) this.#endTurn("stopped", undefined);
		for (const uuid of this.#pending.keys()) this.#settle(uuid, false);
		const client = this.#client;
		this.#client = undefined;
		this.#live = undefined;
		await client?.close();
	}

	#open(): ClaudeClient {
		if (!this.#client) throw new Error("No conversation is open");
		return this.#client;
	}

	#conversationId(): string {
		if (!this.#conversation) throw new Error("No conversation is open");
		return this.#conversation;
	}

	/** Runs Claude Code on `options` only to have it write the conversation where it stands (see {@link ClaudeClient.keep}). */
	async #keep(options: Partial<ClaudeStartOptions>): Promise<void> {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const client = await this.#run(
			{
				...options,
				onEvent: event => {
					if (event.type === "result") {
						if (event.is_error)
							reject(new Error(event.errors?.join("\n") || event.result || "Claude Code refused"));
						else resolve();
					} else if (event.type === "exit") {
						reject(new Error(`Claude Code exited with code ${event.code}`));
					}
				},
			},
			false,
		);
		try {
			await client.keep();
			await promise;
		} finally {
			await client.close();
		}
	}

	/** Starts Claude Code on this agent's account and settings; `live` processes tell their events. */
	/**
	 * What Claude Code's command line takes for the model `id`: the choice of its own that stands for it, none for its
	 * default; the id itself where no choice told stands for it (Claude takes a model's full name too).
	 */
	#selector(id: string): string | undefined {
		const choice = this.#choices.find(candidate => modelOf(candidate) === id);
		if (!choice) return id;
		return choice === this.#choices[0] ? undefined : choice.value;
	}

	async #run(options: Partial<ClaudeStartOptions>, live = true): Promise<ClaudeClient> {
		const { model, effort, mode } = this.#settings;
		const selector = model === undefined ? undefined : this.#selector(model);
		const claudeEffort = effort === undefined ? undefined : CLAUDE_EFFORTS[effort];
		const { credentials } = this.#start;
		// The account picked when the conversation opened or the turn began; no other is asked for.
		const oauthToken = this.#oauthToken;
		const token = {};
		if (live) {
			this.#live = token;
			this.#costSoFar = 0;
		}
		return ClaudeClient.start({
			...(oauthToken !== undefined && { oauthToken }),
			...(oauthToken !== undefined &&
				credentials && {
					onTokenRefresh: async () => {
						// Claude asks after Anthropic refused the one it has: never that one again.
						const renewed = await credentials.oauthToken(ANTHROPIC, this.#oauthToken);
						// The process runs on the renewed one from now on.
						if (this.#live === token) this.#oauthToken = renewed;
						return renewed ?? null;
					},
				}),
			binary: this.#binary,
			cwd: this.#start.cwd,
			...(this.#start.home && { configDir: this.#start.home }),
			...(selector && { model: selector }),
			...(claudeEffort && { effort: claudeEffort }),
			permissionMode: mode.plan ? "plan" : "default",
			// Another account's folder may go on with the conversation after a limit.
			allowAccountSwitch: true,
			onEvent: event => {
				if (this.#live === token) this.#receive(event);
			},
			onPermission: (request, signal) => this.#permission(request, signal),
			...options,
		});
	}

	async #apply(settings: AgentSettings): Promise<void> {
		const before = this.#settings;
		this.#settings = settings;
		const client = this.#client;
		if (!client) return;
		if (settings.model !== before.model)
			await client.setModel(settings.model === undefined ? undefined : this.#selector(settings.model));
		if (settings.effort !== before.effort) {
			await client.setEffort(settings.effort === undefined ? undefined : CLAUDE_EFFORTS[settings.effort]);
		}
		if (settings.mode.plan !== before.mode.plan) {
			const mode: ClaudePermissionMode = settings.mode.plan ? "plan" : "default";
			await client.setPermissionMode(mode);
		}
	}

	/** Sends an input and resolves once Claude took it: true, or false when it never will. */
	#send(client: ClaudeClient, input: AgentInput, priority: "next" | undefined): Promise<boolean> {
		const uuid = inputUuid(input.id);
		const { promise, resolve } = Promise.withResolvers<boolean>();
		this.#pending.set(uuid, { id: input.id, steer: priority === "next", resolve });
		client
			.send({
				text: input.text,
				uuid,
				...(priority && { priority }),
				...(input.images && {
					images: input.images.map(image => ({ data: image.data, mimeType: image.mimeType })),
				}),
			})
			.catch(() => this.#settle(uuid, false));
		return promise;
	}

	#settle(uuid: string, taken: boolean): void {
		const pending = this.#pending.get(uuid);
		if (!pending) return;
		this.#pending.delete(uuid);
		// A steer taken into the running turn belongs to it; one that began a turn names that turn.
		if (taken && pending.steer && this.#turn?.id !== uuid) this.#steered.add(uuid);
		if (taken) this.#emit({ type: "input", id: pending.id, position: this.#held++ });
		pending.resolve(taken);
	}

	/** Inputs Claude says the turn took: told in the order it took them. */
	#taken(uuids: readonly string[] | undefined): void {
		for (const uuid of uuids ?? []) this.#settle(uuid, true);
	}

	async #permission(request: ClaudePermissionRequest, signal: AbortSignal): Promise<ClaudePermissionResult> {
		const { tool_name: tool, input } = request;
		const denied = (message: string): ClaudePermissionResult => ({ behavior: "deny", message });
		const question = tool === "AskUserQuestion" ? questionInput(input) : undefined;
		const plan = tool === "ExitPlanMode" ? planInput(input) : undefined;
		let reply: (reply: AgentReply) => ClaudePermissionResult;
		if (question && !(question instanceof type.errors)) {
			const questions: Question[] = question.questions.map(item => ({
				id: item.question,
				...(item.header && { header: item.header }),
				question: item.question,
				options: item.options.map(option => ({
					label: option.label,
					...(option.description && { description: option.description }),
				})),
				multiple: item.multiSelect ?? false,
				other: true,
				secret: false,
			}));
			this.#emit({ type: "question", request: request.tool_use_id, questions });
			reply = answer =>
				answer.type === "answers"
					? {
							behavior: "allow",
							updatedInput: {
								...input,
								answers: Object.fromEntries(
									Object.entries(answer.answers).map(([key, values]) => [key, values.join(", ")]),
								),
							},
						}
					: denied("The user did not answer.");
		} else {
			if (this.#settings.mode.approval === "yolo" && tool !== "ExitPlanMode") return { behavior: "allow" };
			const call = ompTool(tool, input);
			const title =
				plan && !(plan instanceof type.errors)
					? "Leave plan mode and carry out the plan"
					: typeof call.args.command === "string"
						? call.args.command
						: typeof call.args.path === "string"
							? call.args.path
							: typeof call.args.url === "string"
								? call.args.url
								: (request.title ?? tool);
			this.#emit({
				type: "permission",
				request: request.tool_use_id,
				call: request.tool_use_id,
				action:
					tool === "ExitPlanMode"
						? "plan"
						: call.tool === "bash"
							? "command"
							: call.tool === "edit" || call.tool === "write"
								? "edit"
								: call.tool === "fetch" || call.tool === "web_search"
									? "fetch"
									: "other",
				title,
				...(request.decision_reason && { reason: request.decision_reason }),
				...(plan && !(plan instanceof type.errors) && { plan: plan.plan }),
			});
			reply = answer =>
				answer.type === "allow"
					? {
							behavior: "allow",
							...(answer.always &&
								request.permission_suggestions && { updatedPermissions: request.permission_suggestions }),
						}
					: denied(answer.type === "deny" ? "The user denied this." : "The user did not answer.");
		}
		const { promise, resolve } = Promise.withResolvers<ClaudePermissionResult>();
		this.#asks.set(request.tool_use_id, { request, resolve, reply });
		signal.addEventListener(
			"abort",
			() => {
				if (!this.#asks.delete(request.tool_use_id)) return;
				this.#emit({ type: "request_closed", request: request.tool_use_id });
				resolve(denied("The turn ended before the user answered."));
			},
			{ once: true },
		);
		return promise;
	}

	#receive(event: ClaudeEvent): void {
		switch (event.type) {
			case "fault":
				this.#emit({
					type: "notice",
					level: "error",
					message: `Claude Code said something Omoi could not read (${event.frame}): ${event.problem}`,
				});
				if (event.frame === "result") this.#endTurn("failed", event.problem);
				return;
			case "exit": {
				const error = event.code === 0 ? undefined : `Claude Code exited with code ${event.code}`;
				if (this.#turn) this.#endTurn("failed", error ?? "Claude Code ended during the turn");
				for (const uuid of this.#pending.keys()) this.#settle(uuid, false);
				this.#client = undefined;
				this.#live = undefined;
				this.#emit({ type: "exit", ...(error && { error }) });
				return;
			}
			case "stream_event":
				this.#stream(event);
				return;
			default:
				this.#message(event);
		}
	}

	#stream(message: ClaudeStreamMessage): void {
		this.#taken(message.user_message_uuids);
		const subagent = message.parent_tool_use_id ?? undefined;
		const { event } = message;
		switch (event.type) {
			case "message_start":
				if (event.message.id) this.#streamed.add(event.message.id);
				if (!subagent) {
					const filled = contextTokens(event.message.usage);
					if (filled) this.#emit({ type: "usage", contextTokens: filled });
				}
				return;
			case "content_block_delta": {
				const { delta } = event;
				if (delta.type === "text_delta" && delta.text) {
					this.#emit({ type: "text", delta: delta.text, ...(subagent && { subagent }) });
				} else if (delta.type === "thinking_delta" && delta.thinking) {
					this.#emit({ type: "thinking", delta: delta.thinking, ...(subagent && { subagent }) });
				}
				return;
			}
			default:
				return;
		}
	}

	#message(message: Exclude<ClaudeMessage, ClaudeStreamMessage>): void {
		switch (message.type) {
			case "system":
				this.#system(message);
				return;
			case "assistant":
				this.#assistant(message);
				return;
			case "user":
				this.#results(message);
				return;
			case "result": {
				if (this.#turn?.quiet) {
					this.#costSoFar = message.total_cost_usd ?? this.#costSoFar;
					this.#turn = undefined;
					// The compaction asked for ends, told even when Claude did none (nothing to compact).
					if (!this.#compacted) {
						const why =
							message.errors?.join("\n") || message.result || "Claude Code did not compact the conversation";
						if (!this.#compacting) this.#emit({ type: "compaction", phase: "start" });
						this.#compacting = false;
						this.#emit({ type: "compaction", phase: "end", failed: why });
					}
					this.#compacted = false;
					return;
				}
				const window = this.#model ? message.modelUsage?.[this.#model]?.contextWindow : undefined;
				const total = message.total_cost_usd ?? this.#costSoFar;
				const spent = message.usage;
				this.#emit({
					type: "usage",
					...(window && { contextWindow: window }),
					...(spent && {
						spent: {
							input: spent.input_tokens ?? 0,
							output: spent.output_tokens ?? 0,
							cacheRead: spent.cache_read_input_tokens ?? 0,
							cacheWrite: spent.cache_creation_input_tokens ?? 0,
						},
					}),
					cost: Math.max(0, total - this.#costSoFar),
				});
				this.#costSoFar = total;
				const stopped =
					message.terminal_reason === "aborted_streaming" || message.terminal_reason === "aborted_tools";
				const reason: TurnEndReason =
					this.#turn?.reason ??
					(stopped
						? "stopped"
						: message.is_error
							? "failed"
							: message.stop_reason === "max_tokens"
								? "length"
								: "done");
				const error =
					message.is_error && !stopped ? message.errors?.join("\n") || message.result || undefined : undefined;
				this.#endTurn(reason, this.#turn?.error ?? error);
				// Claude names the conversation as it goes, in its saved conversation only.
				void this.#tellTitle(this.#conversationId()).catch(cause =>
					this.#emit({ type: "notice", level: "warning", message: `Claude Code's title: ${String(cause)}` }),
				);
				return;
			}
			case "rate_limit_event": {
				const info = message.rate_limit_info;
				const until = info.resetsAt === undefined ? undefined : info.resetsAt * 1000;
				if (info.rateLimitType && info.utilization !== undefined) {
					this.#emit({
						type: "limits",
						limits: [
							{
								label: info.rateLimitType,
								usedPercent: info.utilization * 100,
								...(until && { resetsAt: until }),
							},
						],
					});
				}
				if (info.status === "rejected" && info.overageStatus !== "allowed" && info.isUsingOverage !== true) {
					this.#emit({
						type: "rate_limited",
						message: "Claude's usage limit is reached",
						...(until && { until }),
					});
					if (this.#turn) this.#turn.reason = "limit";
				}
				return;
			}
			case "auth_status":
				if (message.error) this.#emit({ type: "notice", level: "error", message: message.error });
				return;
			case "tool_progress":
				return;
		}
	}

	#system(message: Extract<ClaudeMessage, { type: "system" }>): void {
		switch (message.subtype) {
			case "init": {
				this.#model = message.model;
				this.#skills = new Set(message.skills ?? []);
				const told = this.#slashCommands;
				this.#slashCommands = message.slash_commands;
				if (told && message.slash_commands && told.join("\n") !== message.slash_commands.join("\n")) {
					this.#emit({ type: "commands" });
				}
				this.#saved = true;
				if (this.#conversation !== message.session_id) this.#conversation = message.session_id;
				if (!this.#turn && this.#quiet.length > 0 && this.#pending.size === 0) {
					this.#turn = { id: this.#quiet.shift() ?? crypto.randomUUID(), quiet: true };
				} else if (!this.#turn) {
					const first = this.#pending.keys().next();
					this.#turn = first.done ? { id: crypto.randomUUID() } : { id: first.value, cursor: first.value };
					this.#emit({ type: "turn_start", turn: this.#turn.id });
					// Claude starts a turn for the oldest message it holds.
					if (!first.done) this.#settle(first.value, true);
				}
				return;
			}
			case "status":
				if (message.status === "compacting" && !this.#compacting) {
					this.#compacting = true;
					this.#emit({ type: "compaction", phase: "start" });
				} else if (message.compact_result && this.#compacting) {
					this.#compacting = false;
					this.#compacted = true;
					this.#emit({
						type: "compaction",
						phase: "end",
						...(message.compact_result === "failed" && { failed: message.compact_error ?? "Compaction failed" }),
					});
				}
				return;
			case "compact_boundary":
				if (!this.#compacting) this.#emit({ type: "compaction", phase: "start" });
				this.#compacting = false;
				this.#compacted = true;
				this.#emit({ type: "compaction", phase: "end", tokensBefore: message.compact_metadata.pre_tokens });
				if (message.compact_metadata.post_tokens !== undefined) {
					this.#emit({ type: "usage", contextTokens: message.compact_metadata.post_tokens });
				}
				return;
			case "api_retry":
				if (message.usage_limit) {
					this.#emit({
						type: "rate_limited",
						message: "Claude's usage limit is reached; Claude Code waits for it to reset",
						until: message.usage_limit.resets_at * 1000,
					});
				} else {
					this.#emit({
						type: "notice",
						level: "warning",
						message: `Claude Code retries (${message.attempt} of ${message.max_retries})${message.error ? `: ${message.error}` : ""}`,
					});
				}
				return;
			case "task_started":
				if (!message.tool_use_id || message.skip_transcript) return;
				this.#subagentOfTask.set(message.task_id, message.tool_use_id);
				this.#emit({
					type: "subagent_start",
					id: message.tool_use_id,
					...(message.subagent_type && { name: message.subagent_type }),
					task: message.prompt ?? message.description,
					call: message.tool_use_id,
				});
				return;
			case "task_progress": {
				const id = this.#subagentOfTask.get(message.task_id);
				if (!id) return;
				this.#emit({
					type: "subagent_progress",
					id,
					...(message.summary && { summary: message.summary }),
					...(message.last_tool_name && { tool: message.last_tool_name }),
					...(message.usage && { tokens: message.usage.total_tokens, toolUses: message.usage.tool_uses }),
				});
				return;
			}
			case "task_notification": {
				const id = this.#subagentOfTask.get(message.task_id);
				if (!id) return;
				this.#subagentOfTask.delete(message.task_id);
				this.#emit({
					type: "subagent_end",
					id,
					status: message.status === "completed" ? "done" : message.status,
					...(message.summary && { output: message.summary }),
				});
				return;
			}
			case "task_updated":
				return;
		}
	}

	#assistant(message: Extract<ClaudeMessage, { type: "assistant" }>): void {
		this.#taken(message.user_message_uuids);
		const subagent = message.parent_tool_use_id ?? undefined;
		if (this.#turn && !subagent && message.uuid) this.#turn.cursor = message.uuid;
		const streamed = message.message.id !== undefined && this.#streamed.has(message.message.id);
		const said = textOf(message.message.content);
		if (message.error === "authentication_failed" || message.error === "oauth_org_not_allowed") {
			this.#emit({ type: "signed_out", message: said || "Claude Code is signed out: run `claude` to sign in." });
			if (this.#turn) this.#turn.reason = "signed_out";
			return;
		}
		if (message.error === "rate_limit") {
			if (this.#turn && !this.#turn.reason) {
				this.#emit({ type: "rate_limited", message: said || "Claude's usage limit is reached" });
				this.#turn.reason = "limit";
			}
			return;
		}
		if (message.error && this.#turn) this.#turn.error = said || message.error;
		this.#translate.blocks(message.message.content, subagent, streamed);
	}

	#results(message: Extract<ClaudeMessage, { type: "user" }>): void {
		const { content } = message.message;
		const results = Array.isArray(content) && content.some(block => isRecord(block) && block.type === "tool_result");
		if (this.#turn && !message.parent_tool_use_id && message.uuid && results) this.#turn.cursor = message.uuid;
		this.#translate.results(
			message.message.content,
			message.tool_use_result,
			message.parent_tool_use_id ?? undefined,
		);
	}

	/** Tells the conversation's title when Claude has one that was not told yet. */
	async #tellTitle(conversation: string): Promise<void> {
		const title = await readTitle(this.#configDir, this.#start.cwd, conversation);
		if (title === undefined || title === this.#title) return;
		this.#title = title;
		this.#emit({ type: "title", title });
	}

	#endTurn(reason: TurnEndReason, error: string | undefined): void {
		const turn = this.#turn;
		if (!turn) return;
		this.#turn = undefined;
		for (const [request, ask] of this.#asks) {
			this.#asks.delete(request);
			this.#emit({ type: "request_closed", request });
			ask.resolve(ask.reply({ type: "cancel" }));
		}
		this.#streamed.clear();
		this.#translate.endTurn();
		this.#emit({
			type: "turn_end",
			turn: turn.id,
			reason,
			...(error && { error }),
			...(turn.cursor && { cursor: turn.cursor }),
		});
		const next = this.#nextSettings;
		this.#nextSettings = undefined;
		if (next) {
			void this.#apply(next).catch(cause =>
				this.#emit({
					type: "notice",
					level: "error",
					message: `Claude Code did not take the settings: ${String(cause)}`,
				}),
			);
		}
	}
}
