/**
 * agy's own tools as OMP sees them: which OMP tools they stand in for, whether OMP's tool set lets a call run,
 * and how each call lands in OMP's transcript. agy runs these tools itself; OMP records each call as already
 * executed, so its loop never dispatches it, and pairs it with the result agy reported.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import type {
	PermissionOptionKind,
	RequestPermissionRequest,
	RequestPermissionResponse,
	ToolCallContent,
	ToolCallStatus,
	ToolKind,
} from "@oh-my-pi/pi-utils/acp";
import type { ToolCall, ToolResultMessage } from "../../types";
import { type CursorExecResolvedCarrier, kCursorExecResolved } from "../../utils/block-symbols";

/**
 * OMP tools agy covers with its own; agy gets these only as its native tools, never over MCP. OMP's `read`, `write`
 * and `grep` stay on MCP: they also open, message and search OMP's own links (`history://`, `agent://`,
 * `local://`, `skill://`), which agy's file tools cannot, and OMP's prompts name them for that (a lane's message
 * asks for its reply through `write agent://<name>`).
 */
export const NATIVE_EQUIVALENTS: ReadonlySet<string> = new Set(["edit", "bash", "glob", "find", "fetch", "web_search"]);

/**
 * The OMP tools that admit each kind of native action. An action runs only when the session offers one of them,
 * so a session without write tools (plan mode, a read-only agent) keeps agy from writing too. agy's other tools
 * (subagents, browser, images) need a session that may run commands.
 */
const ADMITTED_BY: Record<ToolKind, readonly string[] | "always"> = {
	read: ["read", "grep", "glob", "find"],
	search: ["read", "grep", "glob", "find"],
	edit: ["write", "edit"],
	delete: ["write", "edit"],
	move: ["write", "edit"],
	execute: ["bash"],
	fetch: ["fetch", "web_search"],
	think: "always",
	switch_mode: "always",
	other: ["bash"],
};

/** agy's title for a call to OMP's MCP tool `name`. */
export const MCP_TOOL_TITLE = /\bmcp_ide-tools_(\S+)/;

/** Largest result text recorded for one native call; agy keeps its own full copy. */
const RESULT_TEXT_MAX = 32_000;
/** Tool call ids and names other providers accept when they replay this history. */
const WIRE_SAFE = /[^A-Za-z0-9_-]/g;
const WIRE_MAX = 64;

/** Answer agy's permission request from the tools this session offers. */
export function permissionResponse(
	request: RequestPermissionRequest,
	offered: ReadonlySet<string> | undefined,
): RequestPermissionResponse {
	const allow = offered !== undefined && admits(request.toolCall.kind ?? "other", request.toolCall.title, offered);
	const kinds: PermissionOptionKind[] = allow ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
	for (const kind of kinds) {
		const option = request.options.find(candidate => candidate.kind === kind);
		if (option) return { outcome: { outcome: "selected", optionId: option.optionId } };
	}
	return { outcome: { outcome: "cancelled" } };
}

function admits(kind: ToolKind, title: string | null | undefined, offered: ReadonlySet<string>): boolean {
	// OMP's own tools reach OMP's loop, which applies its own policy before running them.
	if (title && MCP_TOOL_TITLE.test(title)) return true;
	const admittedBy = ADMITTED_BY[kind] ?? ADMITTED_BY.other;
	return admittedBy === "always" || admittedBy.some(name => offered.has(name));
}

/** A native call agy announced, with what it has reported about it so far. */
export interface NativeCall {
	call: ToolCall;
	status: ToolCallStatus;
	content: ToolCallContent[];
	rawOutput: unknown;
	/** The arguments are agy's input, not a stand-in built from the title. */
	hasInput: boolean;
	/** Its result went to OMP; agy reports nothing further OMP records. */
	delivered: boolean;
}

/** Track an announced native call as the already-executed call OMP records. */
export function nativeCall(update: {
	toolCallId: string;
	title?: string | null;
	name?: string | null;
	kind?: ToolKind | null;
	status?: ToolCallStatus | null;
	content?: ToolCallContent[] | null;
	rawInput?: unknown;
	rawOutput?: unknown;
}): NativeCall {
	const call: ToolCall & CursorExecResolvedCarrier = {
		type: "toolCall",
		id: wireSafe(`agy_${update.toolCallId}`),
		name: wireSafe(toolName(update)),
		arguments: isRecord(update.rawInput) ? update.rawInput : update.title ? { title: update.title } : {},
	};
	call[kCursorExecResolved] = true;
	return {
		call,
		status: update.status ?? "pending",
		content: update.content ? [...update.content] : [],
		rawOutput: update.rawOutput,
		hasInput: isRecord(update.rawInput),
		delivered: false,
	};
}

/** Fold a later report into the call. A later input fills arguments the announcement lacked. */
export function updateNativeCall(
	native: NativeCall,
	update: {
		status?: ToolCallStatus | null;
		content?: ToolCallContent[] | null;
		rawInput?: unknown;
		rawOutput?: unknown;
	},
): void {
	if (update.status) native.status = update.status;
	if (update.content) native.content = [...update.content];
	if (update.rawOutput !== undefined) native.rawOutput = update.rawOutput;
	if (!native.hasInput && isRecord(update.rawInput)) {
		native.call.arguments = update.rawInput;
		native.hasInput = true;
	}
}

/** Whether agy reported the call's outcome. */
export function isSettled(native: NativeCall): boolean {
	return native.status === "completed" || native.status === "failed";
}

/** The result OMP records for a native call; an unsettled call reads as interrupted. */
export function nativeResult(native: NativeCall): ToolResultMessage {
	const settled = isSettled(native);
	const reported = resultText(native);
	const text = settled
		? reported || "(no output)"
		: `${reported ? `${reported}\n` : ""}(interrupted before it finished)`;
	return {
		role: "toolResult",
		toolCallId: native.call.id,
		toolName: native.call.name,
		content: [{ type: "text", text: bounded(text) }],
		isError: native.status === "failed" || !settled,
		timestamp: Date.now(),
	};
}

function toolName(update: { name?: string | null; title?: string | null; kind?: ToolKind | null }): string {
	if (update.name) return update.name;
	const title = update.title?.trim();
	if (title && /^[A-Za-z_][\w-]*$/.test(title)) return title;
	return `agy_${update.kind ?? "tool"}`;
}

function wireSafe(text: string): string {
	return text.replace(WIRE_SAFE, "_").slice(0, WIRE_MAX);
}

function resultText(native: NativeCall): string {
	const parts: string[] = [];
	for (const item of native.content) {
		if (item.type === "content") {
			if (item.content.type === "text") parts.push(item.content.text);
		} else if (item.type === "diff") {
			parts.push(`${item.path}\n--- before\n${item.oldText ?? ""}\n+++ after\n${item.newText}`);
		}
	}
	if (parts.length === 0 && native.rawOutput !== undefined && native.rawOutput !== null) {
		parts.push(typeof native.rawOutput === "string" ? native.rawOutput : JSON.stringify(native.rawOutput));
	}
	return parts.join("\n");
}

function bounded(text: string): string {
	if (text.length <= RESULT_TEXT_MAX) return text;
	const half = RESULT_TEXT_MAX / 2;
	return `${text.slice(0, half)}\n… (${text.length - RESULT_TEXT_MAX} characters omitted) …\n${text.slice(-half)}`;
}
