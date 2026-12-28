/**
 * What a phone draws of a transcript entry: the text, one line of each tool call, the start of its output, the
 * change of an edit. The rest (tool details, signatures, provider payloads, images) is most of an entry's size; the
 * phone asks for the whole entry when the user opens it (`get_entry`).
 */
import type { AssistantMessage, ImageContent, TextContent, ToolCall } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { FileEntry, SessionEntry } from "../session/session-entries";

const TEXT_CHARS = 20_000;
const OUTPUT_CHARS = 400;
const DIFF_CHARS = 2_000;
const ARGUMENT_CHARS = 200;
const THOUGHT_CHARS = 600;

type Json = Record<string, unknown>;

/** The start of `text`, and how many characters are left out. */
function cut(text: string, limit: number): { text: string; elided?: number } {
	if (text.length <= limit) return { text };
	// Not between the halves of a surrogate pair.
	const end = /[\uD800-\uDBFF]/.test(text[limit - 1]!) ? limit - 1 : limit;
	return { text: text.slice(0, end), elided: text.length - end };
}

function compactArguments(args: unknown): Json {
	if (!isRecord(args)) return {};
	return Object.fromEntries(
		Object.entries(args).flatMap(([key, value]) => {
			if (typeof value === "string") return [[key, cut(value, ARGUMENT_CHARS).text]];
			return JSON.stringify(value)?.length <= ARGUMENT_CHARS ? [[key, value]] : [];
		}),
	);
}

export function compactToolCall({ id, name, arguments: args }: Pick<ToolCall, "id" | "name" | "arguments">): Json {
	return { type: "toolCall", id, name, arguments: compactArguments(args) };
}

function compactContent(content: string | readonly unknown[], limit: number): Json[] {
	if (typeof content === "string") return content ? [{ type: "text", ...cut(content, limit) }] : [];
	let left = limit;
	return content.flatMap(block => {
		if (!isRecord(block)) return [];
		switch (block.type) {
			case "text": {
				const text = String((block as Partial<TextContent>).text ?? "");
				const part = cut(text, left);
				left = Math.max(0, left - part.text.length);
				return text ? [{ type: "text", ...part }] : [];
			}
			case "thinking": {
				const { text, elided } = cut(String(block.thinking ?? ""), THOUGHT_CHARS);
				return [{ type: "thinking", thinking: text, elided }];
			}
			case "toolCall":
				return [compactToolCall(block as unknown as ToolCall)];
			case "image": {
				const { mimeType, data } = block as Partial<ImageContent>;
				return [{ type: "image", mimeType, data: "", elided: data?.length ?? 0 }];
			}
			default:
				return [];
		}
	});
}

/** The change an edit made, wherever its tool put it. */
function compactDetails(details: unknown): Json | undefined {
	if (!isRecord(details) || typeof details.diff !== "string" || !details.diff) return undefined;
	const lines = details.diff.split("\n");
	const count = (mark: string) =>
		lines.filter(line => line.startsWith(mark) && !line.startsWith(mark.repeat(3))).length;
	return { diff: cut(details.diff, DIFF_CHARS).text, added: count("+"), removed: count("-") };
}

export function compactMessage(message: object): Json {
	const source = message as Json;
	const { role, timestamp, content } = source;
	const body = typeof content === "string" || Array.isArray(content) ? content : [];
	switch (role) {
		case "assistant": {
			const { stopReason, errorMessage, model } = source as Partial<AssistantMessage>;
			return { role, timestamp, model, stopReason, errorMessage, content: compactContent(body, TEXT_CHARS) };
		}
		case "toolResult": {
			const { toolCallId, toolName, isError } = source;
			const details = compactDetails(source.details);
			return { role, toolCallId, toolName, isError, content: compactContent(body, OUTPUT_CHARS), details };
		}
		case "bashExecution":
		case "pythonExecution": {
			const { command, code, exitCode, cancelled } = source;
			return {
				role,
				command,
				code,
				exitCode,
				cancelled,
				output: cut(String(source.output ?? ""), OUTPUT_CHARS).text,
			};
		}
		case "fileMention": {
			const files = Array.isArray(source.files) ? source.files : [];
			return { role, files: files.map(file => ({ path: isRecord(file) ? file.path : undefined })) };
		}
		default: {
			const { customType, display, summary, attribution } = source;
			return {
				role,
				timestamp,
				customType,
				display,
				attribution,
				summary,
				content: compactContent(body, TEXT_CHARS),
			};
		}
	}
}

export function compactEntry(entry: SessionEntry): Json {
	const { type, id, parentId, timestamp } = entry;
	const head = { type, id, parentId, timestamp };
	switch (entry.type) {
		case "message":
			return { ...head, message: compactMessage(entry.message) };
		case "custom_message":
			return { ...head, customType: entry.customType, content: compactContent(entry.content, TEXT_CHARS) };
		case "compaction":
		case "branch_summary":
			return { ...head, summary: cut(entry.summary, OUTPUT_CHARS).text };
		case "model_change":
			return { ...head, model: entry.model };
		case "thinking_level_change":
			return { ...head, thinkingLevel: entry.thinkingLevel };
		default:
			return head;
	}
}

/** Whether a line of a transcript file is an entry {@link compactEntry} can take; its header is not. */
export function isCompactable(entry: FileEntry): entry is SessionEntry {
	return entry.type !== "session" && "id" in entry && "parentId" in entry;
}
