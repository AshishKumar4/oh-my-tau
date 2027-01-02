/**
 * pi's RPC mode (`pi --mode rpc`, its docs/rpc.md): commands on stdin, each answered by a `response` with its id;
 * agent and session events on stdout. An omp that is not Omoi speaks it too, with more of its own (this repository's
 * docs/rpc.md): a prompt's `prompt_result`, its compactions' names, its subagents. These schemas name only what is
 * read, so both read with one client.
 */
import { type } from "@oh-my-pi/omptype";

const record = { "[string]": "unknown" } as const;

export const piResponse = type({
	type: "'response'",
	"id?": "string",
	command: "string",
	success: "boolean",
	"data?": "unknown",
	"error?": "string",
});

const usage = type({
	input: "number",
	output: "number",
	"cacheRead?": "number",
	"cacheWrite?": "number",
	"cost?": { "total?": "number" },
});
export type PiUsage = typeof usage.infer;

/** A message of the conversation as pi tells it; its content is read block by block. */
export const piMessage = type({
	role: "string",
	"content?": "string | unknown[]",
	"stopReason?": "string",
	"errorMessage?": "string",
	"usage?": usage,
});
export type PiMessage = typeof piMessage.infer;

export const textPart = type({ type: "'text'", text: "string" });

const toolResult = type({ "content?": "unknown[]", "details?": record });
export type PiToolResult = typeof toolResult.infer;

const agentStart = type({ type: "'agent_start'" });
const agentEnd = type({ type: "'agent_end'", "willRetry?": "boolean", "yielded?": "boolean" });
const agentSettled = type({ type: "'agent_settled'" });
const messageStart = type({ type: "'message_start'", message: piMessage });
const messageUpdate = type({
	type: "'message_update'",
	assistantMessageEvent: { type: "string", "delta?": "string" },
});
const messageEnd = type({ type: "'message_end'", message: piMessage });
const toolStart = type({ type: "'tool_execution_start'", toolCallId: "string", toolName: "string", "args?": record });
const toolUpdate = type({
	type: "'tool_execution_update'",
	toolCallId: "string",
	toolName: "string",
	"partialResult?": toolResult,
});
const toolEnd = type({
	type: "'tool_execution_end'",
	toolCallId: "string",
	toolName: "string",
	"result?": toolResult,
	"isError?": "boolean",
});
// pi names a compaction `compaction_*`; omp `auto_compaction_*` and `manual_compaction_*`.
const compactionStart = type({ type: "'compaction_start' | 'auto_compaction_start' | 'manual_compaction_start'" });
const compactionEnd = type({
	type: "'compaction_end' | 'auto_compaction_end' | 'manual_compaction_end'",
	"result?": { "summary?": "string", "tokensBefore?": "number" },
	"aborted?": "boolean",
	"errorMessage?": "string",
});
/** omp: how the prompt of this command id ended. */
const promptResult = type({
	type: "'prompt_result'",
	"id?": "string",
	status: "'completed' | 'aborted' | 'error'",
	"error?": { message: "string", "httpStatus?": "number" },
});
/** omp's subagents, with `set_subagent_subscription` at `progress`. */
const subagentLifecycle = type({
	type: "'subagent_lifecycle'",
	payload: {
		id: "string",
		agent: "string",
		status: "string",
		index: "number",
		"description?": "string",
		"parentToolCallId?": "string",
	},
});
const subagentProgress = type({
	type: "'subagent_progress'",
	payload: {
		index: "number",
		progress: {
			"id?": "string",
			"lastIntent?": "string",
			"currentTool?": "string",
			"toolCount?": "number",
			"tokens?": "number",
		},
	},
});
const retryStart = type({
	type: "'auto_retry_start'",
	attempt: "number",
	maxAttempts: "number",
	"delayMs?": "number",
	"errorMessage?": "string",
});

/** The events the agent reads. */
/** omp: its commands changed (a skill or a prompt added); they are read anew. */
const commandsUpdate = type({ type: "'available_commands_update'" });

export const piEvent = agentStart
	.or(agentEnd)
	.or(agentSettled)
	.or(messageStart)
	.or(messageUpdate)
	.or(messageEnd)
	.or(toolStart)
	.or(toolUpdate)
	.or(toolEnd)
	.or(compactionStart)
	.or(compactionEnd)
	.or(retryStart)
	.or(promptResult)
	.or(subagentLifecycle)
	.or(subagentProgress)
	.or(commandsUpdate);
export type PiEvent = typeof piEvent.infer;

const EVENT_TYPES: Record<PiEvent["type"], true> = {
	agent_start: true,
	agent_end: true,
	agent_settled: true,
	message_start: true,
	message_update: true,
	message_end: true,
	tool_execution_start: true,
	tool_execution_update: true,
	tool_execution_end: true,
	compaction_start: true,
	compaction_end: true,
	auto_compaction_start: true,
	auto_compaction_end: true,
	manual_compaction_start: true,
	manual_compaction_end: true,
	auto_retry_start: true,
	prompt_result: true,
	subagent_lifecycle: true,
	subagent_progress: true,
	available_commands_update: true,
};

/** Whether {@link piEvent} reads this frame; another kind of event is left out. */
export function isKnownEvent(frame: Record<string, unknown>): boolean {
	return typeof frame.type === "string" && Object.hasOwn(EVENT_TYPES, frame.type);
}

/** An extension's dialog: it waits for the answer. Notices and the rest are told without one. */
export const uiRequest = type({
	type: "'extension_ui_request'",
	id: "string",
	method: "string",
	"title?": "string",
	"message?": "string",
	"options?": "string[]",
	"placeholder?": "string",
	"prefill?": "string",
	"notifyType?": "string",
});
export type PiUiRequest = typeof uiRequest.infer;

export type PiUiResponse = { value: string } | { confirmed: boolean } | { cancelled: true };

export const piState = type({
	sessionId: "string",
	"sessionFile?": "string",
	/** The conversation's name: the user's (`/name`), or the one omp gave it. */
	"sessionName?": "string",
	"model?": type({ provider: "string", id: "string" }).or("null"),
	"thinkingLevel?": "string",
	"isStreaming?": "boolean",
});
export type PiState = typeof piState.infer;

export const piModels = type({
	models: type({
		provider: "string",
		id: "string",
		"name?": "string",
		"reasoning?": "boolean",
		"input?": "string[]",
	}).array(),
});

export const piLevels = type({ levels: "string[]" });
export const piCommands = type({
	commands: type({ name: "string", "description?": "string", "source?": "string" }).array(),
});
/** The user's messages on the conversation's branch, each with its entry (pi's get_fork_messages, omp's get_branch_messages). */
/**
 * The conversation's entries (get_entries), in the order they were written, each naming its parent, with the leaf the
 * active branch ends at: every branch, and what a compaction left out of the context too.
 */
export const piEntries = type({
	entries: type({ id: "string", type: "string", "parentId?": "string | null", "message?": record }).array(),
	leafId: "string | null",
});
export const piMessages = type({ messages: "unknown[]" });
export const piStats = type({ "contextUsage?": { "tokens?": "number | null", contextWindow: "number" } });

export interface PiImage {
	data: string;
	mimeType: string;
}
