/**
 * The conversation of a session as a phone gets it, read from the end of its file.
 *
 * The session itself takes no part: how a conversation looks on the phone does not depend on the build its session
 * was started with, and a session that serves no socket can be read all the same. Files reach over a gigabyte, so
 * only as much is read as a page needs.
 */
import { unwatchFile, watchFile } from "node:fs";
import * as fs from "node:fs/promises";
import { isEnoent, isRecord } from "@oh-my-pi/pi-utils";
import { isHistoryEntry } from "../modes/rpc/rpc-messages";
import type { SessionEntry } from "../session/session-entries";
import { compactEntry } from "./compact";

const CHUNK_BYTES = 1 << 20;
/** A page holds this many messages, or parts of long ones; the results of their tool calls come with them. */
const PAGE_MESSAGES = 16;
/** And no more than about this much JSON, a fifth of it on the wire. */
const PAGE_CHARS = 48_000;
/** Some providers write hundreds of thoughts, words and calls as one message: it is shown in parts of this size. */
const PART_BLOCKS = 8;
const PART_CHARS = 6_000;
const WATCH_MS = 250;
/**
 * How far before what it read the reader looks for an entry it never met, as one a client kept from before the
 * service started again: a fraction of a second. One that is not there costs no more than that, and what was read
 * for it is forgotten.
 */
const SEARCH_BYTES = 64 << 20;

type Json = Record<string, unknown>;

/** A line of the file: where it is, what it follows, and what a reader sees of it. */
interface Line {
	parentId: string | null;
	at: number;
	bytes: number;
	/** JSON of the compact entry; of each part of a long message. */
	shown: string[];
	/** The call this is the result of. */
	resultOf?: string;
	/** The calls of each part, and where their results are. */
	calls?: string[][];
	results?: Map<string, string>;
}

export interface TranscriptPage {
	/** Oldest first, each result right after the message that called for it. */
	entries: Json[];
	/** Older entries precede the first one. */
	hasMore: boolean;
	/** Everything newer than `after` is here. */
	metAfter: boolean;
	/** The last line of the file: what a client names as `after` when it comes back. */
	leaf: string | null;
}

export class Transcript {
	readonly file: string;
	readonly #lines = new Map<string, Line>();
	/** The part of the file that was read. */
	#start = 0;
	#end = 0;
	#leaf: string | null = null;
	#isOpen = false;
	#listener: (() => void) | undefined;
	/** One reader at a time. */
	#turn: Promise<unknown> = Promise.resolve();

	constructor(file: string) {
		this.file = file;
	}

	get leaf(): string | null {
		return this.#leaf;
	}

	/** Bytes of the file that were read, counted from its start. */
	get end(): number {
		return this.#end;
	}

	close(): void {
		if (this.#listener) unwatchFile(this.file, this.#listener);
	}

	/**
	 * Calls `changed` when the file grew, or appeared. It looks at the file in short turns: a system has few watchers
	 * for each user, and agy alone holds dozens.
	 */
	watch(changed: () => void): void {
		if (this.#listener) return;
		this.#listener = changed;
		watchFile(this.file, { persistent: false, interval: WATCH_MS }, changed);
	}

	/** The newest page, down to line `after`. */
	page(options: { after?: string } = {}): Promise<TranscriptPage> {
		return this.#exclusive(async () => {
			await this.#update();
			return this.#pageFrom(this.#leaf, undefined, options.after);
		});
	}

	/**
	 * The page that ends just before entry `before`; none when the reader never met it, nor finds it in
	 * {@link SEARCH_BYTES} before what it read.
	 */
	older(before: string): Promise<TranscriptPage | undefined> {
		return this.#exclusive(async () => {
			await this.#update();
			const [id, parts] = partOf(before);
			const line = await this.#search(id);
			if (!line) return undefined;
			return parts === undefined
				? this.#pageFrom(line.parentId, undefined, undefined)
				: this.#pageFrom(id, parts, undefined);
		});
	}

	/** A page from line `id`, of its first `parts` parts when given, back to line `after` or until it is full. */
	async #pageFrom(
		from: string | null,
		fromParts: number | undefined,
		after: string | undefined,
	): Promise<TranscriptPage> {
		const leaf = this.#leaf;
		const page = new Page();
		/** Results met on the way back, until the message that called for them. */
		let results = new Map<string, string>();
		let [id, parts] = [from, fromParts];
		while (id !== null) {
			if (id === after) {
				// The messages that called for these are on the phone already.
				for (const result of results.values()) page.add(this.#lines.get(result)!.shown[0]!, []);
				return { entries: page.entries(), hasMore: false, metAfter: true, leaf };
			}
			const line = await this.#find(id);
			if (!line) break;
			if (line.resultOf !== undefined) {
				results.set(line.resultOf, id);
			} else if (line.shown.length > 0) {
				if (line.calls && !line.results) line.results = results;
				results = new Map();
				for (let part = (parts ?? line.shown.length) - 1; part >= 0; part--) {
					const isFull = page.add(line.shown[part]!, this.#resultsOf(line, part));
					if (isFull && (part > 0 || line.parentId !== null))
						return { entries: page.entries(), hasMore: true, metAfter: false, leaf };
				}
			}
			parts = undefined;
			id = line.parentId;
		}
		return { entries: page.entries(), hasMore: false, metAfter: false, leaf };
	}

	#resultsOf(line: Line, part: number): string[] {
		return (line.calls?.[part] ?? []).flatMap(call => {
			const result = line.results?.get(call);
			return result === undefined ? [] : [this.#lines.get(result)!.shown[0]!];
		});
	}

	/**
	 * What was added after line `after`, up to line `until` or the last one, in order. Undefined when the conversation
	 * went on from another line, or `until` is not in the file.
	 */
	since(after: string | null, until?: string): Promise<Json[] | undefined> {
		return this.#exclusive(async () => {
			await this.#update();
			const added: string[] = [];
			for (let id: string | null = until ?? this.#leaf; id !== after;) {
				const line: Line | undefined = id === null ? undefined : this.#lines.get(id);
				if (!line) return undefined;
				added.push(...line.shown.toReversed());
				id = line.parentId;
			}
			return added.toReversed().map(json => JSON.parse(json));
		});
	}

	/** What a reader sees of one entry; undefined when it is not in the file. */
	entry(id: string): Promise<Json[] | undefined> {
		return this.#exclusive(async () => {
			await this.#update();
			return this.#lines.get(id)?.shown.map(json => JSON.parse(json));
		});
	}

	/**
	 * The conversation goes on from another entry than the last one written; false when the reader has not met that
	 * one: a client only names an entry it was sent, which was read for it.
	 */
	goTo(leaf: string): Promise<boolean> {
		return this.#exclusive(async () => {
			await this.#update();
			const isKnown = this.#lines.has(leaf);
			if (isKnown) this.#leaf = leaf;
			return isKnown;
		});
	}

	/** One entry with everything the compact form leaves out; none when the reader has not met it. */
	whole(id: string): Promise<Json | undefined> {
		return this.#exclusive(async () => {
			await this.#update();
			const line = this.#lines.get(partOf(id)[0]);
			if (!line) return undefined;
			const text = await this.#read(line.at, line.bytes);
			return compactEntry(JSON.parse(text.toString()), { isWhole: true });
		});
	}

	#exclusive<T>(work: () => Promise<T>): Promise<T> {
		const result = this.#turn.then(work);
		this.#turn = result.catch(() => {});
		return result;
	}

	async #read(at: number, bytes: number): Promise<Buffer> {
		const handle = await fs.open(this.file, "r");
		try {
			const buffer = Buffer.allocUnsafe(bytes);
			const { bytesRead } = await handle.read(buffer, 0, bytes, at);
			return buffer.subarray(0, bytesRead);
		} finally {
			await handle.close();
		}
	}

	/** False until the first reply: a session writes nothing before that. */
	async isWritten(): Promise<boolean> {
		return (await this.#size()) > 0;
	}

	async #size(): Promise<number> {
		try {
			return (await fs.stat(this.file)).size;
		} catch (error) {
			if (isEnoent(error)) return 0;
			throw error;
		}
	}

	/** Reads what was added since the last time. A file that shrank was written anew: start over. */
	async #update(): Promise<void> {
		const size = await this.#size();
		if (size < this.#end) {
			this.#lines.clear();
			this.#isOpen = false;
			this.#leaf = null;
			this.#start = this.#end = 0;
		}
		if (size === 0) return;
		if (!this.#isOpen) {
			this.#isOpen = true;
			this.#start = this.#end = size;
			// The last line can still be on its way: what is after the last line break is read again later.
			const tail = await this.#read(Math.max(0, size - CHUNK_BYTES), Math.min(size, CHUNK_BYTES));
			const last = tail.lastIndexOf(10);
			if (last !== -1) this.#start = this.#end = size - tail.length + last + 1;
			while (this.#leaf === null && (await this.#older())) {}
			return;
		}
		while (this.#end < size) {
			const added = await this.#read(this.#end, size - this.#end);
			const last = added.lastIndexOf(10);
			if (last === -1) return;
			const newest = this.#take(added.subarray(0, last + 1), this.#end);
			this.#end += last + 1;
			if (newest !== undefined) this.#leaf = newest;
		}
	}

	/** Reads another piece before the part that is known; false at the start of the file. */
	async #older(): Promise<boolean> {
		if (this.#start === 0) return false;
		for (let bytes = CHUNK_BYTES; ; bytes *= 4) {
			const at = Math.max(0, this.#start - bytes);
			const piece = await this.#read(at, this.#start - at);
			// The first line is cut unless the file starts here; one longer than the piece needs a larger piece.
			const first = at === 0 ? 0 : piece.indexOf(10) + 1;
			if (first >= piece.length || (at > 0 && first === 0)) {
				if (at === 0) return false;
				continue;
			}
			const newest = this.#take(piece.subarray(first), at + first);
			this.#start = at + first;
			this.#leaf ??= newest ?? null;
			return true;
		}
	}

	/** The line `id`, reading back as far as it takes: a parent of a line read, which the file has before it. */
	async #find(id: string): Promise<Line | undefined> {
		for (;;) {
			const line = this.#lines.get(id);
			if (line || !(await this.#older())) return line;
		}
	}

	/**
	 * The line `id` among those read, or in at most {@link SEARCH_BYTES} before them. A search that finds nothing
	 * forgets what it read, so that an entry nobody has costs neither the whole file nor memory after.
	 */
	async #search(id: string): Promise<Line | undefined> {
		const known = this.#lines.get(id);
		if (known) return known;
		const start = this.#start;
		while (start - this.#start < SEARCH_BYTES && (await this.#older())) {
			const line = this.#lines.get(id);
			if (line) return line;
		}
		for (const [key, line] of this.#lines) if (line.at < start) this.#lines.delete(key);
		this.#start = start;
		return undefined;
	}

	/** Keeps the whole lines in `piece`, which starts at byte `at`; returns the id of the last one. */
	#take(piece: Buffer, at: number): string | undefined {
		let newest: string | undefined;
		for (let start = 0; start < piece.length;) {
			const found = piece.indexOf(10, start);
			const end = found === -1 ? piece.length : found;
			const entry = parse(piece.toString("utf8", start, end));
			if (entry) {
				this.#lines.set(entry.id, { parentId: entry.parentId, at: at + start, bytes: end - start, ...show(entry) });
				newest = entry.id;
			}
			start = end + 1;
		}
		return newest;
	}
}

/** Collects a page from its newest entry back. */
class Page {
	readonly #entries: string[] = [];
	#messages = 0;
	#chars = 0;

	/** Adds a message and the results of its calls; true once the page is full. */
	add(message: string, results: readonly string[]): boolean {
		for (const json of [...results.toReversed(), message]) {
			this.#entries.push(json);
			this.#chars += json.length;
		}
		this.#messages++;
		return this.#messages >= PAGE_MESSAGES || this.#chars >= PAGE_CHARS;
	}

	entries(): Json[] {
		return this.#entries.toReversed().map(json => JSON.parse(json));
	}
}

/** `entry#3` is what comes before the fourth part of a long message. */
function partOf(id: string): [id: string, part: number | undefined] {
	const at = id.lastIndexOf("#");
	return at === -1 ? [id, undefined] : [id.slice(0, at), Number(id.slice(at + 1))];
}

/** What a reader sees of an entry: nothing of the session's own bookkeeping, and a long message in parts. */
function show(entry: SessionEntry): Pick<Line, "shown" | "resultOf" | "calls"> {
	if (!isHistoryEntry(entry)) return { shown: [] };
	const compact = compactEntry(entry);
	if (entry.type !== "message") return { shown: [JSON.stringify(compact)] };
	if (entry.message.role === "toolResult")
		return { shown: [JSON.stringify(compact)], resultOf: entry.message.toolCallId };
	if (entry.message.role !== "assistant") return { shown: [JSON.stringify(compact)] };
	const message = compact.message as Json & { content: Json[] };
	// Some models answer a notice with nothing.
	if (message.content.length === 0 && !message.errorMessage && message.stopReason !== "aborted") return { shown: [] };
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
	if (parts.length < 2) return { shown: [JSON.stringify(compact)], calls: [calls(message.content)] };
	// How it ended and what it cost belongs to the last part.
	const { stopReason, errorMessage, cost, tokens, ...rest } = message;
	return {
		shown: parts.map((content, part) =>
			JSON.stringify({
				...compact,
				id: `${entry.id}#${part}`,
				message: {
					...rest,
					...(part === parts.length - 1 ? { stopReason, errorMessage, cost, tokens } : {}),
					content,
				},
			}),
		),
		calls: parts.map(calls),
	};
}

/** An entry of the conversation tree; the title and the header of a file are none. */
function parse(line: string): SessionEntry | undefined {
	try {
		const entry: unknown = JSON.parse(line);
		return isRecord(entry) && typeof entry.id === "string" && "parentId" in entry
			? (entry as unknown as SessionEntry)
			: undefined;
	} catch {
		return undefined;
	}
}
