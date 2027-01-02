/**
 * A long session's history as a cold load holds it, read without parsing its payloads.
 *
 * Each line of a session file becomes its skeleton: the line's JSON with every payload value that may stay on disk
 * (`coldKeysFor`) written as `null`. A walk of the line finds those values, checks them by JSON's grammar, and the rest
 * of the line is checked by parsing the skeleton; a line the walk does not take leaves the whole file to the full
 * loader. A cold load builds each entry from its skeleton and leaves the payload to `cold-history.ts`, which reads the
 * line back on first touch.
 *
 * The walk is what a long file costs. Its history index, a cache under the session's artifacts directory, spares it:
 * for each line, where it is, where the payloads the walk found in it are, and a digest of the line's bytes together
 * with that record. A later load still reads every line of the session file, the one source of truth, and takes a
 * line's record only when the digest proves the line is byte for byte the one the walk read, and the record the one it
 * wrote; any other line is walked. The index holds nothing the session file does not prove, no text of it. It is
 * written under a name of its writer's own and renamed into place, so a reader never meets half of one, and a program
 * that does not know it, or knows another version of it (`v` in its name), reads and writes the session file as ever.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { isEexist, isEisdir, isEnoent, isEnotdir, logger } from "@oh-my-pi/pi-utils";
import { holdsCheckpointState } from "./checkpoint-entries";
import { BLOB_REF_MARK, coldKeysFor, fingerprintOf, isJsonSpace, lineDigest, type SkeletonEntry } from "./cold-history";
import { REWIND_REPORT_MESSAGE_TYPE } from "./messages";
import { CURRENT_SESSION_VERSION, type SessionEntry, type SessionHeader } from "./session-entries";
import { applyTitleSlot } from "./session-loader";
import { parseTitleSlotLine, type SessionTitleUpdate, titleUpdateFromSlot } from "./session-title-slot";

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;
const OPEN_BRACKET = 0x5b;
const CLOSE_BRACKET = 0x5d;
const COLON = 0x3a;
const COMMA = 0x2c;
const NEWLINE = 0x0a;
const MINUS = 0x2d;
const PLUS = 0x2b;
const DOT = 0x2e;
const ZERO = 0x30;
const LOWER_E = 0x65;
const UPPER_E = 0x45;
const LITERALS = [Buffer.from("true"), Buffer.from("false"), Buffer.from("null")];
const NULL_BYTES = Buffer.from("null");
const NEWLINE_BYTES = Buffer.from("\n");

const READ_CHUNK_BYTES = 16 * 1024 * 1024;
/** What is read at a time of a file's first lines, which are short but for a header that carries much. */
const PREFIX_CHUNK_BYTES = 64 * 1024;
/** A smaller file loads whole: reading its payloads costs less than any walk saves. */
const COLD_LOAD_MIN_BYTES = 8 * 1024 * 1024;
/** Lines walked, not proven by the index, that make a load write it again. */
const INDEX_REFRESH_BYTES = 4 * 1024 * 1024;
/**
 * The format of the index; a reader of another one leaves it to its own writer. 2: records without text, each
 * proven by the line it describes. 3: the ids of a reply's tool calls kept on disk, in its record. 4: a compaction's
 * archive and user words left on disk too.
 */
const INDEX_VERSION = 4;
const INDEX_FILE = `history.v${INDEX_VERSION}.idx`;
/** An index, of any version, and a write of one in progress: `history.v2.idx`, `history.v2.idx.<writer>.tmp`. */
const INDEX_FILE_PATTERN = /^history\.v\d+\.idx(?:\..+\.tmp)?$/;
const TEMPORARY_PATTERN = /^history\.v\d+\.idx\..+\.tmp$/;
/** A temporary index older than this was left by a writer that did not finish. */
const STALE_WRITE_MS = 60 * 60_000;
/** How many records a write hands to the file between turns of the event loop. */
const WRITE_SLICE_RECORDS = 8_192;
/** The payload keys a record may name, and the number each is hashed as. */
const COLD_KEY_CODES: Readonly<Record<string, number>> = {
	content: 1,
	details: 2,
	providerPayload: 3,
	data: 4,
	preserveData: 5,
	userWords: 6,
};

/** Where the payloads of a line left on disk are: key, start and end within the line, in the order of the line. */
type ColdCuts = [key: string, start: number, end: number][];

/** What the index keeps of one line. */
interface IndexRecord {
	/** Where the line starts in the file, and its length without the newline. */
	offset: number;
	length: number;
	/** {@link recordDigest} of the line and the rest of this record. */
	digest: string;
	/** Undefined for a line read whole. */
	cold: ColdCuts | undefined;
	/**
	 * Of an assistant reply whose content stays on disk, the ids of the tool calls among its content blocks, or `"?"`
	 * where their spelling leaves only a parse to tell; undefined for any other line.
	 */
	calls: string[] | "?" | undefined;
}

/** A line read as its skeleton, and the record of it an index keeps. */
interface ReadLine {
	record: IndexRecord;
	/** The line's JSON with each payload value in `record.cold` written as `null`; the line itself when none is. */
	text: string;
	entry: SessionEntry;
}

/** Bounds of the members of one JSON object: key start and end inside its quotes, value start and end. */
class Members {
	count = 0;
	bounds = new Int32Array(64);

	reset(): void {
		this.count = 0;
	}

	push(keyStart: number, keyEnd: number, valueStart: number, valueEnd: number): void {
		const at = this.count * 4;
		if (at + 4 > this.bounds.length) {
			const grown = new Int32Array(this.bounds.length * 2);
			grown.set(this.bounds);
			this.bounds = grown;
		}
		this.bounds[at] = keyStart;
		this.bounds[at + 1] = keyEnd;
		this.bounds[at + 2] = valueStart;
		this.bounds[at + 3] = valueEnd;
		this.count++;
	}

	/** The member whose key is `key`, or -1; only for keys {@link plainKeys} vouched for. */
	find(source: Buffer, key: string): number {
		for (let member = 0; member < this.count; member++) {
			const start = this.bounds[member * 4]!;
			if (this.bounds[member * 4 + 1]! - start !== key.length) continue;
			let same = true;
			for (let at = 0; at < key.length; at++) {
				if (source[start + at] !== key.charCodeAt(at)) {
					same = false;
					break;
				}
			}
			if (same) return member;
		}
		return -1;
	}

	/** Whether every key is spelled without escapes and none is given twice: then {@link find} finds what JSON reads. */
	plainKeys(source: Buffer): boolean {
		for (let member = 0; member < this.count; member++) {
			const start = this.bounds[member * 4]!;
			const end = this.bounds[member * 4 + 1]!;
			if (source.subarray(start, end).includes(BACKSLASH)) return false;
			for (let other = 0; other < member; other++) {
				const otherStart = this.bounds[other * 4]!;
				if (this.bounds[other * 4 + 1]! - otherStart !== end - start) continue;
				if (source.compare(source, otherStart, otherStart + end - start, start, end) === 0) return false;
			}
		}
		return true;
	}

	valueStart(member: number): number {
		return this.bounds[member * 4 + 2]!;
	}

	valueEnd(member: number): number {
		return this.bounds[member * 4 + 3]!;
	}

	/** The member's value when it is a string; undefined for another value, or a string JSON would not take. */
	plainString(source: Buffer, member: number): string | undefined {
		if (member === -1) return undefined;
		const start = this.valueStart(member);
		const end = this.valueEnd(member);
		if (source[start] !== QUOTE) return undefined;
		// Types, roles and tool names are written without escapes.
		if (!source.subarray(start + 1, end - 1).includes(BACKSLASH)) return source.toString("utf8", start + 1, end - 1);
		try {
			return JSON.parse(source.toString("utf8", start, end));
		} catch {
			return undefined;
		}
	}
}

function skipSpace(source: Buffer, at: number, end: number): number {
	while (at < end && isJsonSpace(source[at])) at++;
	return at;
}

/** The closing quote of the string that opens at `open`; -1 when the line ends first. */
function stringEnd(source: Buffer, open: number, end: number): number {
	for (let from = open + 1; ;) {
		const quote = source.indexOf(QUOTE, from);
		if (quote === -1 || quote >= end) return -1;
		let backslashes = 0;
		while (source[quote - 1 - backslashes] === BACKSLASH) backslashes++;
		if (backslashes % 2 === 0) return quote;
		from = quote + 1;
	}
}

/** Where the value that starts at `at` ends; -1 when the line ends first. */
function valueEnd(source: Buffer, at: number, end: number): number {
	const first = source[at];
	if (first === QUOTE) {
		const close = stringEnd(source, at, end);
		return close === -1 ? -1 : close + 1;
	}
	if (first !== OPEN_BRACE && first !== OPEN_BRACKET) {
		while (at < end) {
			const byte = source[at];
			if (byte === COMMA || byte === CLOSE_BRACE || byte === CLOSE_BRACKET || isJsonSpace(byte)) break;
			at++;
		}
		return at;
	}
	let depth = 0;
	while (at < end) {
		const byte = source[at];
		if (byte === QUOTE) {
			const close = stringEnd(source, at, end);
			if (close === -1) return -1;
			at = close + 1;
			continue;
		}
		if (byte === OPEN_BRACE || byte === OPEN_BRACKET) depth++;
		else if ((byte === CLOSE_BRACE || byte === CLOSE_BRACKET) && --depth === 0) return at + 1;
		at++;
	}
	return -1;
}

/** Where the number, `true`, `false` or `null` that starts at `at` ends, by JSON's grammar; -1 for none. */
function primitiveEnd(source: Buffer, at: number, end: number): number {
	for (const literal of LITERALS) {
		if (source[at] !== literal[0]) continue;
		if (at + literal.length > end || !source.subarray(at, at + literal.length).equals(literal)) return -1;
		return at + literal.length;
	}
	if (source[at] === MINUS) at++;
	if (source[at] === ZERO) at++;
	else if (isNonZeroDigit(source[at])) at = digitsEnd(source, at, end);
	else return -1;
	if (source[at] === DOT) {
		if (!isDigit(source[at + 1])) return -1;
		at = digitsEnd(source, at + 1, end);
	}
	if (source[at] === LOWER_E || source[at] === UPPER_E) {
		at++;
		if (source[at] === PLUS || source[at] === MINUS) at++;
		if (!isDigit(source[at])) return -1;
		at = digitsEnd(source, at, end);
	}
	return at <= end ? at : -1;
}

function isDigit(byte: number | undefined): boolean {
	return byte !== undefined && byte >= ZERO && byte <= ZERO + 9;
}

function isNonZeroDigit(byte: number | undefined): boolean {
	return byte !== undefined && byte > ZERO && byte <= ZERO + 9;
}

function digitsEnd(source: Buffer, at: number, end: number): number {
	while (at < end && isDigit(source[at])) at++;
	return at;
}

/**
 * Where the JSON value that starts at `at` ends, by JSON's grammar outside its strings; -1 when it is none. A
 * string is taken by its closing quote: what it holds is {@link holdsBadStringBytes}'s to judge.
 */
function jsonValueEnd(source: Buffer, at: number, end: number): number {
	const open: number[] = [];
	let expectKey = false;
	for (;;) {
		at = skipSpace(source, at, end);
		if (expectKey) {
			if (source[at] !== QUOTE) return -1;
			const close = stringEnd(source, at, end);
			if (close === -1) return -1;
			at = skipSpace(source, close + 1, end);
			if (source[at] !== COLON) return -1;
			at = skipSpace(source, at + 1, end);
			expectKey = false;
		}
		const first = source[at];
		if (first === OPEN_BRACE || first === OPEN_BRACKET) {
			const inner = skipSpace(source, at + 1, end);
			if (source[inner] === (first === OPEN_BRACE ? CLOSE_BRACE : CLOSE_BRACKET)) {
				at = inner + 1;
			} else {
				open.push(first);
				expectKey = first === OPEN_BRACE;
				at = inner;
				continue;
			}
		} else if (first === QUOTE) {
			const close = stringEnd(source, at, end);
			if (close === -1) return -1;
			at = close + 1;
		} else {
			at = primitiveEnd(source, at, end);
			if (at === -1) return -1;
		}
		// A value ended: close what it ends, or go on to the next member.
		for (;;) {
			const container = open.at(-1);
			if (container === undefined) return at;
			at = skipSpace(source, at, end);
			const byte = source[at];
			if (byte === COMMA) {
				at++;
				expectKey = container === OPEN_BRACE;
				break;
			}
			if (byte !== (container === OPEN_BRACE ? CLOSE_BRACE : CLOSE_BRACKET)) return -1;
			open.pop();
			at++;
		}
	}
}

/**
 * Bytes no JSON string holds as they stand: a control character, or a backslash that escapes nothing an escape may
 * be. One escaped itself (`\\x`) is none: the backslashes before a candidate decide.
 */
const BAD_STRING_BYTES = /[\x00-\x1f]|\\(?:[^"\\/bfnrtu]|u(?![0-9A-Fa-f]{4}))/g;

/** Whether `text`, JSON outside and inside its strings, holds bytes none of its strings may hold. */
function holdsBadStringBytes(text: string): boolean {
	BAD_STRING_BYTES.lastIndex = 0;
	for (let match = BAD_STRING_BYTES.exec(text); match; match = BAD_STRING_BYTES.exec(text)) {
		const at = match.index;
		// Whitespace between values may be a tab or a return: such a rare line is left to the full load all the same.
		if (text.charCodeAt(at) !== BACKSLASH) return true;
		let run = 1;
		while (at - run >= 0 && text.charCodeAt(at - run) === BACKSLASH) run++;
		if (run % 2 === 1) return true;
		BAD_STRING_BYTES.lastIndex = at + 1;
	}
	return false;
}

/** Whether `source[start, end)` is one JSON value, as `JSON.parse` would take it. */
function isJsonValue(source: Buffer, start: number, end: number): boolean {
	return jsonValueEnd(source, start, end) === end && !holdsBadStringBytes(source.toString("latin1", start, end));
}

/** The entry a line's text, one object by its walk, parses to; undefined for text `JSON.parse` does not take. */
function parseEntry(text: string): SessionEntry | undefined {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/**
 * The members of the object `source[start, end)`, or false when it is not one object alone: JSON the session loader
 * would not read as one record is left to it.
 */
function readObject(source: Buffer, start: number, end: number, into: Members, whole: boolean): boolean {
	into.reset();
	let at = skipSpace(source, start, end);
	if (source[at] !== OPEN_BRACE) return false;
	at = skipSpace(source, at + 1, end);
	if (source[at] === CLOSE_BRACE) return !whole || skipSpace(source, at + 1, end) === end;
	while (at < end) {
		if (source[at] !== QUOTE) return false;
		const keyEnd = stringEnd(source, at, end);
		if (keyEnd === -1) return false;
		const keyStart = at + 1;
		at = skipSpace(source, keyEnd + 1, end);
		if (source[at] !== COLON) return false;
		at = skipSpace(source, at + 1, end);
		const valueStart = at;
		const close = valueEnd(source, at, end);
		if (close === -1 || close === valueStart) return false;
		into.push(keyStart, keyEnd, valueStart, close);
		at = skipSpace(source, close, end);
		if (source[at] === CLOSE_BRACE) return !whole || skipSpace(source, at + 1, end) === end;
		if (source[at] !== COMMA) return false;
		at = skipSpace(source, at + 1, end);
	}
	return false;
}

const entryMembers = new Members();
const messageMembers = new Members();

/**
 * Whether a line may hold checkpoint or rewind state (`holdsCheckpointState`), which history never leaves cold: a
 * checkpoint or rewind result, a `bash` result that ran tool commands, a rewind report. The line is then parsed
 * whole, and the state itself decides.
 */
function mayHoldCheckpointState(
	source: Buffer,
	type: string,
	role: string | undefined,
	toolName: string | undefined,
	customType: string | undefined,
): boolean {
	if (type === "custom_message") return customType === REWIND_REPORT_MESSAGE_TYPE;
	if (role !== "toolResult") return false;
	if (toolName === "checkpoint" || toolName === "rewind") return true;
	if (toolName !== "bash") return false;
	const details = messageMembers.find(source, "details");
	// Any backslash may spell the key escaped: the parse decides then.
	if (details === -1) return false;
	const bytes = source.subarray(messageMembers.valueStart(details), messageMembers.valueEnd(details));
	return bytes.includes('"toolCommands"') || bytes.includes(BACKSLASH);
}

/** The line `source[start, end)` read whole: its text, parsed; undefined for one no entry of a session. */
function wholeLine(source: Buffer, start: number, end: number, offset: number): ReadLine | undefined {
	const text = source.toString("utf8", start, end);
	const entry = parseEntry(text);
	const type: string | undefined = entry?.type;
	if (!entry || type === "session" || type === "title") return undefined;
	return {
		record: {
			offset,
			length: end - start,
			digest: recordDigest(source, start, end, undefined, undefined),
			cold: undefined,
			calls: undefined,
		},
		text,
		entry,
	};
}

/**
 * The line `source[start, end)` at file offset `offset` walked into its skeleton; undefined when the line is not one
 * JSON object of an entry as `JSON.parse` takes it, which only the full loader reads as the session does.
 */
function walkLine(source: Buffer, start: number, end: number, offset: number, gcReads: boolean): ReadLine | undefined {
	if (!readObject(source, start, end, entryMembers, true)) return undefined;
	// Keys spelled with escapes or given twice are found by the parser as the loader finds them: the line is read whole.
	if (!entryMembers.plainKeys(source)) return wholeLine(source, start, end, offset);
	const type = entryMembers.plainString(source, entryMembers.find(source, "type"));
	if (type === undefined || type === "session" || type === "title") return undefined;
	let holder = entryMembers;
	let role: string | undefined;
	let toolName: string | undefined;
	let pruned = false;
	if (type === "message") {
		const message = entryMembers.find(source, "message");
		if (message === -1) return wholeLine(source, start, end, offset);
		if (!readObject(source, entryMembers.valueStart(message), entryMembers.valueEnd(message), messageMembers, false))
			return undefined;
		if (!messageMembers.plainKeys(source)) return wholeLine(source, start, end, offset);
		holder = messageMembers;
		role = messageMembers.plainString(source, messageMembers.find(source, "role"));
		toolName = messageMembers.plainString(source, messageMembers.find(source, "toolName"));
		pruned = messageMembers.find(source, "prunedAt") !== -1;
	}
	const customType =
		type === "custom_message" ? entryMembers.plainString(source, entryMembers.find(source, "customType")) : undefined;
	const cuts: { key: string; start: number; end: number }[] = [];
	for (const key of coldKeysFor(type, role, toolName, pruned) ?? []) {
		const member = holder.find(source, key);
		if (member !== -1) cuts.push({ key, start: holder.valueStart(member), end: holder.valueEnd(member) });
	}
	// A blob the line names stays only while a journal gc reads names it: elsewhere the payload is read now.
	if (cuts.length === 0 || (!gcReads && namesBlob(source, start, end))) return wholeLine(source, start, end, offset);
	// What stays on disk is read back on first touch: it must be JSON as the full load would have read it, or the
	// line is one the cold load leaves to that load. The rest of the line is checked by parsing its skeleton.
	for (const cut of cuts) if (!isJsonValue(source, cut.start, cut.end)) return undefined;
	if (mayHoldCheckpointState(source, type, role, toolName, customType)) {
		const whole = wholeLine(source, start, end, offset);
		if (!whole || holdsCheckpointState(whole.entry)) return whole;
	}
	cuts.sort((a, b) => a.start - b.start);
	const cold: ColdCuts = cuts.map(cut => [cut.key, cut.start - start, cut.end - start]);
	const text = skeletonText(source, start, end, cold);
	const entry = parseEntry(text);
	if (!entry) return undefined;
	const content = role === "assistant" ? cuts.find(cut => cut.key === "content") : undefined;
	const calls = content && contentCalls(source, content.start, content.end);
	return {
		record: { offset, length: end - start, digest: recordDigest(source, start, end, cold, calls), cold, calls },
		text,
		entry,
	};
}

/** Whether the line `source[start, end)` names a blob. */
function namesBlob(source: Buffer, start: number, end: number): boolean {
	return source.subarray(start, end).includes(BLOB_REF_MARK);
}

/** The skeleton of the line `source[start, end)`: each payload `cold` places in it written as `null`. */
function skeletonText(source: Buffer, start: number, end: number, cold: ColdCuts): string {
	const parts: string[] = [];
	let from = start;
	for (const [, cutStart, cutEnd] of cold) {
		parts.push(source.toString("utf8", from, start + cutStart), "null");
		from = start + cutEnd;
	}
	parts.push(source.toString("utf8", from, end));
	return parts.join("");
}

/** The seed of a record's digest: FNV-1a over its fields, so the digest proves the record along with the line. */
function recordSeed(length: number, cold: ColdCuts | undefined, calls: IndexRecord["calls"]): number {
	let seed = Math.imul(0x811c9dc5 ^ length, 0x01000193);
	for (const [key, cutStart, cutEnd] of cold ?? []) {
		seed = Math.imul(seed ^ COLD_KEY_CODES[key]!, 0x01000193);
		seed = Math.imul(seed ^ cutStart, 0x01000193);
		seed = Math.imul(seed ^ cutEnd, 0x01000193);
	}
	if (calls === "?") seed = Math.imul(seed ^ 0x3f, 0x01000193);
	else for (const id of calls ?? []) seed = Math.imul(seed ^ Bun.hash.crc32(id), 0x01000193);
	return seed >>> 0;
}

/** A digest of the line `source[start, end)` and of the record of it that places `cold` and `calls` in it. */
function recordDigest(
	source: Buffer,
	start: number,
	end: number,
	cold: ColdCuts | undefined,
	calls: IndexRecord["calls"],
): string {
	return lineDigest(source.subarray(start, end), recordSeed(end - start, cold, calls));
}

const blockMembers = new Members();

/**
 * The ids of the tool calls among the content blocks `source[start, end)` of an assistant reply, the array's own
 * elements and nothing nested in them; `"?"` when a block's keys are spelled with escapes or given twice, or an id is
 * no string: only a parse tells those.
 */
function contentCalls(source: Buffer, start: number, end: number): string[] | "?" {
	let at = skipSpace(source, start, end);
	if (source[at] !== OPEN_BRACKET) return "?";
	const ids: string[] = [];
	at = skipSpace(source, at + 1, end);
	if (source[at] === CLOSE_BRACKET) return ids;
	for (;;) {
		const elementEnd = valueEnd(source, at, end);
		if (elementEnd === -1) return "?";
		if (source[at] === OPEN_BRACE) {
			if (!readObject(source, at, elementEnd, blockMembers, false) || !blockMembers.plainKeys(source)) return "?";
			if (blockMembers.plainString(source, blockMembers.find(source, "type")) === "toolCall") {
				// A call without an id has none to answer.
				const id = blockMembers.find(source, "id");
				if (id !== -1) {
					const value = blockMembers.plainString(source, id);
					if (value === undefined) return "?";
					ids.push(value);
				}
			}
		}
		at = skipSpace(source, elementEnd, end);
		if (source[at] === CLOSE_BRACKET) return ids;
		if (source[at] !== COMMA) return "?";
		at = skipSpace(source, at + 1, end);
	}
}

/** The parts of the skeleton bytes of the line `source[start, end)`: each payload `cold` places in it as `null`. */
function skeletonParts(
	source: Buffer,
	start: number,
	end: number,
	cold: ColdCuts | undefined,
	into: Uint8Array[],
): void {
	let from = start;
	for (const [, cutStart, cutEnd] of cold ?? []) {
		into.push(source.subarray(from, start + cutStart), NULL_BYTES);
		from = start + cutEnd;
	}
	into.push(source.subarray(from, end), NEWLINE_BYTES);
}

/** Read `fd` from `from` to `to` in chunks and hand each complete line to `visit`; false when the last one has no end. */
function readLines(
	fd: number,
	from: number,
	to: number,
	visit: (source: Buffer, start: number, end: number, offset: number) => boolean,
	chunkBytes = READ_CHUNK_BYTES,
): "done" | "stopped" | "unterminated" {
	let carry = Buffer.alloc(0);
	let position = from;
	while (position < to) {
		const length = Math.min(chunkBytes, to - position);
		const bytes = Buffer.allocUnsafe(carry.length + length);
		carry.copy(bytes);
		let filled = 0;
		while (filled < length) {
			const read = fs.readSync(fd, bytes, carry.length + filled, length - filled, position + filled);
			if (read === 0) throw new Error("Session file ended while it was read");
			filled += read;
		}
		const base = position - carry.length;
		position += length;
		let lineStart = 0;
		for (let newline = bytes.indexOf(NEWLINE); newline !== -1; newline = bytes.indexOf(NEWLINE, lineStart)) {
			if (!visit(bytes, lineStart, newline, base + lineStart)) return "stopped";
			lineStart = newline + 1;
		}
		carry = Buffer.from(bytes.subarray(lineStart));
	}
	return carry.length === 0 ? "done" : "unterminated";
}

/** The first lines of a session file: its title slot when it has one, its header, and where its entries start. */
export interface FilePrefix {
	titleLine: string | undefined;
	headerLine: string;
	/** Where the first entry's line starts. */
	bodyStart: number;
}

/** Read the title slot and header lines of `fd`; undefined when the file has no second line or no first. */
export function readFilePrefix(
	fd: number,
	size: number,
	isTitleSlot: (line: string) => boolean,
): FilePrefix | undefined {
	const lines: { text: string; end: number }[] = [];
	readLines(
		fd,
		0,
		size,
		(source, start, end, offset) => {
			lines.push({ text: source.toString("utf8", start, end), end: offset + (end - start) + 1 });
			return lines.length < 2 && !(lines.length === 1 && !isTitleSlot(lines[0]!.text.trim()));
		},
		PREFIX_CHUNK_BYTES,
	);
	const [first, second] = lines;
	if (!first) return undefined;
	if (!isTitleSlot(first.text.trim())) return { titleLine: undefined, headerLine: first.text, bodyStart: first.end };
	if (!second) return undefined;
	return { titleLine: first.text, headerLine: second.text, bodyStart: second.end };
}

/** Where the history index of the session file `sessionFile` is kept; undefined for a file without artifacts. */
export function historyIndexPath(sessionFile: string): string | undefined {
	if (!sessionFile.endsWith(".jsonl")) return undefined;
	return path.join(sessionFile.slice(0, -".jsonl".length), INDEX_FILE);
}

/**
 * Whether `file` is a history index, or a write of one: so named at the root of a transcript's artifacts, a session's
 * or a subagent's, beside the transcript (or its archive) that directory is named for. A cache of that transcript, it
 * goes with no copy of the artifacts; a file of that name anywhere else is a user's own.
 */
export function isHistoryIndexPath(file: string): boolean {
	if (!INDEX_FILE_PATTERN.test(path.basename(file))) return false;
	const transcript = `${path.dirname(file)}.jsonl`;
	return fs.existsSync(transcript) || fs.existsSync(`${transcript}.gz`);
}

/** Remove every history index, and write of one, from the artifacts tree `directory`. */
export async function removeHistoryIndexes(directory: string): Promise<void> {
	let names: string[];
	try {
		names = await fs.promises.readdir(directory, { recursive: true });
	} catch (error) {
		if (isEnoent(error) || isEnotdir(error)) return;
		throw error;
	}
	for (const name of names) {
		const file = path.join(directory, name);
		if (isHistoryIndexPath(file)) await fs.promises.rm(file, { force: true });
	}
}

/** A record as the index writes it: offset, length, digest, the payload places or null, the tool calls or null. */
function recordLine(record: IndexRecord): string {
	return `${JSON.stringify([record.offset, record.length, record.digest, record.cold ?? null, record.calls ?? null])}\n`;
}

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** `value` as a record of a line, when it has a record's shape; undefined for anything else. */
function recordOf(value: unknown): IndexRecord | undefined {
	if (!Array.isArray(value) || value.length !== 5) return undefined;
	const [offset, length, digest, cold, listed] = value;
	if (!isCount(offset) || !isCount(length) || typeof digest !== "string") return undefined;
	let calls: IndexRecord["calls"];
	if (listed === "?") calls = "?";
	else if (Array.isArray(listed) && listed.every(id => typeof id === "string")) calls = listed;
	else if (listed !== null) return undefined;
	if (cold === null) return calls === undefined ? { offset, length, digest, cold: undefined, calls } : undefined;
	if (!Array.isArray(cold) || cold.length === 0) return undefined;
	let after = 0;
	for (const cut of cold) {
		if (!Array.isArray(cut) || cut.length !== 3) return undefined;
		const [key, start, end] = cut;
		if (typeof key !== "string" || !Object.hasOwn(COLD_KEY_CODES, key) || !isCount(start) || !isCount(end))
			return undefined;
		if (start < after || end <= start || end > length) return undefined;
		after = end;
	}
	return { offset, length, digest, cold, calls };
}

/**
 * The records of the index at `indexPath` for the session `sessionId`, in file order; none when there is no index,
 * it is of another session or version, or anything of it is not as an index writes it. Reading it never fails a
 * load: whatever the index is, every line it describes is proven by the session file before it is taken.
 */
async function readIndexRecords(indexPath: string, sessionId: string): Promise<IndexRecord[]> {
	let bytes: Uint8Array;
	try {
		bytes = await Bun.file(indexPath).bytes();
	} catch (error) {
		if (!isEnoent(error) && !isEnotdir(error))
			logger.warn("Could not read a session's history index", { path: indexPath, error: String(error) });
		return [];
	}
	try {
		const values = Bun.JSONL.parse(bytes);
		const header: unknown = values[0];
		if (typeof header !== "object" || header === null || Reflect.get(header, "v") !== INDEX_VERSION) return [];
		if (Reflect.get(header, "session") !== sessionId) return [];
		const records: IndexRecord[] = [];
		for (let index = 1; index < values.length; index++) {
			const record = recordOf(values[index]);
			if (!record || (records.length > 0 && record.offset <= records.at(-1)!.offset)) return [];
			records.push(record);
		}
		return records;
	} catch {
		return [];
	}
}

/** A write of the index with the records of every line a load read. */
export class HistoryIndexWrite {
	readonly #indexPath: string;
	readonly #sessionId: string;
	#records: IndexRecord[];

	constructor(indexPath: string, sessionId: string, records: IndexRecord[]) {
		this.#indexPath = indexPath;
		this.#sessionId = sessionId;
		this.#records = records;
	}

	/**
	 * Write the index under a name of this writer's own, in slices that leave the event loop to others, and rename
	 * it into place: of two writers, the last to rename wins, and either index describes the file. Never fails: an
	 * index that is not written is one the next load does without.
	 */
	async write(): Promise<void> {
		const records = this.#records;
		this.#records = [];
		const directory = path.dirname(this.#indexPath);
		const temporary = `${this.#indexPath}.${process.pid}.${Bun.hash(`${Date.now()}:${Math.random()}`).toString(36)}.tmp`;
		try {
			// The artifacts of a session deleted or moved since are not made again for its index.
			await fs.promises.stat(`${directory}.jsonl`);
			await fs.promises.mkdir(directory).catch(error => {
				if (!isEexist(error)) throw error;
			});
			await removeLeftovers(directory);
			const handle = await fs.promises.open(temporary, "wx", 0o600);
			try {
				let chunk = `${JSON.stringify({ v: INDEX_VERSION, session: this.#sessionId })}\n`;
				for (let index = 0; index < records.length; index++) {
					chunk += recordLine(records[index]!);
					if ((index + 1) % WRITE_SLICE_RECORDS === 0) {
						await handle.write(chunk);
						chunk = "";
						await Bun.sleep(0);
					}
				}
				await handle.write(chunk);
			} finally {
				await handle.close();
			}
			await fs.promises.rename(temporary, this.#indexPath);
		} catch (error) {
			await fs.promises.rm(temporary, { force: true }).catch(() => undefined);
			if (!isEnoent(error))
				logger.warn("Could not write the session's history index", { path: this.#indexPath, error: String(error) });
		}
	}
}

/** Remove from `directory` the indexes of other versions, and writes of one that their writers left long ago. */
async function removeLeftovers(directory: string): Promise<void> {
	for (const name of await fs.promises.readdir(directory)) {
		if (!INDEX_FILE_PATTERN.test(name) || name === INDEX_FILE) continue;
		const file = path.join(directory, name);
		if (TEMPORARY_PATTERN.test(name)) {
			const stat = await fs.promises.stat(file).catch(() => undefined);
			if (!stat || Date.now() - stat.mtimeMs < STALE_WRITE_MS) continue;
		}
		await fs.promises.rm(file, { force: true });
	}
}

/** What a read of a session file's lines gives: their skeletons, the records of them, and the bytes walked. */
interface LinesRead {
	lines: SkeletonEntry[];
	records: IndexRecord[];
	walkedBytes: number;
}

/** A line of a chunk: walked, with its skeleton parsed; or proven, its skeleton parsed with the chunk's others. */
interface ChunkLine {
	offset: number;
	length: number;
	/** Where the line starts in the chunk's bytes. */
	at: number;
	record: IndexRecord;
	walked?: { entry: SessionEntry; fingerprint: string };
}

/**
 * Read the lines of `fd` from `from` to `to` as skeletons: a line `indexed` holds a record of is taken when the record's
 * digest proves it (and where it ends is not searched for), any other is walked. The skeletons of the proven lines of
 * each chunk are parsed at once. Undefined when a line is none the cold load takes, or the last has no newline.
 */
function readLinesProven(
	fd: number,
	from: number,
	to: number,
	indexed: readonly IndexRecord[],
	gcReads: boolean,
): LinesRead | undefined {
	const read: LinesRead = { lines: [], records: [], walkedBytes: 0 };
	let next = 0;
	let carry = Buffer.alloc(0);
	let position = from;
	while (position < to) {
		const length = Math.min(READ_CHUNK_BYTES, to - position);
		const bytes = Buffer.allocUnsafe(carry.length + length);
		carry.copy(bytes);
		let filled = 0;
		while (filled < length) {
			const got = fs.readSync(fd, bytes, carry.length + filled, length - filled, position + filled);
			if (got === 0) throw new Error("Session file ended while it was read");
			filled += got;
		}
		const base = position - carry.length;
		position += length;
		const chunk: ChunkLine[] = [];
		const skeletons: Uint8Array[] = [];
		let lineStart = 0;
		for (;;) {
			const offset = base + lineStart;
			while (next < indexed.length && indexed[next]!.offset < offset) next++;
			const record = indexed[next];
			if (record?.offset === offset) {
				const end = lineStart + record.length;
				if (
					end < bytes.length &&
					bytes[end] === NEWLINE &&
					recordDigest(bytes, lineStart, end, record.cold, record.calls) === record.digest &&
					(gcReads || !record.cold || !namesBlob(bytes, lineStart, end))
				) {
					skeletonParts(bytes, lineStart, end, record.cold, skeletons);
					chunk.push({ offset, length: record.length, at: lineStart, record });
					lineStart = end + 1;
					continue;
				}
			}
			const lineEnd = bytes.indexOf(NEWLINE, lineStart);
			if (lineEnd === -1) break;
			const line = walkLine(bytes, lineStart, lineEnd, offset, gcReads);
			if (!line) return undefined;
			read.walkedBytes += lineEnd - lineStart + 1;
			chunk.push({
				offset,
				length: lineEnd - lineStart,
				at: lineStart,
				record: line.record,
				walked: { entry: line.entry, fingerprint: fingerprintOf(line.text) },
			});
			lineStart = lineEnd + 1;
		}
		if (!takeChunk(bytes, chunk, Buffer.concat(skeletons), read)) return undefined;
		carry = Buffer.from(bytes.subarray(lineStart));
	}
	return carry.length === 0 ? read : undefined;
}

/** Whether `value` is an object, as every line the walk or a digest vouched for parses to. */
function isEntryObject(value: unknown): value is SessionEntry {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Add the lines of a chunk, read into `bytes`, to `read`: the proven ones with the skeletons `skeletons` holds for them,
 * one per line in order; false when those do not parse to as many objects, or an entry has no id (the migrations index
 * those first).
 */
function takeChunk(bytes: Buffer, chunk: readonly ChunkLine[], skeletons: Buffer, read: LinesRead): boolean {
	let parsed: unknown[] = [];
	if (skeletons.length > 0) {
		try {
			parsed = Bun.JSONL.parse(skeletons);
		} catch {
			return false;
		}
	}
	let next = 0;
	let at = 0;
	for (const line of chunk) {
		let taken = line.walked;
		if (!taken) {
			const entry = parsed[next++];
			const end = skeletons.indexOf(NEWLINE, at);
			if (!isEntryObject(entry) || end === -1) return false;
			taken = { entry, fingerprint: fingerprintOf(skeletons.subarray(at, end)) };
			at = end + 1;
		}
		if (typeof taken.entry.id !== "string" || taken.entry.id.length === 0) return false;
		read.records.push(line.record);
		const { cold, calls } = line.record;
		let { offset, length } = line;
		let { digest } = line.record;
		let seed = recordSeed(length, cold, calls);
		let first = line.at;
		let last = line.at + line.length;
		while (first < last && isJsonSpace(bytes[first])) first++;
		while (last > first && isJsonSpace(bytes[last - 1])) last--;
		if (cold && (first !== line.at || last !== line.at + line.length)) {
			// What stays on disk is the record without the whitespace around it (a CRLF): a rewrite copying it writes
			// the line as it writes any other.
			offset += first - line.at;
			length = last - first;
			seed = 0;
			digest = lineDigest(bytes.subarray(first, last), seed);
		}
		read.lines.push({
			entry: taken.entry,
			offset,
			length,
			cold: cold?.map(([key]) => key),
			fingerprint: taken.fingerprint,
			digest,
			seed,
			toolCallIds: Array.isArray(calls) ? calls : undefined,
		});
	}
	return next === parsed.length;
}

/** A session file read as the skeletons of its entries (see {@link ColdHistory.fromSkeletons}). */
export interface ColdLoad {
	/** The file, open for the cold history to read lines from. */
	fd: number;
	/** The file when it was read; its size is where the lines read end. */
	stat: fs.Stats;
	header: SessionHeader;
	titleSlot: SessionTitleUpdate | undefined;
	lines: SkeletonEntry[];
	/** The write of the index that keeps what was walked; undefined when the index proved it all already. */
	indexWrite: HistoryIndexWrite | undefined;
}

/**
 * Read the session file `filePath` as the skeletons of its entries: each line as its index record proves it, or
 * walked. Undefined for a file a full load reads instead: a small one, one of an older version, or one with a line
 * the walk does not take for a whole entry.
 */
export async function loadColdSession(filePath: string, gcReads: boolean): Promise<ColdLoad | undefined> {
	let fd: number;
	try {
		fd = fs.openSync(filePath, "r");
	} catch (error) {
		// The full load tells a missing file as the caller asked.
		if (isEnoent(error) || isEnotdir(error) || isEisdir(error)) return undefined;
		throw error;
	}
	let load: ColdLoad | undefined;
	try {
		load = await readColdSession(filePath, fd, gcReads);
		return load;
	} finally {
		if (!load) fs.closeSync(fd);
	}
}

async function readColdSession(filePath: string, fd: number, gcReads: boolean): Promise<ColdLoad | undefined> {
	const stat = fs.fstatSync(fd);
	if (stat.size < COLD_LOAD_MIN_BYTES) return undefined;
	const prefix = readFilePrefix(fd, stat.size, line => parseTitleSlotLine(line) !== undefined);
	if (!prefix) return undefined;
	let header: SessionHeader | null;
	try {
		header = JSON.parse(prefix.headerLine);
	} catch {
		return undefined;
	}
	if (header?.type !== "session" || typeof header.id !== "string" || header.version !== CURRENT_SESSION_VERSION)
		return undefined;
	const titleSlot =
		prefix.titleLine === undefined ? undefined : titleUpdateFromSlot(parseTitleSlotLine(prefix.titleLine.trim()));
	applyTitleSlot(header, titleSlot);

	const indexPath = historyIndexPath(filePath);
	const indexed = indexPath ? await readIndexRecords(indexPath, header.id) : [];
	const read = readLinesProven(fd, prefix.bodyStart, stat.size, indexed, gcReads);
	if (!read) return undefined;
	const { lines, records, walkedBytes } = read;
	const indexWrite =
		indexPath && (walkedBytes >= INDEX_REFRESH_BYTES || (indexed.length === 0 && records.length > 0))
			? new HistoryIndexWrite(indexPath, header.id, records)
			: undefined;
	return { fd, stat, header, titleSlot, lines, indexWrite };
}
