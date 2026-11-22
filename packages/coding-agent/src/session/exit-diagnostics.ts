import { createSyntheticToolResultMessage, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { EVAL_STATE_CONTEXT_TYPE, isEvalStateContext } from "../eval/state";
import { ASYNC_RESULT_MESSAGE_TYPE } from "./async-job-delivery";
import type { SessionEntry } from "./session-entries";

export const TOOL_EXECUTION_START_CUSTOM_TYPE = "tool_execution_start";
export const SESSION_EXIT_CUSTOM_TYPE = "session_exit";
export const SESSION_OPEN_CUSTOM_TYPE = "session_open";

/**
 * Marker a live session writes when it takes over a session file that already
 * has history. A crash writes no `session_exit`, so this is what separates one
 * process's entries from the next.
 */
export interface SessionOpenData {
	pid: number;
	/** `performance.timeOrigin` of the writing process; with `pid`, identifies it across reboots. */
	processStartedAt: number;
	recordedAt: string;
}

export function createSessionOpenData(): SessionOpenData {
	return { pid: process.pid, processStartedAt: performance.timeOrigin, recordedAt: new Date().toISOString() };
}

/**
 * Compact projection of tool-call arguments persisted with the start marker.
 * The assistant message already carries the full arguments; this exists only
 * so `appendArgumentSummary` can name the command/path in resume warnings
 * without duplicating whole argument payloads into the session JSONL.
 */
export interface ToolArgumentSummary {
	command?: string;
	path?: string;
}

/** Persisted marker written before a tool implementation starts running. */
export interface ToolExecutionStartData {
	toolCallId: string;
	toolName: string;
	args?: ToolArgumentSummary;
	intent?: string;
	startedAt: string;
}

/** Tool call left without a matching toolResult at the end of a branch. */
export interface PendingToolCallDiagnostic {
	toolCallId?: string;
	toolName: string;
	args?: unknown;
	intent?: string;
	assistantTimestamp?: number;
	startedAt?: string;
}

/** Session shutdown marker written during normal and fatal process teardown. */
export interface SessionExitData {
	reason: string;
	kind: "normal" | "signal" | "fatal" | "process_exit";
	recordedAt: string;
	pendingToolCalls?: PendingToolCallDiagnostic[];
}

interface PendingToolCallRecord extends PendingToolCallDiagnostic {
	key: string;
}

interface ToolCallContent {
	type: "toolCall";
	id?: string;
	name?: string;
	arguments?: unknown;
}

export interface AssistantModelMetadata {
	api: AssistantMessage["api"];
	provider: string;
	model: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object") return false;
	return value !== null;
}
function isPendingToolCallDiagnostic(value: unknown): value is PendingToolCallDiagnostic {
	if (!isObject(value) || typeof value.toolName !== "string") return false;
	if ("toolCallId" in value && typeof value.toolCallId !== "string") return false;
	if ("intent" in value && typeof value.intent !== "string") return false;
	if ("assistantTimestamp" in value && typeof value.assistantTimestamp !== "number") return false;
	if ("startedAt" in value && typeof value.startedAt !== "string") return false;
	return true;
}

function readPendingToolCalls(value: unknown): PendingToolCallDiagnostic[] | undefined {
	if (!Array.isArray(value) || !value.every(isPendingToolCallDiagnostic)) return undefined;
	return value;
}

function readSessionExit(entry: SessionEntry): SessionExitData | undefined {
	if (entry.type !== "custom" || entry.customType !== SESSION_EXIT_CUSTOM_TYPE || !isObject(entry.data)) {
		return undefined;
	}
	const { reason, kind, recordedAt } = entry.data;
	if (
		typeof reason !== "string" ||
		(kind !== "normal" && kind !== "signal" && kind !== "fatal" && kind !== "process_exit") ||
		typeof recordedAt !== "string"
	) {
		return undefined;
	}
	return {
		reason,
		kind,
		recordedAt,
		pendingToolCalls: readPendingToolCalls(entry.data.pendingToolCalls),
	};
}

/** Why an interrupted-turn abort record ends a turn its process never finished. */
export const INTERRUPTED_TURN_ERROR = "Previous OMP process exited before completing the turn.";

/** How exit recovery reads a branch whose last process may have died without recording its exit. */
export interface InterruptedTurnOptions {
	/**
	 * The branch's writer is gone even without a `session_exit` after its tail (a
	 * crash, SIGKILL or power loss records none): `omp --restore` says so.
	 */
	assumeExit?: boolean;
}

/** Custom messages that start a model turn when they arrive: a peer's message and a background job's result. */
const TURN_PROMPT_CUSTOM_TYPES: Readonly<Record<string, true>> = {
	"irc:incoming": true,
	[ASYNC_RESULT_MESSAGE_TYPE]: true,
};

/**
 * Whether `entry` asks the model for an answer: a user or developer message, or a
 * model-visible custom message that starts a turn ({@link TURN_PROMPT_CUSTOM_TYPES}).
 */
export function isTurnPrompt(entry: SessionEntry): boolean {
	if (entry.type === "message") return entry.message.role === "user" || entry.message.role === "developer";
	return entry.type === "custom_message" && Object.hasOwn(TURN_PROMPT_CUSTOM_TYPES, entry.customType);
}

/**
 * Whether the agent loop samples again after a reply with no tool calls: a
 * `pause_turn` stop ends the provider's response, not the turn (agent-loop
 * resamples it). Every other tool-free reply ends the loop.
 */
export function isPausedReply(message: AgentMessage): boolean {
	return (
		message.role === "assistant" &&
		message.stopReason === "stop" &&
		message.stopDetails?.type === "pause_turn" &&
		!message.content.some(isToolCallContent)
	);
}

/** A turn its process left unfinished: the assistant turn before its tail, and when the process ended. */
interface UnfinishedTurn {
	previousAssistant: AssistantMessage | undefined;
	recordedAt: string;
}

function isEvalSnapshotEntry(entry: SessionEntry): boolean {
	return entry.type === "message"
		? isEvalStateContext(entry.message)
		: entry.type === "custom_message" && entry.customType === EVAL_STATE_CONTEXT_TYPE;
}

/** An idle eval snapshot does not start a turn after a finished response. */
function findTailIndex(entries: readonly SessionEntry[]): number {
	let snapshotIndex = -1;
	let customPrompt = false;
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (!entry) continue;
		if (isEvalSnapshotEntry(entry)) {
			if (snapshotIndex < 0) snapshotIndex = i;
			continue;
		}
		if (entry.type === "custom_message") {
			if (isTurnPrompt(entry)) return i;
			if (entry.display) customPrompt = true;
			continue;
		}
		if (entry.type !== "message") continue;
		const message = entry.message;
		const finished =
			message.role === "assistant" &&
			message.stopReason === "stop" &&
			!isPausedReply(message) &&
			!message.content.some(isToolCallContent);
		return snapshotIndex >= 0 && (customPrompt || !finished) ? snapshotIndex : i;
	}
	return snapshotIndex;
}

/**
 * The turn a branch's last process left unfinished: a tail that awaits the model
 * (a prompt or tool results it never answered, tool calls without results, a
 * paused reply; see {@link isTurnPrompt} and {@link isPausedReply}) followed by a
 * process exit, recorded or (with `assumeExit`) assumed. A recorded normal exit
 * with nothing pending, a terminal assistant reply, and tool results that close an
 * aborted or failed turn leave nothing unfinished.
 */
function findUnfinishedTurn(
	entries: readonly SessionEntry[],
	options?: InterruptedTurnOptions,
): UnfinishedTurn | undefined {
	let exitIndex = -1;
	let exit: SessionExitData | undefined;
	for (let index = entries.length - 1; index >= 0; index--) {
		const candidate = readSessionExit(entries[index]!);
		if (!candidate) continue;
		exitIndex = index;
		exit = candidate;
		break;
	}

	const tailIndex = findTailIndex(entries);
	if (tailIndex < 0) return undefined;
	const tailEntry = entries[tailIndex]!;
	// A custom-message prompt tail awaits an answer like a user prompt.
	const tail = tailEntry.type === "message" ? tailEntry.message : undefined;
	if (!exit || tailIndex > exitIndex) {
		if (!options?.assumeExit) return undefined;
		exit = { reason: "restore", kind: "process_exit", recordedAt: new Date().toISOString() };
	} else if (exit.kind === "normal" && !exit.pendingToolCalls?.length) {
		return undefined;
	}
	if (tail?.role === "assistant" && !tail.content.some(isToolCallContent) && !isPausedReply(tail)) return undefined;

	let previousAssistant: AssistantMessage | undefined;
	for (let index = tailIndex; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		previousAssistant = entry.message;
		break;
	}
	if (
		tail?.role === "toolResult" &&
		(previousAssistant?.stopReason === "error" || previousAssistant?.stopReason === "aborted")
	) {
		return undefined;
	}
	return { previousAssistant, recordedAt: exit.recordedAt };
}

/** Whether `message` is the record exit recovery closed an unfinished turn with. */
export function isInterruptedTurnAbort(message: AgentMessage): boolean {
	return (
		message.role === "assistant" &&
		message.stopReason === "aborted" &&
		message.errorMessage === INTERRUPTED_TURN_ERROR
	);
}

/**
 * Whether `/recover` (and so `omp --restore`) has a turn to go on with on this branch:
 * one its last process left unfinished ({@link findUnfinishedTurn}, the exit assumed),
 * or one exit recovery already closed that nothing followed, not even a normal exit.
 * A normal exit only rules that out when no message or prompt ({@link isTurnPrompt})
 * came after it.
 */
export function hasRestorableTurn(entries: readonly SessionEntry[]): boolean {
	const tailIndex = findTailIndex(entries);
	for (let i = entries.length - 1; i > tailIndex; i--) {
		const entry = entries[i];
		if (entry && readSessionExit(entry)?.kind === "normal") return false;
	}
	const tail = entries[tailIndex];
	if (tail?.type === "message" && isInterruptedTurnAbort(tail.message)) {
		if (tail.message.role !== "assistant" || tail.message.completedAt !== undefined) return true;
		for (let i = tailIndex - 1; i >= 0; i--) {
			const entry = entries[i];
			if (!entry || (entry.type !== "message" && entry.type !== "custom_message")) continue;
			return !isEvalSnapshotEntry(entry) || hasRestorableTurn(entries.slice(0, i + 1));
		}
		return true;
	}
	return findUnfinishedTurn(entries, { assumeExit: true }) !== undefined;
}

/**
 * createInterruptedTurnAbortMessage returns a terminal assistant record when
 * the latest persisted process exit follows a non-terminal conversation tail
 * ({@link findUnfinishedTurn}; with `assumeExit`, also when no exit was recorded).
 */
export function createInterruptedTurnAbortMessage(
	entries: readonly SessionEntry[],
	fallbackModel?: AssistantModelMetadata,
	options?: InterruptedTurnOptions,
): AssistantMessage | undefined {
	const turn = findUnfinishedTurn(entries, options);
	if (!turn) return undefined;
	const model = turn.previousAssistant ?? fallbackModel;
	if (!model) return undefined;

	const recordedAt = Date.parse(turn.recordedAt);
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.model,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "aborted",
		errorMessage: INTERRUPTED_TURN_ERROR,
		timestamp: Number.isFinite(recordedAt) ? recordedAt : Date.now(),
	};
}

/** Result text for a tool call a stopped OMP process left without a result. */
export const INTERRUPTED_TOOL_RESULT_TEXT =
	"The OMP process stopped before this tool call returned, so its outcome is unknown: it may have partially run. Check the current state, then re-run it if it is still needed.";

/**
 * Details of the result recorded for a tool call that a stopped OMP process
 * left without one. The result pairs the call for the provider; the marker
 * tells `/recover` that the call was cut off, not answered.
 */
export interface InterruptedToolResultDetails {
	__processInterrupted: true;
}

/** The one result recorded for a tool call a stopped OMP process cut off, by resume and `/recover` alike. */
export function createInterruptedToolResult(
	call: { id: string; name: string },
	timestamp = Date.now(),
): ToolResultMessage<InterruptedToolResultDetails> {
	return {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: [{ type: "text", text: INTERRUPTED_TOOL_RESULT_TEXT }],
		details: { __processInterrupted: true },
		isError: true,
		timestamp,
	};
}

/** Whether `message` is an {@link createInterruptedToolResult} placeholder rather than the call's real answer. */
export function isInterruptedToolResult(
	message: AgentMessage,
): message is ToolResultMessage<InterruptedToolResultDetails> {
	return message.role === "toolResult" && isObject(message.details) && message.details.__processInterrupted === true;
}

/**
 * Whether a persisted process exit follows the branch's last message: the
 * branch's writer is gone, so resume recovery owns its interrupted tail.
 */
export function sessionExitFollowsLastMessage(entries: readonly SessionEntry[]): boolean {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type === "message") return false;
		if (readSessionExit(entry)) return true;
	}
	return false;
}

/** Pairs unresolved calls at the end of an interrupted turn with result messages. */
export function createInterruptedToolResults(
	entries: readonly SessionEntry[],
	context: "process-exit" | "fork" = "process-exit",
): ToolResultMessage[] {
	let tail: AgentMessage | undefined;
	let assistant: AssistantMessage | undefined;
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry?.type !== "message") continue;
		tail ??= entry.message;
		if (entry.message.role === "assistant") {
			assistant = entry.message;
			break;
		}
	}
	if (!assistant || (context !== "fork" && tail?.role !== "assistant" && tail?.role !== "toolResult")) return [];
	const pendingById = new Map<string, PendingToolCallDiagnostic>();
	for (const call of collectPendingToolCalls(entries)) {
		if (call.toolCallId) pendingById.set(call.toolCallId, call);
	}
	const results: ToolResultMessage[] = [];
	for (const call of assistant.content) {
		if (call.type !== "toolCall" || !pendingById.has(call.id)) continue;
		const diagnostic = pendingById.get(call.id);
		if (context === "fork" && assistant.stopReason === "length" && diagnostic?.startedAt === undefined) {
			// A length stop retains its never-executed guard only without
			// persisted evidence that the parent entered tool execution.
			results.push(createSyntheticToolResultMessage(call, "length"));
			continue;
		}
		if (context === "process-exit") {
			results.push(createInterruptedToolResult(call));
			continue;
		}
		// A fork's parent may still finish the call, so the result is no `/recover` placeholder.
		results.push({
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [
				{ type: "text", text: "The parent session may still be running this tool; its outcome is unknown." },
			],
			isError: true,
			timestamp: Date.now(),
		});
	}
	return results;
}

function isToolCallContent(value: unknown): value is ToolCallContent {
	if (!isObject(value)) return false;
	return value.type === "toolCall" && (typeof value.name === "string" || typeof value.id === "string");
}

/** Character cap for each summarized argument field. */
const ARGUMENT_SUMMARY_MAX_CHARS = 200;

function truncateSummaryField(value: string): string {
	return value.length > ARGUMENT_SUMMARY_MAX_CHARS ? `${value.slice(0, ARGUMENT_SUMMARY_MAX_CHARS)}…` : value;
}

/**
 * Project full tool-call arguments down to the fields the pending-tool-call
 * resume warning actually renders (`command`/`path`), truncated. Returns
 * `undefined` when the arguments carry neither, so callers can omit `args`
 * entirely instead of persisting an empty object.
 */
export function summarizeToolArguments(args: unknown): ToolArgumentSummary | undefined {
	if (!isObject(args)) return undefined;
	const summary: ToolArgumentSummary = {};
	if (typeof args.command === "string" && args.command.length > 0) {
		summary.command = truncateSummaryField(args.command);
	}
	if (typeof args.path === "string" && args.path.length > 0) {
		summary.path = truncateSummaryField(args.path);
	}
	return summary.command !== undefined || summary.path !== undefined ? summary : undefined;
}

/** The `tool_execution_start` marker `entry` records, if it is one. */
export function readToolExecutionStart(entry: SessionEntry): ToolExecutionStartData | undefined {
	if (entry.type !== "custom" || entry.customType !== TOOL_EXECUTION_START_CUSTOM_TYPE) return undefined;
	const data = entry.data;
	if (!isObject(data)) return undefined;
	if (typeof data.toolCallId !== "string" || typeof data.toolName !== "string") return undefined;
	const startedAt = typeof data.startedAt === "string" ? data.startedAt : entry.timestamp;
	const result: ToolExecutionStartData = {
		toolCallId: data.toolCallId,
		toolName: data.toolName,
		startedAt,
	};
	// Legacy sessions persisted full argument objects; project them down.
	if ("args" in data) {
		const args = summarizeToolArguments(data.args);
		if (args) result.args = args;
	}
	if (typeof data.intent === "string") result.intent = data.intent;
	return result;
}

function appendAssistantToolCalls(pending: Map<string, PendingToolCallRecord>, message: AgentMessage): void {
	if (message.role !== "assistant") return;
	const content = Array.isArray(message.content) ? message.content : [];
	const toolCalls: PendingToolCallRecord[] = [];
	for (let index = 0; index < content.length; index++) {
		const part = content[index];
		if (!isToolCallContent(part)) continue;
		const toolName = part.name ?? "unknown";
		const key = part.id ?? `assistant:${message.timestamp ?? "unknown"}:${index}:${toolName}`;
		const record: PendingToolCallRecord = {
			key,
			toolName,
		};
		if (typeof message.timestamp === "number") record.assistantTimestamp = message.timestamp;
		if (part.id) record.toolCallId = part.id;
		if ("arguments" in part) record.args = part.arguments;
		toolCalls.push(record);
	}
	pending.clear();
	for (const toolCall of toolCalls) pending.set(toolCall.key, toolCall);
}

function applyToolExecutionStart(pending: Map<string, PendingToolCallRecord>, marker: ToolExecutionStartData): void {
	const existing = pending.get(marker.toolCallId);
	if (existing) {
		existing.startedAt = marker.startedAt;
		// The assistant message carries the full arguments; the marker only has
		// the command/path projection. Keep the richer copy when present.
		existing.args ??= marker.args;
		if (marker.intent) existing.intent = marker.intent;
		return;
	}
	const record: PendingToolCallRecord = {
		key: marker.toolCallId,
		toolCallId: marker.toolCallId,
		toolName: marker.toolName,
		args: marker.args,
		startedAt: marker.startedAt,
	};
	if (marker.intent) record.intent = marker.intent;
	pending.set(marker.toolCallId, record);
}

function applyMessageEntry(pending: Map<string, PendingToolCallRecord>, message: AgentMessage): void {
	if (message.role === "toolResult") {
		const toolCallId = typeof message.toolCallId === "string" ? message.toolCallId : undefined;
		if (toolCallId) pending.delete(toolCallId);
		return;
	}
	appendAssistantToolCalls(pending, message);
}

/** Finds tool calls left pending at the end of a session branch. */
export function collectPendingToolCalls(entries: readonly SessionEntry[]): PendingToolCallDiagnostic[] {
	const pending = new Map<string, PendingToolCallRecord>();
	for (const entry of entries) {
		if (entry.type === "message") {
			applyMessageEntry(pending, entry.message);
			continue;
		}
		const marker = readToolExecutionStart(entry);
		if (marker) applyToolExecutionStart(pending, marker);
	}
	return [...pending.values()].map(({ key: _key, ...toolCall }) => toolCall);
}

function appendArgumentSummary(parts: string[], args: unknown): void {
	if (!isObject(args)) return;
	const command = args.command;
	if (typeof command === "string" && command.length > 0) {
		parts.push(`command \`${command}\``);
		return;
	}
	const path = args.path;
	if (typeof path === "string" && path.length > 0) parts.push(`path \`${path}\``);
}

function formatPendingToolCall(call: PendingToolCallDiagnostic): string {
	const parts = [call.toolName];
	if (call.toolCallId) parts.push(call.toolCallId);
	appendArgumentSummary(parts, call.args);
	return parts.join(" ");
}

/** Builds the resume warning shown when a prior branch ended mid-tool-call. */
export function describePendingToolCalls(entries: readonly SessionEntry[]): string | undefined {
	const pending = collectPendingToolCalls(entries);
	if (pending.length === 0) return undefined;
	const formatted = pending.map(formatPendingToolCall).join(", ");
	const noun = pending.length === 1 ? "tool call" : "tool calls";
	return `Previous session ended while ${pending.length} ${noun} remained pending: ${formatted}. The prior OMP process exited before recording tool result(s).`;
}
