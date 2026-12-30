/**
 * What a supervisor sees of one owned session (SUPERVISOR-BUILD.md 2): its conversation layer only, the owner's words
 * and the session's main answers, read from its file as it grows. No tool calls, no interim text. Read from the file,
 * so a session of an older omp is seen too.
 */
import * as fs from "node:fs/promises";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { branchLines } from "../session/branch-file";
import { type ConversationRecord, readConversation } from "../session/conversation";
import { ToolError } from "../tools/tool-errors";

/** What a look at the file found since the one before. */
export interface Seen {
	/** New records of the conversation layer, oldest first. */
	records: ConversationRecord[];
	/** The session compacted meanwhile. */
	compacted: boolean;
}

export class OwnedWatch {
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

	/** The newest `limit` records of the conversation, oldest first: what the supervisor is shown at the start. */
	newest(limit: number): Promise<ConversationRecord[]> {
		return readConversation(this.file, { limit });
	}

	/** What the file gained since the last look; nothing when it did not grow. */
	async look(): Promise<Seen | undefined> {
		const size = await sizeOf(this.file);
		if (size === this.#size) return undefined;
		// Written anew under its name, shorter: everything is new again.
		if (size < this.#size) this.#after = this.#leaf = undefined;
		const isFirst = this.#size < 0;
		this.#size = size;
		const records = await this.#records();
		const compacted = await this.#compacted();
		if (isFirst) return undefined;
		return { records, compacted };
	}

	async #records(): Promise<ConversationRecord[]> {
		if (this.#after === undefined) {
			const records = await readConversation(this.file, { limit: 1 });
			this.#after = records.at(-1)?.entry;
			return records;
		}
		let records: ConversationRecord[];
		try {
			records = await readConversation(this.file, { after: this.#after });
		} catch (error) {
			if (!(error instanceof ToolError)) throw error;
			// The session went on from another entry: what it shows now is its newest.
			records = await readConversation(this.file, { limit: 1 });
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
