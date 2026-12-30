/**
 * Activity views of the `archive` prelude: tool calls, regex matches over transcript text, call counts, and one
 * transcript's records. Transcripts in scope are picked from file metadata alone; the native scanner (pi-natives)
 * reads them in parallel off the JS thread and filters records by time, tool, and regex.
 */
import * as fs from "node:fs";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	type TranscriptCallFilter,
	type TranscriptFile,
	type TranscriptHeader,
	type TranscriptRegexFlags,
	type TranscriptSource,
	TranscriptStatsKey,
	transcriptCalls,
	transcriptGrep,
	transcriptStats,
} from "@oh-my-pi/pi-natives";
import { ToolError } from "../tools/tool-errors";
import { previewLine, shortenPath } from "../utils/render-utils";
import { formatCount, isEnoent, logger } from "@oh-my-pi/pi-utils";
import { type BranchLine, branchLines } from "../session/branch-file";
import {
	type ConversationRecord,
	ConversationSorter,
	conversationMessageOf,
	userWordsOf,
} from "../session/conversation";
import { listStatedSessionFiles, parseSessionFileName } from "../session/session-listing";
import { sessionDirForCwd } from "../session/session-paths";
import { listSubSessionFiles } from "../session/sub-sessions";
import { contentToText } from "../session/session-history-format";
import { inWindow, type TimeWindow } from "../session/time-window";
import { USER_TURN_CUSTOM_TYPES } from "../session/transcript/messages";
import { parseCallArgs } from "../session/transcript-view";
import { mapWithConcurrencyLimitAllSettled } from "../task/parallel";
import { type ArchiveScope, type ArchiveView, ago, listing, resolveSessionFile, scopeLabel, shortId } from "./archive";

/** Text a `grep` searches: a message's text, or a tool call's arguments or result. */
export type GrepSource = "user" | "assistant" | "thinking" | "args" | "result";
/** Facts `archive.stats` counts calls by. */
export type ArchiveStatsKey = "tool" | "day" | "model" | "version" | "project" | "session";

/** Which transcript a record came from. */
export interface ArchiveOrigin {
	/** Id of the top-level session. */
	session: string;
	/** Slash-joined subagent id within the session ("Scout/Helper"); `null` for the session itself. */
	agent: string | null;
	project: string;
	file: string;
}

/** A tool call with its result and the reasoning before it. */
export interface ArchiveCall extends ArchiveOrigin {
	at: string | null;
	/** Session entry id of the assistant message holding the call. */
	entry: string | null;
	callId: string;
	tool: string;
	args: Record<string, unknown>;
	/** `null` until the result exists. */
	result: string | null;
	resultChars: number | null;
	isError: boolean | null;
	reasoning: string | null;
	model: string | null;
	version: string | null;
}

/** One place a `grep` pattern matched. */
export interface ArchiveGrepHit extends ArchiveOrigin {
	at: string | null;
	entry: string | null;
	source: TranscriptSource;
	tool: string | null;
	callId: string | null;
	/** Snippet around the match. */
	text: string;
	match: string;
}

/** Calls counted under one key (`null` when unknown). */
export interface ArchiveStat {
	key: string | null;
	calls: number;
	errors: number;
}

/**
 * A kind of transcript record: the user's own words, an answer to them (the text that ends a turn, asks the user
 * something, or was the last the user read before writing again), other reply text, thinking, a tool call, a result.
 */
export type ArchiveMessageKind = "user" | "answer" | "assistant" | "thinking" | "call" | "result";

/** Every kind, in the order a message yields them. */
const ARCHIVE_MESSAGE_KINDS: readonly ArchiveMessageKind[] = [
	"user",
	"answer",
	"assistant",
	"thinking",
	"call",
	"result",
];

/** One record of a transcript, whole. */
export interface ArchiveMessage {
	entry: string | null;
	at: string | null;
	kind: ArchiveMessageKind;
	/** Message or result text; `null` for calls. */
	text: string | null;
	/** The question a user's answer replies to, or the questions an answer asks. */
	question: string | null;
	/** Of an answer: whether it answered the user or something else that started its turn ({@link ConversationRecord.to}). */
	to: "user" | "notice" | null;
	tool: string | null;
	callId: string | null;
	args: Record<string, unknown> | null;
	isError: boolean | null;
}

/** An {@link ArchiveScope}, plus the subagent transcripts of its sessions when `subagents`. */
export interface ActivityScope extends ArchiveScope {
	subagents: boolean;
}

/** What {@link archiveMessages} reads of one transcript: the newest `limit` records of `kinds` (all when omitted). */
export interface TranscriptReadOptions {
	kinds?: readonly ArchiveMessageKind[];
	window?: TimeWindow;
	limit: number;
	signal?: AbortSignal;
}

/** The transcripts a view reads, in scanner order, with where each came from. */
interface Transcripts {
	files: TranscriptFile[];
	origins: { session: string | undefined; agent: string | null; main: number }[];
}

/** Most records a listing prints; records always hold every one. */
const LISTED_RECORDS = 30;
const PREVIEW_WIDTH = 160;
const SUBAGENT_LISTING_CONCURRENCY = 32;

/** The newest `scope.limit` tool calls in scope matching `filter`. */
export async function archiveCalls(
	filter: TranscriptCallFilter,
	flags: TranscriptRegexFlags,
	scope: ActivityScope,
	signal?: AbortSignal,
): Promise<ArchiveView<ArchiveCall[]>> {
	const transcripts = await transcriptsInScope(scope);
	const found = await transcriptCalls({ ...transcripts, ...scope.window, filter, flags, limit: scope.limit, signal });
	const origin = originOf(transcripts, found.headers, scope);
	const calls = found.calls.map((call): ArchiveCall => ({
		...origin(call.file),
		at: isoTime(call.at),
		entry: call.entry ?? null,
		callId: call.callId,
		tool: call.tool,
		args: parseCallArgs(call.args),
		result: call.result ?? null,
		resultChars: call.resultChars ?? null,
		isError: call.isError ?? null,
		reasoning: call.reasoning ?? null,
		model: call.model ?? null,
		version: call.version ?? null,
	}));
	const label = scopeLabel(scope);
	const text = listing(
		calls,
		`No tool calls ${label}.`,
		`Tool calls ${label}, newest first:`,
		call => {
			const facts = [originLabel(call, scope), call.at ? ago(call.at) : "undated", call.tool];
			if (call.isError) facts.push("error");
			const lines = [`- ${facts.join(" · ")}`, `  ${previewLine(primaryArgument(call.args), PREVIEW_WIDTH)}`];
			if (call.result !== null) lines.push(`  → ${previewLine(call.result, PREVIEW_WIDTH)}`);
			return lines;
		},
		LISTED_RECORDS,
	);
	return { text, records: calls };
}

/** The newest `scope.limit` matches of `pattern` in `sources` in scope; `tools` narrows the argument and result sources. */
export async function archiveGrep(
	pattern: string,
	flags: TranscriptRegexFlags,
	options: { sources: readonly GrepSource[]; tools?: string[] },
	scope: ActivityScope,
	signal?: AbortSignal,
): Promise<ArchiveView<ArchiveGrepHit[]>> {
	const transcripts = await transcriptsInScope(scope);
	const found = await transcriptGrep({
		...transcripts,
		...scope.window,
		pattern,
		flags,
		// The native string enum's values are these names.
		sources: options.sources as readonly string[] as TranscriptSource[],
		tools: options.tools,
		limit: scope.limit,
		signal,
	});
	const origin = originOf(transcripts, found.headers, scope);
	const hits = found.hits.map((hit): ArchiveGrepHit => ({
		...origin(hit.file),
		at: isoTime(hit.at),
		entry: hit.entry ?? null,
		source: hit.source,
		tool: hit.tool ?? null,
		callId: hit.callId ?? null,
		text: hit.text,
		match: hit.matched,
	}));
	const subject = `of ${JSON.stringify(pattern)} ${scopeLabel(scope)}`;
	const text = listing(
		hits,
		`No matches ${subject}.`,
		`Matches ${subject}, newest first:`,
		hit => {
			const where = hit.tool ? `${hit.source} of ${hit.tool}` : hit.source;
			const facts = [originLabel(hit, scope), hit.at ? ago(hit.at) : "undated", where];
			return [`- ${facts.join(" · ")}`, `  ${previewLine(hit.text, PREVIEW_WIDTH)}`];
		},
		LISTED_RECORDS,
	);
	return { text, records: hits };
}

/** Tool calls in scope matching `filter`, counted by `by`: most calls first, days newest first; the top `scope.limit` keys. */
export async function archiveStats(
	by: ArchiveStatsKey,
	filter: TranscriptCallFilter,
	flags: TranscriptRegexFlags,
	scope: ActivityScope,
	signal?: AbortSignal,
): Promise<ArchiveView<ArchiveStat[]>> {
	const transcripts = await transcriptsInScope(scope);
	const perOrigin = by === "project" || by === "session";
	const found = await transcriptStats({
		...transcripts,
		...scope.window,
		filter,
		flags,
		// The native string enum's values are these names; projects and sessions are counted per transcript here.
		by: perOrigin ? TranscriptStatsKey.PerTranscript : (by as string as TranscriptStatsKey),
		signal,
	});
	const origin = originOf(transcripts, found.headers, scope);
	const buckets = new Map<string | null, ArchiveStat>();
	const totals = { calls: 0, errors: 0 };
	for (const counted of found.stats) {
		const key = perOrigin ? origin(counted.file)[by] : (counted.key ?? null);
		let bucket = buckets.get(key);
		if (!bucket) {
			bucket = { key, calls: 0, errors: 0 };
			buckets.set(key, bucket);
		}
		bucket.calls += counted.calls;
		bucket.errors += counted.errors;
		totals.calls += counted.calls;
		totals.errors += counted.errors;
	}
	const all = [...buckets.values()];
	if (by === "day") all.sort((a, b) => (b.key ?? "").localeCompare(a.key ?? ""));
	else all.sort((a, b) => b.calls - a.calls);
	const records = all.slice(0, scope.limit);
	const label = scopeLabel(scope);
	const text = listing(
		records,
		`No tool calls ${label}.`,
		`Tool calls by ${by} ${label}: ${countLabel(totals)}`,
		stat => {
			let key = stat.key ?? "(unknown)";
			if (stat.key !== null && by === "project") key = shortenPath(stat.key);
			else if (stat.key !== null && by === "session") key = shortId(stat.key);
			return [`- ${key} · ${countLabel(stat)}`];
		},
		LISTED_RECORDS,
	);
	return { text, records };
}

/**
 * The newest `limit` records of `kinds` in one transcript, whole, oldest first: a session by id prefix, or any
 * transcript file (subagents included). The branch the file selects is read from its end, as far back as the records
 * need.
 *
 * @throws {ToolError} when no session or several match, or the file is not readable.
 */
export async function archiveMessages(
	idOrFile: string,
	options: TranscriptReadOptions,
): Promise<ArchiveView<ArchiveMessage[]>> {
	const file = await readableSessionFile(idOrFile);
	const kinds = new Set(options.kinds ?? ARCHIVE_MESSAGE_KINDS);
	const sorter = new ConversationSorter();
	/** Newest first: each message, with the answer its text was. */
	const read: { entry: string; message: AgentMessage; answer: ConversationRecord | undefined }[] = [];
	let found = 0;
	/** The read has every record it returns: the newest `limit`, or all since the window opened. */
	let enough = false;
	for await (const line of branchLines(file, options.signal)) {
		if (!mayYield(line, kinds)) continue;
		const entry = line.entry();
		const message = entry && conversationMessageOf(entry);
		if (!message) continue;
		// The journal's own time: a queued message can carry an older one than the entry before it.
		if (options.window?.since !== undefined && line.type === "message" && message.timestamp < options.window.since) {
			enough = true;
		}
		const record = sorter.add(line.id, message);
		const answer = record?.kind === "answer" ? record : undefined;
		read.push({ entry: line.id, message, answer });
		if (inWindow(message.timestamp, options.window)) {
			for (const shown of recordsOf(line.id, message, answer)) if (kinds.has(shown.kind)) found++;
			if (found >= options.limit) enough = true;
		}
		// Answers learn whom they answered from the user's words before them.
		if (enough && (!kinds.has("answer") || record?.kind === "user")) break;
	}
	const records: ArchiveMessage[] = [];
	for (const { entry, message, answer } of read.toReversed()) {
		if (!inWindow(message.timestamp, options.window)) continue;
		for (const record of recordsOf(entry, message, answer)) if (kinds.has(record.kind)) records.push(record);
	}
	records.splice(0, Math.max(0, records.length - options.limit));
	const lines =
		records.length === 0
			? [`No messages in ${shortenPath(file)}.`]
			: [`Messages of ${shortenPath(file)}, newest ${formatCount("record", records.length)}, oldest first:`];
	// The newest records are the ones a reader came for; the listing keeps those.
	const listed = records.slice(-LISTED_RECORDS);
	if (listed.length < records.length) lines.push(`… ${records.length - listed.length} older in the returned records`);
	for (const message of listed) {
		const when = message.at ? ago(message.at) : "undated";
		const kind = message.tool ? `${message.kind} ${message.tool}${message.isError ? " (error)" : ""}` : message.kind;
		const body = message.text ?? primaryArgument(message.args ?? {});
		lines.push(`- ${when} · ${kind}: ${previewLine(body, PREVIEW_WIDTH)}`);
	}
	return { text: lines.join("\n"), records };
}

/**
 * The session file of a session id prefix, or `idOrFile` itself when absolute, once it is known to exist.
 *
 * @throws {ToolError} when no session or several match, or the file is not readable.
 */
export async function readableSessionFile(idOrFile: string): Promise<string> {
	const file = await resolveSessionFile(idOrFile);
	try {
		await fs.promises.stat(file);
	} catch (error) {
		if (isEnoent(error)) throw new ToolError(`Not a readable session file: ${shortenPath(file)}`);
		throw error;
	}
	return file;
}

/** Whether a branch line may yield a record of `kinds`, from what its head shows. */
function mayYield(line: BranchLine, kinds: ReadonlySet<ArchiveMessageKind>): boolean {
	// The user's words settle which reply text answered them.
	const words = kinds.has("user") || kinds.has("answer") || kinds.has("assistant");
	if (line.type === "custom_message")
		return words && (line.customType === undefined || USER_TURN_CUSTOM_TYPES.has(line.customType));
	if (line.type !== "message") return line.type === undefined;
	switch (line.role) {
		case "user":
			return words;
		case "assistant":
			return kinds.has("answer") || kinds.has("assistant") || kinds.has("thinking") || kinds.has("call");
		case "toolResult":
			return kinds.has("result") || (words && (line.toolName === undefined || line.toolName === "ask"));
		default:
			return line.role === undefined;
	}
}

/** The records of one message, in order; `answer` is the conversation layer's record when its text answered. */
function recordsOf(entry: string, message: AgentMessage, answer: ConversationRecord | undefined): ArchiveMessage[] {
	const base = {
		entry,
		at: isoTime(message.timestamp),
		question: null,
		to: null,
		tool: null,
		callId: null,
		args: null,
		isError: null,
	};
	const records: ArchiveMessage[] = [];
	const words = userWordsOf(message);
	if (words) records.push({ ...base, kind: "user", text: words.text, question: words.question ?? null });
	if (message.role === "assistant") {
		const thinking: string[] = [];
		const replies: string[] = [];
		for (const block of message.content) {
			if (block.type === "thinking" && block.thinking.trim()) thinking.push(block.thinking.trim());
			else if (block.type === "text" && block.text.trim()) replies.push(block.text.trim());
		}
		if (thinking.length > 0) records.push({ ...base, kind: "thinking", text: thinking.join("\n\n") });
		if (answer) {
			records.push({
				...base,
				kind: "answer",
				text: answer.text,
				question: answer.question ?? null,
				to: answer.to ?? null,
			});
		} else if (replies.length > 0) records.push({ ...base, kind: "assistant", text: replies.join("\n") });
		for (const block of message.content) {
			if (block.type !== "toolCall") continue;
			records.push({ ...base, kind: "call", text: null, tool: block.name, callId: block.id, args: block.arguments });
		}
	} else if (message.role === "toolResult") {
		records.push({
			...base,
			kind: "result",
			text: contentToText(message.content),
			tool: message.toolName,
			callId: message.toolCallId,
			isError: message.isError,
		});
	}
	return records;
}

/**
 * The transcripts in scope, from file metadata only: top-level session files of the project written since the window
 * opened and created before it closed, plus, with `subagents`, their subagent transcripts written since it opened.
 * The scanner filters each record by its own time.
 */
async function transcriptsInScope(scope: ActivityScope): Promise<Transcripts> {
	const since = scope.window?.since;
	const until = scope.window?.until;
	const transcripts: Transcripts = { files: [], origins: [] };
	const mains: { path: string; index: number }[] = [];
	const listed = await listStatedSessionFiles({ sessionDir: scope.cwd ? sessionDirForCwd(scope.cwd) : undefined });
	for (const { file, stat } of listed) {
		// Newest mtime first: every later file went quiet before the window opened.
		if (since !== undefined && stat.mtimeMs < since) break;
		const name = parseSessionFileName(file);
		if (until !== undefined && name && name.createdAt >= until) continue;
		const index = transcripts.files.length;
		transcripts.files.push({ path: file, newest: stat.mtimeMs });
		transcripts.origins.push({ session: name?.id, agent: null, main: index });
		mains.push({ path: file, index });
	}
	if (!scope.subagents) return transcripts;
	const { results } = await mapWithConcurrencyLimitAllSettled(mains, SUBAGENT_LISTING_CONCURRENCY, async main => {
		const found: { file: TranscriptFile; agent: string }[] = [];
		for (const sub of await listSubSessionFiles(main.path)) {
			const stat = await fs.promises.stat(sub.file).catch(() => undefined);
			if (stat && (since === undefined || stat.mtimeMs >= since)) {
				found.push({ file: { path: sub.file, newest: stat.mtimeMs }, agent: sub.key });
			}
		}
		return found;
	});
	for (const [index, result] of results.entries()) {
		if (result?.status !== "fulfilled") {
			if (result) logger.debug("Subagent transcripts not listed", { error: String(result.reason) });
			continue;
		}
		const main = mains[index].index;
		for (const { file, agent } of result.value) {
			transcripts.files.push(file);
			transcripts.origins.push({ session: transcripts.origins[main].session, agent, main });
		}
	}
	return transcripts;
}

/**
 * Resolves a scanned file index to its origin. The project is the top-level session's working directory (a subagent
 * may run in a worktree of its own), else the transcript's own, else the scope's.
 */
function originOf(
	transcripts: Transcripts,
	headers: readonly TranscriptHeader[],
	scope: ActivityScope,
): (file: number) => ArchiveOrigin {
	const byFile = new Map(headers.map(header => [header.file, header]));
	return file => {
		const origin = transcripts.origins[file];
		const main = byFile.get(origin.main);
		const own = byFile.get(file);
		return {
			session: origin.session ?? main?.id ?? own?.id ?? "",
			agent: origin.agent,
			project: main?.cwd ?? own?.cwd ?? scope.cwd ?? "",
			file: transcripts.files[file].path,
		};
	};
}

/** ISO-8601 of Unix milliseconds; `null` for a record without a time. */
function isoTime(at: number): string | null {
	return at > 0 ? new Date(at).toISOString() : null;
}

/** `id[/agent]`, with the project when the view spans every project. */
function originLabel(origin: ArchiveOrigin, scope: ActivityScope): string {
	const label = origin.agent ? `${shortId(origin.session)}/${origin.agent}` : shortId(origin.session);
	return scope.cwd ? label : `${label} · ${shortenPath(origin.project)}`;
}

/** The longest string argument, the one that usually says what a call did (a command, a path, a pattern). */
function primaryArgument(args: Record<string, unknown>): string {
	let primary = "";
	for (const key in args) {
		const value = args[key];
		if (typeof value === "string" && value.length > primary.length) primary = value;
	}
	return primary || JSON.stringify(args);
}

/** `1,234 calls · 56 errors (4.5%)`. */
function countLabel(counted: { calls: number; errors: number }): string {
	const share = counted.calls > 0 ? ` (${((counted.errors / counted.calls) * 100).toFixed(1)}%)` : "";
	return `${formatCount("call", counted.calls)} · ${formatCount("error", counted.errors)}${share}`;
}
