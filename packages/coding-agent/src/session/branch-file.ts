/**
 * The branch a session file selects, read from its end, newest entry first.
 *
 * A file reaches past a gigabyte, and a reader mostly wants its recent part: the user's words of the last days, the
 * conversation since an entry. Lines are read in pieces from the end; each line's id and parent come from its keys
 * alone, and the branch is the chain of parents from the leaf the file selects, as the session loads it. Only the
 * lines a reader asks for are parsed, and reading stops when the reader stops.
 */
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { keyOf, type LineKeys, readKeys } from "./line-index";
import { createBranchSummaryMessage, createCompactionSummaryMessage } from "./messages";
import { type SessionEntry, sessionEntryLeafId } from "./session-entries";
import { customMessageEntryMessage } from "./transcript/transcript-entry";

const FIRST_PIECE_BYTES = 1 << 20;
/** Pieces grow to this size: few reads, and no more than this in memory at once. */
const LONG_PIECE_BYTES = 16 << 20;
/** How much of a line its head is: where its type, role, custom type and tool name stand. */
const HEAD_BYTES = 1024;
const NEWLINE = 0x0a;
const NONE = -1;

const TYPE_TOKEN = Buffer.from('{"type":"');
const ROLE_TOKEN = Buffer.from('"message":{"role":"');
const CUSTOM_TYPE_TOKEN = Buffer.from('"customType":"');
const TOOL_NAME_TOKEN = Buffer.from('"toolName":"');

/**
 * One entry of the branch. Its head tells its type, its message's role, its custom type and its tool name as the
 * file writes them; a field the head does not show is undefined, and only {@link entry} tells it then.
 */
export interface BranchLine {
	readonly id: string;
	readonly type: string | undefined;
	readonly role: string | undefined;
	readonly customType: string | undefined;
	readonly toolName: string | undefined;
	/** The entry; undefined for a line that does not parse as one, which the session's loader skips too. */
	entry(): SessionEntry | undefined;
}

/** The entries of the branch `file` selects, its leaf first; none for a file that does not exist. */
export async function* branchLines(file: string, signal?: AbortSignal): AsyncGenerator<BranchLine> {
	let handle: fs.FileHandle;
	try {
		handle = await fs.open(file, "r");
	} catch (error) {
		if (isEnoent(error)) return;
		throw error;
	}
	try {
		const { size } = await handle.stat();
		let leaf: string | null | undefined;
		let yielded = false;
		for (const pass of ["leaf", "self-selected"] as const) {
			let want: Buffer | null | undefined;
			for await (const line of linesBackward(handle, size, signal)) {
				if (want === undefined) {
					// The newest entry names the leaf; a leaf the file lost gives way to the newest self-selected one.
					const entry = line.parse();
					if (!entry) continue;
					leaf =
						pass === "leaf"
							? sessionEntryLeafId(entry)
							: entry.id === sessionEntryLeafId(entry)
								? entry.id
								: undefined;
					if (leaf === undefined) continue;
					if (leaf === null) return;
					want = keyOf(leaf);
				}
				if (want === null || !line.is(want)) continue;
				yielded = true;
				yield line.branchLine();
				want = line.parent();
				if (want === null) return;
			}
			if (yielded || leaf === undefined) return;
		}
	} finally {
		await handle.close();
	}
}

/** Bytes of a line's start that hold its keys and the fields its head tells, read alone for a line past a piece. */
const LONG_LINE_HEAD_BYTES = 64 << 10;

/**
 * One complete line of the file: `source[start, end)` is the line, or its head when the line runs past a piece, and
 * `whole` reads the rest when the entry is asked for.
 */
class Line {
	readonly #keys: LineKeys;

	constructor(
		readonly source: Buffer,
		readonly start: number,
		readonly end: number,
		keys: LineKeys,
		readonly whole?: () => Buffer,
	) {
		this.#keys = { ...keys };
	}

	is(id: Buffer): boolean {
		const { idStart, idEnd } = this.#keys;
		return idEnd - idStart === id.length && this.source.compare(id, 0, id.length, idStart, idEnd) === 0;
	}

	parent(): Buffer | null {
		const { parentStart, parentEnd } = this.#keys;
		return parentStart === NONE ? null : this.source.subarray(parentStart, parentEnd);
	}

	parse(): SessionEntry | undefined {
		try {
			const text = this.whole ? this.whole().toString("utf8") : this.source.toString("utf8", this.start, this.end);
			const value: unknown = JSON.parse(text);
			return isEntry(value) ? value : undefined;
		} catch (error) {
			if (error instanceof SyntaxError) return undefined;
			throw error;
		}
	}

	branchLine(): BranchLine {
		const head = Math.min(this.end, this.start + HEAD_BYTES);
		const type =
			this.source.compare(TYPE_TOKEN, 0, TYPE_TOKEN.length, this.start, this.start + TYPE_TOKEN.length) === 0
				? stringAt(this.source, this.start + TYPE_TOKEN.length, head)
				: undefined;
		const { idStart, idEnd } = this.#keys;
		return {
			id: JSON.parse(`"${this.source.toString("utf8", idStart, idEnd)}"`),
			type,
			role: type === "message" ? valueAfter(this.source, ROLE_TOKEN, this.start, head) : undefined,
			customType: valueAfter(this.source, CUSTOM_TYPE_TOKEN, this.start, head),
			toolName: valueAfter(this.source, TOOL_NAME_TOKEN, this.start, head),
			entry: () => this.parse(),
		};
	}
}

/**
 * The complete lines of the file, newest first; a last line still being written is not one yet. A piece holds at most
 * {@link LONG_PIECE_BYTES}; a line longer than that is found by its line breaks, its head read alone, and the whole of
 * it only when its entry is asked for, while the file is still open.
 */
async function* linesBackward(
	handle: fs.FileHandle,
	size: number,
	signal: AbortSignal | undefined,
): AsyncGenerator<Line> {
	const keys: LineKeys = { idStart: 0, idEnd: 0, parentStart: 0, parentEnd: 0 };
	// Past the last line break: the line after it is still being written.
	let end = (await lineBreakBefore(handle, size, signal)) + 1;
	for (let bytes = FIRST_PIECE_BYTES; end > 0;) {
		signal?.throwIfAborted();
		const at = Math.max(0, end - bytes);
		const piece = await readAt(handle, at, end - at);
		// Before the first line break of a piece is the end of an older line, unless the piece starts the file.
		const first = at === 0 ? 0 : piece.indexOf(NEWLINE) + 1;
		if (first === piece.length) {
			// The piece holds the end of one line alone.
			if (bytes < LONG_PIECE_BYTES) {
				bytes = Math.min(bytes * 2, LONG_PIECE_BYTES);
				continue;
			}
			const start = (await lineBreakBefore(handle, at, signal)) + 1;
			const line = await longLine(handle, start, end - 1, keys);
			if (line) yield line;
			end = start;
			continue;
		}
		for (let lineEnd = piece.length; lineEnd > first;) {
			const lineStart = lineEnd < 2 ? 0 : Math.max(first, piece.lastIndexOf(NEWLINE, lineEnd - 2) + 1);
			const contentEnd = lineEnd - 1;
			if (contentEnd > lineStart && readKeys(piece, lineStart, contentEnd, keys)) {
				yield new Line(piece, lineStart, contentEnd, keys);
			}
			lineEnd = lineStart;
		}
		end = at + first;
		bytes = Math.min(bytes * 2, LONG_PIECE_BYTES);
	}
}

/** Where the last line break before `end` stands; -1 when none does. Holds one piece at a time. */
async function lineBreakBefore(handle: fs.FileHandle, end: number, signal: AbortSignal | undefined): Promise<number> {
	for (let to = end, bytes = FIRST_PIECE_BYTES; to > 0; bytes = Math.min(bytes * 2, LONG_PIECE_BYTES)) {
		signal?.throwIfAborted();
		const at = Math.max(0, to - bytes);
		const found = (await readAt(handle, at, to - at)).lastIndexOf(NEWLINE);
		if (found !== NONE) return at + found;
		to = at;
	}
	return NONE;
}

/** The line `[start, end)` of a file, longer than a piece: its head now, the whole of it when asked for. */
async function longLine(handle: fs.FileHandle, start: number, end: number, keys: LineKeys): Promise<Line | undefined> {
	const head = await readAt(handle, start, Math.min(end - start, LONG_LINE_HEAD_BYTES));
	const whole = () => {
		const bytes = Buffer.allocUnsafe(end - start);
		nodeFs.readSync(handle.fd, bytes, 0, bytes.length, start);
		return bytes;
	};
	if (readKeys(head, 0, head.length, keys)) return new Line(head, 0, head.length, keys, whole);
	// Keys past the head, which no writer puts there: the whole line tells them.
	const bytes = whole();
	return readKeys(bytes, 0, bytes.length, keys) ? new Line(bytes, 0, bytes.length, keys) : undefined;
}

async function readAt(handle: fs.FileHandle, at: number, length: number): Promise<Buffer> {
	const bytes = Buffer.allocUnsafe(length);
	const { bytesRead } = await handle.read(bytes, 0, length, at);
	return bytesRead < length ? bytes.subarray(0, bytesRead) : bytes;
}

/** The JSON string value that starts at `at`, up to its closing quote before `end`; these values hold no escapes. */
function stringAt(source: Buffer, at: number, end: number): string | undefined {
	const close = source.subarray(at, end).indexOf(0x22);
	return close === NONE ? undefined : source.toString("utf8", at, at + close);
}

/** The string value after `token` within `source[start, end)`; only that much of the line is searched. */
function valueAfter(source: Buffer, token: Buffer, start: number, end: number): string | undefined {
	const found = source.subarray(start, end).indexOf(token);
	return found === NONE ? undefined : stringAt(source, start + found + token.length, end);
}

function isEntry(value: unknown): value is SessionEntry {
	return typeof value === "object" && value !== null && "id" in value && "type" in value && value.type !== "session";
}

/** The message `entry` shows in a transcript, without what only a replay needs. */
export function transcriptMessageOf(entry: SessionEntry): AgentMessage | undefined {
	switch (entry.type) {
		case "message": {
			// Timed when the session took it in, as every other entry of a transcript is.
			const message = { ...entry.message, timestamp: Date.parse(entry.timestamp) };
			if (message.role === "assistant") {
				return {
					...message,
					content: message.content.filter(block => block.type !== "redactedThinking"),
					providerPayload: undefined,
				};
			}
			return message.role === "toolResult" ? { ...message, details: undefined } : message;
		}
		case "custom_message":
			return customMessageEntryMessage(entry);
		case "compaction":
			return createCompactionSummaryMessage(entry.summary, entry.tokensBefore, entry.timestamp, {
				shortSummary: entry.shortSummary,
				method: entry.method,
			});
		case "branch_summary":
			return entry.summary ? createBranchSummaryMessage(entry.summary, entry.fromId, entry.timestamp) : undefined;
		default:
			return undefined;
	}
}
