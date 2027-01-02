/**
 * RPC commands that need only the session: state, models, queue, compaction, subagents, messages, accounts.
 * Headless RPC mode and the remote host of a live terminal session answer them here. What depends on who owns
 * the screen (prompting, session changes, goals, dialogs, voice) stays with each of them.
 */
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { getOAuthProviders, isLoginListed } from "@oh-my-pi/pi-ai/oauth";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { toError } from "@oh-my-pi/pi-utils";
import {
	type WordCompletionEngine,
	type WordCompletionMethod,
	type WordCompletionQuery,
	wordCompletionQuery,
} from "../view-model/prompt/word-completion";
import { requestTextPrediction, textPredictionBackend } from "../../predict/client";
import type { AgentSession } from "../../session/agent-session";
import type { RestoredQueuedMessage } from "../../session/agent-session-types";
import type { SessionEntry, SessionTreeNode } from "../../session/session-entries";
import { CACHE_WARMING_MODES } from "../../session/cache-warmer";
import { probeSessionLeases } from "../../session/session-storage";
import { buildAvailableSlashCommands } from "../../slash-commands/available-commands";
import { listLogoutAccounts, logoutCredential } from "../../slash-commands/helpers/logout";
import { canTurnThinkingOff } from "../../thinking/levels";
import { selectRpcEntries } from "./rpc-compat";
import { calculateTokensPerSecond } from "../../utils/token-rate";
import { cfgSpellingAutocomplete } from "../settings";
import { compactEntry, isCompactable } from "../../remote/compact";
import { pageRpcHistory, pageRpcMessages, RPC_MESSAGES_PAGE_BUSY_ERROR, RpcMessagesPageError } from "./rpc-messages";
import { DEFAULT_MODEL_PICKER_LIMIT, RpcModelPicker } from "./rpc-model-picker";
import type { RpcSessionEventForwarder } from "./rpc-session-events";
import { isSessionSettled } from "../../session/session-settle";
import {
	handleRpcCancelSubagent,
	handleRpcSteerSubagent,
	readRpcSubagentTranscript,
	type RpcSubagentRegistry,
} from "./rpc-subagents";
import type {
	RpcCommand,
	RpcRemoveQueuedMessageResult,
	RpcResponse,
	RpcSessionState,
	RpcSessionStatus,
	RpcSubagentSubscriptionLevel,
} from "./rpc-types";
import { requireSwitched } from "../../session/model-switch";
import { encodedBytes } from "./rpc-frame";
import type { RpcScheduledTurnProbe } from "./rpc-session-settle";

const RPC_SESSION_COMMANDS = [
	"remove_queued_message",
	"promote_queued_message",
	"abort_branch_summary",
	"set_label",
	"get_state",
	"get_status",
	"set_fast_mode",
	"set_slow_mode",
	"get_available_commands",
	"get_entries",
	"get_history_page",
	"get_entry",
	"get_tree",
	"set_todos",
	"set_subagent_subscription",
	"set_event_filter",
	"get_subagents",
	"get_subagent_messages",
	"cancel_subagent",
	"steer_subagent",
	"set_model",
	"cycle_model",
	"get_available_models",
	"get_model_picker",
	"set_thinking_level",
	"cycle_thinking_level",
	"get_available_thinking_levels",
	"set_steering_mode",
	"set_follow_up_mode",
	"set_interrupt_mode",
	"compact",
	"set_auto_compaction",
	"set_cache_warming",
	"set_auto_retry",
	"abort_retry",
	"bash",
	"abort_bash",
	"get_session_stats",
	"get_session_lease",
	"export_html",
	"get_branch_messages",
	"get_last_assistant_text",
	"set_session_name",
	"name_session",
	"handoff",
	"get_messages",
	"get_messages_page",
	"get_login_providers",
	"get_logout_accounts",
	"logout",
	"predict_word",
	"predict_word_feedback",
] as const satisfies readonly RpcCommand["type"][];

export type RpcSessionCommand = Extract<RpcCommand, { type: (typeof RPC_SESSION_COMMANDS)[number] }>;

const SESSION_COMMAND_TYPES: ReadonlySet<string> = new Set(RPC_SESSION_COMMANDS);

export function isRpcSessionCommand(command: RpcCommand): command is RpcSessionCommand {
	return SESSION_COMMAND_TYPES.has(command.type);
}

export function rpcSuccess<T extends RpcCommand["type"]>(
	id: string | undefined,
	command: T,
	data?: object | null,
): RpcResponse {
	if (data === undefined) return { id, type: "response", command, success: true } as RpcResponse;
	return { id, type: "response", command, success: true, data } as RpcResponse;
}

export function rpcError(id: string | undefined, command: string, message: string, code?: string): RpcResponse {
	return { id, type: "response", command, success: false, error: message, ...(code ? { code } : {}) };
}

const INVALID_TEXT_CURSOR_ERROR = "cursor must be an integer UTF-16 offset within text";

function isTextCursor(text: unknown, cursor: unknown): text is string {
	return (
		typeof text === "string" &&
		typeof cursor === "number" &&
		Number.isInteger(cursor) &&
		cursor >= 0 &&
		cursor <= text.length
	);
}

/**
 * Composer ghost-text query at a UTF-16 cursor offset, gated like the TUI
 * editor's: only at the end of a line, and only for a prose word.
 */
function wordQueryAt(text: string, cursor: number): WordCompletionQuery | undefined {
	if (cursor < text.length && text[cursor] !== "\n") return undefined;
	const lines = text.split("\n");
	let cursorLine = 0;
	let lineStart = 0;
	while (lineStart + lines[cursorLine]!.length < cursor) lineStart += lines[cursorLine++]!.length + 1;
	return wordCompletionQuery(lines, cursorLine, cursor - lineStart);
}

interface QueuedWordPrediction {
	engine: WordCompletionEngine;
	query: WordCompletionQuery;
	resolve(suffix: string | null): void;
	reject(error: unknown): void;
}

/**
 * `predict_word` answers for one RPC session, with the TUI provider's flow
 * control: one engine request in flight, and a newer request replaces the one
 * waiting behind it (the replaced request answers `null`), so a burst of
 * typing costs the shared daemon at most two inferences.
 */
export class RpcWordPredictor {
	#busy = false;
	#queued: QueuedWordPrediction | undefined;
	readonly #request: typeof requestTextPrediction;

	/** `request` is a test seam. */
	constructor(request: typeof requestTextPrediction = requestTextPrediction) {
		this.#request = request;
	}

	/**
	 * Ghost-text suffix for the word ending at `cursor`, or `null` when the
	 * engine is off, nothing applies, or a newer request superseded this one.
	 * Rejects when the prediction daemon cannot answer.
	 */
	predict(method: WordCompletionMethod, text: string, cursor: number): Promise<string | null> {
		if (method === "off") return Promise.resolve(null);
		const query = wordQueryAt(text, cursor);
		if (!query) return Promise.resolve(null);
		if (!this.#busy) return this.#run(method, query);
		this.#queued?.resolve(null);
		const { promise, resolve, reject } = Promise.withResolvers<string | null>();
		this.#queued = { engine: method, query, resolve, reject };
		return promise;
	}

	async #run(engine: WordCompletionEngine, query: WordCompletionQuery): Promise<string | null> {
		this.#busy = true;
		try {
			const { suggestion } = await this.#request(engine, query.before, query.prefix);
			return suggestion?.suffix || null;
		} finally {
			this.#busy = false;
			const next = this.#queued;
			this.#queued = undefined;
			if (next) void this.#run(next.engine, next.query).then(next.resolve, next.reject);
		}
	}
}

export type RpcQueueModeCommand = Extract<
	RpcCommand,
	{ type: "set_steering_mode" } | { type: "set_follow_up_mode" } | { type: "set_interrupt_mode" }
>;

/** `entry` whole, as a client outside the process gets it. */
function fullEntry(session: AgentSession, entry: SessionEntry): SessionEntry {
	return session.taken.published(session.sessionManager.entryForReader(entry));
}

/** The tree as a reader outside the session gets it: numbers of messages only where they are told (CONTRACT 3c). */
function publishedTree(session: AgentSession, nodes: SessionTreeNode[]): SessionTreeNode[] {
	return nodes.map(node => ({
		...node,
		entry: fullEntry(session, node.entry),
		children: publishedTree(session, node.children),
	}));
}

/**
 * Applies a queue-mode RPC command to the calling session only. Owns the
 * `persist: false` contract (#11555) in one place so no dispatcher arm can
 * silently restore machine-global writes.
 */
export function applyRpcQueueModeCommand(session: AgentSession, command: RpcQueueModeCommand): void {
	switch (command.type) {
		case "set_steering_mode":
			session.setSteeringMode(command.mode, false);
			break;
		case "set_follow_up_mode":
			session.setFollowUpMode(command.mode, false);
			break;
		case "set_interrupt_mode":
			session.setInterruptMode(command.mode, false);
			break;
	}
}

/**
 * Build the `remove_queued_message` (or `remove_waiting_message`) response within `maxBytes`. The message is already removed,
 * so an oversized response must not become a transport-limit error that loses it: its images are
 * omitted instead (`imagesDropped`).
 */
export function fitRemoveQueuedMessageResponse(
	id: string | undefined,
	removed: RestoredQueuedMessage | undefined,
	maxBytes: number,
	command: "remove_queued_message" | "remove_waiting_message" = "remove_queued_message",
): RpcResponse {
	const response = (data: RpcRemoveQueuedMessageResult): RpcResponse =>
		command === "remove_waiting_message"
			? { id, type: "response", command, success: true, data }
			: { id, type: "response", command, success: true, data };
	if (!removed?.images) return response({ removed: removed !== undefined });
	const full = response({ removed: true, images: removed.images });
	return encodedBytes(full) <= maxBytes ? full : response({ removed: true, imagesDropped: true });
}

/**
 * RPC's model selection (`set_model`, `open_session`/`switch_session` with a model): the session's
 * one switch, directly, with no compact-first pass; the target's own maintenance handles the
 * context. A switch the session keeps (a later selection superseded it) is an error to the client.
 */
export async function selectRpcModel(
	session: Pick<AgentSession, "selectModel">,
	model: Model,
	role?: string,
): Promise<void> {
	requireSwitched(await session.selectModel({ kind: "model", model, ...(role ? { role } : {}) }, false));
}

export type RpcModelLookupSession = Pick<AgentSession, "getAvailableModels" | "modelRegistry">;

/**
 * The available model with exactly this provider and id. Models missing from
 * the current catalog wait for in-flight background discovery first: on cold
 * start, discovery-backed providers (proxy / ollama / etc.) populate seconds
 * after session ready. Catalog hits skip the wait, so the RPC queue is not
 * stalled behind unrelated discovery.
 */
export async function findRpcModel(session: RpcModelLookupSession, provider: string, modelId: string) {
	const find = () => session.getAvailableModels().find(m => m.provider === provider && m.id === modelId);
	const model = find();
	if (model) return model;
	await session.modelRegistry.awaitBackgroundRefresh();
	return find();
}

function isSubagentSubscriptionLevel(value: unknown): value is RpcSubagentSubscriptionLevel {
	return value === "off" || value === "progress" || value === "events";
}

function pageErrorResponse(id: string | undefined, command: string, error: unknown): RpcResponse {
	return rpcError(id, command, toError(error).message, error instanceof RpcMessagesPageError ? error.code : undefined);
}

export interface RpcSessionCommandsOptions {
	/** Absent when the session has no subagent bus: subagent commands then fail. */
	subagents: RpcSubagentRegistry | undefined;
	/** The client's event stream, which `set_event_filter` narrows. */
	events: RpcSessionEventForwarder;
	/** Largest response the client's transport carries in one piece. */
	maxIntactFrameBytes: () => number;
	/** Goal work a state report waits for, and a goal turn that is about to start. */
	goal: { settled(): Promise<void>; turnScheduled: RpcScheduledTurnProbe };
}

/** Answers {@link RpcSessionCommand}s for one client of one session. */
export class RpcSessionCommands {
	readonly #session: AgentSession;
	readonly #subagents: RpcSubagentRegistry | undefined;
	readonly #events: RpcSessionEventForwarder;
	readonly #maxIntactFrameBytes: () => number;
	readonly #goal: RpcSessionCommandsOptions["goal"];
	readonly #modelPicker: RpcModelPicker;
	readonly #wordPredictor = new RpcWordPredictor();

	constructor(session: AgentSession, options: RpcSessionCommandsOptions) {
		this.#session = session;
		this.#subagents = options.subagents;
		this.#events = options.events;
		this.#maxIntactFrameBytes = options.maxIntactFrameBytes;
		this.#goal = options.goal;
		this.#modelPicker = new RpcModelPicker(session);
	}

	/** The session as a client shows it. */
	status(): RpcSessionStatus {
		const session = this.#session;
		const queuedMessages = session.getQueuedMessages();
		return {
			model: session.model,
			thinkingLevel: session.thinkingLevel,
			configuredThinkingLevel: session.configuredThinkingLevel(),
			thinkingLevels: session.getAvailableEffortSelectors(),
			isStreaming: session.isStreaming,
			isCompacting: session.isCompacting,
			steeringMode: session.steeringMode,
			followUpMode: session.followUpMode,
			interruptMode: session.interruptMode,
			sessionFile: session.sessionFile,
			sessionId: session.sessionManager.getSessionId(),
			sessionName: session.sessionName,
			cwd: session.sessionManager.getCwd(),
			autoCompactionEnabled: session.autoCompactionEnabled,
			queuedMessageCount: session.queuedMessageCount,
			hasPendingAsyncWork: session.wakeSources !== undefined,
			// A scheduled goal continuation will start a turn: not settled.
			isSettled: isSessionSettled(session, this.#goal.turnScheduled),
			queuedMessages: {
				steering: [...queuedMessages.steering],
				followUp: [...queuedMessages.followUp],
				liveSteered: queuedMessages.liveSteered,
			},
			todoPhases: session.getTodoPhases(),
			fastModeEnabled: session.isFastModeEnabled(),
			tokensPerSecond: calculateTokensPerSecond(session.messages, session.isStreaming),
			fastModeActive: session.isFastModeActive(),
			slowModeSupported: session.isSlowModeSupported(),
			slowModeEnabled: session.isSlowModeEnabled(),
			slowModeScope: session.getSlowModeScope(),
			usageLimit: session.getUsageLimitState(),
			messageCount: session.messages.length,
			contextUsage: session.getContextUsage(),
			goal: session.getGoalModeState() ?? null,
		};
	}

	async handle(command: RpcSessionCommand): Promise<RpcResponse> {
		const session = this.#session;
		const id = command.id;

		switch (command.type) {
			case "remove_queued_message": {
				if (typeof command.message !== "string") {
					return rpcError(id, "remove_queued_message", "message must be a string");
				}
				if (command.queue !== "steering" && command.queue !== "followUp") {
					return rpcError(id, "remove_queued_message", 'queue must be "steering" or "followUp"');
				}
				return fitRemoveQueuedMessageResponse(
					id,
					session.takeQueuedMessage(command.message, command.queue),
					this.#maxIntactFrameBytes(),
				);
			}

			case "promote_queued_message": {
				if (typeof command.message !== "string") {
					return rpcError(id, "promote_queued_message", "message must be a string");
				}
				return rpcSuccess(id, "promote_queued_message", {
					promoted: session.promoteQueuedMessage(command.message),
				});
			}

			case "abort_branch_summary": {
				session.abortBranchSummary();
				return rpcSuccess(id, "abort_branch_summary");
			}

			case "set_label": {
				if (typeof command.entryId !== "string") return rpcError(id, "set_label", "entryId must be a string");
				if (command.label !== undefined && typeof command.label !== "string") {
					return rpcError(id, "set_label", "label must be a string");
				}
				session.sessionManager.appendLabelChange(command.entryId, command.label);
				return rpcSuccess(id, "set_label");
			}

			case "get_status": {
				await this.#goal.settled();
				return rpcSuccess(id, command.type, this.status());
			}

			case "get_state": {
				// A goal exit triggered by the last turn restores tools asynchronously; report after it.
				await this.#goal.settled();
				const state: RpcSessionState = {
					...this.status(),
					systemPrompt: session.systemPrompt,
					dumpTools: session.agent.state.tools.map(tool => ({
						name: tool.name,
						description: tool.description,
						parameters: toolWireSchema(tool),
						examples: tool.examples,
					})),
				};
				return rpcSuccess(id, "get_state", state);
			}

			case "set_fast_mode": {
				const supported = session.setFastMode(command.enabled);
				if (command.enabled && !supported) {
					return rpcError(id, "set_fast_mode", "Fast mode is unavailable for the current model.");
				}
				return rpcSuccess(id, "set_fast_mode", {
					enabled: session.isFastModeEnabled(),
					active: session.isFastModeActive(),
				});
			}

			case "set_slow_mode": {
				// A truthy non-boolean must not flip a persisted global setting.
				if (typeof command.enabled !== "boolean") {
					return rpcError(id, "set_slow_mode", "set_slow_mode requires boolean enabled");
				}
				const supported = session.setSlowMode(command.enabled);
				if (command.enabled && !supported) {
					return rpcError(id, "set_slow_mode", "Slow mode is unavailable for the current model.");
				}
				return rpcSuccess(id, "set_slow_mode", { enabled: session.isSlowModeEnabled() });
			}

			case "get_available_commands": {
				return rpcSuccess(id, "get_available_commands", { commands: await buildAvailableSlashCommands(session) });
			}

			case "get_entries": {
				try {
					const selected = selectRpcEntries(
						session.sessionManager.getEntries(),
						session.sessionManager.getLeafId(),
						command.since,
					);
					return rpcSuccess(id, "get_entries", {
						...selected,
						entries: selected.entries.map(entry => fullEntry(session, entry)),
					});
				} catch (err) {
					return rpcError(id, "get_entries", err instanceof Error ? err.message : String(err), "unknown_since");
				}
			}

			case "get_history_page": {
				try {
					const { sessionManager } = session;
					const page = pageRpcHistory(sessionManager, {
						before: command.before,
						limit: command.limit,
						// A compact entry has no frames to read from disk.
						whole: command.compact ? undefined : entry => sessionManager.entryForReader(entry),
					});
					const entries = page.entries.map(entry => session.taken.published(entry));
					return rpcSuccess(id, command.type, {
						...page,
						entries: command.compact ? entries.map(entry => compactEntry(entry)) : entries,
					});
				} catch (pageError) {
					return pageErrorResponse(id, command.type, pageError);
				}
			}

			case "get_entry": {
				const entry = session.sessionManager.getEntry(command.entryId);
				if (!entry) return rpcError(id, command.type, `Entry ${command.entryId} not found`, "entry_not_found");
				return rpcSuccess(id, command.type, { entry: fullEntry(session, entry) });
			}

			case "get_tree": {
				return rpcSuccess(id, "get_tree", {
					tree: publishedTree(session, session.sessionManager.getTree()),
					leafId: session.sessionManager.getLeafId(),
				});
			}

			case "set_todos": {
				session.commitTodoPhases(command.phases);
				const phases = session.getTodoPhases();
				return rpcSuccess(id, "set_todos", { todoPhases: phases });
			}

			case "set_subagent_subscription": {
				if (!this.#subagents) {
					return rpcError(id, "set_subagent_subscription", "Subagent event bus is unavailable");
				}
				if (!isSubagentSubscriptionLevel(command.level)) {
					return rpcError(
						id,
						"set_subagent_subscription",
						`Invalid subagent subscription level: ${String(command.level)}`,
					);
				}
				this.#subagents.setSubscriptionLevel(command.level);
				return rpcSuccess(id, "set_subagent_subscription", { level: this.#subagents.getSubscriptionLevel() });
			}

			case "set_event_filter": {
				const events = command.events;
				if (
					events !== null &&
					(!Array.isArray(events) || !events.every(event => typeof event === "string" && event.length > 0))
				) {
					return rpcError(
						id,
						"set_event_filter",
						"events must be null or an array of non-empty event type strings",
					);
				}
				const messageUpdates = command.messageUpdates === undefined ? "full" : command.messageUpdates;
				if (messageUpdates !== "full" && messageUpdates !== "delta") {
					return rpcError(id, "set_event_filter", 'messageUpdates must be "full" or "delta"');
				}
				return rpcSuccess(id, "set_event_filter", {
					events: this.#events.setFilter(events, messageUpdates),
					messageUpdates,
				});
			}

			case "get_subagents": {
				if (!this.#subagents) {
					return rpcError(id, "get_subagents", "Subagent event bus is unavailable");
				}
				return rpcSuccess(id, "get_subagents", { subagents: this.#subagents.getSubagents() });
			}

			case "get_subagent_messages": {
				if (!this.#subagents) {
					return rpcError(id, "get_subagent_messages", "Subagent event bus is unavailable");
				}
				try {
					if (command.fromByte !== undefined && !Number.isFinite(command.fromByte)) {
						return rpcError(id, "get_subagent_messages", "fromByte must be a finite number");
					}
					const sessionFile = this.#subagents.resolveSessionFile(command);
					const transcript = await readRpcSubagentTranscript(sessionFile, command.fromByte);
					return rpcSuccess(
						id,
						"get_subagent_messages",
						command.compact
							? {
									...transcript,
									entries: transcript.entries.filter(isCompactable).map(entry => compactEntry(entry)),
									messages: [],
								}
							: transcript,
					);
				} catch (err) {
					return rpcError(id, "get_subagent_messages", err instanceof Error ? err.message : String(err));
				}
			}

			case "cancel_subagent": {
				if (!this.#subagents) {
					return rpcError(id, "cancel_subagent", "Subagent event bus is unavailable");
				}
				if (typeof command.subagentId !== "string" || command.subagentId.length === 0) {
					return rpcError(id, "cancel_subagent", "`subagentId` must be a non-empty string.");
				}
				try {
					const cancelled = await handleRpcCancelSubagent(this.#subagents, command.subagentId);
					return rpcSuccess(id, "cancel_subagent", { cancelled });
				} catch (err) {
					return rpcError(id, "cancel_subagent", err instanceof Error ? err.message : String(err));
				}
			}

			case "steer_subagent": {
				if (!this.#subagents) {
					return rpcError(id, "steer_subagent", "Subagent event bus is unavailable");
				}
				if (typeof command.subagentId !== "string" || command.subagentId.length === 0) {
					return rpcError(id, "steer_subagent", "`subagentId` must be a non-empty string.");
				}
				if (typeof command.message !== "string" || !command.message.trim()) {
					return rpcError(id, "steer_subagent", "`message` is required for steer_subagent.");
				}
				const failure = await handleRpcSteerSubagent(this.#subagents, command.subagentId, command.message);
				return failure ? rpcError(id, "steer_subagent", failure) : rpcSuccess(id, "steer_subagent");
			}

			case "set_model": {
				const model = await findRpcModel(session, command.provider, command.modelId);
				if (!model) {
					return rpcError(id, "set_model", `Model not found: ${command.provider}/${command.modelId}`);
				}
				await selectRpcModel(session, model, command.role);
				if (command.thinkingLevel !== undefined) session.setThinkingLevel(command.thinkingLevel);
				return rpcSuccess(id, "set_model", model);
			}

			case "cycle_model": {
				const result = await session.cycleModel("forward", { compact: false });
				if (!result) {
					return rpcSuccess(id, "cycle_model", null);
				}
				return rpcSuccess(id, "cycle_model", result);
			}

			case "get_available_models": {
				await session.modelRegistry.awaitBackgroundRefresh();
				const models = session.getAvailableModels();
				return rpcSuccess(id, "get_available_models", { models });
			}

			case "get_model_picker": {
				const limit = command.limit ?? DEFAULT_MODEL_PICKER_LIMIT;
				if (!Number.isInteger(limit) || limit < 1) {
					return rpcError(id, "get_model_picker", "`limit` must be a positive integer.");
				}
				await session.modelRegistry.awaitBackgroundRefresh();
				return rpcSuccess(id, "get_model_picker", this.#modelPicker.query(command.query ?? "", limit));
			}

			case "set_thinking_level": {
				session.setThinkingLevel(command.level);
				return rpcSuccess(id, "set_thinking_level");
			}

			case "cycle_thinking_level": {
				const level = session.cycleThinkingLevel();
				if (!level) {
					return rpcSuccess(id, "cycle_thinking_level", null);
				}
				return rpcSuccess(id, "cycle_thinking_level", { level });
			}

			case "get_available_thinking_levels": {
				// Pi-compatible discovery: the selectable levels for the live model,
				// including `off` where the model can stop thinking (the
				// effort-only helper excludes it). OMP-only `auto`/`inherit` are
				// intentionally omitted — that selector stays an OMP dialect.
				return rpcSuccess(id, "get_available_thinking_levels", {
					levels: canTurnThinkingOff(session.model)
						? [ThinkingLevel.Off, ...session.getAvailableThinkingLevels()]
						: [...session.getAvailableThinkingLevels()],
				});
			}

			case "set_steering_mode": {
				applyRpcQueueModeCommand(session, command);
				return rpcSuccess(id, "set_steering_mode");
			}

			case "set_follow_up_mode": {
				applyRpcQueueModeCommand(session, command);
				return rpcSuccess(id, "set_follow_up_mode");
			}

			case "set_interrupt_mode": {
				applyRpcQueueModeCommand(session, command);
				return rpcSuccess(id, "set_interrupt_mode");
			}

			case "compact": {
				const result = await session.compact(command.customInstructions);
				return rpcSuccess(id, "compact", result ?? null);
			}

			case "set_auto_compaction": {
				session.setAutoCompactionEnabled(command.enabled);
				return rpcSuccess(id, "set_auto_compaction");
			}

			case "set_cache_warming": {
				if (!CACHE_WARMING_MODES.includes(command.mode)) {
					return rpcError(id, "set_cache_warming", `Invalid cache warming mode: ${String(command.mode)}`);
				}
				const mode = session.setCacheWarmingMode(command.mode);
				return rpcSuccess(id, "set_cache_warming", { mode });
			}

			case "set_auto_retry": {
				session.setAutoRetryEnabled(command.enabled);
				return rpcSuccess(id, "set_auto_retry");
			}

			case "abort_retry": {
				session.abortRetry();
				return rpcSuccess(id, "abort_retry");
			}

			case "bash": {
				// Reject rather than coerce: a falsy non-boolean such as `null` would silently share the output.
				if (command.excludeFromContext !== undefined && typeof command.excludeFromContext !== "boolean") {
					return rpcError(id, "bash", "excludeFromContext must be a boolean");
				}
				const result = await session.executeBash(command.command, undefined, {
					excludeFromContext: command.excludeFromContext,
				});
				return rpcSuccess(id, "bash", result);
			}

			case "abort_bash": {
				session.abortBash();
				return rpcSuccess(id, "abort_bash");
			}

			case "get_session_stats": {
				// A resumed session's persisted subagents count toward its credits from the first call.
				await session.hydratePersistedSubagents();
				const stats = session.getSessionStats();
				return rpcSuccess(id, "get_session_stats", stats);
			}

			case "get_session_lease": {
				const { sessionIds } = command;
				if (!Array.isArray(sessionIds) || !sessionIds.every(sessionId => typeof sessionId === "string")) {
					return rpcError(id, "get_session_lease", "sessionIds must be an array of strings");
				}
				return rpcSuccess(id, "get_session_lease", probeSessionLeases(sessionIds));
			}

			case "export_html": {
				const path = await session.exportToHtml(command.outputPath);
				return rpcSuccess(id, "export_html", { path });
			}

			case "get_branch_messages": {
				const messages = session.getUserMessagesForBranching();
				return rpcSuccess(id, "get_branch_messages", { messages });
			}

			case "get_last_assistant_text": {
				const text = session.getLastAssistantText();
				return rpcSuccess(id, "get_last_assistant_text", { text });
			}

			case "set_session_name": {
				const name = command.name.trim();
				if (!name) {
					return rpcError(id, "set_session_name", "Session name cannot be empty");
				}
				const applied = await session.setSessionName(name, "user");
				if (!applied) {
					return rpcError(id, "set_session_name", "Session name cannot be empty");
				}
				return rpcSuccess(id, "set_session_name");
			}

			case "name_session": {
				const failure = await session.nameByHand(command.name, command.sessionId);
				return failure ? rpcError(id, "name_session", failure) : rpcSuccess(id, "name_session");
			}

			case "handoff": {
				await session.compact(command.customInstructions, { mode: "handoff" });
				return rpcSuccess(id, "handoff", {});
			}

			case "get_messages": {
				return rpcSuccess(id, "get_messages", {
					messages: session.messages.map(message => session.taken.publishedMessage(message)),
				});
			}

			case "get_messages_page": {
				if (session.isStreaming || session.isCompacting)
					return rpcError(id, "get_messages_page", RPC_MESSAGES_PAGE_BUSY_ERROR, "session_busy");
				const messages = session.messages.map(message => session.taken.publishedMessage(message));
				try {
					return rpcSuccess(
						id,
						"get_messages_page",
						pageRpcMessages(
							messages,
							{
								sessionId: session.sessionManager.getSessionId(),
								leafId: session.sessionManager.getLeafId(),
								messageCount: messages.length,
							},
							{ cursor: command.cursor, limit: command.limit },
						),
					);
				} catch (pageError) {
					return pageErrorResponse(id, command.type, pageError);
				}
			}

			case "get_login_providers": {
				const providers = getOAuthProviders()
					.filter(provider => isLoginListed(provider, session.modelRegistry.authStorage.credentials))
					.map(provider => ({
						id: provider.id,
						name: provider.name,
						available: provider.available,
						authenticated:
							session.modelRegistry.authStorage.keys.source(provider.storeCredentialsAs ?? provider.id) !==
							undefined,
					}));
				return rpcSuccess(id, "get_login_providers", { providers });
			}

			case "get_logout_accounts": {
				// An absent provider would list every provider's credentials.
				if (typeof command.providerId !== "string") {
					return rpcError(id, "get_logout_accounts", "providerId must be a string");
				}
				const accounts = await listLogoutAccounts(
					session.modelRegistry.authStorage,
					command.providerId,
					session.sessionId,
				);
				return rpcSuccess(id, "get_logout_accounts", { accounts });
			}

			case "logout": {
				if (typeof command.providerId !== "string" || !Number.isInteger(command.credentialId)) {
					return rpcError(id, "logout", "providerId must be a string and credentialId an integer");
				}
				const { removed, remainingSource, signOutError } = await logoutCredential(
					session,
					command.providerId,
					command.credentialId,
				);
				if (!removed) {
					return rpcError(
						id,
						"logout",
						`Credential ${command.credentialId} is not stored for ${command.providerId}`,
					);
				}
				return rpcSuccess(id, "logout", {
					remainingSource,
					...(signOutError === undefined ? {} : { signOutError }),
				});
			}

			case "predict_word": {
				if (!isTextCursor(command.text, command.cursor)) {
					return rpcError(id, "predict_word", INVALID_TEXT_CURSOR_ERROR);
				}
				try {
					const method = cfgSpellingAutocomplete.get(session.settings);
					const suffix = await this.#wordPredictor.predict(method, command.text, command.cursor);
					return rpcSuccess(id, "predict_word", { suffix });
				} catch (err: unknown) {
					return rpcError(id, "predict_word", err instanceof Error ? err.message : String(err));
				}
			}

			case "predict_word_feedback": {
				if (!isTextCursor(command.text, command.cursor)) {
					return rpcError(id, "predict_word_feedback", INVALID_TEXT_CURSOR_ERROR);
				}
				if (typeof command.suggestion !== "string" || typeof command.accepted !== "boolean") {
					return rpcError(id, "predict_word_feedback", "suggestion must be a string and accepted a boolean");
				}
				const method = cfgSpellingAutocomplete.get(session.settings);
				if (method !== "off") {
					const query = wordQueryAt(command.text, command.cursor);
					if (query) {
						textPredictionBackend(method).feedback(
							query.before,
							query.prefix,
							command.suggestion,
							command.accepted,
						);
					}
				}
				return rpcSuccess(id, "predict_word_feedback");
			}
		}
	}
}
