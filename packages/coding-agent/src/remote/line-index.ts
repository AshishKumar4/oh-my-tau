/**
 * Where each entry of a transcript is and what it follows: the file apart from what it shows.
 *
 * A conversation file reaches past a gigabyte and half a million lines, and a branch can go on from an entry far
 * back. The index makes any entry one lookup and any parent one jump. It holds no string per line: ids are kept as
 * the bytes the file has them in, slots in typed arrays, so the largest file costs some 30 MB and building it
 * parses nothing but the keys of each line.
 */

const EMPTY = -1;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;
const OPEN_BRACKET = 0x5b;
const CLOSE_BRACKET = 0x5d;
const COLON = 0x3a;
const COMMA = 0x2c;
const ID = Buffer.from('"id"');
const PARENT_ID = Buffer.from('"parentId"');
const NULL = Buffer.from("null");

/** The keys of one line, as positions in the bytes it was read from. */
export interface LineKeys {
	/** The id between its quotes, as the file writes it. */
	idStart: number;
	idEnd: number;
	/** The parent's id likewise; `parentStart` is -1 for none. */
	parentStart: number;
	parentEnd: number;
}

export class LineIndex {
	#count = 0;
	/** Of each slot: the slot of its parent, or -1; where its line starts, or -1 while only a child named it. */
	#parent = new Int32Array(1024);
	#at = new Float64Array(1024);
	/** A line is a JSON string to whoever reads it, and no string is longer than this array holds. */
	#bytes = new Uint32Array(1024);
	/** Each slot's id is `#keys[#keyAt[slot], #keyAt[slot + 1])`. */
	#keyAt = new Uint32Array(1025);
	#keys = new Uint8Array(16_384);
	/** Open addressing: slot + 1 at each used place, 0 at a free one. */
	#table = new Int32Array(4096);
	/** The last walk along parents that met each slot: a walk meets each once, whatever cycle a file holds. */
	#seen = new Uint32Array(1024);
	#walks = 0;

	/** The slot of the id the file writes as `source[start, end)`; -1 when the index has none. */
	find(source: Uint8Array, start: number, end: number): number {
		const mask = this.#table.length - 1;
		for (let place = hash(source, start, end) & mask; ; place = (place + 1) & mask) {
			const slot = this.#table[place]! - 1;
			if (slot === EMPTY || this.#keyIs(slot, source, start, end)) return slot;
		}
	}

	/** The slot of that id, made when it is new: a line names its parent before the reader meets that one. */
	intern(source: Uint8Array, start: number, end: number): number {
		const found = this.find(source, start, end);
		if (found !== EMPTY) return found;
		if ((this.#count + 1) * 3 > this.#table.length * 2) this.#rehash();
		const slot = this.#count++;
		this.#grow(slot + 1, end - start);
		this.#keys.set(source.subarray(start, end), this.#keyAt[slot]!);
		this.#keyAt[slot + 1] = this.#keyAt[slot]! + end - start;
		this.#parent[slot] = EMPTY;
		this.#at[slot] = EMPTY;
		const mask = this.#table.length - 1;
		let place = hash(source, start, end) & mask;
		while (this.#table[place] !== 0) place = (place + 1) & mask;
		this.#table[place] = slot + 1;
		return slot;
	}

	/**
	 * The line of `slot` starts at byte `at`, is `bytes` long, and follows slot `parent` (-1 for none). Of two lines
	 * with one id the last in the file counts, as the session loads it, whichever the reader meets first.
	 */
	met(slot: number, parent: number, at: number, bytes: number): void {
		if (this.#at[slot]! > at) return;
		this.#parent[slot] = parent;
		this.#at[slot] = at;
		this.#bytes[slot] = bytes;
	}

	/** The line of `slot` is none after all: it does not parse, and the session's own loader skips it too. */
	unmeet(slot: number): void {
		this.#parent[slot] = EMPTY;
		this.#at[slot] = EMPTY;
	}

	/** Starts a walk along parents; {@link visit} tells whether it meets a slot the first time. */
	walk(): number {
		this.#walks = (this.#walks + 1) >>> 0;
		if (this.#walks === 0) {
			this.#seen.fill(0);
			this.#walks = 1;
		}
		return this.#walks;
	}

	/** Whether walk `walk` meets `slot` the first time; a parent met again closes a cycle, and the walk ends there. */
	visit(slot: number, walk: number): boolean {
		if (this.#seen[slot] === walk) return false;
		this.#seen[slot] = walk;
		return true;
	}

	/** The slot of `id`; -1 when the index has none. */
	slotOf(id: string): number {
		const key = keyOf(id);
		return this.find(key, 0, key.length);
	}

	/** Whether the line of `slot` was met, and not only named as a parent. */
	isMet(slot: number): boolean {
		return this.#at[slot]! !== EMPTY;
	}

	parent(slot: number): number {
		return this.#parent[slot]!;
	}

	at(slot: number): number {
		return this.#at[slot]!;
	}

	bytes(slot: number): number {
		return this.#bytes[slot]!;
	}

	idOf(slot: number): string {
		const key = Buffer.from(this.#keys.buffer, this.#keyAt[slot]!, this.#keyAt[slot + 1]! - this.#keyAt[slot]!);
		return key.includes(BACKSLASH) ? JSON.parse(`"${key.toString()}"`) : key.toString();
	}

	/** Whether `slot` is the id whose key is `key`, as {@link keyOf} gives it. */
	is(slot: number, key: Uint8Array): boolean {
		return this.#keyIs(slot, key, 0, key.length);
	}

	#keyIs(slot: number, source: Uint8Array, start: number, end: number): boolean {
		const from = this.#keyAt[slot]!;
		if (this.#keyAt[slot + 1]! - from !== end - start) return false;
		for (let at = 0; at < end - start; at++) if (this.#keys[from + at] !== source[start + at]) return false;
		return true;
	}

	/** By half again each time: the largest files have half a million lines, and doubling would leave a third unused. */
	#grow(slots: number, keyBytes: number): void {
		if (slots > this.#parent.length) {
			const length = Math.ceil(this.#parent.length * 1.5);
			this.#parent = grown(this.#parent, new Int32Array(length));
			this.#at = grown(this.#at, new Float64Array(length));
			this.#bytes = grown(this.#bytes, new Uint32Array(length));
			this.#seen = grown(this.#seen, new Uint32Array(length));
			this.#keyAt = grown(this.#keyAt, new Uint32Array(length + 1));
		}
		const needed = this.#keyAt[slots - 1]! + keyBytes;
		if (needed > this.#keys.length) {
			let length = Math.ceil(this.#keys.length * 1.5);
			while (length < needed) length = Math.ceil(length * 1.5);
			this.#keys = grown(this.#keys, new Uint8Array(length));
		}
	}

	#rehash(): void {
		const table = new Int32Array(this.#table.length * 2);
		const mask = table.length - 1;
		const keys = this.#keys;
		for (let slot = 0; slot < this.#count; slot++) {
			let place = hash(keys, this.#keyAt[slot]!, this.#keyAt[slot + 1]!) & mask;
			while (table[place] !== 0) place = (place + 1) & mask;
			table[place] = slot + 1;
		}
		this.#table = table;
	}
}

function grown<T extends Int32Array | Float64Array | Uint32Array | Uint8Array>(from: T, to: T): T {
	to.set(from);
	return to;
}

/** FNV-1a. */
function hash(source: Uint8Array, start: number, end: number): number {
	let value = 0x811c9dc5;
	for (let at = start; at < end; at++) value = Math.imul(value ^ source[at]!, 0x01000193);
	return value >>> 0;
}

/** An id as the file writes it between its quotes. */
export function keyOf(id: string): Buffer {
	return Buffer.from(JSON.stringify(id).slice(1, -1));
}

/**
 * Finds the `id` and `parentId` of the JSON object that is the line `source[start, end)`, wherever they stand
 * among its keys, without parsing the rest: strings are skipped by their closing quote, nested values by their
 * brackets. False for a line without both, as the title and the header of a file.
 */
export function readKeys(source: Buffer, start: number, end: number, keys: LineKeys): boolean {
	let at = skipSpace(source, start, end);
	if (source[at] !== OPEN_BRACE) return false;
	let hasId = false;
	let hasParent = false;
	at++;
	while (at < end) {
		at = skipSpace(source, at, end);
		if (source[at] !== QUOTE) return false;
		const keyEnd = stringEnd(source, at, end);
		if (keyEnd === EMPTY) return false;
		const isId = isKey(source, at, keyEnd + 1, ID);
		const isParent = !isId && isKey(source, at, keyEnd + 1, PARENT_ID);
		at = skipSpace(source, keyEnd + 1, end);
		if (source[at] !== COLON) return false;
		at = skipSpace(source, at + 1, end);
		const valueStart = at;
		at = valueEnd(source, at, end);
		if (at === EMPTY) return false;
		if (isId && source[valueStart] === QUOTE) {
			[keys.idStart, keys.idEnd, hasId] = [valueStart + 1, at - 1, true];
		} else if (isParent) {
			if (source[valueStart] === QUOTE)
				[keys.parentStart, keys.parentEnd, hasParent] = [valueStart + 1, at - 1, true];
			else if (isKey(source, valueStart, at, NULL))
				[keys.parentStart, keys.parentEnd, hasParent] = [EMPTY, EMPTY, true];
		}
		if (hasId && hasParent) return true;
		at = skipSpace(source, at, end);
		if (source[at] !== COMMA) return false;
		at++;
	}
	return false;
}

function isKey(source: Buffer, start: number, end: number, key: Buffer): boolean {
	return end - start === key.length && source.compare(key, 0, key.length, start, end) === 0;
}

function isSpace(byte: number): boolean {
	return byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === 0x0a;
}

function skipSpace(source: Buffer, at: number, end: number): number {
	while (at < end && isSpace(source[at]!)) at++;
	return at;
}

/** The closing quote of the string that opens at `open`; -1 when the line ends first. */
function stringEnd(source: Buffer, open: number, end: number): number {
	for (let from = open + 1; ;) {
		const quote = source.indexOf(QUOTE, from);
		if (quote === EMPTY || quote >= end) return EMPTY;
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
		return close === EMPTY ? EMPTY : close + 1;
	}
	if (first !== OPEN_BRACE && first !== OPEN_BRACKET) {
		while (at < end && source[at] !== COMMA && source[at] !== CLOSE_BRACE && !isSpace(source[at]!)) at++;
		return at;
	}
	let depth = 0;
	while (at < end) {
		const byte = source[at];
		if (byte === QUOTE) {
			const close = stringEnd(source, at, end);
			if (close === EMPTY) return EMPTY;
			at = close + 1;
			continue;
		}
		if (byte === OPEN_BRACE || byte === OPEN_BRACKET) depth++;
		else if ((byte === CLOSE_BRACE || byte === CLOSE_BRACKET) && --depth === 0) return at + 1;
		at++;
	}
	return EMPTY;
}
