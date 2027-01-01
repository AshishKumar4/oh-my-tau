/**
 * A long session's history as a cold load holds it, read without parsing its payloads.
 *
 * Each line of a session file becomes its skeleton: the line's JSON with every payload value that may stay on disk
 * (`coldKeysFor`) written as `null`, found by walking the line's structure instead of parsing it. A cold load builds
 * each entry from its skeleton and leaves the payload to `cold-history.ts`, which reads the line back on first touch.
 *
 * The skeletons of a file are kept in its history index, a cache under the session's artifacts directory: a later
 * load reads them from there and walks only the lines added since. The session file stays the one source of truth.
 * The index names the file it was made from (device, inode, size and time, where its entries start) and is trusted
 * only while it still matches it: the file is the same one, grown since or untouched, the index's lines follow one
 * another within the size it had, and lines re-read at sampled places, the first and the last among them, still have
 * the skeletons it holds. The rest of the file is walked as new. It is written
 * whole under another name and renamed into place, so a reader never meets half of one, and a program that does not
 * know it, or knows another version of it (`v` in its name), reads and writes the session file as ever.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { isEexist, isEisdir, isEnoent, isEnotdir, logger } from "@oh-my-pi/pi-utils";
import { holdsCheckpointState } from "./checkpoint-entries";
import { coldKeysFor, fingerprintOf, type SkeletonEntry } from "./cold-history";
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

const READ_CHUNK_BYTES = 16 * 1024 * 1024;
/** What is read at a time of a file's first lines, which are short but for a header that carries much. */
const PREFIX_CHUNK_BYTES = 64 * 1024;
/** A smaller file loads whole: reading its payloads costs less than any walk saves. */
const COLD_LOAD_MIN_BYTES = 8 * 1024 * 1024;
/** Lines walked past the index that make a load write it again, with them. */
const INDEX_REFRESH_BYTES = 4 * 1024 * 1024;
/** The format of the index; a reader of another one leaves it to its own writer. */
const INDEX_VERSION = 1;
const INDEX_FILE = `history.v${INDEX_VERSION}.idx`;
/** Lines of the index re-read from the session file, besides its first and last, before it is trusted. */
const SAMPLED_LINES = 6;
/** A temporary index older than this was left by a writer that did not finish. */
const STALE_WRITE_MS = 60_000;
/** How many records a write hands to the file between turns of the event loop. */
const WRITE_SLICE_RECORDS = 4_096;

/** One line of a session file, as a cold load reads it. */
export interface LineSkeleton {
	/** Where the line starts in the file, and its length without the newline. */
	offset: number;
	length: number;
	/** The line's JSON with each payload value in {@link cold} written as `null`; the line itself when none is. */
	text: string;
	/** {@link text} parsed. */
	entry: SessionEntry;
	/** The payload keys written as `null`, of the message for a message entry; undefined when the entry stays warm. */
	cold: readonly string[] | undefined;
	/** `Bun.hash` of {@link text}: what the line's skeleton was, for telling whether an entry still is its line. */
	fingerprint: string;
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

	/** The member whose key is `key`, or -1. Keys this reads are ASCII and never escaped. */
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

function isSpace(byte: number | undefined): boolean {
	return byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === 0x0a;
}

function skipSpace(source: Buffer, at: number, end: number): number {
	while (at < end && isSpace(source[at])) at++;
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
			if (byte === COMMA || byte === CLOSE_BRACE || byte === CLOSE_BRACKET || isSpace(byte)) break;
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
	return (
		details !== -1 &&
		source.subarray(messageMembers.valueStart(details), messageMembers.valueEnd(details)).includes('"toolCommands"')
	);
}

/**
 * The skeleton of the line `source[start, end)` at file offset `offset`; undefined when the line is not one JSON
 * object of an entry, which only the full loader reads as the session does.
 */
export function lineSkeleton(source: Buffer, start: number, end: number, offset: number): LineSkeleton | undefined {
	if (!readObject(source, start, end, entryMembers, true)) return undefined;
	const type = entryMembers.plainString(source, entryMembers.find(source, "type"));
	if (type === undefined || type === "session" || type === "title") return undefined;
	let holder = entryMembers;
	let role: string | undefined;
	let toolName: string | undefined;
	let pruned = false;
	if (type === "message") {
		const message = entryMembers.find(source, "message");
		if (message === -1) return undefined;
		if (!readObject(source, entryMembers.valueStart(message), entryMembers.valueEnd(message), messageMembers, false))
			return undefined;
		holder = messageMembers;
		role = messageMembers.plainString(source, messageMembers.find(source, "role"));
		toolName = messageMembers.plainString(source, messageMembers.find(source, "toolName"));
		pruned = messageMembers.find(source, "prunedAt") !== -1;
	}
	const customType =
		type === "custom_message" ? entryMembers.plainString(source, entryMembers.find(source, "customType")) : undefined;
	const keys = coldKeysFor(type, role, toolName, pruned);
	const cold: string[] = [];
	const cuts: number[] = [];
	if (keys) {
		for (const key of keys) {
			const member = holder.find(source, key);
			if (member === -1) continue;
			cold.push(key);
			cuts.push(holder.valueStart(member), holder.valueEnd(member));
		}
	}
	// What stays on disk is read back on first touch: it must be JSON as the full load would have read it, or the
	// line is one the cold load leaves to that load. The rest of the line is checked by parsing its skeleton.
	for (let cut = 0; cut < cuts.length; cut += 2)
		if (!isJsonValue(source, cuts[cut]!, cuts[cut + 1]!)) return undefined;
	const length = end - start;
	if (cold.length > 0 && mayHoldCheckpointState(source, type, role, toolName, customType)) {
		const text = source.toString("utf8", start, end);
		const entry = parseEntry(text);
		if (!entry) return undefined;
		if (holdsCheckpointState(entry))
			return { offset, length, text, entry, cold: undefined, fingerprint: fingerprintOf(text) };
	}
	let text: string;
	if (cold.length === 0) {
		text = source.toString("utf8", start, end);
	} else {
		// Payload values come in the order of the keys asked for, not of the line.
		const order = cold.map((_, index) => index).sort((a, b) => cuts[a * 2]! - cuts[b * 2]!);
		const parts: string[] = [];
		let from = start;
		for (const index of order) {
			parts.push(source.toString("utf8", from, cuts[index * 2]!), "null");
			from = cuts[index * 2 + 1]!;
		}
		parts.push(source.toString("utf8", from, end));
		text = parts.join("");
	}
	const entry = parseEntry(text);
	if (!entry) return undefined;
	return { offset, length, text, entry, cold: cold.length === 0 ? undefined : cold, fingerprint: fingerprintOf(text) };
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

/**
 * Skeletons of every line of `fd` from `from` to `to`, in file order; undefined when a line is none the cold load
 * reads (blank, malformed, a second header) or the last has no newline: the full loader reads such a file.
 */
export function scanLines(fd: number, from: number, to: number): LineSkeleton[] | undefined {
	const lines: LineSkeleton[] = [];
	const ended = readLines(fd, from, to, (source, start, end, offset) => {
		const line = lineSkeleton(source, start, end, offset);
		if (!line) return false;
		lines.push(line);
		return true;
	});
	return ended === "done" ? lines : undefined;
}

/** Where the history index of the session file `sessionFile` is kept; undefined for a file without artifacts. */
export function historyIndexPath(sessionFile: string): string | undefined {
	if (!sessionFile.endsWith(".jsonl")) return undefined;
	return path.join(sessionFile.slice(0, -".jsonl".length), INDEX_FILE);
}

/** The first line of an index: the session file it describes, as it was when the index was written. */
interface IndexHeader {
	v: number;
	session: string;
	dev: number;
	ino: number;
	size: number;
	mtimeMs: number;
	/** Where the file's first entry starts. */
	start: number;
}

/** A record of the index: a line's offset, length, fingerprint, cold keys, and skeleton. */
type IndexRecord = [number, number, string, string[] | null, SessionEntry];

/** What of a session file a valid index describes. */
export interface IndexedHistory {
	/** Skeletons of the lines from the file's first entry on, as parsed from the index. */
	records: IndexRecord[];
	/** Where the first line the index does not describe starts. */
	end: number;
	/** Bytes of the index from its second line on: its records as written, for a write that adds to them. */
	recordBytes: Uint8Array;
}

/**
 * The index of the session file open as `fd` (`stat` of it, header id `sessionId`, entries from `bodyStart`) when it
 * still describes it; undefined when there is none or it does not.
 */
export async function readHistoryIndex(
	indexPath: string,
	fd: number,
	stat: fs.Stats,
	sessionId: string,
	bodyStart: number,
): Promise<IndexedHistory | undefined> {
	let bytes: Uint8Array;
	try {
		bytes = await Bun.file(indexPath).bytes();
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	const headerEnd = bytes.indexOf(NEWLINE);
	if (headerEnd === -1) return undefined;
	let header: IndexHeader;
	let records: IndexRecord[];
	try {
		header = JSON.parse(Buffer.from(bytes.buffer, bytes.byteOffset, headerEnd).toString("utf8"));
		records = Bun.JSONL.parse(bytes.subarray(headerEnd + 1)) as IndexRecord[];
	} catch {
		return undefined;
	}
	if (
		header.v !== INDEX_VERSION ||
		header.session !== sessionId ||
		header.dev !== stat.dev ||
		header.ino !== stat.ino ||
		header.start !== bodyStart ||
		stat.size < header.size ||
		// The same size at another time is a file changed in place, not one that grew.
		(stat.size === header.size && stat.mtimeMs !== header.mtimeMs)
	)
		return undefined;
	// The lines follow one another from the first entry on, each within the file as it was indexed.
	let expected = bodyStart;
	for (const record of records) {
		if (!Array.isArray(record) || record[0] !== expected || typeof record[1] !== "number") return undefined;
		expected = record[0] + record[1] + 1;
	}
	if (expected > header.size) return undefined;
	const sampled = new Set([0, records.length - 1]);
	for (let sample = 1; sample <= SAMPLED_LINES; sample++)
		sampled.add(Math.floor((records.length * sample) / (SAMPLED_LINES + 1)));
	for (const index of sampled) {
		const record = records[index];
		if (record && !lineStillIs(fd, record)) return undefined;
	}
	return { records, end: expected, recordBytes: bytes.subarray(headerEnd + 1) };
}

/** Whether the file still holds the line `record` describes, newline included. */
function lineStillIs(fd: number, record: IndexRecord): boolean {
	const [offset, length, fingerprint] = record;
	const bytes = Buffer.allocUnsafe(length + 1);
	if (fs.readSync(fd, bytes, 0, length + 1, offset) !== length + 1 || bytes[length] !== NEWLINE) return false;
	return lineSkeleton(bytes, 0, length, offset)?.fingerprint === fingerprint;
}

function recordLine(line: LineSkeleton): string {
	return `[${line.offset},${line.length},"${line.fingerprint}",${line.cold ? JSON.stringify(line.cold) : "null"},${line.text}]\n`;
}

/** A write of the index that adds the lines a load walked to the records it read. */
export class HistoryIndexWrite {
	readonly #indexPath: string;
	readonly #header: IndexHeader;
	readonly #kept: Uint8Array | undefined;
	#added: LineSkeleton[];

	constructor(indexPath: string, header: IndexHeader, kept: Uint8Array | undefined, added: LineSkeleton[]) {
		this.#indexPath = indexPath;
		this.#header = header;
		this.#kept = kept;
		this.#added = added;
	}

	/** Bytes of the session file the write adds to the index. */
	get addedBytes(): number {
		const last = this.#added.at(-1);
		return last ? last.offset + last.length + 1 - this.#added[0]!.offset : 0;
	}

	/**
	 * Write the index under a temporary name, in slices that leave the event loop to others, and rename it into
	 * place. Another writer at it leaves this one out: either index describes the file.
	 */
	async write(): Promise<void> {
		const added = this.#added;
		this.#added = [];
		// An index of a file deleted, moved away or replaced since would describe none.
		const sessionFile = `${path.dirname(this.#indexPath)}.jsonl`;
		const stat = await fs.promises.stat(sessionFile).catch(() => undefined);
		if (stat?.ino !== this.#header.ino || stat.dev !== this.#header.dev) return;
		const temporary = `${this.#indexPath}.tmp`;
		if (!(await claimTemporary(temporary))) return;
		try {
			const sink = Bun.file(temporary).writer();
			sink.write(`${JSON.stringify(this.#header)}\n`);
			if (this.#kept) sink.write(this.#kept);
			for (let index = 0; index < added.length; index++) {
				sink.write(recordLine(added[index]!));
				if ((index + 1) % WRITE_SLICE_RECORDS === 0) {
					await sink.flush();
					await Bun.sleep(0);
				}
			}
			await sink.end();
			await fs.promises.rename(temporary, this.#indexPath);
		} catch (error) {
			await fs.promises.rm(temporary, { force: true });
			logger.warn("Could not write the session's history index", { path: this.#indexPath, error: String(error) });
		}
	}
}

/** Create `temporary` for this writer alone; one a writer left long ago is taken over. */
async function claimTemporary(temporary: string): Promise<boolean> {
	await fs.promises.mkdir(path.dirname(temporary)).catch(error => {
		if (!isEexist(error)) throw error;
	});
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			await (await fs.promises.open(temporary, "wx")).close();
			return true;
		} catch (error) {
			if (!isEexist(error)) throw error;
			const stat = await fs.promises.stat(temporary).catch(() => undefined);
			if (stat && Date.now() - stat.mtimeMs < STALE_WRITE_MS) return false;
			await fs.promises.rm(temporary, { force: true });
		}
	}
	return false;
}

/** The index header for the session file `stat`, id `sessionId`, entries from `bodyStart`. */
export function indexHeaderFor(stat: fs.Stats, sessionId: string, bodyStart: number): IndexHeader {
	return {
		v: INDEX_VERSION,
		session: sessionId,
		dev: stat.dev,
		ino: stat.ino,
		size: stat.size,
		mtimeMs: stat.mtimeMs,
		start: bodyStart,
	};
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
	/** The write of the index that keeps what was walked past it; undefined when it keeps all already. */
	indexWrite: HistoryIndexWrite | undefined;
}

/**
 * Read the session file `filePath` as the skeletons of its entries, from its history index as far as that still
 * describes it and by walking the rest. Undefined for a file a full load reads instead: a small one, one of an older
 * version, or one with a line the walk does not take for a whole entry.
 */
export async function loadColdSession(filePath: string): Promise<ColdLoad | undefined> {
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
		load = await readColdSession(filePath, fd);
		return load;
	} finally {
		if (!load) fs.closeSync(fd);
	}
}

async function readColdSession(filePath: string, fd: number): Promise<ColdLoad | undefined> {
	const stat = fs.fstatSync(fd);
	if (stat.size < COLD_LOAD_MIN_BYTES) return undefined;
	const prefix = readFilePrefix(fd, stat.size, line => parseTitleSlotLine(line) !== undefined);
	if (!prefix) return undefined;
	let header: SessionHeader;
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
	const indexed = indexPath ? await readHistoryIndex(indexPath, fd, stat, header.id, prefix.bodyStart) : undefined;
	const walked = scanLines(fd, indexed?.end ?? prefix.bodyStart, stat.size);
	if (!walked) return undefined;
	const lines: SkeletonEntry[] = [];
	for (const [offset, length, fingerprint, cold, entry] of indexed?.records ?? [])
		lines.push({ entry, offset, length, cold: cold ?? undefined, fingerprint });
	for (const { entry, offset, length, cold, fingerprint } of walked)
		lines.push({ entry, offset, length, cold, fingerprint });
	// A file without ids is one the migrations index first.
	if (lines.some(line => typeof line.entry.id !== "string" || line.entry.id.length === 0)) return undefined;
	const walkedBytes = walked.length === 0 ? 0 : stat.size - walked[0]!.offset;
	const indexWrite =
		indexPath && (walkedBytes >= INDEX_REFRESH_BYTES || (!indexed && walked.length > 0))
			? new HistoryIndexWrite(
					indexPath,
					indexHeaderFor(stat, header.id, prefix.bodyStart),
					indexed?.recordBytes,
					walked,
				)
			: undefined;
	return { fd, stat, header, titleSlot, lines, indexWrite };
}
