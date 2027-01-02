/**
 * Cold session history: the heavy payloads of entries a session no longer sends stay in its session file and
 * are read back on first touch.
 *
 * A cold entry keeps every small field (ids, links, roles, usage, timestamps) and swaps each heavy field for an
 * accessor. The first read of any of them parses the entry's line from the file and turns the entry back into an
 * ordinary object, so callers that read or mutate history see exactly what a full load would have given them.
 *
 * Lines are read through a descriptor opened when the in-memory entries matched the file. Full rewrites publish a
 * new file by rename and title updates rewrite a fixed-width slot, so bytes behind that descriptor never move; a
 * rewrite re-points cold entries to the new file and the old descriptor closes once nothing reads it. A rewrite also
 * copies a cold entry's line as it stands instead of reading the payload back (see {@link persistedLine}).
 */
import * as fs from "node:fs";
import { BLOB_PREFIX } from "@oh-my-pi/pi-ai/utils/blob-ref";
import { isRecord, stringifyJson } from "@oh-my-pi/pi-utils";
import { type BlobStore, ProjectedBlobs } from "./blob-store";
import type { SessionEntry, SessionMessageEntry } from "./session-entries";
import { resolveBlobRefsInEntriesSync } from "./session-loader";

/** The object holding an entry's heavy fields, and the fields that may go cold. */
interface ColdFields {
	holder: object;
	keys: readonly string[];
}

/** Message roles whose payload can go cold; user turns are small and scanned by turn and title logic. */
const COLD_MESSAGE_ROLES: Record<string, true> = { assistant: true, toolResult: true };
const MESSAGE_FIELDS = ["content", "details", "providerPayload"];
/** Subagent results carry their usage in `details`, which every index rebuild reads. */
const TASK_RESULT_FIELDS = ["content", "providerPayload"];
/**
 * A pruned result keeps its notice in memory: its line may still hold the output that a prune entry blanked (see
 * `entry-marks.ts`), so reading the line back would bring the output back.
 */
const PRUNED_RESULT_FIELDS = ["details", "providerPayload"];
const PRUNED_TASK_RESULT_FIELDS = ["providerPayload"];
const CUSTOM_MESSAGE_FIELDS = ["content", "details"];
const CUSTOM_FIELDS = ["data"];
/**
 * A compaction's archive (snapcompact text and frame refs) and the user's words it kept: the context reads them of
 * the latest compaction alone, which the history keeps in memory; every earlier one is read back when asked for.
 */
const COMPACTION_FIELDS = ["preserveData", "userWords"];

const READ_CHUNK_BYTES = 16 * 1024 * 1024;
/** The skeleton fingerprint of an entry no rewrite may copy: it matches no entry's. */
const NEVER_COPIED = "";
/** How a line names a blob: every reference is a JSON string that starts with the blob prefix. */
export const BLOB_REF_MARK = `"${BLOB_PREFIX}`;
/** How many entries a scan looks past an unmatched one before treating a line as foreign. */
const PAIRING_LOOKAHEAD = 8;

/**
 * The payload keys of an entry of `type` that may go cold, by the facts that decide them: a message's role and tool
 * name, and whether a prune blanked its result. The history index reads these facts from a line's bytes.
 */
export function coldKeysFor(
	type: string,
	role: string | undefined,
	toolName: string | undefined,
	pruned: boolean,
): readonly string[] | undefined {
	switch (type) {
		case "message": {
			if (role === undefined || !Object.hasOwn(COLD_MESSAGE_ROLES, role)) return undefined;
			if (role !== "toolResult") return MESSAGE_FIELDS;
			const task = toolName === "task";
			if (!pruned) return task ? TASK_RESULT_FIELDS : MESSAGE_FIELDS;
			return task ? PRUNED_TASK_RESULT_FIELDS : PRUNED_RESULT_FIELDS;
		}
		case "custom_message":
			return CUSTOM_MESSAGE_FIELDS;
		case "custom":
			return CUSTOM_FIELDS;
		case "compaction":
			return COMPACTION_FIELDS;
		default:
			return undefined;
	}
}

/** Never reads a field: on a cold holder that would warm it. */
function coldFieldsOf(entry: SessionEntry): ColdFields | undefined {
	if (entry.type === "message") {
		const message = entry.message;
		const result = message.role === "toolResult" ? message : undefined;
		const keys = coldKeysFor(entry.type, message.role, result?.toolName, result?.prunedAt !== undefined);
		return keys && { holder: message, keys };
	}
	const keys = coldKeysFor(entry.type, undefined, undefined, false);
	return keys && { holder: entry, keys };
}

const closeOnCollect = new FinalizationRegistry<number>(fd => {
	try {
		fs.closeSync(fd);
	} catch {
		// Already closed with the process.
	}
});

/** One published version of a session file, readable for as long as an entry still points into it. */
class SourceFile {
	readonly fd: number;
	/**
	 * Whether every line paired so far is one whole record. A writer may split a record over lines, and a piece that
	 * names an entry is not its record: neither read back nor copied, it would lose the entry.
	 */
	wholeRecords = true;

	/** `fd`: a descriptor of `path` to keep reading, opened here when not given. */
	constructor(
		readonly path: string,
		fd = fs.openSync(path, "r"),
	) {
		this.fd = fd;
		closeOnCollect.register(this, fd);
	}

	size(): number {
		return fs.fstatSync(this.fd).size;
	}

	read(offset: number, length: number): Buffer {
		const bytes = Buffer.allocUnsafe(length);
		this.readInto(bytes, 0, offset, length);
		return bytes;
	}

	/** Fill `bytes` from `at` with the `length` bytes the file holds from `offset`. */
	readInto(bytes: Buffer, at: number, offset: number, length: number): void {
		let done = 0;
		while (done < length) {
			const read = fs.readSync(this.fd, bytes, at + done, length - done, offset + done);
			if (read === 0) throw new Error(`Session file ${this.path} ended before a cold entry's line`);
			done += read;
		}
	}
}

/** An entry a scan read as its skeleton, and the line it read it from (see `history-index.ts`). */
export interface SkeletonEntry {
	/** The skeleton: the entry with each of {@link cold} of its payload holder as `null`. */
	entry: SessionEntry;
	offset: number;
	length: number;
	/** The payload keys the skeleton leaves on disk; undefined for an entry read whole. */
	cold: readonly string[] | undefined;
	/** {@link fingerprintOf} the skeleton as the line holds it. */
	fingerprint: string;
	/** {@link lineDigest} of the line with `seed`: what proves it whenever it is read again. */
	digest: string;
	seed: number;
	/** The ids of the tool calls of an assistant reply left on disk, when its line told them. */
	toolCallIds: readonly string[] | undefined;
}

/** Where one entry's line sits in a source file, and what proves the line is still there. */
interface LineRef {
	file: SourceFile;
	offset: number;
	length: number;
	/** {@link lineDigest} of the line's bytes with `seed`. */
	digest: string;
	seed: number;
}

interface ColdRef extends LineRef {
	id: string;
	keys: readonly string[];
	blobs: BlobStore;
	/** {@link skeletonFingerprint} of the entry as the line holds it. */
	warm: string;
	/**
	 * An entry loaded as its skeleton that a full load would have held in memory (see {@link ColdHistory.holdLoaded}):
	 * read back, it goes cold again at its line once proven unchanged, whatever its reader.
	 */
	loaded?: boolean;
}

const coldRefs = new WeakMap<object, ColdRef>();
/**
 * The line a read warmed a holder from: the bytes behind its file never move, so it may go cold there again. The file
 * is held weakly: once a rewrite published another, nothing goes cold in the old one, which may close.
 */
interface WarmedLine {
	file: WeakRef<SourceFile>;
	offset: number;
	length: number;
	digest: string;
	seed: number;
	/** Read back from a skeleton a full load would have held in memory ({@link ColdRef.loaded}). */
	loaded: boolean;
}
const warmedLines = new WeakMap<object, WarmedLine>();
/** The tool call ids of assistant replies left on disk, kept so finding a call without its result reads no reply. */
const keptToolCallIds = new WeakMap<object, readonly string[]>();

function toolCallIdsIn(content: readonly { type: string; id?: string }[]): string[] {
	const ids: string[] = [];
	for (const block of content) if (block.type === "toolCall" && block.id !== undefined) ids.push(block.id);
	return ids;
}

/**
 * The ids of `message`'s tool calls. A reply left on disk answers from what was kept of it, or from a detached
 * copy of its line: reading them never brings its payload back into memory.
 */
export function toolCallIdsOf(
	message: Extract<SessionMessageEntry["message"], { role: "assistant" }>,
): readonly string[] {
	const ref = coldRefs.get(message);
	if (!ref || !keysOnDisk(message, ref).includes("content")) return toolCallIdsIn(message.content);
	const kept = keptToolCallIds.get(message);
	if (kept) return kept;
	const detached = detachedMessage(message);
	return detached.role === "assistant" ? toolCallIdsIn(detached.content) : [];
}

/** A digest of a line's bytes: recorded when an entry's line is found, checked whenever it is read again. */
export function lineDigest(bytes: Uint8Array, seed: number): string {
	return Bun.hash(bytes, seed).toString(36);
}

/** The bytes of the line `ref` places, when they are still the line it recorded; undefined when they changed. */
function provenBytes(ref: LineRef): Buffer | undefined {
	const bytes = ref.file.read(ref.offset, ref.length);
	return lineDigest(bytes, ref.seed) === ref.digest ? bytes : undefined;
}

/**
 * `onDisk` as it gives memory back: where it holds a reference `projected` made of the very string memory holds at
 * that place (an image's base64, a data URL, a frame), that string; everything else as it is.
 */
function readBackAs(onDisk: unknown, live: unknown, projected: ProjectedBlobs): unknown {
	if (typeof onDisk === "string") {
		return typeof live === "string" && onDisk !== live && projected.gaveRefFor(onDisk, live) ? live : onDisk;
	}
	if (Array.isArray(onDisk)) {
		return Array.isArray(live) ? onDisk.map((item, index) => readBackAs(item, live[index], projected)) : onDisk;
	}
	if (!isRecord(onDisk) || !isRecord(live)) return onDisk;
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(onDisk)) out[key] = readBackAs(value, Reflect.get(live, key), projected);
	return out;
}

/** The entry as its line holds it, with blob refs resolved the way a load resolves them. */
function readEntry(ref: ColdRef): SessionEntry {
	const bytes = provenBytes(ref);
	const parsed: SessionEntry | undefined = bytes && JSON.parse(bytes.toString("utf8"));
	if (parsed?.id !== ref.id) {
		throw new Error(`Session file ${ref.file.path} no longer holds entry ${ref.id} where it was recorded`);
	}
	resolveBlobRefsInEntriesSync([parsed], ref.blobs);
	return parsed;
}

/** `value`'s own fields in their order, each of `cold` as `null`, read without touching an accessor. */
function withColdAsNull(value: object, cold: readonly string[]): Record<string, unknown> {
	const fields: Record<string, unknown> = {};
	for (const key of Object.keys(value)) fields[key] = cold.includes(key) ? null : Reflect.get(value, key);
	return fields;
}

/** The fingerprint of an entry's skeleton, its JSON with each cold payload value written as `null`. */
export function fingerprintOf(skeleton: string | Uint8Array): string {
	return Bun.hash(skeleton).toString(36);
}

/**
 * {@link fingerprintOf} `entry` as its skeleton, with each cold payload key of `holder` as `null`. An entry that is
 * still what its line says has the fingerprint the history index gives that line.
 */
function skeletonFingerprint(entry: SessionEntry, holder: object, keys: readonly string[]): string {
	return fingerprintOf(skeletonJson(entry, holder, keys));
}

/** `entry` as JSON with each of `keys` of its payload `holder` as `null`. */
function skeletonJson(entry: SessionEntry, holder: object, keys: readonly string[]): string {
	const skeleton =
		holder === entry ? withColdAsNull(entry, keys) : { ...entry, message: withColdAsNull(holder, keys) };
	return stringifyJson(skeleton) ?? "";
}

/** The object holding `entry`'s payload: its message, or the entry itself. */
function payloadHolder(entry: SessionEntry): object {
	return entry.type === "message" ? entry.message : entry;
}

/**
 * The line `entry`'s file holds for it, newline included, when writing that line again writes the entry: it is cold,
 * so its payload is as the line holds it, and its other fields are as they were when it went cold. A full rewrite
 * copies it instead of reading the payload back and serializing it again, which for a long session is nearly all of
 * the work.
 */
export function persistedLine(entry: SessionEntry): { text: string; bytes: number } | undefined {
	const fields = coldFieldsOf(entry);
	const ref = fields && coldRefs.get(fields.holder);
	if (!fields || !ref || keysOnDisk(fields.holder, ref).length !== ref.keys.length) return undefined;
	if (skeletonFingerprint(entry, fields.holder, ref.keys) !== ref.warm) return undefined;
	// A line another writer changed where it stands is not copied: the entry is written from what it is.
	const bytes = provenBytes(ref);
	return bytes && { text: `${bytes.toString("utf8")}\n`, bytes: ref.length + 1 };
}

/** Turn a cold holder back into a plain object holding its own fields. */
function hydrate(holder: object): void {
	const ref = coldRefs.get(holder);
	if (!ref) return;
	const parsed = readEntry(ref);
	const source = parsed.type === "message" ? parsed.message : parsed;
	coldRefs.delete(holder);
	warmedLines.set(holder, {
		file: new WeakRef(ref.file),
		offset: ref.offset,
		length: ref.length,
		digest: ref.digest,
		seed: ref.seed,
		loaded: ref.loaded === true,
	});
	for (const key of keysOnDisk(holder, ref)) {
		const value = Reflect.get(source, key);
		Object.defineProperty(holder, key, { value, writable: true, enumerable: true, configurable: true });
	}
}

/**
 * The keys of `ref` whose value `holder` still leaves on disk: those it reads through the accessor cooling put there.
 * A key deleted since, or defined anew, is its caller's, and no read of the line brings the old value back.
 */
function keysOnDisk(holder: object, ref: ColdRef): string[] {
	return ref.keys.filter(key => Object.getOwnPropertyDescriptor(holder, key)?.get === accessorFor(key).get);
}

const accessors = new Map<string, PropertyDescriptor>();

function accessorFor(key: string): PropertyDescriptor {
	let descriptor = accessors.get(key);
	if (!descriptor) {
		descriptor = {
			get(this: object) {
				hydrate(this);
				return Reflect.get(this, key);
			},
			set(this: object, value: unknown) {
				hydrate(this);
				Reflect.set(this, key, value);
			},
			enumerable: true,
			configurable: true,
		};
		accessors.set(key, descriptor);
	}
	return descriptor;
}

/** Whether `entry` currently leaves its payload on disk. */
export function isColdEntry(entry: SessionEntry): boolean {
	const fields = coldFieldsOf(entry);
	return fields !== undefined && coldRefs.has(fields.holder);
}

/**
 * Bytes of the line that holds `holder`'s payload (a message, or the entry of a custom one) while it stays on disk, or
 * stayed there until a read warmed it; 0 for one that was never cold.
 */
export function coldLineBytes(holder: object): number {
	return coldRefs.get(holder)?.length ?? warmedLines.get(holder)?.length ?? 0;
}

/** {@link coldLineBytes} of `entry`'s payload holder. */
export function coldEntryBytes(entry: SessionEntry): number {
	const fields = coldFieldsOf(entry);
	return fields ? coldLineBytes(fields.holder) : 0;
}

/**
 * Make `to`, the parsed line of `from`, hold `from`'s own fields in `from`'s order: those of `onDisk` as the line
 * holds them, every other as `from` holds it. The copy is then what `from` would be with its payload read back.
 */
function mirrorFields(to: object, from: object, onDisk: readonly string[]): void {
	const fields = Object.keys(from).map(key => [key, Reflect.get(onDisk.includes(key) ? to : from, key)] as const);
	for (const key of Object.keys(to)) Reflect.deleteProperty(to, key);
	for (const [key, value] of fields) Reflect.set(to, key, value);
}

/**
 * A detached copy of `entry` with its cold payload read from disk; `entry` itself stays cold. Entries that are not
 * cold come back as they are. For whole-history readers (serialization, mirroring) that must not warm everything.
 */
export function materializeEntry(entry: SessionEntry): SessionEntry {
	const fields = coldFieldsOf(entry);
	const ref = fields && coldRefs.get(fields.holder);
	if (!ref) return entry;
	const parsed = readEntry(ref);
	const onDisk = keysOnDisk(fields.holder, ref);
	if (entry.type === "message" && parsed.type === "message") {
		mirrorFields(parsed.message, entry.message, onDisk);
		mirrorFields(parsed, entry, ["message"]);
	} else {
		mirrorFields(parsed, entry, onDisk);
	}
	return parsed;
}

/** JSON's whitespace: a record may carry it around its value, as a line ending in CRLF does. */
export function isJsonSpace(byte: number | undefined): boolean {
	return byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === 0x0a;
}

/** Whether `line` is a session file's title slot or header, the lines ahead of its entries. */
function isFilePrefix(line: Buffer): boolean {
	let value: unknown;
	try {
		value = JSON.parse(line.toString("utf8"));
	} catch {
		return false;
	}
	return isRecord(value) && (value.type === "title" || value.type === "session");
}

/**
 * `message` with its cold payload read from disk into a detached copy; `message` itself stays cold, and nothing of
 * the read stays in memory past the copy. A message that is not cold comes back as it is.
 */
export function detachedMessage(message: SessionMessageEntry["message"]): SessionMessageEntry["message"] {
	const ref = coldRefs.get(message);
	if (!ref) return message;
	const parsed = readEntry(ref);
	if (parsed.type !== "message") return message;
	mirrorFields(parsed.message, message, keysOnDisk(message, ref));
	return parsed.message;
}

/** Pairs a source file's lines with the entries they were written from, in file order. */
class LinePairing {
	#bytes = 0;
	#next = 0;
	#paired = false;
	#carry = Buffer.alloc(0);
	readonly #positions = new WeakMap<SessionEntry, LineRef>();

	/** `paired`: the file's lines up to byte `end` are those of the first `count` entries. */
	constructor(
		readonly file: SourceFile,
		paired?: { end: number; count: number },
	) {
		if (!paired) return;
		this.#bytes = paired.end;
		this.#next = paired.count;
		this.#paired = paired.count > 0;
	}

	/** Record that `entry`'s line is `length` bytes at `offset`, proven by `digest` with `seed`, as a scan found it. */
	place(entry: SessionEntry, offset: number, length: number, digest: string, seed: number): void {
		this.#positions.set(entry, { file: this.file, offset, length, digest, seed });
	}

	position(entry: SessionEntry): LineRef | undefined {
		return this.#positions.get(entry);
	}

	forget(entry: SessionEntry): void {
		this.#positions.delete(entry);
	}

	/** Read the file from where the last scan stopped and pair each complete line with the next entries. */
	advance(entries: readonly SessionEntry[]): void {
		const end = this.file.size();
		while (this.#bytes < end) {
			const length = Math.min(READ_CHUNK_BYTES, end - this.#bytes);
			// The chunk is read in after the line the last one left open, so no chunk is copied twice.
			const carry = this.#carry.length;
			const bytes = Buffer.allocUnsafe(carry + length);
			this.#carry.copy(bytes);
			this.file.readInto(bytes, carry, this.#bytes, length);
			const base = this.#bytes - carry;
			this.#bytes += length;
			let lineStart = 0;
			for (let newline = bytes.indexOf(0x0a); newline !== -1; newline = bytes.indexOf(0x0a, lineStart)) {
				this.#pair(entries, bytes.subarray(lineStart, newline), base + lineStart);
				lineStart = newline + 1;
			}
			this.#carry = Buffer.from(bytes.subarray(lineStart));
		}
	}

	#pair(entries: readonly SessionEntry[], line: Buffer, offset: number): void {
		const limit = Math.min(entries.length, this.#next + PAIRING_LOOKAHEAD);
		for (let index = this.#next; index < limit; index++) {
			const entry = entries[index]!;
			if (line.indexOf(`"id":"${entry.id}"`) === -1) continue;
			// The record without the whitespace that may end its line (a CRLF), as a rewrite writes it; hashed as the
			// entry's cold line is, so a rewrite that copied that line is recognised as it.
			let length = line.length;
			while (length > 0 && isJsonSpace(line[length - 1])) length--;
			const fields = coldFieldsOf(entry);
			const seed = (fields && coldRefs.get(fields.holder)?.seed) ?? 0;
			const digest = lineDigest(line.subarray(0, length), seed);
			this.#positions.set(entry, { file: this.file, offset, length, digest, seed });
			this.#next = index + 1;
			this.#paired = true;
			// A whole record opens and closes the line. One split over lines cannot pass this and the rule below: a
			// line closing a value followed by one opening a value only happens between records.
			const start = line.findIndex(byte => !isJsonSpace(byte));
			const end = line.findLastIndex(byte => !isJsonSpace(byte));
			if (line[start] !== 0x7b || line[end] !== 0x7d) this.file.wholeRecords = false;
			return;
		}
		// Blank lines, and the title slot and header ahead of the entries, pair with nothing; any other line is a
		// record the entries do not hold as it stands, or a piece of one.
		if (!line.every(isJsonSpace) && (this.#paired || !isFilePrefix(line))) this.file.wholeRecords = false;
	}
}

/**
 * The cold side of one session manager: which file it reads, and which entries it has left there. Only a
 * file-backed session whose in-memory entries match its file may attach.
 */
export class ColdHistory {
	#pairing: LinePairing;
	readonly #blobs: BlobStore;
	/** Whether `gc` reads the file (`isReadByGc`): only then may a payload whose line names a blob leave memory. */
	#gcReads: boolean;

	/**
	 * Start reading `path`, whose lines after the title slot and header are the manager's entries in order; `gcReads`:
	 * whether `gc` reads it. `scanned`: the file is open as `fd`, and a scan read its lines up to byte `end` as the
	 * first `count` entries.
	 */
	constructor(path: string, blobs: BlobStore, gcReads: boolean, scanned?: { fd: number; end: number; count: number }) {
		this.#pairing = new LinePairing(new SourceFile(path, scanned?.fd), scanned);
		this.#blobs = blobs;
		this.#gcReads = gcReads;
	}

	/**
	 * Cold history of entries a scan of `path`, open as `fd`, read as their skeletons (`history-index.ts`) up to byte
	 * `end`. Each payload key a skeleton holds as `null` reads the entry's line on first touch, when it is asked for.
	 * An entry read whole is paired with its line.
	 */
	static fromSkeletons(
		path: string,
		fd: number,
		end: number,
		lines: readonly SkeletonEntry[],
		blobs: BlobStore,
		gcReads: boolean,
	): ColdHistory {
		const history = new ColdHistory(path, blobs, gcReads, { fd, end, count: lines.length });
		const file = history.#pairing.file;
		for (const { entry, offset, length, cold, fingerprint, digest, seed, toolCallIds } of lines) {
			if (!cold) {
				history.#pairing.place(entry, offset, length, digest, seed);
				continue;
			}
			const holder = entry.type === "message" ? entry.message : entry;
			coldRefs.set(holder, {
				file,
				offset,
				length,
				digest,
				seed,
				id: entry.id,
				keys: cold,
				blobs,
				warm: fingerprint,
			});
			if (toolCallIds) keptToolCallIds.set(holder, toolCallIds);
			// Each key holds `null` in its place among the others: defined there, it keeps its enumeration order.
			for (const key of cold) Object.defineProperty(holder, key, accessorFor(key));
		}
		return history;
	}

	/**
	 * Of a skeleton load's `entries`, those a full load would have held in memory are `hot`, what the model reads, and
	 * those the load itself read back (marks it applied): each goes cold again at its line once proven unchanged, as
	 * such an entry does after the next compaction.
	 */
	holdLoaded(hot: ReadonlySet<SessionEntry>, entries: readonly SessionEntry[]): void {
		for (const entry of entries) {
			const fields = coldFieldsOf(entry);
			if (!fields) continue;
			const ref = coldRefs.get(fields.holder);
			if (ref) {
				if (hot.has(entry)) ref.loaded = true;
				continue;
			}
			const warmed = warmedLines.get(fields.holder);
			if (warmed) warmed.loaded = true;
		}
	}

	/** Re-point at a newly published file holding the same entries, e.g. after a full rewrite. */
	reattach(path: string, gcReads: boolean): void {
		this.#pairing = new LinePairing(new SourceFile(path));
		this.#gcReads = gcReads;
	}

	/**
	 * Leave the payload of every warm entry `isHot` rejects on disk, and bring every cold entry onto the file this
	 * history reads now. Entries a read warmed go cold again at the line they were read from.
	 *
	 * A cold entry still reading a file published before moves to its line here when that line has the digest of the
	 * one it read (and, if the line names a blob, this is a file gc reads); any other comes back into memory from the
	 * file it read, and is then a warm entry like the rest: no cold entry keeps an earlier file open once this file
	 * holds the entries.
	 *
	 * A payload key of a warm entry goes to disk at its line only while the line holds it as a rewrite would write it
	 * now (`lineOf`, projecting through the `blobs` it is given), so the file is the same whether it stays warm or
	 * not, and gives back what memory holds: the same, but for references the projection made of memory's own values
	 * (an image, a snapcompact frame, which a read or the context takes from the blob store), so what the model is
	 * sent never changes. A key the line holds otherwise (what persistence takes out of it, such as a signature
	 * another record repeats) stays in memory. The decision reads the file only: the projection hashes, it writes no
	 * blob, and no blob is read. A rewrite copies the line only while the rest
	 * of the entry is what the line holds; one changed since its line was written is written anew. A line that names a
	 * blob lets its payload go only in a file `gc` reads: that file keeps the blob.
	 * Entries without a complete line in the file (still buffered, or never written) stay warm, and so does everything
	 * while the file holds a record split over lines (see {@link SourceFile.wholeRecords}). `isHot` only ever sees
	 * warm entries, so it may read any field.
	 */
	cool(
		entries: readonly SessionEntry[],
		isHot: (entry: SessionEntry) => boolean,
		lineOf: (entry: SessionEntry, blobs: BlobStore) => string,
		onCooled?: (entry: SessionEntry) => void,
		/** Put back on disk what a read warmed, at the line it was read from. */
		recoolWarmed = false,
	): void {
		this.#pairing.advance(entries);
		const file = this.#pairing.file;
		for (const entry of entries) {
			const fields = coldFieldsOf(entry);
			if (!fields) continue;
			const { holder } = fields;
			const current = coldRefs.get(holder);
			if (current && current.file !== file) {
				const position = this.#pairing.position(entry);
				// A line that names a blob moves only to a file gc reads: elsewhere the entry comes back into memory.
				if (
					position &&
					position.length === current.length &&
					position.digest === current.digest &&
					(this.#gcReads || provenBytes(position)?.includes(BLOB_REF_MARK) === false)
				) {
					this.#pairing.forget(entry);
					Object.assign(current, { file, offset: position.offset });
					continue;
				}
				hydrate(holder);
				warmedLines.delete(holder);
			} else if (current) {
				continue;
			}
			if (!file.wholeRecords || isHot(entry)) continue;
			let line = this.#pairing.position(entry);
			let loaded = false;
			if (!line) {
				const warmed = warmedLines.get(holder);
				if (!warmed || (!recoolWarmed && !warmed.loaded) || warmed.file.deref() !== file) continue;
				const { offset, length, digest, seed } = warmed;
				line = { file, offset, length, digest, seed };
				loaded = warmed.loaded;
			}
			this.#pairing.forget(entry);
			warmedLines.delete(holder);
			const found = this.#readLine(entry, line, lineOf);
			if (!found || (!this.#gcReads && found.bytes.includes(BLOB_REF_MARK))) continue;
			const raw = payloadHolder(found.raw);
			const written = payloadHolder(found.written);
			const keys = fields.keys.filter(key => {
				if (!Object.hasOwn(holder, key)) return false;
				const value = Reflect.get(holder, key);
				if (value === undefined) return false;
				const onDisk = Reflect.get(raw, key);
				// The line holds the key as a rewrite would write it now,
				if (stringifyJson(onDisk) !== stringifyJson(Reflect.get(written, key))) return false;
				// and gives back what memory holds.
				return stringifyJson(readBackAs(onDisk, value, found.projected)) === stringifyJson(value);
			});
			if (keys.length === 0) continue;
			// A rewrite copies the line while the entry is what the line holds. One whose other fields changed since
			// the line was written (a count set after the append) is written anew by every rewrite: never copied.
			const same = skeletonJson(found.raw, raw, keys) === skeletonJson(found.written, written, keys);
			const warm = same ? skeletonFingerprint(entry, holder, keys) : NEVER_COPIED;
			if (entry.type === "message" && entry.message.role === "assistant" && keys.includes("content"))
				keptToolCallIds.set(holder, toolCallIdsIn(entry.message.content));
			coldRefs.set(holder, { ...line, id: entry.id, keys, blobs: this.#blobs, warm, loaded });
			// Redefining a key in place keeps its enumeration order, so serialization stays byte-for-byte the same.
			for (const key of keys) Object.defineProperty(holder, key, accessorFor(key));
			onCooled?.(entry);
		}
	}

	/**
	 * What `line` holds for `entry` as its bytes parse (`raw`), and what a rewrite would write for the entry now
	 * (`written`), projected through `projected`, which holds what the projection would have stored. Undefined when
	 * the file no longer holds the line, or it is no record of the entry.
	 */
	#readLine(
		entry: SessionEntry,
		line: LineRef,
		lineOf: (entry: SessionEntry, blobs: BlobStore) => string,
	): { raw: SessionEntry; written: SessionEntry; projected: ProjectedBlobs; bytes: Buffer } | undefined {
		const projected = new ProjectedBlobs(this.#blobs.dir);
		let written: SessionEntry;
		try {
			written = JSON.parse(lineOf(entry, projected));
		} catch {
			// An entry that cannot be written now is no line's: it stays warm, and the rewrite that meets it says why.
			return undefined;
		}
		const bytes = provenBytes(line);
		// The file no longer holds the line as it was paired (another writer changed it): the entry stays warm.
		if (!bytes) return undefined;
		let raw: SessionEntry;
		try {
			raw = JSON.parse(bytes.toString("utf8"));
		} catch {
			// Not a record: no entry's line.
			return undefined;
		}
		if (raw.id !== entry.id) return undefined;
		return { raw, written, projected, bytes };
	}
}
