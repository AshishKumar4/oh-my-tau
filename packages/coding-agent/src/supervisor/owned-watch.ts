/**
 * What a supervisor sees of one owned session (SUPERVISOR-BUILD.md 2): its conversation layer only, the owner's words
 * and the session's main answers, read from its file as it grows. No tool calls, no interim text. Read from the file,
 * so a session of an older omp is seen too.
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

/** Where a supervisor reads an owned session: its file as it grows, or (to replay) its records as time passes. */
export interface OwnedSource {
	/** What came since the last look; nothing when nothing did. The first look only marks where reading starts. */
	look(): Promise<Seen | undefined>;
	/** Its conversation as `read` selects it, oldest first. */
	read(read: ConversationRead): Promise<ConversationRecord[]>;
	/** The newest record of `kind` whose text `matches`. */
	find(kind: ConversationKind, matches: (text: string) => boolean): Promise<ConversationRecord | undefined>;
}

export class OwnedWatch implements OwnedSource {
	readonly file: string;
	/** The newest record read: a record is final once made, and what may still become one comes after it. */
	#after: string | undefined;
	/** The newest line of the branch looked at, for what came after it. */
	#leaf: string | undefined;
	#size = -1;

	/** A watch of `file` from now on: what it holds already counts as seen. */
	static async from(file: string): Promise<OwnedWatch> {
		const watch = new OwnedWatch(file);
		await watch.look();
		return watch;
	}

	private constructor(file: string) {
		this.file = file;
	}

	read(read: ConversationRead): Promise<ConversationRecord[]> {
		return readConversation(this.file, read);
	}

	find(kind: ConversationKind, matches: (text: string) => boolean): Promise<ConversationRecord | undefined> {
		return findConversation(this.file, kind, matches);
	}

	async look(): Promise<Seen | undefined> {
		const size = await sizeOf(this.file);
		if (size === this.#size) return undefined;
		// Written anew under its name, shorter: everything is new again.
		if (size < this.#size) this.#after = this.#leaf = undefined;
		const isFirst = this.#size < 0;
		this.#size = size;
		const records = await this.#records(isFirst);
		const compacted = await this.#compacted();
		if (isFirst) return undefined;
		return { records, compacted };
	}

	async #records(isFirst: boolean): Promise<ConversationRecord[]> {
		let records: ConversationRecord[];
		if (this.#after === undefined) {
			// The first look marks the newest record; a file that had none yet is read whole once it has.
			records = await readConversation(this.file, isFirst ? { limit: 1 } : {});
		} else {
			try {
				records = await readConversation(this.file, { after: this.#after });
			} catch (error) {
				if (!(error instanceof ToolError)) throw error;
				// The session went on from another entry: what it shows now is its newest.
				records = await readConversation(this.file, { limit: 1 });
			}
		}
		this.#after = records.at(-1)?.entry ?? this.#after;
		return records;
	}

	/** Whether a compaction came after the newest line looked at before; it is the newest from now on. */
	async #compacted(): Promise<boolean> {
		let compacted = false;
		let newest: string | undefined;
		for await (const line of branchLines(this.file)) {
			newest ??= line.id;
			if (line.id === this.#leaf || this.#leaf === undefined) break;
			if (line.type === "compaction") compacted = true;
		}
		this.#leaf = newest ?? this.#leaf;
		return compacted;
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
