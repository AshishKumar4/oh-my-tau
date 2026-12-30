/**
 * The branch a session file selects, read from its end, newest entry first.
 *
 * A file reaches past a gigabyte, and a reader mostly wants its recent part: the user's words of the last days, the
 * conversation since an entry. Lines are read in pieces from the end; each line's id and parent come from its keys
 * alone, and the branch is the chain of parents from the leaf the file selects, as the session loads it. Only the
 * lines a reader asks for are parsed, and reading stops when the reader stops.
 */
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

/** One complete line of a piece of the file. */
class Line {
	readonly #keys: LineKeys;

	constructor(
		readonly piece: Buffer,
		readonly start: number,
		readonly end: number,
		keys: LineKeys,
	) {
		this.#keys = { ...keys };
	}

	is(id: Buffer): boolean {
		const { idStart, idEnd } = this.#keys;
		return idEnd - idStart === id.length && this.piece.compare(id, 0, id.length, idStart, idEnd) === 0;
	}

	parent(): Buffer | null {
		const { parentStart, parentEnd } = this.#keys;
		return parentStart === NONE ? null : this.piece.subarray(parentStart, parentEnd);
	}

	parse(): SessionEntry | undefined {
		try {
			const value: unknown = JSON.parse(this.piece.toString("utf8", this.start, this.end));
			return isEntry(value) ? value : undefined;
		} catch (error) {
			if (error instanceof SyntaxError) return undefined;
			throw error;
		}
	}

	branchLine(): BranchLine {
		const head = Math.min(this.end, this.start + HEAD_BYTES);
		const type =
			this.piece.compare(TYPE_TOKEN, 0, TYPE_TOKEN.length, this.start, this.start + TYPE_TOKEN.length) === 0
				? stringAt(this.piece, this.start + TYPE_TOKEN.length, head)
				: undefined;
		const { idStart, idEnd } = this.#keys;
		return {
			id: JSON.parse(`"${this.piece.toString("utf8", idStart, idEnd)}"`),
			type,
			role: type === "message" ? valueAfter(this.piece, ROLE_TOKEN, this.start, head) : undefined,
			customType: valueAfter(this.piece, CUSTOM_TYPE_TOKEN, this.start, head),
			toolName: valueAfter(this.piece, TOOL_NAME_TOKEN, this.start, head),
			entry: () => this.parse(),
		};
	}
}

/** The complete lines before `size`, newest first; a last line still being written is not one yet. */
async function* linesBackward(
	handle: fs.FileHandle,
	size: number,
	signal: AbortSignal | undefined,
): AsyncGenerator<Line> {
	const keys: LineKeys = { idStart: 0, idEnd: 0, parentStart: 0, parentEnd: 0 };
	let end = size;
	let isEnd = true;
	for (let bytes = FIRST_PIECE_BYTES; end > 0;) {
		signal?.throwIfAborted();
		const at = Math.max(0, end - bytes);
		const piece = Buffer.allocUnsafe(end - at);
		const { bytesRead } = await handle.read(piece, 0, piece.length, at);
		if (bytesRead < piece.length) return;
		// Before the first line break of a piece is the end of an older line, unless the piece starts the file.
		const first = at === 0 ? 0 : piece.indexOf(NEWLINE) + 1;
		const last = isEnd ? piece.lastIndexOf(NEWLINE) + 1 : piece.length;
		if ((at > 0 && first === 0) || last <= first) {
			if (at === 0) return;
			bytes *= 2;
			continue;
		}
		isEnd = false;
		for (let lineEnd = last; lineEnd > first;) {
			const lineStart = Math.max(first, piece.lastIndexOf(NEWLINE, lineEnd - 2) + 1);
			const contentEnd = piece[lineEnd - 1] === NEWLINE ? lineEnd - 1 : lineEnd;
			if (contentEnd > lineStart && readKeys(piece, lineStart, contentEnd, keys)) {
				yield new Line(piece, lineStart, contentEnd, keys);
			}
			lineEnd = lineStart;
		}
		end = at + first;
		bytes = Math.min(bytes * 2, LONG_PIECE_BYTES);
	}
}

/** The JSON string value that starts at `at`, up to its closing quote before `end`; these values hold no escapes. */
function stringAt(source: Buffer, at: number, end: number): string | undefined {
	const close = source.indexOf(0x22, at);
	return close === NONE || close >= end ? undefined : source.toString("utf8", at, close);
}

function valueAfter(source: Buffer, token: Buffer, start: number, end: number): string | undefined {
	const found = source.indexOf(token, start);
	return found === NONE || found + token.length >= end ? undefined : stringAt(source, found + token.length, end);
}

function isEntry(value: unknown): value is SessionEntry {
	return typeof value === "object" && value !== null && "id" in value && "type" in value && value.type !== "session";
}

/** A message of a branch with the entry it came from. */
export interface BranchMessage {
	entry: string;
	message: AgentMessage;
}

/**
 * Every message of the branch `file` selects, oldest first, as a transcript shows them: compactions as their
 * summaries, the conversation before them included. Messages keep what a transcript reads; replay state goes.
 */
export async function readBranchMessages(file: string, signal?: AbortSignal): Promise<BranchMessage[]> {
	const messages: BranchMessage[] = [];
	for await (const line of branchLines(file, signal)) {
		const entry = line.entry();
		const message = entry && transcriptMessageOf(entry);
		if (message) messages.push({ entry: line.id, message });
	}
	return messages.reverse();
}

/** The message `entry` shows in a transcript, without what only a replay needs. */
function transcriptMessageOf(entry: SessionEntry): AgentMessage | undefined {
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
