/**
 * Claude Code as an agent: the unmodified `claude` program on the user's own sign-in, or on an account's
 * `CLAUDE_CONFIG_DIR`, spoken to over its wire. One process runs one conversation; a new conversation, a rewind or a
 * fork starts another.
 */
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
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
	Question,
	StartAgent,
	TodoItem,
	TurnEndReason,
} from "../agent";
import { sessionPath, unifiedDiff } from "../diff";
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
	textBlock,
	thinkingBlock,
	toolResultBlock,
	toolUseBlock,
} from "../wire/claude/protocol";
import { endOfTurn, readConversation, readTitle, typedInputs } from "./claude-transcript";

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

// Tool inputs as Claude Code's own tools take them, for the omp tool each stands for.
const bashInput = type({ command: "string" });
const readInput = type({ file_path: "string", "offset?": "number", "limit?": "number" });
const writeInput = type({ file_path: "string", content: "string" });
const pathInput = type({ file_path: "string" });
const notebookInput = type({ notebook_path: "string" });
const searchInput = type({ pattern: "string", "path?": "string" });
const queryInput = type({ query: "string" });
const urlInput = type({ url: "string" });
const todoInput = type({
	todos: type({ content: "string", status: "'pending' | 'in_progress' | 'completed'" }).array(),
});
const taskUpdateInput = type({
	taskId: "string",
	"subject?": "string",
	"status?": "'pending' | 'in_progress' | 'completed' | 'deleted'",
});
const taskCreated = type({ task: { id: "string", subject: "string" } });
const planInput = type({ plan: "string" });
const questionInput = type({
	questions: type({
		question: "string",
		"header?": "string",
		"multiSelect?": "boolean",
		options: type({ label: "string", "description?": "string" }).array(),
	}).array(),
});
const patched = type({
	filePath: "string",
	"type?": "'create' | 'update'",
	structuredPatch: type({
		oldStart: "number",
		oldLines: "number",
		newStart: "number",
		newLines: "number",
		lines: "string[]",
	}).array(),
});
const searched = type({ results: "unknown[]" });
const searchHits = type({ content: type({ title: "string", url: "string" }).array() });

/** Claude's tools that reach the user otherwise than as a card: as a form (the question, the plan) or as the plan. */
const NOT_CARDS: Record<string, true> = {
	AskUserQuestion: true,
	ExitPlanMode: true,
	TodoWrite: true,
	TaskCreate: true,
	TaskUpdate: true,
	TaskList: true,
	TaskGet: true,
};

/** The omp tool a Claude Code tool stands for, with that tool's arguments; its own name and input otherwise. */
function ompTool(name: string, input: Record<string, unknown>): AgentToolCall {
	const decoded = <T>(schema: (data: unknown) => T | InstanceType<typeof type.errors>): T | undefined => {
		const value = schema(input);
		return value instanceof type.errors ? undefined : value;
	};
	switch (name) {
		case "Bash": {
			const bash = decoded(bashInput);
			if (bash) return { tool: "bash", args: { command: bash.command } };
			break;
		}
		case "Read": {
			const read = decoded(readInput);
			if (!read) break;
			const start = read.offset ?? 1;
			const selector =
				read.offset === undefined && read.limit === undefined
					? ""
					: `:${start}-${read.limit === undefined ? "" : start + read.limit - 1}`;
			return { tool: "read", args: { path: `${read.file_path}${selector}` } };
		}
		case "Write": {
			const write = decoded(writeInput);
			if (write) return { tool: "write", args: { path: write.file_path, content: write.content } };
			break;
		}
		case "Edit":
		case "MultiEdit": {
			const edit = decoded(pathInput);
			if (edit) return { tool: "edit", args: { path: edit.file_path } };
			break;
		}
		case "NotebookEdit": {
			const edit = decoded(notebookInput);
			if (edit) return { tool: "edit", args: { path: edit.notebook_path } };
			break;
		}
		case "Grep":
		case "Glob": {
			const search = decoded(searchInput);
			if (search) {
				return {
					tool: name === "Grep" ? "grep" : "find",
					args: { pattern: search.pattern, ...(search.path && { path: search.path }) },
				};
			}
			break;
		}
		case "WebSearch": {
			const search = decoded(queryInput);
			if (search) return { tool: "web_search", args: { query: search.query } };
			break;
		}
		case "WebFetch": {
			const fetch = decoded(urlInput);
			if (fetch) return { tool: "fetch", args: { url: fetch.url } };
			break;
		}
	}
	return { tool: name, args: input };
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(block => {
			const text = textBlock(block);
			return text instanceof type.errors ? "" : text.text;
		})
		.join("");
}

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
	/** Commands of Claude's own sent without a turn of the session's (`/compact`), oldest first. */
	readonly #quiet: string[] = [];
	/** Inputs sent and not taken yet, by the uuid they went with, oldest first. */
	readonly #pending = new Map<string, Pending>();
	readonly #asks = new Map<string, Ask>();
	/** Tool calls by id: their own name, for the result. */
	readonly #calls = new Map<string, { name: string; input: Record<string, unknown> }>();
	/** Subagents by the call that started them, and their task ids. */
	readonly #subagentOfTask = new Map<string, string>();
	/** Claude's task list (TaskCreate, TaskUpdate), by task id. */
	readonly #tasks = new Map<string, TodoItem>();
	/** Replies whose text and thinking came as deltas: their assistant messages repeat them. */
	readonly #streamed = new Set<string>();
	#compacting = false;
	/** Claude tells its cost as a running total of the process. */
	#costSoFar = 0;
	#model: string | undefined;

	constructor(start: AgentStart, binary: string) {
		this.#start = start;
		this.#binary = binary;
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
		this.#client = await this.#run(conversation ? { resume: conversation } : { sessionId: id });
		const chain = conversation ? await readConversation(this.#configDir, this.#start.cwd, conversation) : [];
		if (conversation) await this.#tellTitle(conversation);
		// Its models come default first.
		const model = settings.model ?? this.#client.info.models?.[0]?.value;
		return {
			id,
			...(model && { model }),
			...(settings.effort && { effort: settings.effort }),
			// The whole branch, from the conversation's first message.
			inputs: typedInputs(chain).map(input => ({
				id: inputId(input.uuid),
				text: input.text,
				...(input.images > 0 && { images: input.images }),
			})),
			inputsFrom: 0,
		};
	}

	async prompt(input: AgentInput): Promise<void> {
		if (this.#turn) throw new Error("Claude Code is in a turn; steer it or wait for its end");
		// A process keeps the token it started on, whatever it asked for since: a renewed one takes a new process, and
		// so does an account Omoi Agent no longer gives (held): Claude Code goes on on its own sign-in.
		const credentials = this.#start.credentials;
		const renewed = credentials && (await credentials.oauthToken(ANTHROPIC));
		if (this.#client && credentials && renewed !== this.#oauthToken) {
			const conversation = this.#conversationId();
			await this.#stopProcess();
			this.#client = await this.#run(this.#saved ? { resume: conversation } : { sessionId: conversation });
		}
		const client = this.#open();
		if (!(await this.#send(client, input, undefined)))
			throw new Error("Claude Code ended before it took the message");
	}

	async steer(input: AgentInput): Promise<boolean> {
		const client = this.#open();
		if (!this.#turn) return false;
		return this.#send(client, input, "next");
	}

	async stop(): Promise<void> {
		if (!this.#turn || !this.#client) return;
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
			return (client?.info.commands ?? []).map(command => ({
				name: command.name,
				...(command.description && { description: command.description }),
			}));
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
			return models.map(model => ({
				id: model.value,
				name: modelName(model, models),
				efforts: model.supportedEffortLevels ?? [],
				images: true,
				isDefault: model === models[0],
			}));
		} finally {
			await probe?.close();
		}
	}

	async fork(turn: string | undefined): Promise<string> {
		const from = this.#conversationId();
		const id = crypto.randomUUID();
		const at = turn
			? endOfTurn(await readConversation(this.#configDir, this.#start.cwd, from), turn, this.#steered)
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
	async #run(options: Partial<ClaudeStartOptions>, live = true): Promise<ClaudeClient> {
		const { model, effort, mode } = this.#settings;
		const claudeEffort = effort === undefined ? undefined : CLAUDE_EFFORTS[effort];
		const { credentials } = this.#start;
		const oauthToken = await credentials?.oauthToken(ANTHROPIC);
		const token = {};
		if (live) {
			this.#live = token;
			this.#costSoFar = 0;
			this.#oauthToken = oauthToken;
		}
		return ClaudeClient.start({
			...(oauthToken !== undefined && { oauthToken }),
			...(oauthToken !== undefined &&
				credentials && { onTokenRefresh: async () => (await credentials.oauthToken(ANTHROPIC)) ?? null }),
			binary: this.#binary,
			cwd: this.#start.cwd,
			...(this.#start.home && { configDir: this.#start.home }),
			...(model && model !== "default" && { model }),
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
			await client.setModel(settings.model === "default" ? undefined : settings.model);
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
		if (taken) this.#emit({ type: "input", id: pending.id });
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
				this.#saved = true;
				if (this.#conversation !== message.session_id) this.#conversation = message.session_id;
				if (!this.#turn && this.#quiet.length > 0 && this.#pending.size === 0) {
					this.#turn = { id: this.#quiet.shift() ?? crypto.randomUUID(), quiet: true };
				} else if (!this.#turn) {
					const first = this.#pending.keys().next();
					this.#turn = { id: first.done ? crypto.randomUUID() : first.value };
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
					this.#emit({ type: "compaction", phase: "end" });
					if (message.compact_result === "failed") {
						this.#emit({
							type: "notice",
							level: "warning",
							message: message.compact_error ?? "Compaction failed",
						});
					}
				}
				return;
			case "compact_boundary":
				if (!this.#compacting) this.#emit({ type: "compaction", phase: "start" });
				this.#compacting = false;
				this.#emit({ type: "compaction", phase: "end" });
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
		for (const block of message.message.content) {
			const text = textBlock(block);
			if (!(text instanceof type.errors)) {
				if (!streamed && text.text) this.#emit({ type: "text", delta: text.text, ...(subagent && { subagent }) });
				continue;
			}
			const thinking = thinkingBlock(block);
			if (!(thinking instanceof type.errors)) {
				if (!streamed && thinking.thinking) {
					this.#emit({ type: "thinking", delta: thinking.thinking, ...(subagent && { subagent }) });
				}
				continue;
			}
			const call = toolUseBlock(block);
			if (!(call instanceof type.errors)) this.#toolStart(call.id, call.name, call.input, subagent);
		}
	}

	#toolStart(id: string, name: string, input: Record<string, unknown>, subagent: string | undefined): void {
		this.#calls.set(id, { name, input });
		if (!Object.hasOwn(NOT_CARDS, name)) {
			this.#emit({ type: "tool_start", call: id, ...ompTool(name, input), ...(subagent && { subagent }) });
			return;
		}
		if (name === "TodoWrite") {
			const todos = todoInput(input);
			if (!(todos instanceof type.errors)) {
				this.#emit({ type: "plan", todos: todos.todos.map(todo => ({ text: todo.content, status: todo.status })) });
			}
			return;
		}
		if (name === "TaskUpdate") {
			const update = taskUpdateInput(input);
			if (update instanceof type.errors) return;
			const task = this.#tasks.get(update.taskId);
			if (update.status === "deleted") this.#tasks.delete(update.taskId);
			else if (task)
				this.#tasks.set(update.taskId, { text: update.subject ?? task.text, status: update.status ?? task.status });
			this.#emit({ type: "plan", todos: [...this.#tasks.values()] });
		}
	}

	#results(message: Extract<ClaudeMessage, { type: "user" }>): void {
		const { content } = message.message;
		if (!Array.isArray(content)) return;
		const subagent = message.parent_tool_use_id ?? undefined;
		for (const block of content) {
			const result = toolResultBlock(block);
			if (result instanceof type.errors) continue;
			const call = this.#calls.get(result.tool_use_id);
			this.#calls.delete(result.tool_use_id);
			if (!call) continue;
			if (Object.hasOwn(NOT_CARDS, call.name)) {
				const created = call.name === "TaskCreate" ? taskCreated(message.tool_use_result) : undefined;
				if (created && !(created instanceof type.errors)) {
					this.#tasks.set(created.task.id, { text: created.task.subject, status: "pending" });
					this.#emit({ type: "plan", todos: [...this.#tasks.values()] });
				}
				continue;
			}
			const shown = ompTool(call.name, call.input);
			const changes: FileChange[] = [];
			const patch = patched(message.tool_use_result);
			if (!(patch instanceof type.errors) && patch.structuredPatch.length > 0) {
				const file = sessionPath(this.#start.cwd, patch.filePath);
				changes.push({
					path: file,
					kind: patch.type === "create" ? "add" : "update",
					diff: unifiedDiff(file, patch.structuredPatch),
				});
			}
			const sources: { title: string; url: string }[] = [];
			const search = shown.tool === "web_search" ? searched(message.tool_use_result) : undefined;
			if (search && !(search instanceof type.errors)) {
				for (const item of search.results) {
					const hits = searchHits(item);
					if (!(hits instanceof type.errors))
						sources.push(...hits.content.map(hit => ({ title: hit.title, url: hit.url })));
				}
			}
			this.#emit({
				type: "tool_end",
				call: result.tool_use_id,
				output: textOf(result.content),
				isError: result.is_error ?? false,
				...(changes.length > 0 && { changes }),
				...(sources.length > 0 && { sources }),
				...(subagent && { subagent }),
			});
		}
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
		this.#calls.clear();
		this.#emit({ type: "turn_end", turn: turn.id, reason, ...(error && { error }) });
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
