/**
 * The conversation of a session as a phone gets it, read from the end of its file.
 *
 * The session itself takes no part: how a conversation looks on the phone does not depend on the build its session
 * was started with, and a session that serves no socket can be read all the same. Files reach over a gigabyte: what
 * is read is indexed, each line's id, parent and place and nothing it shows, and only as far back as a question
 * needs. What a page shows is made from its own lines when it is asked for.
 */
import { unwatchFile, watchFile } from "node:fs";
import * as fs from "node:fs/promises";
import { stepStretches } from "@oh-my-pi/pi-natives";
import { isEnoent, isRecord } from "@oh-my-pi/pi-utils";
import { isHistoryEntry } from "../modes/rpc/rpc-messages";
import { lastSelfSelectedLeafId, type SessionEntry, sessionEntryLeafId } from "../session/session-entries";
import { compactEntry, withStepLines } from "./compact";
import { keyOf, LineIndex, type LineKeys, readKeys } from "./line-index";

const CHUNK_BYTES = 1 << 20;
/** A long way back is read in pieces growing to this size: few reads, and no more than this in memory at once. */
const LONG_CHUNK_BYTES = 16 << 20;
/** How much of a conversation a client gets at once. */
interface PageSize {
	/** Messages, or parts of long ones; the results of their tool calls come with them. */
	messages: number;
	/**
	 * Messages with words, of the user or the model. An app shows the steps between two of them as one line: an agent
	 * that works for hours without a word made page after page of a single line, each a trip over the network.
	 */
	words: number;
	/** About this much JSON, a third of it on the wire. */
	chars: number;
	/** Of so many messages the steps come as they are shown when opened, of those before with their line alone. */
	steps: number;
	/**
	 * Of so many messages the steps come; a long stretch of them before those is one entry that tells what they add up
	 * to, and no part of `messages` or `chars`.
	 */
	whole: number;
	/** However few words it met, a page goes back no further than this many messages: that takes the PC longer than the trip it saves. */
	farthest?: number;
}

/** The newest page fills a screen, in one trip however long the agent worked without a word. */
const NEWEST: PageSize = { messages: 12, words: 12, chars: 160_000, steps: 12, whole: 12, farthest: 3_000 };
/** Read ahead of a reader on their way up. */
const OLDER: PageSize = { messages: 24, words: 24, chars: 160_000, steps: 0, whole: 0, farthest: 3_000 };
/**
 * What came since a client looked last. Where it does not fit, the client has been away for long: the newest page takes
 * the place of all it has, as when it opens the conversation anew, and no more than that travels.
 */
const SINCE: PageSize = { messages: 60, words: 0, chars: 120_000, steps: 12, whole: 12, farthest: 6_000 };
/** The steps of a stretch, as their lines: the last of them where there are many, the rest again a stretch. */
const STEPS: PageSize = {
	messages: Number.POSITIVE_INFINITY,
	words: 0,
	chars: Number.POSITIVE_INFINITY,
	steps: 0,
	whole: 150,
};
/** Some providers write hundreds of thoughts, words and calls as one message: it is shown in parts of this size. */
const PART_BLOCKS = 8;
const PART_CHARS = 6_000;
const WATCH_MS = 250;
/** The slot of no line. */
const NONE = -1;

type Json = Record<string, unknown>;

/** The file changed under an operation, written anew where it stands: the operation starts over on it as it is. */
class Rewritten extends Error {}

/** What a reader sees of a line, made when a page shows it. */
interface View {
	/** Part of the conversation, as the session itself counts it. */
	isHistory: boolean;
	/** The compact entry; each part of a long message. */
	shown: Json[];
	/** The call this is the result of. */
	resultOf?: string;
	/** The calls of each part. */
	calls?: string[][];
}

export interface TranscriptPage {
	/** Oldest first, each result right after the message that called for it. */
	entries: Json[];
	/** Older entries precede the first one. */
	hasMore: boolean;
	/** Everything newer than `after` is here. */
	metAfter: boolean;
	/** Where the conversation is: what a client names as `after` when it comes back. */
	leaf: string | null;
}

export class Transcript {
	readonly file: string;
	/** Every line from `#start` to `#end`: where it is and what it follows, nothing it shows. */
	#index = new LineIndex();
	#start = 0;
	#end = 0;
	/** The file read: another one under the same name is read anew. */
	#ino = 0;
	#leaf = NONE;
	#isOpen = false;
	#listener: (() => void) | undefined;
	/** One reader at a time. */
	#turn: Promise<unknown> = Promise.resolve();
	/**
	 * The file as the operation running opened it: one file for one operation, whatever replaces it under its name
	 * meanwhile. None when there is no file.
	 */
	#handle: fs.FileHandle | undefined;
	/** The operation running started over once: what it indexed, it indexed itself. */
	#isRetry = false;
	readonly #keys: LineKeys = { idStart: 0, idEnd: 0, parentStart: 0, parentEnd: 0 };

	constructor(file: string) {
		this.file = file;
	}

	get leaf(): string | null {
		return this.#leaf === NONE ? null : this.#index.idOf(this.#leaf);
	}

	/** Bytes of the file that were read, counted from its start. */
	get end(): number {
		return this.#end;
	}

	/** Stops watching, and forgets what was read: a closed session keeps none of it, and one used again reads anew. */
	close(): void {
		if (this.#listener) unwatchFile(this.file, this.#listener);
		this.#listener = undefined;
		void this.#exclusive(async () => this.#forget());
	}

	/**
	 * Calls `changed` when the file grew, or appeared. It looks at the file in short turns: a system has few watchers
	 * for each user, and agy alone holds dozens.
	 */
	watch(changed: () => void): void {
		if (this.#listener) return;
		this.#listener = changed;
		watchFile(this.file, { persistent: false, interval: WATCH_MS }, changed);
		// The watch compares with its own first look: what was written between the last read and that one is no change to it.
		setTimeout(() => this.#listener === changed && changed(), WATCH_MS).unref();
	}

	/** The newest page of the branch the conversation is on, down to line `after`. */
	page(options: { after?: string; tallies?: boolean } = {}): Promise<TranscriptPage> {
		return this.#operation(() => this.#newest(options));
	}

	/**
	 * The page that ends just before entry `before`, or before part `n` of it for `entry#n`, wherever it is in the
	 * file; none when the file does not have it.
	 */
	older(before: string, options: { tallies?: boolean } = {}): Promise<TranscriptPage | undefined> {
		return this.#operation(async () => {
			const [id, parts] = partOf(before);
			const slot = await this.#lookup(id);
			if (slot === NONE) return undefined;
			const { tallies } = options;
			if (parts === undefined) return this.#pageFrom(await this.#parentOf(slot), OLDER, { tallies });
			return this.#pageFrom(slot, OLDER, { tallies, parts, results: await this.#resultsAfter(slot) });
		});
	}

	/** The steps a page kept back as the stretch from entry `from` to `to`; none when the file does not have them. */
	steps(from: string, to: string): Promise<TranscriptPage | undefined> {
		return this.#operation(async () => {
			const [id, part] = partOf(to);
			const slot = await this.#lookup(id);
			if (slot === NONE) return undefined;
			const results = await this.#resultsAfter(slot);
			const parts = part === undefined ? undefined : part + 1;
			const page = await this.#pageFrom(slot, STEPS, { tallies: true, parts, results, first: from });
			// Else `from` is on another branch, or nowhere.
			return page.entries[0]?.id === from ? page : undefined;
		});
	}

	async #newest({ after, tallies }: { after?: string; tallies?: boolean }): Promise<TranscriptPage> {
		if (after !== undefined) {
			const since = await this.#pageFrom(this.#leaf, SINCE, { tallies, after: keyOf(after) });
			if (since.metAfter || !since.hasMore) return since;
		}
		return this.#pageFrom(this.#leaf, NEWEST, { tallies });
	}

	/**
	 * A page from line `from` back until it is full, down to line `after`, or to entry `first` with it. Of line `from`
	 * its first `parts` parts, when given. Results belong to the branch walked: they are met on the way back; `results`
	 * are those written after `from`.
	 */
	async #pageFrom(
		from: number,
		size: PageSize,
		options: {
			tallies?: boolean;
			parts?: number;
			results?: Map<string, Json>;
			after?: Buffer;
			first?: string;
		} = {},
	): Promise<TranscriptPage> {
		const { after, first } = options;
		const leaf = this.leaf;
		const page = new Page(size, options.tallies === true);
		/** Results met on the way back, until the message that called for them. */
		let { results = new Map<string, Json>(), parts } = options;
		const walk = this.#index.walk();
		for (let slot = from; slot !== NONE && this.#index.visit(slot, walk); slot = await this.#parentOf(slot)) {
			if (after && this.#index.is(slot, after)) {
				// The messages that called for these are on the phone already.
				page.end([...results.values()].toReversed());
				return { entries: page.entries(), hasMore: false, metAfter: true, leaf };
			}
			const line = await this.#view(slot);
			// What does not parse is no entry, and none before it is on this branch.
			if (!line) break;
			if (line.resultOf !== undefined) {
				results.set(line.resultOf, line.shown[0]!);
			} else if (line.shown.length > 0) {
				for (let part = (parts ?? line.shown.length) - 1; part >= 0; part--) {
					const isFull = page.add(line.shown[part]!, resultsOf(line.calls?.[part], results));
					if (line.shown[part]!.id === first)
						return { entries: page.entries(), hasMore: false, metAfter: false, leaf };
					if (isFull && (part > 0 || this.#index.parent(slot) !== NONE))
						return { entries: page.entries(), hasMore: true, metAfter: false, leaf };
				}
				results = new Map();
			}
			parts = undefined;
		}
		return { entries: page.entries(), hasMore: false, metAfter: false, leaf };
	}

	/**
	 * The results of the calls of line `slot` on the branch the conversation is on: those between it and the next
	 * message. None when it is not on that branch.
	 */
	async #resultsAfter(slot: number): Promise<Map<string, Json>> {
		const results = new Map<string, Json>();
		const at = this.#index.at(slot);
		const later: number[] = [];
		const walk = this.#index.walk();
		for (let on = this.#leaf; on !== slot; on = this.#index.parent(on)) {
			// What follows it on a branch was written after it, and is read already.
			if (on === NONE || !this.#index.isMet(on) || this.#index.at(on) < at || !this.#index.visit(on, walk))
				return results;
			later.push(on);
		}
		for (const next of later.toReversed()) {
			const line = await this.#view(next);
			if (!line) break;
			if (line.resultOf !== undefined) results.set(line.resultOf, line.shown[0]!);
			else if (line.shown.length > 0) break;
		}
		return results;
	}

	/**
	 * What was added after line `after`, up to line `until` or the leaf, in order. Undefined when the conversation
	 * went on from another line, or `until` is not in the part read: a page tells it then.
	 */
	since(after: string | null, until?: string): Promise<Json[] | undefined> {
		return this.#operation(async () => {
			const index = this.#index;
			const from = after === null ? NONE : index.slotOf(after);
			const to = until === undefined ? this.#leaf : index.slotOf(until);
			// Either end not in the file yet: then nothing tells what was added.
			if (after !== null && (from === NONE || !index.isMet(from))) return undefined;
			if (until !== undefined && (to === NONE || !index.isMet(to))) return undefined;
			const floor = from === NONE ? 0 : index.at(from);
			const added: number[] = [];
			const walk = index.walk();
			for (let slot = to; slot !== from; slot = index.parent(slot)) {
				// A parent met again closes a cycle: the walk ends there, as at the first line.
				if (slot !== NONE && !index.visit(slot, walk)) {
					if (from === NONE) break;
					return undefined;
				}
				// A line before `after` is on another branch; one not read is far back, beyond what a client missed.
				if (slot === NONE || !index.isMet(slot) || index.at(slot) < floor) return undefined;
				added.push(slot);
			}
			const entries: Json[] = [];
			for (const slot of added.toReversed()) {
				const line = await this.#view(slot);
				if (!line) return undefined;
				entries.push(...line.shown);
			}
			return entries;
		});
	}

	/** What a reader sees of one entry the file just gained; undefined when it is not in the part read. */
	entry(id: string): Promise<Json[] | undefined> {
		return this.#operation(async () => {
			const slot = this.#index.slotOf(id);
			if (slot === NONE || !this.#index.isMet(slot)) return undefined;
			return (await this.#view(slot))?.shown;
		});
	}

	/** Whether entry `id`, or a part of it, is among the lines read: nothing more is read for it. */
	knows(id: string): Promise<boolean> {
		return this.#operation(async () => {
			const slot = this.#index.slotOf(partOf(id)[0]);
			return slot !== NONE && this.#index.isMet(slot);
		});
	}

	/**
	 * The conversation is on the branch of entry `entry` (of none for null), as the session selected it: its newest
	 * page, down to line `after`. One reading: what the file gains meanwhile is not on it, as the session tells of that
	 * itself. None when the file does not have that entry. A line after it that is no part of the conversation, as
	 * what a reply cost, keeps its place: the session shows that branch the same.
	 */
	pageOn(
		entry: string | null,
		options: { after?: string; tallies?: boolean } = {},
	): Promise<TranscriptPage | undefined> {
		return this.#operation(async () => {
			if (entry === null) this.#leaf = NONE;
			else {
				const slot = await this.#lookup(entry);
				if (slot === NONE) return undefined;
				if ((await this.#historyFrom(this.#leaf)) !== slot) this.#leaf = slot;
			}
			return this.#newest(options);
		});
	}

	/** One entry with everything the compact form leaves out, wherever it is in the file; none when it has none. */
	whole(id: string): Promise<Json | undefined> {
		return this.#operation(async () => {
			const slot = await this.#lookup(partOf(id)[0]);
			const entry = slot === NONE ? undefined : await this.#entryAt(slot);
			return entry && compactEntry(entry, { isWhole: true });
		});
	}

	#exclusive<T>(work: () => Promise<T>): Promise<T> {
		const result = this.#turn.then(work);
		this.#turn = result.catch(() => {});
		return result;
	}

	/**
	 * Runs `work` on the file as it is now, once what it gained is indexed. The session writer replaces the file
	 * whole under its name: an operation keeps to the file it opened, and one that finds it written anew where it
	 * stands starts over.
	 */
	#operation<T>(work: () => Promise<T>): Promise<T> {
		return this.#exclusive(async () => {
			for (this.#isRetry = false; ; this.#isRetry = true) {
				const handle = await openFile(this.file);
				this.#handle = handle;
				try {
					await this.#update(handle && (await handle.stat()));
					return await work();
				} catch (error) {
					if (!(error instanceof Rewritten)) throw error;
					this.#forget();
				} finally {
					this.#handle = undefined;
					await handle?.close();
				}
			}
		});
	}

	/** Bytes `at` to `at + bytes`, all within the size the operation found: fewer is a file cut short under it. */
	async #read(at: number, bytes: number): Promise<Buffer> {
		const buffer = Buffer.allocUnsafe(bytes);
		const { bytesRead } = await this.#handle!.read(buffer, 0, bytes, at);
		if (bytesRead < bytes) throw new Rewritten();
		return buffer;
	}

	/** False until the first reply: a session writes nothing before that. */
	async isWritten(): Promise<boolean> {
		try {
			return (await fs.stat(this.file)).size > 0;
		} catch (error) {
			if (isEnoent(error)) return false;
			throw error;
		}
	}

	#forget(): void {
		this.#index = new LineIndex();
		this.#isOpen = false;
		this.#leaf = NONE;
		this.#start = this.#end = 0;
	}

	/** Indexes what was added since the last time. A file that shrank, or another under its name, is read anew. */
	async #update(stat: { size: number; ino: number } | undefined): Promise<void> {
		const { size, ino } = stat ?? { size: 0, ino: 0 };
		if (size < this.#end || ino !== this.#ino) this.#forget();
		this.#ino = ino;
		if (size === 0) return;
		let newest: number;
		if (this.#isOpen) {
			newest = await this.#forward(size);
		} else {
			this.#isOpen = true;
			newest = await this.#open(size);
			for (
				let bytes = CHUNK_BYTES;
				newest === NONE && this.#start > 0;
				bytes = Math.min(bytes * 2, LONG_CHUNK_BYTES)
			)
				newest = await this.#older(bytes);
		}
		if (newest !== NONE) this.#leaf = await this.#leafAfter(newest);
	}

	/**
	 * Indexes the end of the file; returns its newest entry, if the end has one. The last line can still be on its
	 * way: what is after the last line break is read again later.
	 */
	async #open(size: number): Promise<number> {
		for (let bytes = CHUNK_BYTES; ; bytes *= 2) {
			const at = Math.max(0, size - bytes);
			const piece = await this.#read(at, size - at);
			const last = piece.lastIndexOf(10);
			if (last === -1 && at > 0) continue;
			const first = at === 0 ? 0 : piece.indexOf(10) + 1;
			this.#end = last === -1 ? 0 : at + last + 1;
			this.#start = Math.min(at + first, this.#end);
			return first <= last ? this.#take(piece, first, last + 1, at) : NONE;
		}
	}

	/** Indexes what the file gained; returns its newest entry. */
	async #forward(size: number): Promise<number> {
		let newest = NONE;
		for (let bytes = LONG_CHUNK_BYTES; this.#end < size;) {
			const piece = await this.#read(this.#end, Math.min(size - this.#end, bytes));
			const last = piece.lastIndexOf(10);
			if (last === -1) {
				// The last line is on its way, or longer than the piece.
				if (this.#end + piece.length >= size) break;
				bytes *= 2;
				continue;
			}
			const met = this.#take(piece, 0, last + 1, this.#end);
			if (met !== NONE) newest = met;
			this.#end += last + 1;
		}
		return newest;
	}

	/** Indexes another piece before the part that is known; returns the newest entry in it. */
	async #older(bytes: number): Promise<number> {
		for (; ; bytes *= 2) {
			const at = Math.max(0, this.#start - bytes);
			const piece = await this.#read(at, this.#start - at);
			// The first line is cut unless the file starts here; one longer than the piece needs a larger piece.
			const first = at === 0 ? 0 : piece.indexOf(10) + 1;
			if (at > 0 && (first === 0 || first === piece.length)) continue;
			const newest = this.#take(piece, first, piece.length, at);
			this.#start = at + first;
			return newest;
		}
	}

	/** Indexes further back until `isDone` holds or the file starts; whether it holds. */
	async #back(isDone: () => boolean): Promise<boolean> {
		for (let bytes = CHUNK_BYTES; !isDone(); bytes = Math.min(bytes * 2, LONG_CHUNK_BYTES)) {
			if (this.#start === 0) return false;
			await this.#older(bytes);
		}
		return true;
	}

	/** The slot of entry `id` anywhere in the file, indexing as far back as it takes; -1 when the file has none. */
	async #lookup(id: string): Promise<number> {
		const key = keyOf(id);
		const slot = () => this.#index.find(key, 0, key.length);
		return (await this.#back(() => slot() !== NONE && this.#index.isMet(slot()))) ? slot() : NONE;
	}

	/** The line `slot` follows, however far back; -1 for none, and for one the file does not have. */
	async #parentOf(slot: number): Promise<number> {
		const parent = this.#index.parent(slot);
		if (parent === NONE) return NONE;
		return (await this.#back(() => this.#index.isMet(parent))) ? parent : NONE;
	}

	/** The newest line of the conversation at line `slot` or before it, past the session's own bookkeeping. */
	async #historyFrom(slot: number): Promise<number> {
		const walk = this.#index.walk();
		for (; slot !== NONE && this.#index.visit(slot, walk); slot = await this.#parentOf(slot)) {
			const line = await this.#view(slot);
			if (!line) return NONE;
			if (line.isHistory) return slot;
		}
		return NONE;
	}

	/**
	 * The leaf the file selects once its newest entry is `newest`: `sessionEntryLeafId` of the last entry that
	 * parses, as the session loads it.
	 */
	async #leafAfter(newest: number): Promise<number> {
		const before = this.#entriesBefore(this.#index.at(newest));
		const last = (await this.#entryAt(newest)) ?? (await before.next()).value;
		if (!last) return NONE;
		const leaf = sessionEntryLeafId(last);
		if (leaf === null) return NONE;
		const slot = await this.#lookup(leaf);
		if (slot !== NONE) return slot;
		// The leaf it kept is gone, rolled back or written anew: the newest entry that selects itself.
		for await (const entry of before) if (lastSelfSelectedLeafId([entry]) !== null) return this.#lookup(entry.id);
		return NONE;
	}

	/** The entries before byte `end`, a line start, newest first; a line that does not parse is none. */
	async *#entriesBefore(end: number): AsyncGenerator<SessionEntry> {
		for (let bytes = CHUNK_BYTES; end > 0;) {
			const at = Math.max(0, end - bytes);
			const piece = await this.#read(at, end - at);
			const first = at === 0 ? 0 : piece.indexOf(10) + 1;
			if (at > 0 && (first === 0 || first === piece.length)) {
				bytes *= 2;
				continue;
			}
			for (const line of piece.toString("utf8", first).split("\n").toReversed()) {
				const entry = parsed(line);
				if (isEntry(entry)) yield entry;
			}
			end = at + first;
		}
	}

	/**
	 * The entry of line `slot`; none when the line does not parse, which the session's own loader skips as well, and
	 * the index forgets it. Another entry at its place is a file written anew where it stands, unless the index was
	 * made from this very file in this operation: then the line names two ids, and is skipped too.
	 */
	async #entryAt(slot: number): Promise<SessionEntry | undefined> {
		const entry = parsed((await this.#read(this.#index.at(slot), this.#index.bytes(slot))).toString());
		if (isEntry(entry) && entry.id === this.#index.idOf(slot)) return entry;
		if (entry !== undefined && !this.#isRetry) throw new Rewritten();
		this.#index.unmeet(slot);
		return undefined;
	}

	async #view(slot: number): Promise<View | undefined> {
		const entry = await this.#entryAt(slot);
		return entry && view(entry);
	}

	/** Indexes the whole lines in `piece[from, to)`, which starts at byte `at` of the file; returns the newest entry. */
	#take(piece: Buffer, from: number, to: number, at: number): number {
		const index = this.#index;
		const keys = this.#keys;
		let newest = NONE;
		for (let start = from; start < to;) {
			const found = piece.indexOf(10, start);
			const end = found === -1 || found > to ? to : found;
			if (readKeys(piece, start, end, keys)) {
				const slot = index.intern(piece, keys.idStart, keys.idEnd);
				const parent = keys.parentStart === NONE ? NONE : index.intern(piece, keys.parentStart, keys.parentEnd);
				index.met(slot, parent, at + start, end - start);
				newest = slot;
			}
			start = end + 1;
		}
		return newest;
	}
}

/** The user or the model says something in it. */
function hasWords({ message }: Json): boolean {
	if (!isRecord(message) || !Array.isArray(message.content)) return false;
	return (
		(message.role === "assistant" || (message.role === "user" && message.attribution !== "agent")) &&
		message.content.some(block => isRecord(block) && block.type === "text" && String(block.text ?? "").trim() !== "")
	);
}

/** A reader reads it by itself: words, a failure, or what begins a turn. */
function isRead(entry: Json): boolean {
	const message = isRecord(entry.message) ? entry.message : undefined;
	return hasWords(entry) || message?.role === "user" || message?.errorMessage !== undefined;
}

function resultsOf(calls: readonly string[] | undefined, results: ReadonlyMap<string, Json>): Json[] {
	return (calls ?? []).flatMap(call => {
		const result = results.get(call);
		return result === undefined ? [] : [result];
	});
}

/** Collects a page from its newest entry back. */
class Page {
	readonly #size: PageSize;
	/** The client opens a stretch with another question; to an older one it is a line, whose steps it cannot open. */
	readonly #tallies: boolean;
	readonly #entries: Json[] = [];
	/** How many messages it went back. */
	#walked = 0;
	/** The newest entries, which come whole. */
	#whole = 0;
	#messages = 0;
	#words = 0;
	#chars = 0;
	#answers: readonly Json[] = [];

	constructor(size: PageSize, tallies: boolean) {
		this.#size = size;
		this.#tallies = tallies;
	}

	/** Adds a message and the results of its calls; true once the page is full. */
	add(message: Json, results: readonly Json[]): boolean {
		const { messages, words, chars, steps, whole, farthest } = this.#size;
		const isWhole = this.#walked < whole;
		const isCounted = isWhole || isRead(message);
		for (const entry of [...results.toReversed(), message]) {
			const shown = this.#walked < steps ? entry : withStepLines(entry);
			this.#entries.push(shown);
			if (isCounted) this.#chars += JSON.stringify(shown).length;
		}
		if (isWhole) this.#whole = this.#entries.length;
		if (isCounted) this.#messages++;
		if (hasWords(message)) this.#words++;
		this.#walked++;
		return (this.#messages >= messages && this.#words >= words) || this.#chars >= chars || this.#walked === farthest;
	}

	/** The results that follow what the client has already. */
	end(answers: readonly Json[]): void {
		this.#answers = answers;
	}

	entries(): Json[] {
		const entries = this.#entries.toReversed();
		const far = entries.slice(0, entries.length - this.#whole);
		// From the last one, so that the places of those before stay as they are.
		for (const { first, count, entry, line } of stepStretches(JSON.stringify(far)).toReversed()) {
			const { id, timestamp } = far[first]!;
			const note = {
				type: "custom_message",
				customType: "steps",
				id,
				timestamp,
				content: [{ type: "text", text: line }],
			};
			entries.splice(first, count, this.#tallies ? JSON.parse(entry) : note);
		}
		return [...this.#answers, ...entries];
	}
}

/** `entry#3` is what comes before the fourth part of a long message. */
function partOf(id: string): [id: string, part: number | undefined] {
	const at = id.lastIndexOf("#");
	return at === -1 ? [id, undefined] : [id.slice(0, at), Number(id.slice(at + 1))];
}

/** What a reader sees of an entry: nothing of the session's own bookkeeping, and a long message in parts. */
function view(entry: SessionEntry): View {
	if (!isHistoryEntry(entry)) return { isHistory: false, shown: [] };
	const compact = compactEntry(entry);
	if (entry.type !== "message") return { isHistory: true, shown: [compact] };
	if (entry.message.role === "toolResult")
		return { isHistory: true, shown: [compact], resultOf: entry.message.toolCallId };
	if (entry.message.role !== "assistant") return { isHistory: true, shown: [compact] };
	const message = compact.message as Json & { content: Json[] };
	// Some models answer a notice with nothing.
	if (message.content.length === 0 && !message.errorMessage && message.stopReason !== "aborted")
		return { isHistory: true, shown: [] };
	const parts: Json[][] = [];
	let chars = 0;
	for (const block of message.content) {
		const last = parts.at(-1);
		const size = JSON.stringify(block).length;
		if (last && last.length < PART_BLOCKS && chars + size <= PART_CHARS) last.push(block);
		else [chars] = [0, parts.push([block])];
		chars += size;
	}
	const calls = (blocks: Json[]) => blocks.flatMap(block => (block.type === "toolCall" ? [String(block.id)] : []));
	if (parts.length < 2) return { isHistory: true, shown: [compact], calls: [calls(message.content)] };
	// How it ended and what it cost belongs to the last part.
	const { stopReason, errorMessage, cost, tokens, ...rest } = message;
	return {
		isHistory: true,
		shown: parts.map((content, part) => ({
			...compact,
			id: `${entry.id}#${part}`,
			message: {
				...rest,
				...(part === parts.length - 1 ? { stopReason, errorMessage, cost, tokens } : {}),
				content,
			},
		})),
		calls: parts.map(calls),
	};
}

/** An entry of the conversation tree; the title and the header of a file are none. */
function isEntry(line: unknown): line is SessionEntry {
	return isRecord(line) && typeof line.id === "string" && "parentId" in line;
}

/** The JSON of a line; none for one that does not parse, as a line torn by a crash, which the session skips too. */
function parsed(line: string): unknown {
	if (line === "") return undefined;
	try {
		return JSON.parse(line);
	} catch (error) {
		if (error instanceof SyntaxError) return undefined;
		throw error;
	}
}

/** The file to read; none while there is none. */
async function openFile(file: string): Promise<fs.FileHandle | undefined> {
	try {
		return await fs.open(file, "r");
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}
