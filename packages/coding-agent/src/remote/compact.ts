/**
 * What a phone draws of a transcript entry: the text and thoughts, what each tool call does and with which code, the
 * start and end of its output, and the facts its result keeps, such as a change, a duration or a list of todos. The
 * rest (provider payloads, signatures, images, whole outputs) is most of an entry's size; the phone asks for the whole
 * entry when the user opens it (`get_entry`).
 */
import type { AssistantMessage, ImageContent, TextContent, ToolCall } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { FileEntry, SessionEntry } from "../session/session-entries";

const TEXT_CHARS = 20_000;
/** Of an output, its start and its end: a command says how it went last. */
const OUTPUT_CHARS = { head: 700, tail: 900 };
/** What an agent wrote when it was done. */
const REPORT_CHARS = 5_000;
const DIFF_CHARS = 4_000;
const THOUGHT_CHARS = 4_000;
const ARGUMENT_CHARS = 240;
/** Arguments that are the work itself: code, a command, a message. */
const BODY_CHARS = 2_000;
const BODY_KEYS: Readonly<Record<string, true>> = {
	command: true,
	code: true,
	content: true,
	message: true,
	prompt: true,
};
const MAX_ITEMS = 40;
const MAX_CHANGES = 12;

type Json = Record<string, unknown>;

/** The start of `text`, and how many characters are left out. */
function cut(text: string, limit: number): { text: string; elided?: number } {
	if (text.length <= limit) return { text };
	// Not between the halves of a surrogate pair.
	const end = /[\uD800-\uDBFF]/.test(text[limit - 1]!) ? limit - 1 : limit;
	return { text: text.slice(0, end), elided: text.length - end };
}

/** The start of an output, its end, and how many characters are left out between them. */
function cutOutput(text: string): { text: string; tail?: string; elided?: number } {
	const { head, tail } = OUTPUT_CHARS;
	if (text.length <= head + tail) return { text };
	const start = cut(text, head).text;
	const end = text.slice(-tail).toWellFormed();
	return { text: start, tail: end, elided: text.length - start.length - end.length };
}

const lineCount = (text: string): number => text.split("\n").length;

/** `value` with its strings and lists cut short. */
function compactValue(value: unknown, limit = ARGUMENT_CHARS, depth = 0): unknown {
	if (typeof value === "string") return cut(value, limit).text;
	if (Array.isArray(value))
		return depth > 4 ? [] : value.slice(0, MAX_ITEMS).map(item => compactValue(item, limit, depth + 1));
	if (!isRecord(value)) return value;
	if (depth > 4) return {};
	return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, compactValue(item, limit, depth + 1)]));
}

/** What a call was asked to do; an edit's own text is left to the change its result carries. */
export function compactToolCall({ id, name, arguments: args }: Pick<ToolCall, "id" | "name" | "arguments">): Json {
	if (!isRecord(args)) return { type: "toolCall", id, name, arguments: {} };
	let lines: number | undefined;
	const compact = Object.entries(args).map(([key, value]) => {
		const isBody = BODY_KEYS[key] || (key === "input" && name === "eval");
		if (isBody && typeof value === "string" && value.length > BODY_CHARS) lines = lineCount(value);
		return [key, compactValue(value, isBody ? BODY_CHARS : ARGUMENT_CHARS)];
	});
	return { type: "toolCall", id, name, arguments: Object.fromEntries(compact), lines };
}

function compactContent(content: string | readonly unknown[], isOutput = false): Json[] {
	const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
	let left = TEXT_CHARS;
	return blocks.flatMap(block => {
		if (!isRecord(block)) return [];
		switch (block.type) {
			case "text": {
				const text = String((block as Partial<TextContent>).text ?? "");
				const part = isOutput ? cutOutput(text) : cut(text, left);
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

const records = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isRecord) : []);

/** The named fields of `source` that have a value, their strings cut short. */
function pick(source: Json, ...keys: string[]): Json {
	return Object.fromEntries(keys.flatMap(key => (source[key] == null ? [] : [[key, compactValue(source[key])]])));
}

function change(path: unknown, diff: string): Json {
	const lines = diff.split("\n");
	const count = (mark: string) =>
		lines.filter(line => line.startsWith(mark) && !line.startsWith(mark.repeat(3))).length;
	return { path, diff: cut(diff, DIFF_CHARS).text, added: count("+"), removed: count("-") };
}

/** Files a call changed: its own diff, one for each file, or what a command or a cell wrote. */
function changes(details: Json): Json[] {
	const files = records(details.perFileResults).filter(({ diff }) => typeof diff === "string" && diff);
	if (files.length > 0) return files.map(file => change(file.path, String(file.diff)));
	if (typeof details.diff === "string" && details.diff) return [change(details.path, details.diff)];
	return records(details.changes).flatMap(({ args, inner }) => {
		if (isRecord(inner) && typeof inner.diff === "string")
			return [change(inner.path ?? (isRecord(args) && args.path), inner.diff)];
		if (!isRecord(args) || typeof args.content !== "string") return [];
		const diff = cut(args.content, DIFF_CHARS)
			.text.split("\n")
			.map((line, index) => `+${index + 1}|${line}`);
		return [{ ...change(args.path, diff.join("\n")), added: lineCount(args.content) }];
	});
}

const job = (source: Json): Json => ({
	...pick(source, "type", "status", "label", "intent", "exitCode"),
	id: source.jobId ?? source.id,
	ms: source.durationMs,
});

const agent = (source: Json): Json => ({
	...pick(source, "id", "agent", "description", "status", "tokens", "cost", "error"),
	status: source.status ?? (source.aborted ? "aborted" : source.exitCode === 0 ? "completed" : "failed"),
	task: cut(String(source.description ?? source.assignment ?? source.task ?? ""), ARGUMENT_CHARS).text,
	tools: source.toolCount,
	ms: source.durationMs,
	output: typeof source.output === "string" ? cut(source.output, OUTPUT_CHARS.head).text : undefined,
});

/** The facts of a tool's result that a row shows, whichever tool it is; a list without items is left out. */
function compactDetails(details: unknown): Json | undefined {
	if (!isRecord(details)) return undefined;
	const { phases, async, response, message } = details;
	const cells = records(details.cells);
	const cellTime = cells.reduce((sum, { durationMs }) => sum + (typeof durationMs === "number" ? durationMs : 0), 0);
	const facts: Json = {
		...pick(details, "exitCode", "timedOut", "language", "totalLines", "matchCount", "fileCount"),
		ms: details.wallTimeMs ?? (cellTime || undefined),
		job: isRecord(async) ? { id: async.jobId, status: async.state } : undefined,
		to: isRecord(message) ? message.to : undefined,
	};
	const lists: Json = {
		changes: changes(details).slice(0, MAX_CHANGES),
		todos: records(phases).map(({ name, tasks }) => ({
			name,
			tasks: records(tasks)
				.slice(0, MAX_ITEMS)
				.map(task => pick(task, "content", "status")),
		})),
		agents: (records(details.results).length > 0 ? records(details.results) : records(details.progress)).map(agent),
		jobs: records(details.jobs).map(job),
		sources: records(isRecord(response) ? response.sources : undefined)
			.slice(0, 10)
			.map(source => pick(source, "title", "url")),
		answers: records(details.answers).map(answer => pick(answer, "question", "answer")),
	};
	const kept = Object.entries({ ...facts, ...lists }).filter(
		([, value]) => value !== undefined && !(Array.isArray(value) && value.length === 0),
	);
	return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

/** What another agent, a job or the harness told the session. */
/** What each job of a delivery put out, by its id; an agent's report comes without the tags around it. */
function jobOutputs(content: string): Map<string, string> {
	const body = content.replace(/^<system-notice>\n?|\n?<\/system-notice>\s*$/g, "");
	const heads = [...body.matchAll(/^(?:Background job|── Job) (\S+).*$/gm)];
	return new Map(
		heads.map((head, index) => {
			const text = body
				.slice(head.index + head[0].length, heads[index + 1]?.index)
				.replace(/^\s*Resume your work using.*\n/, "");
			const report = /<(output|preview)\b[^>]*>\n?([\s\S]*?)\n?<\/\1>/.exec(text);
			return [head[1]!, (report?.[2] ?? text.replace(/\n\nAgent: (?:agent|history):\/\/[\s\S]*$/, "")).trim()];
		}),
	);
}

function compactNotice(customType: string, details: unknown, content: string): Json | undefined {
	if (!isRecord(details)) return undefined;
	switch (customType) {
		case "async-result": {
			const outputs = jobOutputs(content);
			const jobs = records(details.jobs);
			return {
				jobs: (jobs.length > 0 ? jobs : [details]).map(source => {
					const output = outputs.get(String(source.jobId)) ?? "";
					// The start of a report says the most, the end of an output does.
					const shown =
						source.type === "task"
							? cut(output, REPORT_CHARS).text
							: output.slice(-OUTPUT_CHARS.tail).toWellFormed();
					return { ...job(source), output: shown || undefined };
				}),
			};
		}
		case "launch-completion":
			return {
				jobs: records(details.daemons).map(({ name, state, exitCode }) => ({
					id: name,
					type: "service",
					status: state,
					exitCode,
				})),
			};
		case "advisor":
			return { notes: records(details.notes).map(({ note, severity }) => ({ note, severity })) };
		case "lsp-late-diagnostic":
			return { files: records(details.files).map(file => pick(file, "path", "summary", "errored")) };
		default:
			return pick(details, "from", "to", "message");
	}
}

export function compactMessage(message: object): Json {
	const source = message as Json;
	const { role, timestamp, content } = source;
	const body = typeof content === "string" || Array.isArray(content) ? content : [];
	switch (role) {
		case "assistant": {
			const { stopReason, errorMessage, model, usage } = source as Partial<AssistantMessage>;
			const cost = usage?.cost?.total || undefined;
			return {
				role,
				timestamp,
				model,
				stopReason,
				errorMessage,
				cost,
				tokens: usage?.output,
				content: compactContent(body),
			};
		}
		case "toolResult": {
			const { toolCallId, toolName, isError } = source;
			return {
				role,
				toolCallId,
				toolName,
				isError,
				content: compactContent(body, true),
				details: compactDetails(source.details),
			};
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
				content: compactContent(String(source.output ?? ""), true),
			};
		}
		case "fileMention": {
			const files = Array.isArray(source.files) ? source.files : [];
			return { role, files: files.map(file => ({ path: isRecord(file) ? file.path : undefined })) };
		}
		default: {
			const { customType, display, summary, attribution } = source;
			return { role, timestamp, customType, display, attribution, summary, content: compactContent(body) };
		}
	}
}

export function compactEntry(entry: SessionEntry): Json {
	const { type, id, parentId, timestamp } = entry;
	const head = { type, id, parentId, timestamp };
	switch (entry.type) {
		case "message":
			return { ...head, message: compactMessage(entry.message) };
		case "custom_message": {
			const { customType, content } = entry;
			const text =
				typeof content === "string"
					? content
					: content.map(part => (part.type === "text" ? part.text : "")).join("");
			const notice = compactNotice(customType, entry.details, text);
			return {
				...head,
				customType,
				// A notice says the same in parts.
				content: notice ? undefined : compactContent(content),
				notice,
			};
		}
		case "compaction":
		case "branch_summary":
			return { ...head, summary: cut(entry.summary, TEXT_CHARS).text };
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
