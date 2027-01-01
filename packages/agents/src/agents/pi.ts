/**
 * pi as an agent, over `pi --mode rpc`: one process per conversation. pi asks no permissions and has no plan mode;
 * its extensions' dialogs come as questions. A turn is one run of pi, until it settles.
 */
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
	StartAgent,
	TurnEndReason,
} from "../agent";
import { type PiClientEvent, PiClient } from "../wire/pi/client";
import { findPi } from "../wire/pi/program";
import {
	type PiEvent,
	type PiUiRequest,
	piCommands,
	piForkMessages,
	piLevels,
	piModels,
	piState,
	piStats,
	textPart,
} from "../wire/pi/protocol";

const CAPABILITIES: AgentCapabilities = {
	steer: true,
	resume: true,
	fork: true,
	rewind: false,
	images: true,
	models: true,
	efforts: true,
	// pi keeps one sign-in and one folder of conversations.
	movesAccounts: false,
	compact: true,
	plan: false,
	approvals: false,
};

/** The thinking levels pi takes on a model that reasons; the current model tells its own. */
const REASONING_LEVELS = ["minimal", "low", "medium", "high"];

export const startPi: StartAgent = async start => {
	const found = await findPi();
	if (!found.found) throw new Error(found.message);
	return piAgent(start, found.path);
};

/** pi at `program`, found beforehand. */
export function piAgent(start: AgentStart, program: string): Agent {
	return new PiAgent(start, program);
}

const pathInput = type({ path: "string", "offset?": "number", "limit?": "number" });
const commandInput = type({ command: "string" });
const writeInput = type({ path: "string", content: "string" });
const searchInput = type({ pattern: "string", "path?": "string" });
const patched = type({ patch: "string" });

/** The omp tool a pi tool stands for. */
function ompTool(name: string, args: Record<string, unknown>): AgentToolCall {
	const read = pathInput(args);
	switch (name) {
		case "bash": {
			const bash = commandInput(args);
			if (!(bash instanceof type.errors)) return { tool: "bash", args: { command: bash.command } };
			break;
		}
		case "read":
			if (!(read instanceof type.errors)) {
				const start = read.offset ?? 1;
				const selector =
					read.offset === undefined && read.limit === undefined
						? ""
						: `:${start}-${read.limit === undefined ? "" : start + read.limit - 1}`;
				return { tool: "read", args: { path: `${read.path}${selector}` } };
			}
			break;
		case "ls":
			if (!(read instanceof type.errors)) return { tool: "read", args: { path: read.path } };
			break;
		case "edit":
			if (!(read instanceof type.errors)) return { tool: "edit", args: { path: read.path } };
			break;
		case "write": {
			const write = writeInput(args);
			if (!(write instanceof type.errors))
				return { tool: "write", args: { path: write.path, content: write.content } };
			break;
		}
		case "grep":
		case "find": {
			const search = searchInput(args);
			if (!(search instanceof type.errors)) {
				return { tool: name, args: { pattern: search.pattern, ...(search.path && { path: search.path }) } };
			}
			break;
		}
	}
	return { tool: name, args };
}

function textOf(content: string | readonly unknown[] | undefined): string {
	if (typeof content === "string") return content;
	return (content ?? [])
		.map(part => {
			const text = textPart(part);
			return text instanceof type.errors ? "" : text.text;
		})
		.join("");
}

function decode<T>(schema: (data: unknown) => T | InstanceType<typeof type.errors>, data: unknown, what: string): T {
	const decoded = schema(data);
	if (decoded instanceof type.errors) throw new Error(`pi's ${what} did not read as expected: ${decoded.summary}`);
	return decoded;
}

interface Turn {
	id: string;
	/** The prompt that starts the turn, until pi tells its message: then it took it. */
	prompt?: { id: string; taken: PromiseWithResolvers<void> };
	stopping: boolean;
	reason?: TurnEndReason;
	error?: string;
}

class PiAgent implements Agent {
	readonly kind = "pi";
	readonly name = "pi";
	readonly capabilities = CAPABILITIES;
	readonly #start: AgentStart;
	readonly #binary: string;
	#client: PiClient | undefined;
	#conversation: string | undefined;
	#turn: Turn | undefined;
	/** The user's messages the conversation holds: a turn is named by the number of its first. */
	#typed = 0;
	/** Steers pi took into its queue and has not told yet, oldest first. */
	readonly #steers: { id: string; resolve(taken: boolean): void }[] = [];
	readonly #asks = new Map<string, (reply: AgentReply) => void>();
	/** Calls running: the output told so far, and the file an edit or a write changes. */
	readonly #calls = new Map<string, { output: string; path?: string }>();
	/** Turn ends and usage wait for pi's stats; events after them stay in order. */
	#work: Promise<void> = Promise.resolve();

	constructor(start: AgentStart, binary: string) {
		this.#start = start;
		this.#binary = binary;
	}

	#emit(event: AgentEvent): void {
		this.#start.onEvent(event);
	}

	#open(): PiClient {
		if (!this.#client) throw new Error("No conversation is open");
		return this.#client;
	}

	#run(args: readonly string[], live: boolean): PiClient {
		return new PiClient({
			binary: this.#binary,
			cwd: this.#start.cwd,
			args,
			onEvent: live ? event => this.#queue(() => this.#receive(event)) : () => {},
			onUiRequest: live ? request => this.#queue(() => this.#ask(request)) : () => {},
		});
	}

	#queue(work: () => Promise<void> | void): void {
		this.#work = this.#work.then(work).catch(error => {
			this.#emit({ type: "notice", level: "error", message: `pi: ${String(error)}` });
		});
	}

	async open(conversation: string | undefined, settings: AgentSettings): Promise<AgentConversation> {
		await this.close();
		const client = this.#run(conversation ? ["--session", conversation] : [], true);
		this.#client = client;
		const state = decode(piState, await client.request({ type: "get_state" }), "state");
		this.#conversation = state.sessionId;
		await this.configure(settings);
		const held = decode(piForkMessages, await client.request({ type: "get_fork_messages" }), "messages");
		this.#typed = held.messages.length;
		const now = decode(piState, await client.request({ type: "get_state" }), "state");
		return {
			id: now.sessionId,
			...(now.model && { model: `${now.model.provider}/${now.model.id}` }),
			...(now.thinkingLevel && { effort: now.thinkingLevel }),
			inputs: held.messages.map(message => ({ text: message.text })),
		};
	}

	async prompt(input: AgentInput): Promise<void> {
		const client = this.#open();
		if (this.#turn) throw new Error("pi is in a turn; steer it or wait for its end");
		const turn: Turn = {
			id: String(this.#typed + 1),
			prompt: { id: input.id, taken: Promise.withResolvers<void>() },
			stopping: false,
		};
		this.#turn = turn;
		try {
			await client.request({
				type: "prompt",
				message: input.text,
				...(input.images && { images: [...input.images] }),
			});
		} catch (error) {
			if (this.#turn === turn) this.#turn = undefined;
			throw error;
		}
		await turn.prompt?.taken.promise;
	}

	async steer(input: AgentInput): Promise<boolean> {
		const client = this.#open();
		if (!this.#turn) return false;
		const { promise, resolve } = Promise.withResolvers<boolean>();
		await client.request({ type: "steer", message: input.text, ...(input.images && { images: [...input.images] }) });
		this.#steers.push({ id: input.id, resolve });
		return promise;
	}

	async stop(): Promise<void> {
		const turn = this.#turn;
		if (!turn || !this.#client) return;
		turn.stopping = true;
		// Steers still queued are not taken: they go back to the session, then the run stops.
		await this.#client.request({ type: "clear_queue" });
		for (const steer of this.#steers.splice(0)) steer.resolve(false);
		await this.#client.request({ type: "abort" });
	}

	answer(request: string, reply: AgentReply): void {
		const ask = this.#asks.get(request);
		if (!ask) return;
		this.#asks.delete(request);
		ask(reply);
	}

	async configure(settings: AgentSettings): Promise<void> {
		const client = this.#open();
		if (settings.model) {
			const slash = settings.model.indexOf("/");
			await client.request({
				type: "set_model",
				provider: settings.model.slice(0, slash),
				modelId: settings.model.slice(slash + 1),
			});
		}
		if (settings.effort) await client.request({ type: "set_thinking_level", level: settings.effort });
	}

	async models(): Promise<readonly AgentModel[]> {
		const client = this.#open();
		const [models, levels, state] = await Promise.all([
			client.request({ type: "get_available_models" }),
			client.request({ type: "get_available_thinking_levels" }),
			client.request({ type: "get_state" }),
		]);
		const current = decode(piState, state, "state").model;
		const currentLevels = decode(piLevels, levels, "thinking levels").levels.filter(level => level !== "off");
		return decode(piModels, models, "models").models.map(model => {
			const isCurrent = current?.provider === model.provider && current.id === model.id;
			return {
				id: `${model.provider}/${model.id}`,
				name: model.name ?? model.id,
				efforts: isCurrent ? currentLevels : model.reasoning ? REASONING_LEVELS : [],
				images: model.input?.includes("image") ?? false,
				isDefault: isCurrent,
			};
		});
	}

	async commands(): Promise<readonly AgentCommand[]> {
		const { commands } = decode(piCommands, await this.#open().request({ type: "get_commands" }), "commands");
		return commands.map(command => ({
			name: command.name,
			...(command.description && { description: command.description }),
		}));
	}

	async compact(): Promise<void> {
		await this.#open().request({ type: "compact" });
	}

	async fork(turn: string | undefined): Promise<string> {
		const conversation = this.#conversation;
		if (!conversation) throw new Error("No conversation is open");
		// pi forks the process it runs in onto the copy: a second one does it, and this one stays.
		const copy = this.#run(["--session", conversation], false);
		try {
			const held = decode(piForkMessages, await copy.request({ type: "get_fork_messages" }), "messages");
			// The copy holds everything before the user's message that follows the turn.
			const next = turn === undefined ? undefined : held.messages[Number(turn)];
			if (next) await copy.request({ type: "fork", entryId: next.entryId });
			else await copy.request({ type: "clone" });
			return decode(piState, await copy.request({ type: "get_state" }), "state").sessionId;
		} finally {
			await copy.close();
		}
	}

	async rewind(): Promise<void> {
		throw new Error("pi cannot go back to a turn in place");
	}

	async close(): Promise<void> {
		for (const request of this.#asks.keys()) this.answer(request, { type: "cancel" });
		const client = this.#client;
		this.#client = undefined;
		if (this.#turn) this.#endTurn("stopped", undefined);
		for (const steer of this.#steers.splice(0)) steer.resolve(false);
		await client?.close();
	}

	#ask(request: PiUiRequest): void {
		const title = request.title ?? request.message ?? "pi asks";
		switch (request.method) {
			case "notify":
				this.#emit({
					type: "notice",
					level: request.notifyType === "error" ? "error" : request.notifyType === "warning" ? "warning" : "info",
					message: request.message ?? title,
				});
				return;
			case "select":
			case "confirm":
			case "input":
			case "editor":
				break;
			default:
				return;
		}
		const options =
			request.method === "select"
				? (request.options ?? []).map(label => ({ label }))
				: request.method === "confirm"
					? [{ label: "Yes" }, { label: "No" }]
					: [];
		this.#emit({
			type: "question",
			request: request.id,
			questions: [
				{
					id: request.id,
					header: title,
					question: request.message ?? title,
					options,
					multiple: false,
					other: options.length === 0,
					secret: false,
				},
			],
		});
		const client = this.#client;
		this.#asks.set(request.id, reply => {
			const value = reply.type === "answers" ? reply.answers[request.id]?.[0] : undefined;
			void client?.answer(
				request.id,
				value === undefined
					? { cancelled: true }
					: request.method === "confirm"
						? { confirmed: value === "Yes" }
						: { value },
			);
		});
	}

	async #receive(event: PiClientEvent): Promise<void> {
		switch (event.type) {
			case "fault":
				this.#emit({
					type: "notice",
					level: "error",
					message: `pi said something Omoi could not read (${event.frame}): ${event.problem}`,
				});
				return;
			case "exit": {
				const error = event.code === 0 ? undefined : event.stderr || `pi exited with code ${event.code}`;
				if (!this.#client) return;
				this.#client = undefined;
				if (this.#turn) this.#endTurn("failed", error ?? "pi ended during the turn");
				for (const steer of this.#steers.splice(0)) steer.resolve(false);
				this.#emit({ type: "exit", ...(error && { error }) });
				return;
			}
			default:
				await this.#event(event);
		}
	}

	async #event(event: PiEvent): Promise<void> {
		const turn = this.#turn;
		switch (event.type) {
			case "agent_start":
				// A run of steers left queued when the last one ended.
				if (!turn) {
					this.#turn = { id: String(this.#typed + 1), stopping: false };
					this.#emit({ type: "turn_start", turn: this.#turn.id });
				}
				return;
			case "message_end": {
				const { message } = event;
				if (message.role === "user") {
					// pi took the prompt: the turn begins here, the user's message first.
					const prompt = turn?.prompt;
					if (turn && prompt) {
						turn.prompt = undefined;
						this.#typed++;
						this.#emit({ type: "turn_start", turn: turn.id });
						this.#emit({ type: "input", id: prompt.id });
						prompt.taken.resolve();
						return;
					}
					const steer = this.#steers.shift();
					if (!steer) return;
					this.#typed++;
					this.#emit({ type: "input", id: steer.id });
					steer.resolve(true);
					return;
				}
				if (message.role !== "assistant") return;
				const usage = message.usage;
				if (usage) {
					this.#emit({
						type: "usage",
						spent: {
							input: usage.input,
							output: usage.output,
							cacheRead: usage.cacheRead ?? 0,
							cacheWrite: usage.cacheWrite ?? 0,
						},
						...(usage.cost?.total !== undefined && { cost: usage.cost.total }),
					});
				}
				if (!turn) return;
				if (message.stopReason === "aborted") turn.reason = "stopped";
				else if (message.stopReason === "length") turn.reason = "length";
				else if (message.stopReason === "error") {
					turn.reason = "failed";
					turn.error = message.errorMessage;
				} else turn.reason = undefined;
				return;
			}
			case "message_update": {
				const { type: kind, delta } = event.assistantMessageEvent;
				if (!delta) return;
				if (kind === "text_delta") this.#emit({ type: "text", delta });
				else if (kind === "thinking_delta") this.#emit({ type: "thinking", delta });
				return;
			}
			case "tool_execution_start": {
				const call = ompTool(event.toolName, event.args ?? {});
				const path = call.tool === "edit" || call.tool === "write" ? call.args.path : undefined;
				this.#calls.set(event.toolCallId, { output: "", ...(typeof path === "string" && { path }) });
				this.#emit({ type: "tool_start", call: event.toolCallId, ...call });
				return;
			}
			case "tool_execution_update": {
				const output = textOf(event.partialResult?.content);
				const call = this.#calls.get(event.toolCallId);
				if (call && output.length > call.output.length && output.startsWith(call.output)) {
					this.#emit({ type: "tool_output", call: event.toolCallId, delta: output.slice(call.output.length) });
					call.output = output;
				}
				return;
			}
			case "tool_execution_end": {
				const path = this.#calls.get(event.toolCallId)?.path;
				this.#calls.delete(event.toolCallId);
				// pi's edit tells its change as a unified patch.
				const patch = patched(event.result?.details);
				this.#emit({
					type: "tool_end",
					call: event.toolCallId,
					output: textOf(event.result?.content),
					isError: event.isError ?? false,
					...(path &&
						!(patch instanceof type.errors) && {
							changes: [{ path, kind: "update" as const, diff: patch.patch }],
						}),
				});
				return;
			}
			case "compaction_start":
				this.#emit({ type: "compaction", phase: "start" });
				return;
			case "compaction_end":
				this.#emit({ type: "compaction", phase: "end" });
				if (event.errorMessage) this.#emit({ type: "notice", level: "warning", message: event.errorMessage });
				return;
			case "auto_retry_start":
				this.#emit({
					type: "notice",
					level: "warning",
					message: `pi retries (${event.attempt} of ${event.maxAttempts})${event.errorMessage ? `: ${event.errorMessage}` : ""}`,
				});
				return;
			case "agent_settled": {
				if (!turn) return;
				const stats = await this.#client?.request({ type: "get_session_stats" });
				const context = stats === undefined ? undefined : piStats(stats);
				const usage = context instanceof type.errors ? undefined : context?.contextUsage;
				if (usage) {
					this.#emit({
						type: "usage",
						...(usage.tokens != null && { contextTokens: usage.tokens }),
						contextWindow: usage.contextWindow,
					});
				}
				this.#endTurn(turn.stopping ? "stopped" : (turn.reason ?? "done"), turn.error);
				return;
			}
			case "agent_end":
				return;
		}
	}

	#endTurn(reason: TurnEndReason, error: string | undefined): void {
		const turn = this.#turn;
		if (!turn) return;
		this.#turn = undefined;
		if (turn.prompt) {
			// It never began: the prompt's caller hears why.
			turn.prompt.taken.reject(new Error(error ?? "pi ended before it took the prompt"));
			return;
		}
		for (const request of this.#asks.keys()) {
			this.#emit({ type: "request_closed", request });
			this.answer(request, { type: "cancel" });
		}
		this.#calls.clear();
		this.#emit({ type: "turn_end", turn: turn.id, reason, ...(error && { error }) });
	}
}
