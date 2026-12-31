/**
 * Which answers the user has read. Every hub of this computer (the service of the phones, one for each desktop app, each
 * Home) keeps them in one file and reads it as the others change it, so that an answer read on the iPhone is read on
 * the Mac too.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, isRecord } from "@oh-my-pi/pi-utils";
import { remoteDir } from "./identity";

/** Conversations whose mark is kept, those read last. */
const KEPT = 400;

export class ReadMarks {
	readonly #file = path.join(remoteDir(), "read.json");
	/** Answers from before the first hub that kept marks are not news. Until the file is read, none is. */
	#from = Number.POSITIVE_INFINITY;
	/** By conversation, the time of the newest answer that was read. */
	#read = new Map<string, number>();
	#changedAt = 0;
	/** Changes run one after another. */
	#work: Promise<unknown> = Promise.resolve();

	isRead(sessionId: string, at: number): boolean {
		return at <= Math.max(this.#from, this.#read.get(sessionId) ?? 0);
	}

	/** Takes in what another hub wrote; true when that changed something here. */
	refresh(): Promise<boolean> {
		return this.#next(async () => {
			const changedAt = await this.#stamp();
			if (changedAt === undefined) {
				await this.#write(Date.now());
				return true;
			}
			if (changedAt === this.#changedAt) return false;
			const kept: unknown = JSON.parse(await fs.readFile(this.#file, "utf8"));
			if (!isRecord(kept) || typeof kept.from !== "number") throw new Error(`${this.#file} holds no marks`);
			[this.#from, this.#changedAt] = [kept.from, changedAt];
			for (const [sessionId, at] of Object.entries(isRecord(kept.read) ? kept.read : {}))
				if (typeof at === "number" && at > (this.#read.get(sessionId) ?? 0)) this.#mark(sessionId, at);
			return true;
		});
	}

	async mark(sessionId: string, at: number): Promise<void> {
		await this.refresh();
		if (this.isRead(sessionId, at)) return;
		await this.#next(() => {
			this.#mark(sessionId, at);
			return this.#write(this.#from);
		});
	}

	#mark(sessionId: string, at: number): void {
		// The newest stands last, so that the oldest go first.
		this.#read.delete(sessionId);
		this.#read.set(sessionId, at);
		for (const oldest of [...this.#read.keys()].slice(0, Math.max(0, this.#read.size - KEPT)))
			this.#read.delete(oldest);
	}

	async #write(from: number): Promise<void> {
		const fresh = `${this.#file}.${process.pid}`;
		await fs.mkdir(path.dirname(this.#file), { recursive: true, mode: 0o700 });
		await fs.writeFile(fresh, `${JSON.stringify({ from, read: Object.fromEntries(this.#read) })}\n`, { mode: 0o600 });
		await fs.rename(fresh, this.#file);
		[this.#from, this.#changedAt] = [from, (await this.#stamp()) ?? 0];
	}

	async #stamp(): Promise<number | undefined> {
		try {
			return (await fs.stat(this.#file)).mtimeMs;
		} catch (error) {
			if (isEnoent(error)) return undefined;
			throw error;
		}
	}

	#next<T>(work: () => Promise<T>): Promise<T> {
		const done = this.#work.then(work);
		this.#work = done.catch(() => {});
		return done;
	}
}
