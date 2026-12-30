/**
 * What a supervisor sees of one owned session (SUPERVISOR-BUILD.md 2): its conversation layer only, the owner's words
 * and the session's main answers, read from its file as it grows. No tool calls, no interim text. Read from the file,
 * so a session of an older omp is seen too.
 *
 * Reading goes on from an entry, not from a place in the file: a file written anew keeps its entries, a moved session
 * is read on from where its old file was left, and a session that went on from another entry is read on from the
 * time of the last record read.
 */
import * as fs from "node:fs/promises";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { branchLines } from "../session/branch-file";
import {
	type ConversationKind,
	type ConversationRead,
	type ConversationRecord,
	findConversation,
	readConversation,
} from "../session/conversation";
import { ToolError } from "../tools/tool-errors";

/** What a look at an owned session found since the one before. */
export interface Seen {
	/** New records of the conversation layer, oldest first. */
	records: ConversationRecord[];
	/** The session compacted meanwhile. */
	compacted: boolean;
}

/** Where reading of an owned session stands: the newest record read, and when it was said. */
export interface Progress {
	after: string;
	at: number;
}

/** Where a supervisor reads an owned session: its file as it grows, or (to replay) its records as time passes. */
export interface OwnedSource {
	/** What came since the last look; nothing when nothing did. */
	look(): Promise<Seen | undefined>;
	/** Its conversation as `read` selects it, oldest first. */
	read(read: ConversationRead): Promise<ConversationRecord[]>;
	/** The newest record of `kind` that `matches`. */
	find(
		kind: ConversationKind,
		matches: (record: ConversationRecord) => boolean,
	): Promise<ConversationRecord | undefined>;
}

export class OwnedWatch implements OwnedSource {
	readonly file: string;
	/** The newest record read: a record is final once made, and what may still become one comes after it. */
	#progress: Progress | undefined;
	/** The newest line of the branch looked at, for a compaction after it. */
	#leaf: string | undefined;
	#size = -1;

	/**
	 * A watch of `file`, reading on after `progress`; without it, what the file holds already counts as seen, and the
	 * first look only marks where reading starts.
	 */
	static async from(file: string, progress?: Progress): Promise<OwnedWatch> {
		const watch = new OwnedWatch(file, progress);
		if (!progress) await watch.look();
		return watch;
	}

	private constructor(file: string, progress: Progress | undefined) {
		this.file = file;
		this.#progress = progress;
	}

	read(read: ConversationRead): Promise<ConversationRecord[]> {
		return readConversation(this.file, read);
	}

	find(
		kind: ConversationKind,
		matches: (record: ConversationRecord) => boolean,
	): Promise<ConversationRecord | undefined> {
		return findConversation(this.file, kind, matches);
	}

	async look(): Promise<Seen | undefined> {
		const size = await sizeOf(this.file);
		if (size === this.#size) return undefined;
		const isMark = this.#size < 0 && this.#progress === undefined;
		this.#size = size;
		const before = this.#progress;
		const records = isMark ? await readConversation(this.file, { limit: 1 }) : await this.#since(before);
		const newest = records.at(-1);
		if (newest) this.#progress = { after: newest.entry, at: newest.at };
		const compacted = await this.#compacted(before);
		if (isMark) return undefined;
		return { records, compacted };
	}

	/** The records after `progress`: after its entry, or, on a branch without it, said after it. */
	async #since(progress: Progress | undefined): Promise<ConversationRecord[]> {
		// A file that had no record yet is read whole once it has.
		if (!progress) return readConversation(this.file);
		try {
			return await readConversation(this.file, { after: progress.after });
		} catch (error) {
			if (!(error instanceof ToolError)) throw error;
			return readConversation(this.file, { since: progress.at + 1 });
		}
	}

	/**
	 * Whether a compaction came after the newest line looked at before, or, where that line is not on the branch, after
	 * the newest record read before; its newest line is the one looked at from now on.
	 */
	async #compacted(before: Progress | undefined): Promise<boolean> {
		let afterLeaf = false;
		let afterRecord = false;
		let isLeafFound = false;
		let newest: string | undefined;
		for await (const line of branchLines(this.file)) {
			newest ??= line.id;
			if (this.#leaf === undefined && before === undefined) break;
			if (line.id === this.#leaf) {
				isLeafFound = true;
				break;
			}
			if (line.type !== "compaction") continue;
			afterLeaf = true;
			const entry = line.entry();
			if (before && entry && Date.parse(entry.timestamp) > before.at) afterRecord = true;
		}
		const known = this.#leaf !== undefined;
		this.#leaf = newest ?? this.#leaf;
		return known && isLeafFound ? afterLeaf : afterRecord;
	}
}

async function sizeOf(file: string): Promise<number> {
	try {
		return (await fs.stat(file)).size;
	} catch (error) {
		if (isEnoent(error)) return 0;
		throw error;
	}
}
