/**
 * What Claude Code's messages tell, as omp tells it: its text, thinking and calls on omp's cards, the plan, and each
 * call's end with its edits and sources. The live agent and a conversation read back from Claude's saved transcript go
 * through this one translation.
 */
import { type } from "@oh-my-pi/omptype";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { AgentEvent, AgentToolCall, FileChange, TodoItem, TurnEndReason } from "../agent";
import { sessionPath, unifiedDiff } from "../diff";
import { mcpToolName } from "../mcp";
import { textBlock, thinkingBlock, toolResultBlock, toolUseBlock } from "../wire/claude/protocol";
import { branchOf, jsonRecords, type Link, type Step, type TimedEvent, TurnEnds, WentBack } from "../history";
import { copiedFrom, INTERRUPT_MARKERS, inputId, typedMessage } from "./claude-transcript";

// Tool inputs as Claude Code's own tools take them, for the omp tool each stands for.
const bashInput = type({ command: "string" });
const readInput = type({ file_path: "string", "offset?": "number", "limit?": "number" });
const writeInput = type({ file_path: "string", content: "string" });
const pathInput = type({ file_path: "string" });
const notebookInput = type({ notebook_path: "string" });
const searchInput = type({ pattern: "string", "path?": "string" });
const queryInput = type({ query: "string" });
const urlInput = type({ url: "string" });
const todoInput = type({
	todos: type({ content: "string", status: "'pending' | 'in_progress' | 'completed'" }).array(),
});
const taskUpdateInput = type({
	taskId: "string",
	"subject?": "string",
	"status?": "'pending' | 'in_progress' | 'completed' | 'deleted'",
});
const taskCreated = type({ task: { id: "string", subject: "string" } });
const patched = type({
	filePath: "string",
	"type?": "'create' | 'update'",
	structuredPatch: type({
		oldStart: "number",
		oldLines: "number",
		newStart: "number",
		newLines: "number",
		lines: "string[]",
	}).array(),
});
const searched = type({ results: "unknown[]" });
const searchHits = type({ content: type({ title: "string", url: "string" }).array() });

/** Claude's tools that reach the user otherwise than as a card: as a form (the question, the plan) or as the plan. */
const NOT_CARDS: Record<string, true> = {
	AskUserQuestion: true,
	ExitPlanMode: true,
	TodoWrite: true,
	TaskCreate: true,
	TaskUpdate: true,
	TaskList: true,
	TaskGet: true,
};

/** The omp tool a Claude Code tool stands for, with that tool's arguments; its own name and input otherwise. */
export function ompTool(name: string, input: Record<string, unknown>): AgentToolCall {
	const decoded = <T>(schema: (data: unknown) => T | InstanceType<typeof type.errors>): T | undefined => {
		const value = schema(input);
		return value instanceof type.errors ? undefined : value;
	};
	switch (name) {
		case "Bash": {
			const bash = decoded(bashInput);
			if (bash) return { tool: "bash", args: { command: bash.command } };
			break;
		}
		case "Read": {
			const read = decoded(readInput);
			if (!read) break;
			const start = read.offset ?? 1;
			const selector =
				read.offset === undefined && read.limit === undefined
					? ""
					: `:${start}-${read.limit === undefined ? "" : start + read.limit - 1}`;
			return { tool: "read", args: { path: `${read.file_path}${selector}` } };
		}
		case "Write": {
			const write = decoded(writeInput);
			if (write) return { tool: "write", args: { path: write.file_path, content: write.content } };
			break;
		}
		case "Edit":
		case "MultiEdit": {
			const edit = decoded(pathInput);
			if (edit) return { tool: "edit", args: { path: edit.file_path } };
			break;
		}
		case "NotebookEdit": {
			const edit = decoded(notebookInput);
			if (edit) return { tool: "edit", args: { path: edit.notebook_path } };
			break;
		}
		case "Grep":
		case "Glob": {
			const search = decoded(searchInput);
			if (search) {
				return {
					tool: name === "Grep" ? "grep" : "find",
					args: { pattern: search.pattern, ...(search.path && { path: search.path }) },
				};
			}
			break;
		}
		case "WebSearch": {
			const search = decoded(queryInput);
			if (search) return { tool: "web_search", args: { query: search.query } };
			break;
		}
		case "WebFetch": {
			const fetch = decoded(urlInput);
			if (fetch) return { tool: "fetch", args: { url: fetch.url } };
			break;
		}
	}
	// Claude names an MCP server's tool `mcp__<server>__<tool>`.
	const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
	if (mcp?.[1] && mcp[2]) return { tool: mcpToolName(mcp[1], mcp[2]), args: input };
	return { tool: name, args: input };
}

export function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(block => {
			const text = textBlock(block);
			return text instanceof type.errors ? "" : text.text;
		})
		.join("");
}

/** Translates Claude Code's messages of one conversation: the calls that run, the plan as it stands. */
export class ClaudeTranslator {
	readonly #cwd: string;
	readonly #emit: (event: AgentEvent) => void;
	/** Calls told and not ended, by Claude's id. */
	readonly #calls = new Map<string, { name: string; input: Record<string, unknown> }>();
	/** The plan Claude's task tools keep, by task id. */
	readonly #tasks = new Map<string, TodoItem>();

	constructor(cwd: string, emit: (event: AgentEvent) => void) {
		this.#cwd = cwd;
		this.#emit = emit;
	}

	/** The blocks of an assistant message: text and thinking unless they streamed already, and its calls. */
	blocks(content: readonly unknown[], subagent: string | undefined, streamed: boolean): void {
		for (const block of content) {
			const text = textBlock(block);
			if (!(text instanceof type.errors)) {
				if (!streamed && text.text) this.#emit({ type: "text", delta: text.text, ...(subagent && { subagent }) });
				continue;
			}
			const thinking = thinkingBlock(block);
			if (!(thinking instanceof type.errors)) {
				if (!streamed && thinking.thinking) {
					this.#emit({ type: "thinking", delta: thinking.thinking, ...(subagent && { subagent }) });
				}
				continue;
			}
			const call = toolUseBlock(block);
			if (!(call instanceof type.errors)) this.#toolStart(call.id, call.name, call.input, subagent);
		}
	}

	#toolStart(id: string, name: string, input: Record<string, unknown>, subagent: string | undefined): void {
		this.#calls.set(id, { name, input });
		if (!Object.hasOwn(NOT_CARDS, name)) {
			this.#emit({ type: "tool_start", call: id, ...ompTool(name, input), ...(subagent && { subagent }) });
			return;
		}
		if (name === "TodoWrite") {
			const todos = todoInput(input);
			if (!(todos instanceof type.errors)) {
				this.#emit({ type: "plan", todos: todos.todos.map(todo => ({ text: todo.content, status: todo.status })) });
			}
			return;
		}
		if (name === "TaskUpdate") {
			const update = taskUpdateInput(input);
			if (update instanceof type.errors) return;
			const task = this.#tasks.get(update.taskId);
			if (update.status === "deleted") this.#tasks.delete(update.taskId);
			else if (task)
				this.#tasks.set(update.taskId, { text: update.subject ?? task.text, status: update.status ?? task.status });
			this.#emit({ type: "plan", todos: [...this.#tasks.values()] });
		}
	}

	/** The results a user message of Claude's carries: each call's end; `toolUseResult` is what the tool told Claude. */
	results(content: unknown, toolUseResult: unknown, subagent: string | undefined): void {
		if (!Array.isArray(content)) return;
		for (const block of content) {
			const result = toolResultBlock(block);
			if (result instanceof type.errors) continue;
			const call = this.#calls.get(result.tool_use_id);
			this.#calls.delete(result.tool_use_id);
			if (!call) continue;
			if (Object.hasOwn(NOT_CARDS, call.name)) {
				const created = call.name === "TaskCreate" ? taskCreated(toolUseResult) : undefined;
				if (created && !(created instanceof type.errors)) {
					this.#tasks.set(created.task.id, { text: created.task.subject, status: "pending" });
					this.#emit({ type: "plan", todos: [...this.#tasks.values()] });
				}
				continue;
			}
			const shown = ompTool(call.name, call.input);
			const changes: FileChange[] = [];
			const patch = patched(toolUseResult);
			if (!(patch instanceof type.errors) && patch.structuredPatch.length > 0) {
				const file = sessionPath(this.#cwd, patch.filePath);
				changes.push({
					path: file,
					kind: patch.type === "create" ? "add" : "update",
					diff: unifiedDiff(file, patch.structuredPatch),
				});
			}
			const sources: { title: string; url: string }[] = [];
			const search = shown.tool === "web_search" ? searched(toolUseResult) : undefined;
			if (search && !(search instanceof type.errors)) {
				for (const item of search.results) {
					const hits = searchHits(item);
					if (!(hits instanceof type.errors))
						sources.push(...hits.content.map(hit => ({ title: hit.title, url: hit.url })));
				}
			}
			const images = pictures(result.content);
			this.#emit({
				type: "tool_end",
				call: result.tool_use_id,
				output: textOf(result.content),
				isError: result.is_error ?? false,
				...(changes.length > 0 && { changes }),
				...(sources.length > 0 && { sources }),
				...(images.length > 0 && { images }),
				...(subagent && { subagent }),
			});
		}
	}

	/** A turn ended: its calls that did not end never will. */
	endTurn(): void {
		this.#calls.clear();
	}
}

const imageBlock = type({ type: "'image'", source: { data: "string", media_type: "string" } });

/** The pictures among Claude's content blocks: a message's, a tool result's. */
function pictures(content: unknown): ImageContent[] {
	if (!Array.isArray(content)) return [];
	return content.flatMap(block => {
		const image = imageBlock(block);
		return image instanceof type.errors
			? []
			: [{ type: "image" as const, data: image.source.data, mimeType: image.source.media_type }];
	});
}

/** A record of a Claude transcript on its branches: a subagent's (a sidechain) is none. */
export const claudeLink: Link = record =>
	typeof record.uuid === "string" && record.isSidechain !== true
		? { id: record.uuid, parent: typeof record.parentUuid === "string" ? record.parentUuid : undefined }
		: undefined;

/** What a record of a Claude transcript is to its turns. */
export function claudeStep(record: Record<string, unknown>): Step {
	if (typedMessage(record)) return "typed";
	const { message } = record;
	if (!isRecord(message)) return undefined;
	if (record.type === "assistant") {
		// Claude waits for its calls after a `tool_use` stop; an older Claude wrote none while it streamed.
		const stop = message.stop_reason;
		return typeof stop === "string" && stop !== "tool_use" ? "end" : "work";
	}
	if (record.type !== "user") return undefined;
	const { content } = message;
	// Claude writes its words for a stopped turn as the user's.
	const marker = typeof content === "string" ? content : Array.isArray(content) ? textOf(content) : "";
	if (Object.hasOwn(INTERRUPT_MARKERS, marker)) return "closes";
	const results = Array.isArray(content) && content.some(block => isRecord(block) && block.type === "tool_result");
	return results ? "work" : undefined;
}

/**
 * Claude Code's saved conversation (its transcript file), as the live agent tells its turns: its turns on the current
 * branch, in the order Claude wrote them, each event at its record's time; a turn still running at the end comes
 * without its end. `after`: a cursor of a reading before; only what comes after it. The file is read twice, the
 * second time along the branch only; only its records' ids and one turn's events stay in memory.
 */
export async function* claudeHistory(file: string, cwd: string, after?: string): AsyncGenerator<TimedEvent> {
	const branch = await branchOf(file, claudeLink);
	if (after !== undefined && !branch.has(after)) throw new WentBack("Claude Code");
	let time = 0;
	let told: { at: number; event: AgentEvent }[] = [];
	const translator = new ClaudeTranslator(cwd, event => told.push({ at: time, event }));
	let turn: { id: string; reason: TurnEndReason } | undefined;
	const ends = new TurnEnds();
	const ended = function* (): Generator<TimedEvent> {
		const cursor = ends.cursor;
		if (!turn || cursor === undefined) return;
		translator.endTurn();
		told.push({ at: time, event: { type: "turn_end", turn: turn.id, reason: turn.reason } });
		for (const { at, event } of told) yield { at, event, cursor };
		told = [];
		turn = undefined;
	};
	let reached = after === undefined;
	// The inputs' places among the conversation's, counted from its start, as `input` tells them live.
	let position = 0;
	for await (const record of jsonRecords(file)) {
		if (typeof record.uuid !== "string" || !branch.has(record.uuid)) continue;
		const step = claudeStep(record);
		const place = step === "typed" ? position++ : undefined;
		if (!reached) {
			reached = record.uuid === after;
			continue;
		}
		ends.take(record.uuid, step);
		// A message typed: the turn before it is whole.
		if (step === "typed") yield* ended();
		const recorded = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
		if (!Number.isNaN(recorded)) time = recorded;
		if (step === undefined) continue;
		if (!turn) {
			// What Claude did after a reading's cursor, with no message typed (a hook's going on), is a turn of its own.
			turn = { id: record.uuid, reason: "done" };
			told.push({ at: time, event: { type: "turn_start", turn: turn.id } });
		}
		const { message } = record;
		if (step === "typed") {
			const typed = typedMessage(record);
			const origin = copiedFrom(record);
			const images = pictures(isRecord(message) ? message.content : undefined);
			// Its record's uuid, the id it went with when it was ours, and its place.
			told.push({
				at: time,
				event: {
					type: "user_message",
					text: typed?.text ?? "",
					...(images.length > 0 && { images }),
					entry: record.uuid,
					...(origin !== undefined && { origin }),
					id: inputId(origin ?? record.uuid),
					...(place !== undefined && { position: place }),
				},
			});
		} else if (step === "closes") {
			turn.reason = "stopped";
		} else if (isRecord(message) && record.type === "assistant" && Array.isArray(message.content)) {
			translator.blocks(message.content, undefined, false);
		} else if (isRecord(message)) {
			translator.results(message.content, record.toolUseResult, undefined);
		}
	}
	if (ends.whole) yield* ended();
	// A turn still running: what it did so far, with no end and no cursor.
	else for (const { at, event } of told) yield { at, event };
}
