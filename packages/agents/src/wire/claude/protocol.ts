/**
 * Claude Code's stream-json protocol (`claude -p --input-format stream-json --output-format stream-json`), as far as
 * this client speaks it. The Agent SDK's typings are its description: these schemas name only the fields read, so a
 * newer Claude Code that adds fields still decodes.
 */
import { type } from "@oh-my-pi/omptype";

const record = { "[string]": "unknown" } as const;

const usage = type({
	"input_tokens?": "number | null",
	"output_tokens?": "number | null",
	"cache_read_input_tokens?": "number | null",
	"cache_creation_input_tokens?": "number | null",
});
export type ClaudeUsage = typeof usage.infer;

// Content blocks, each decoded on its own: a block of a kind this client does not know is left out, not its message.
export const textBlock = type({ type: "'text'", text: "string" });
export const thinkingBlock = type({ type: "'thinking'", thinking: "string" });
export const toolUseBlock = type({ type: "'tool_use'", id: "string", name: "string", input: record });
export const imageBlock = type({
	type: "'image'",
	source: { type: "'base64'", media_type: "string", data: "string" },
});
export const toolResultBlock = type({
	type: "'tool_result'",
	tool_use_id: "string",
	"content?": "string | unknown[]",
	"is_error?": "boolean",
});

// One Messages API stream event, as `stream_event` frames carry them with --include-partial-messages.
const blockStart = type({ type: "'content_block_start'", index: "number", content_block: record });
const blockDelta = type({
	type: "'content_block_delta'",
	index: "number",
	delta: { type: "string", "text?": "string", "thinking?": "string", "partial_json?": "string" },
});
const blockStop = type({ type: "'content_block_stop'", index: "number" });
const messageStart = type({
	type: "'message_start'",
	message: { "id?": "string", "model?": "string", "usage?": usage },
});
const messageDelta = type({
	type: "'message_delta'",
	delta: { "stop_reason?": "string | null" },
	"usage?": usage,
});
const messageStop = type({ type: "'message_stop'" });
export const streamEvent = blockStart.or(blockDelta).or(blockStop).or(messageStart).or(messageDelta).or(messageStop);
export type ClaudeStreamEvent = typeof streamEvent.infer;
const STREAM_EVENT_TYPES: Record<ClaudeStreamEvent["type"], true> = {
	content_block_start: true,
	content_block_delta: true,
	content_block_stop: true,
	message_start: true,
	message_delta: true,
	message_stop: true,
};
/** Whether {@link streamEvent} reads this event; another (`ping`) is left out. */
export function isKnownStreamEvent(event: Record<string, unknown>): boolean {
	return typeof event.type === "string" && Object.hasOwn(STREAM_EVENT_TYPES, event.type);
}

const subagentScope = { parent_tool_use_id: "string | null" } as const;
/** The user's messages whose prompt the turn took so far, by the uuid sent with each. */
const takenInputs = { "user_message_uuids?": "string[]" } as const;

const init = type({
	type: "'system'",
	subtype: "'init'",
	session_id: "string",
	model: "string",
	cwd: "string",
	"permissionMode?": "string",
	"claude_code_version?": "string",
	"tools?": "string[]",
	"slash_commands?": "string[]",
	/** The skills among them. */
	"skills?": "string[]",
	"capabilities?": "string[]",
});
const compactBoundary = type({
	type: "'system'",
	subtype: "'compact_boundary'",
	compact_metadata: { trigger: "'manual' | 'auto'", pre_tokens: "number", "post_tokens?": "number" },
});
const status = type({
	type: "'system'",
	subtype: "'status'",
	"status?": "string | null",
	"permissionMode?": "string",
	"compact_result?": "'success' | 'failed'",
	"compact_error?": "string",
});
const apiRetry = type({
	type: "'system'",
	subtype: "'api_retry'",
	attempt: "number",
	max_retries: "number",
	retry_delay_ms: "number",
	"error_status?": "number | null",
	"error?": "string",
	"usage_limit?": { "rate_limit_type?": "string", resets_at: "number" },
});
const taskUsage = { total_tokens: "number", tool_uses: "number", duration_ms: "number" } as const;
const taskStarted = type({
	type: "'system'",
	subtype: "'task_started'",
	task_id: "string",
	"tool_use_id?": "string",
	description: "string",
	"subagent_type?": "string",
	"task_type?": "string",
	"prompt?": "string",
	"skip_transcript?": "boolean",
});
const taskProgress = type({
	type: "'system'",
	subtype: "'task_progress'",
	task_id: "string",
	"tool_use_id?": "string",
	description: "string",
	"usage?": taskUsage,
	"last_tool_name?": "string",
	"summary?": "string",
});
const taskNotification = type({
	type: "'system'",
	subtype: "'task_notification'",
	task_id: "string",
	"tool_use_id?": "string",
	status: "'completed' | 'failed' | 'stopped'",
	"summary?": "string",
	"usage?": taskUsage,
});
const taskUpdated = type({
	type: "'system'",
	subtype: "'task_updated'",
	task_id: "string",
	patch: { "status?": "string", "error?": "string", "description?": "string" },
});
export const streamEnvelope = type({ type: "'stream_event'", event: record, ...subagentScope, ...takenInputs });
/** One stream event of a reply: the main thread's, or a subagent's with the call that started it. */
export interface ClaudeStreamMessage {
	type: "stream_event";
	event: ClaudeStreamEvent;
	parent_tool_use_id: string | null;
	user_message_uuids?: string[];
}
const assistant = type({
	type: "'assistant'",
	message: {
		"id?": "string",
		"model?": "string",
		content: "unknown[]",
		"stop_reason?": "string | null",
		"usage?": usage,
	},
	...subagentScope,
	...takenInputs,
	"error?": "string",
	"uuid?": "string",
});
const user = type({
	type: "'user'",
	message: { content: "string | unknown[]" },
	...subagentScope,
	"tool_use_result?": "unknown",
	"uuid?": "string",
	"isSynthetic?": "boolean",
	"isReplay?": "boolean",
});
const modelUsage = type({
	inputTokens: "number",
	outputTokens: "number",
	"cacheReadInputTokens?": "number",
	"cacheCreationInputTokens?": "number",
	"costUSD?": "number",
	"contextWindow?": "number",
});
const result = type({
	type: "'result'",
	subtype: "string",
	is_error: "boolean",
	"result?": "string",
	"errors?": "string[]",
	"num_turns?": "number",
	"stop_reason?": "string | null",
	"terminal_reason?": "string",
	"total_cost_usd?": "number",
	"usage?": usage,
	"modelUsage?": { "[string]": modelUsage },
	"api_error?": "string",
	session_id: "string",
});
const rateLimit = type({
	type: "'rate_limit_event'",
	rate_limit_info: {
		status: "'allowed' | 'allowed_warning' | 'rejected'",
		"resetsAt?": "number",
		"rateLimitType?": "string",
		"utilization?": "number",
		"overageStatus?": "string",
		"isUsingOverage?": "boolean",
	},
});
const authStatus = type({ type: "'auth_status'", isAuthenticating: "boolean", output: "string[]", "error?": "string" });
const toolProgress = type({
	type: "'tool_progress'",
	tool_use_id: "string",
	tool_name: "string",
	...subagentScope,
	elapsed_time_seconds: "number",
});

/** What Claude Code tells beside stream events. Control frames are answered by the client and not told. */
export const claudeMessage = init
	.or(compactBoundary)
	.or(status)
	.or(apiRetry)
	.or(taskStarted)
	.or(taskProgress)
	.or(taskNotification)
	.or(taskUpdated)
	.or(assistant)
	.or(user)
	.or(result)
	.or(rateLimit)
	.or(authStatus)
	.or(toolProgress);
/** What Claude Code tells, in the order it tells it. */
export type ClaudeMessage = typeof claudeMessage.infer | ClaudeStreamMessage;

const KNOWN_TYPES: Record<Exclude<ClaudeMessage["type"], "stream_event">, true> = {
	system: true,
	assistant: true,
	user: true,
	result: true,
	rate_limit_event: true,
	auth_status: true,
	tool_progress: true,
};
const KNOWN_SYSTEM_SUBTYPES: Record<Extract<ClaudeMessage, { type: "system" }>["subtype"], true> = {
	init: true,
	compact_boundary: true,
	status: true,
	api_retry: true,
	task_started: true,
	task_progress: true,
	task_notification: true,
	task_updated: true,
};

/**
 * Whether {@link claudeMessage} decodes frames of this type and subtype. Another is new to this client and left out;
 * one of these that does not decode is a fault.
 */
export function isKnownMessage(frame: Record<string, unknown>): boolean {
	const { type: kind, subtype } = frame;
	if (typeof kind !== "string" || !Object.hasOwn(KNOWN_TYPES, kind)) return false;
	return kind !== "system" || (typeof subtype === "string" && Object.hasOwn(KNOWN_SYSTEM_SUBTYPES, subtype));
}

// Control frames, both ways.
export const controlRequest = type({ type: "'control_request'", request_id: "string", request: record });
export const controlResponse = type({
	type: "'control_response'",
	response: { subtype: "'success' | 'error'", request_id: "string", "response?": record, "error?": "string" },
});
export const controlCancel = type({ type: "'control_cancel_request'", request_id: "string" });

/** Claude asks whether a tool call may run; AskUserQuestion and ExitPlanMode come this way too. */
export const permissionRequest = type({
	subtype: "'can_use_tool'",
	tool_name: "string",
	input: record,
	tool_use_id: "string",
	"permission_suggestions?": "unknown[]",
	"blocked_path?": "string",
	"decision_reason?": "string",
	"title?": "string",
	"display_name?": "string",
	"description?": "string",
	"agent_id?": "string",
});
export type ClaudePermissionRequest = typeof permissionRequest.infer;

export type ClaudePermissionResult =
	/** `updatedPermissions`: rules to keep, as Claude suggested them with the request. */
	| { behavior: "allow"; updatedInput?: Record<string, unknown>; updatedPermissions?: unknown[] }
	| { behavior: "deny"; message: string; interrupt?: boolean };

/** An MCP server of Claude's asks the user for input. */
export const elicitationRequest = type({
	subtype: "'elicitation'",
	mcp_server_name: "string",
	message: "string",
	"mode?": "'form' | 'url'",
	"url?": "string",
	"requested_schema?": record,
});
export type ClaudeElicitationRequest = typeof elicitationRequest.infer;

export type ClaudeElicitationResult =
	| { action: "accept"; content?: Record<string, unknown> }
	| { action: "decline" | "cancel" };

const modelInfo = type({
	value: "string",
	displayName: "string",
	"description?": "string",
	/** The model it stands for now: `claude-opus-5-6`. */
	"resolvedModel?": "string",
	"supportsEffort?": "boolean",
	"supportedEffortLevels?": "string[]",
	"supportsAdaptiveThinking?": "boolean",
});
export type ClaudeModelInfo = typeof modelInfo.infer;

export const initializeResponse = type({
	"models?": modelInfo.array(),
	/** Its slash commands, skills included; `name` without the slash. */
	"commands?": type({ name: "string", "description?": "string" }).array(),
	"account?": {
		"email?": "string",
		"organization?": "string",
		"subscriptionType?": "string",
		"apiProvider?": "string",
	},
	"claude_code_version?": "string",
});
export type ClaudeInitializeResponse = typeof initializeResponse.infer;

export const contextUsageResponse = type({ totalTokens: "number", maxTokens: "number", "model?": "string" });
export type ClaudeContextUsage = typeof contextUsageResponse.infer;

export const rewindFilesResponse = type({
	canRewind: "boolean",
	"error?": "string",
	"filesChanged?": "string[]",
	"insertions?": "number",
	"deletions?": "number",
});
export type ClaudeRewindResult = typeof rewindFilesResponse.infer;

export const setPermissionModeResponse = type({ "mode?": "string" });

/** Older Claude Codes answer an interrupt with nothing; newer ones tell the messages it cancelled or kept queued. */
export const interruptResponse = type({ "still_queued?": "string[]", "cancelled?": "string[]" });
export type ClaudeInterruptResult = typeof interruptResponse.infer;

export type ClaudeEffort = "low" | "medium" | "high" | "xhigh" | "max";
/** Claude Code's permission modes; `default` asks as Claude's rules say. */
export type ClaudePermissionMode = "default" | "acceptEdits" | "plan" | "bypassPermissions" | "dontAsk" | "auto";

export interface ClaudeImage {
	/** Base64 data. */
	data: string;
	mimeType: string;
}

/** One message of the user. */
export interface ClaudeUserInput {
	text: string;
	images?: readonly ClaudeImage[];
	/**
	 * Names the message: assistant messages answering it carry it, and {@link rewindFiles} takes it. A UUID.
	 */
	uuid?: string;
	/**
	 * `next` folds the message into the running turn at its next step; `later` waits for the turn's end.
	 */
	priority?: "now" | "next" | "later";
	/** The text is delivered as written: no slash command, no `@file` expansion. */
	verbatim?: boolean;
}
