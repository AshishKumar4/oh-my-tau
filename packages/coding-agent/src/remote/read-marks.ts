/**
 * Which answers the user has read. Every hub of this computer (the service of the phones, one for each desktop app, each
 * Home) adds its marks to one file and reads those of the others, so that an answer read on the iPhone is read on the
 * Mac too. The file only grows, by a line for each answer read: hubs that write at once lose nothing.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, isRecord, parseJsonlLenient } from "@oh-my-pi/pi-utils";
import { remoteDir } from "./identity";

export class ReadMarks {
	readonly #file = path.join(remoteDir(), "read.jsonl");
	/** Answers from before the first hub that kept marks are not news. */
	#from = 0;
	/** By conversation, the time of the newest answer that was read. */
	readonly #read = new Map<string, number>();
	/** Bytes of the file that were read. */
	#end = 0;
	/** Reads run one after another. */
	#work: Promise<unknown> = Promise.resolve();

	/** Answers of the conversation up to this time are no news: read, or from before it began, as a fork's are. */
	async readUpTo(sessionId: string): Promise<number> {
		if (this.#end === 0) await this.refresh();
		return this.#upTo(sessionId);
	}

	isRead(sessionId: string, at: number): boolean {
		return at <= this.#upTo(sessionId);
	}

	#upTo(sessionId: string): number {
		return Math.max(this.#from, this.#read.get(sessionId) ?? 0, beganAt(sessionId));
	}

	/** Takes in what the hubs wrote since; true when there was something. */
	refresh(): Promise<boolean> {
		const done = this.#work.then(() => this.#readNew());
		this.#work = done.catch(() => {});
		return done;
	}

	async mark(sessionId: string, at: number): Promise<void> {
		await this.refresh();
		if (this.isRead(sessionId, at)) return;
		await fs.appendFile(this.#file, `${JSON.stringify({ sessionId, at })}\n`);
		await this.refresh();
	}

	async #readNew(): Promise<boolean> {
		const handle = await this.#open();
		try {
			const { size } = await handle.stat();
			if (size <= this.#end) return false;
			const { buffer, bytesRead } = await handle.read(
				Buffer.alloc(size - this.#end),
				0,
				size - this.#end,
				this.#end,
			);
			// A line another hub is writing is read once it is whole.
			const whole = buffer.subarray(0, buffer.subarray(0, bytesRead).lastIndexOf("\n") + 1);
			this.#end += whole.length;
			for (const mark of parseJsonlLenient<unknown>(whole.toString("utf8"))) {
				if (!isRecord(mark)) continue;
				if (typeof mark.from === "number") this.#from = mark.from;
				if (typeof mark.sessionId === "string" && typeof mark.at === "number")
					this.#read.set(mark.sessionId, Math.max(mark.at, this.#read.get(mark.sessionId) ?? 0));
			}
			return whole.length > 0;
		} finally {
			await handle.close();
		}
	}

	async #open(): Promise<fs.FileHandle> {
		try {
			return await fs.open(this.#file, "r");
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
		await fs.mkdir(path.dirname(this.#file), { recursive: true, mode: 0o700 });
		// Whole or not at all, and only once: the first hub's line stands.
		const first = `${this.#file}.${process.pid}`;
		await fs.writeFile(first, `${JSON.stringify({ from: Date.now() })}\n`, { mode: 0o600 });
		await fs.link(first, this.#file).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "EEXIST") throw error;
		});
		await fs.unlink(first);
		return fs.open(this.#file, "r");
	}
}

/** When a conversation began: its id is a UUID of version 7, which starts with the time. */
function beganAt(sessionId: string): number {
	return /^[0-9a-f]{8}-[0-9a-f]{4}-7/.test(sessionId)
		? Number.parseInt(sessionId.slice(0, 8) + sessionId.slice(9, 13), 16)
		: 0;
}
