/**
 * Codex's app-server protocol (`codex app-server`, JSON-RPC without its version field, one message a line), as far as
 * this client speaks it. The types `codex app-server generate-ts` writes are its description: these schemas name only
 * the fields read, so a newer Codex that adds fields still decodes.
 */
import { type } from "@oh-my-pi/omptype";

// --- answers to this client's requests -----------------------------------------------------------------------------

export const initializeResult = type({ "userAgent?": "string" });

const turnRef = type({ id: "string", "status?": "string" });

const userInput = type({ type: "string", "text?": "string", "url?": "string", "path?": "string" });

/** An item of a thread, read for the inputs a turn holds. */
const heldItem = type({ type: "string", "id?": "string", "clientId?": "string | null", "content?": userInput.array() });

const turnItems = type({ id: "string", "status?": "string", "items?": heldItem.array() });

export const threadListResult = type({ data: type({ id: "string" }).array() });

export const threadResult = type({
	thread: { id: "string", "turns?": turnItems.array(), "name?": "string | null" },
	"model?": "string",
	"reasoningEffort?": "string | null",
});
export type CodexThreadResult = typeof threadResult.infer;

export const turnStartResult = type({ turn: turnRef });
export const turnSteerResult = type({ turnId: "string" });

export const turnsListResult = type({ data: turnItems.array(), "nextCursor?": "string | null" });
export type CodexTurns = typeof turnsListResult.infer;

const effortOption = type({ reasoningEffort: "string" });
const model = type({
	id: "string",
	model: "string",
	displayName: "string",
	"hidden?": "boolean",
	"supportedReasoningEfforts?": effortOption.array(),
	"defaultReasoningEffort?": "string | null",
	"inputModalities?": "string[]",
	"isDefault?": "boolean",
});
export type CodexModel = typeof model.infer;
export const modelListResult = type({ data: model.array(), "nextCursor?": "string | null" });

const rateLimitWindow = type({
	usedPercent: "number",
	"windowDurationMins?": "number | null",
	"resetsAt?": "number | null",
});
export const rateLimits = type({
	"limitId?": "string | null",
	"limitName?": "string | null",
	"primary?": rateLimitWindow.or("null"),
	"secondary?": rateLimitWindow.or("null"),
	"rateLimitReachedType?": "string | null",
	"planType?": "string | null",
});
export type CodexRateLimits = typeof rateLimits.infer;
export const rateLimitsResult = type({ rateLimits });

export const accountResult = type({
	account: type({ type: "string", "email?": "string | null", "planType?": "string | null" }).or("null"),
	"requiresOpenaiAuth?": "boolean",
});
export type CodexAccountResult = typeof accountResult.infer;

export const loginResult = type({
	type: "string",
	"loginId?": "string",
	"authUrl?": "string",
	"verificationUrl?": "string",
	"userCode?": "string",
});
export type CodexLoginResult = typeof loginResult.infer;

const skill = type({ name: "string", description: "string", path: "string", "enabled?": "boolean" });
export type CodexSkill = typeof skill.infer;
export const skillsListResult = type({ data: type({ cwd: "string", skills: skill.array() }).array() });

// --- items -----------------------------------------------------------------------------------------------------------

const fileChangeKind = type({ type: "'add' | 'delete' | 'update'", "move_path?": "string | null" });
const fileUpdate = type({ path: "string", kind: fileChangeKind, diff: "string" });
export type CodexFileChange = typeof fileUpdate.infer;

export const item = type({
	type: "string",
	id: "string",
	"clientId?": "string | null",
	"content?": userInput.array(),
	"text?": "string",
	"summary?": "string[]",
	"command?": "string",
	"cwd?": "string",
	"status?": "string",
	"aggregatedOutput?": "string | null",
	"exitCode?": "number | null",
	"changes?": fileUpdate.array(),
	"server?": "string",
	"tool?": "string",
	"arguments?": "unknown",
	// An MCP call's result; a generated picture, in base64.
	"result?": type({ content: "unknown[]" }).or("string").or("null"),
	"revisedPrompt?": "string | null",
	"savedPath?": "string | null",
	"error?": type({ message: "string" }).or("null"),
	"query?": "string",
	"path?": "string",
	"prompt?": "string | null",
	"model?": "string | null",
	"receiverThreadIds?": "string[]",
	"agentsStates?": { "[string]": type({ status: "string", "message?": "string | null" }) },
	"startedAtMs?": "number | null",
	"completedAtMs?": "number | null",
});
export type CodexItem = typeof item.infer;

/** A page of a thread's turns, each whole with its items: the thread as Codex saved it. */
export const turnsHistoryResult = type({
	data: type({
		id: "string",
		"status?": "string",
		"error?": type({ message: "string" }).or("null"),
		"startedAt?": "number | null",
		"completedAt?": "number | null",
		"items?": item.array(),
	}).array(),
	"nextCursor?": "string | null",
});

// --- notifications ---------------------------------------------------------------------------------------------------

const inThread = { threadId: "string" } as const;

export const turnStarted = type({ ...inThread, turn: turnRef });
export const turnCompleted = type({
	...inThread,
	turn: {
		id: "string",
		status: "string",
		"error?": type({ message: "string", "codexErrorInfo?": "unknown", "additionalDetails?": "string | null" }).or(
			"null",
		),
	},
});
export type CodexTurnCompleted = typeof turnCompleted.infer;
export const itemEvent = type({ ...inThread, item });
export const itemDelta = type({ ...inThread, itemId: "string", delta: "string" });
export const summaryPartAdded = type({ ...inThread, itemId: "string" });
export const mcpProgress = type({ ...inThread, itemId: "string", message: "string" });
export const planUpdated = type({
	...inThread,
	"explanation?": "string | null",
	plan: type({ step: "string", status: "string" }).array(),
});
const tokenBreakdown = type({
	totalTokens: "number",
	inputTokens: "number",
	cachedInputTokens: "number",
	"cacheWriteInputTokens?": "number",
	outputTokens: "number",
	reasoningOutputTokens: "number",
});
export type CodexTokens = typeof tokenBreakdown.infer;
export const tokenUsageUpdated = type({
	...inThread,
	tokenUsage: { total: tokenBreakdown, last: tokenBreakdown, "modelContextWindow?": "number | null" },
});
export const threadNameUpdated = type({ ...inThread, "threadName?": "string | null" });
export const rateLimitsUpdated = type({ rateLimits });
export const errorEvent = type({
	...inThread,
	error: { message: "string", "codexErrorInfo?": "unknown" },
	willRetry: "boolean",
});
export const requestResolved = type({ ...inThread, requestId: "string | number" });
export const messageEvent = type({ "message?": "string", "summary?": "string", "details?": "string | null" });
export const accountUpdated = type({ "authMode?": "string | null" });
export const loginCompleted = type({ "loginId?": "string | null", success: "boolean", "error?": "string | null" });

// --- requests of the server ------------------------------------------------------------------------------------------

export const commandApproval = type({
	...inThread,
	turnId: "string",
	itemId: "string",
	"command?": "string | null",
	"cwd?": "string | null",
	"reason?": "string | null",
});
export const fileChangeApproval = type({
	...inThread,
	turnId: "string",
	itemId: "string",
	"reason?": "string | null",
	"grantRoot?": "string | null",
});
export const permissionsApproval = type({
	...inThread,
	turnId: "string",
	itemId: "string",
	"reason?": "string | null",
	permissions: { "network?": "unknown", "fileSystem?": "unknown" },
});
export type CodexPermissionsRequest = typeof permissionsApproval.infer;
export const userInputRequest = type({
	...inThread,
	turnId: "string",
	itemId: "string",
	questions: type({
		id: "string",
		header: "string",
		question: "string",
		isOther: "boolean",
		isSecret: "boolean",
		options: type({ label: "string", description: "string" }).array().or("null"),
	}).array(),
});
export type CodexUserInputRequest = typeof userInputRequest.infer;

/** Whether a Codex error code says the account reached its limit. */
export function isLimitError(info: unknown): boolean {
	return info === "usageLimitExceeded" || info === "rateLimitExceeded";
}

/** Whether a Codex error code says the account is signed out. */
export function isSignedOutError(info: unknown): boolean {
	return info === "unauthorized";
}

/** What this client sends as a user's input. */
export type CodexUserInput =
	| { type: "text"; text: string; text_elements: [] }
	| { type: "image"; url: string }
	| { type: "skill"; name: string; path: string };

/** `AskForApproval` and `SandboxMode` as a thread starts with them. */
export interface CodexPolicy {
	approvalPolicy: "never" | "on-request" | "untrusted";
	sandbox: "danger-full-access" | "workspace-write" | "read-only";
}
