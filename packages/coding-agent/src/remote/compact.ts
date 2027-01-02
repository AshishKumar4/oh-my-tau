/**
 * What a phone draws of a transcript entry: the text and thoughts, what each tool call does and with which code, the
 * start and end of its output, and the facts its result keeps, such as a change, a duration or a list of todos. The
 * rest (provider payloads, signatures, images, whole outputs) is most of an entry's size; the phone asks for the whole
 * entry when the user opens it (`get_entry`).
 */
import type { AssistantMessage, ImageContent, TextContent, ToolCall } from "@oh-my-pi/pi-ai";
import { latexToUnicode } from "@oh-my-pi/pi-tui/text/latex";
import { isRecord } from "@oh-my-pi/pi-utils";
import { type MathSpan, MathSpans, mathStartIndex } from "@oh-my-pi/pi-utils/math-delimiters";
import type { FileEntry, SessionEntry } from "../session/session-entries";

/** How many characters of each part are kept. */
interface Limits {
	text: number;
	thought: number;
	/** Of an output, its start and its end: a command says how it went last. */
	outputHead: number;
	outputTail: number;
	diff: number;
	/** Of what an agent wrote when it was done. */
	report: number;
	/** Of an argument that is the work itself: code, a command, a message. */
	body: number;
	images: boolean;
}

/** To read a conversation: its steps are closed until the reader opens one. */
const PAGE: Limits = {
	text: 20_000,
	thought: 6_000,
	outputHead: 0,
	outputTail: 360,
	diff: 1_600,
	report: 5_000,
	body: 700,
	images: false,
};
/** One entry that the reader opened. */
const WHOLE: Limits = {
	text: 400_000,
	thought: 400_000,
	outputHead: 200_000,
	outputTail: 200_000,
	diff: 400_000,
	report: 400_000,
	body: 400_000,
	images: true,
};
const ARGUMENT_CHARS = 240;
/** What a step far back keeps of a thought, and of what it was asked to do: its line, until the reader opens it. */
const STEP_THOUGHT = 1_000;
const STEP_ARGUMENT = 240;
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
export function cut(text: string, limit: number): { text: string; elided?: number } {
	if (text.length <= limit) return { text };
	// Not between the halves of a surrogate pair.
	const end = /[\uD800-\uDBFF]/.test(text[limit - 1]!) ? limit - 1 : limit;
	return { text: text.slice(0, end), elided: text.length - end };
}

/** The start of an output, its end, and how many characters are left out between them. */
function cutOutput(text: string, limits: Limits): { text: string; tail?: string; elided?: number } {
	const { outputHead, outputTail } = limits;
	if (text.length <= outputHead + outputTail) return { text };
	const start = cut(text, outputHead).text;
	const end = text.slice(-outputTail).toWellFormed();
	return { text: start, tail: end, elided: text.length - start.length - end.length };
}

const CODE = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;

/** A mark that a backslash before it makes itself: the escapes of Markdown. */
const ESCAPED = /[!-/:-@[-`{-~]/;

/**
 * The formulas of `text` outside its code, each with where it starts, as an app reads the text: from its start, an
 * escaped mark taken as the escape it is. In one pass (`MathSpans`), also over a line of prices.
 */
function formulasOf(text: string): { at: number; span: MathSpan }[] {
	if (mathStartIndex(text) === undefined) return [];
	const found: { at: number; span: MathSpan }[] = [];
	const spans = new MathSpans(text);
	const codes = [...text.matchAll(CODE)];
	let code = 0;
	for (let at = 0; at < text.length;) {
		const next = codes[code];
		if (next && at >= next.index) {
			at = Math.max(at, next.index + next[0].length);
			code++;
			continue;
		}
		const span = spans.spanAt(at, next?.index ?? text.length);
		if (span) {
			found.push({ at, span });
			at = span.end;
			continue;
		}
		at += text[at] === "\\" && ESCAPED.test(text[at + 1] ?? "") ? 2 : 1;
	}
	return found;
}

/** Formulas as the terminal writes them, for an app that draws none. Code stays as it is. */
function plainMath(text: string): string {
	let out = "";
	let from = 0;
	for (const { at, span } of formulasOf(text)) {
		out += text.slice(from, at) + Bun.stripANSI(latexToUnicode(span.body));
		from = span.end;
	}
	return out + text.slice(from);
}

/** `cut` that ends before a formula it would cut: no app gets a part of one's TeX, nor a Unicode made of a part. */
function cutWords(text: string, limit: number): { text: string; elided?: number } {
	if (text.length <= limit) return { text };
	const cutThrough = formulasOf(text).find(({ at, span }) => at < limit && span.end > limit);
	return cut(text, cutThrough?.at ?? limit);
}

/**
 * `entry` as an app that draws no formulas gets it: those of the model's texts and of every thought as the terminal
 * writes them, in Unicode. Entries keep their TeX as written; `OpenSession` alone turns them so, for a client that did
 * not follow with `math`.
 */
export function withPlainMath(entry: unknown): unknown {
	if (!isRecord(entry)) return entry;
	const { message } = entry;
	if (!isRecord(message) || !Array.isArray(message.content)) return entry;
	const isModel = message.role === "assistant";
	const content = (message.content as unknown[]).map(block => {
		if (!isRecord(block)) return block;
		if (block.type === "thinking" && typeof block.thinking === "string")
			return { ...block, thinking: plainMath(block.thinking) };
		if (isModel && block.type === "text" && typeof block.text === "string")
			return { ...block, text: plainMath(block.text) };
		return block;
	});
	return { ...entry, message: { ...message, content } };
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

/** The lines that differ between two pieces of a file; where in the file they are is not known. */
function replacement(before: string, after: string): string {
	const [old, fresh] = [before.split("\n"), after.split("\n")];
	const shorter = Math.min(old.length, fresh.length);
	let start = 0;
	while (start < shorter && old[start] === fresh[start]) start++;
	let end = 0;
	while (end < shorter - start && old.at(-1 - end) === fresh.at(-1 - end)) end++;
	const marked = (lines: string[], mark: string) => lines.slice(start, lines.length - end).map(line => mark + line);
	return [...marked(old, "-"), ...marked(fresh, "+")].join("\n");
}

/** What a call of agy's own edit tool changes: its result does not say. */
function agyChanges(args: Json, limits: Limits): Json[] | undefined {
	const edits = (Array.isArray(args.Edits) ? records(args.Edits) : [args]).flatMap(({ Target, Replacement }) =>
		typeof Target === "string" && typeof Replacement === "string" ? [replacement(Target, Replacement)] : [],
	);
	return edits.length > 0 ? [change(args.Path, edits.join("\n\n"), limits)] : undefined;
}

/** The argument is the work itself. */
const isBody = (key: string, tool: unknown): boolean => BODY_KEYS[key] === true || (key === "input" && tool === "eval");

/** What a call was asked to do; an edit's own text is left to the change it or its result carries. */
function compactToolCall({ id, name, arguments: args }: ToolCall, limits: Limits): Json {
	if (!isRecord(args)) return { type: "toolCall", id, name, arguments: {} };
	let lines: number | undefined;
	const changes = agyChanges(args, limits);
	if (changes) return { type: "toolCall", id, name, arguments: pick(args, "Path"), changes };
	const compact = Object.entries(args).map(([key, value]) => {
		const isWork = isBody(key, name);
		if (isWork && typeof value === "string" && value.length > limits.body) lines = lineCount(value);
		return [key, compactValue(value, isWork ? limits.body : ARGUMENT_CHARS)];
	});
	return { type: "toolCall", id, name, arguments: Object.fromEntries(compact), lines };
}

/** `isOutput`: what a tool or a command put out, of which the start and the end are kept. */
function compactContent(content: string | readonly unknown[], limits: Limits, isOutput = false): Json[] {
	const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
	let left = limits.text;
	return blocks.flatMap(block => {
		if (!isRecord(block)) return [];
		switch (block.type) {
			case "text": {
				const text = String((block as Partial<TextContent>).text ?? "");
				const part = isOutput ? cutOutput(text, limits) : cutWords(text, left);
				left = Math.max(0, left - part.text.length);
				return text ? [{ type: "text", ...part }] : [];
			}
			case "thinking": {
				const { text, elided } = cutWords(String(block.thinking ?? ""), limits.thought);
				return [{ type: "thinking", thinking: text, elided }];
			}
			case "toolCall":
				return [compactToolCall(block as unknown as ToolCall, limits)];
			case "image": {
				const { mimeType, data } = block as Partial<ImageContent>;
				return [
					{
						type: "image",
						mimeType,
						data: limits.images ? data : undefined,
						elided: limits.images ? undefined : data?.length,
					},
				];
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

function change(path: unknown, diff: string, limits: Limits): Json {
	const lines = diff.split("\n");
	const count = (mark: string) =>
		lines.filter(line => line.startsWith(mark) && !line.startsWith(mark.repeat(3))).length;
	return { path, diff: cut(diff, limits.diff).text, added: count("+"), removed: count("-") };
}

/** Files a call changed: its own diff, one for each file, or what a command or a cell wrote. */
function changes(details: Json, limits: Limits): Json[] {
	const files = records(details.perFileResults).filter(({ diff }) => typeof diff === "string" && diff);
	if (files.length > 0) return files.map(file => change(file.path, String(file.diff), limits));
	if (typeof details.diff === "string" && details.diff) return [change(details.path, details.diff, limits)];
	return records(details.changes).flatMap(({ args, inner }) => {
		if (isRecord(inner) && typeof inner.diff === "string")
			return [change(inner.path ?? (isRecord(args) && args.path), inner.diff, limits)];
		if (!isRecord(args) || typeof args.content !== "string") return [];
		const diff = cut(args.content, limits.diff)
			.text.split("\n")
			.map((line, index) => `+${index + 1}|${line}`);
		return [{ ...change(args.path, diff.join("\n"), limits), added: lineCount(args.content) }];
	});
}

const job = (source: Json): Json => ({
	...pick(source, "type", "status", "label", "intent", "exitCode"),
	id: source.jobId ?? source.id,
	ms: source.durationMs,
});

const agent = (source: Json, limits: Limits): Json => ({
	...pick(source, "id", "agent", "description", "status", "tokens", "cost", "error"),
	status: source.status ?? (source.aborted ? "aborted" : source.exitCode === 0 ? "completed" : "failed"),
	task: cut(String(source.description ?? source.assignment ?? source.task ?? ""), ARGUMENT_CHARS).text,
	tools: source.toolCount,
	ms: source.durationMs,
	output: typeof source.output === "string" ? cut(source.output, limits.outputTail).text : undefined,
});

/** The facts of a tool's result that a row shows, whichever tool it is; a list without items is left out. */
function compactDetails(details: unknown, limits: Limits): Json | undefined {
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
		changes: changes(details, limits).slice(0, MAX_CHANGES),
		todos: records(phases).map(({ name, tasks }) => ({
			name,
			tasks: records(tasks)
				.slice(0, MAX_ITEMS)
				.map(task => pick(task, "content", "status")),
		})),
		agents: (records(details.results).length > 0 ? records(details.results) : records(details.progress)).map(source =>
			agent(source, limits),
		),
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

/**
 * A compact entry with only the line of each step: what the model and the user said stays whole. What a step put out or
 * changed is left to the entry itself, which a client asks for when the reader opens the step.
 */
export function withStepLines(entry: Json): Json {
	const { message } = entry;
	if (!isRecord(message) || !Array.isArray(message.content)) return entry;
	const isResult = message.role === "toolResult";
	const content = records(message.content).map(block => {
		if (block.type === "thinking" && typeof block.thinking === "string") {
			const { text, elided = 0 } = cutWords(block.thinking, STEP_THOUGHT);
			return { ...block, thinking: text, elided: elided + Number(block.elided ?? 0) || undefined };
		}
		if (block.type === "toolCall" && isRecord(block.arguments)) {
			let { lines } = block;
			const args = Object.entries(block.arguments).map(([key, value]) => {
				if (typeof value !== "string" || value.length <= STEP_ARGUMENT) return [key, value];
				if (isBody(key, block.name)) lines ??= lineCount(value);
				return [key, cut(value, STEP_ARGUMENT).text];
			});
			return { ...block, arguments: Object.fromEntries(args), lines, changes: withoutDiffs(block.changes) };
		}
		if (isResult && block.type === "text") {
			const chars = [block.text, block.tail].reduce<number>((sum, text) => sum + String(text ?? "").length, 0);
			return { type: "text", text: "", elided: chars + Number(block.elided ?? 0) || undefined };
		}
		return block;
	});
	const details = isRecord(message.details)
		? { ...message.details, changes: withoutDiffs(message.details.changes) }
		: undefined;
	return { ...entry, message: { ...message, content, details } };
}

/** Files that changed, with how much but not what. */
const withoutDiffs = (changes: unknown): Json[] | undefined =>
	Array.isArray(changes) ? records(changes).map(change => ({ ...change, diff: "" })) : undefined;

/** What another agent, a job or the harness told the session. */
function compactNotice(customType: string, details: unknown, content: string, limits: Limits): Json | undefined {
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
							? cut(output, limits.report).text
							: output.slice(-limits.outputTail).toWellFormed();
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

function compactMessage(message: object, limits: Limits): Json {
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
				content: compactContent(body, limits),
			};
		}
		case "toolResult": {
			const { toolCallId, toolName, isError } = source;
			return {
				role,
				toolCallId,
				toolName,
				isError,
				content: compactContent(body, limits, true),
				details: compactDetails(source.details, limits),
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
				content: compactContent(String(source.output ?? ""), limits, true),
			};
		}
		case "fileMention": {
			const files = Array.isArray(source.files) ? source.files : [];
			return { role, files: files.map(file => ({ path: isRecord(file) ? file.path : undefined })) };
		}
		default: {
			// `submission`: the number a client gave a user message (CONTRACT 3c).
			const { customType, display, summary, attribution, submission } = source;
			return {
				role,
				timestamp,
				customType,
				display,
				attribution,
				submission,
				summary,
				content: compactContent(body, limits),
			};
		}
	}
}

export function compactEntry(entry: SessionEntry, { isWhole = false } = {}): Json {
	const limits = isWhole ? WHOLE : PAGE;
	const { type, id, parentId, timestamp } = entry;
	const head = { type, id, parentId, timestamp };
	switch (entry.type) {
		case "message":
			return { ...head, message: compactMessage(entry.message, limits) };
		case "custom_message": {
			const { customType, content } = entry;
			const text =
				typeof content === "string"
					? content
					: content.map(part => (part.type === "text" ? part.text : "")).join("");
			const notice = compactNotice(customType, entry.details, text, limits);
			return {
				...head,
				customType,
				// A notice says the same in parts.
				content: notice ? undefined : compactContent(content, limits),
				notice,
			};
		}
		case "compaction":
		case "branch_summary":
			return { ...head, summary: cut(entry.summary, limits.text).text };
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
