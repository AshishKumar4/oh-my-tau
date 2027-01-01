/**
 * The pins of a session: one file beside its transcript, which its main agent and every agent working for it read, a
 * subagent on another thread or revived by a later process alike.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { logger, withFileLockSync } from "@oh-my-pi/pi-utils";
import { PINS_FILE } from "./artifacts-dir-entries";

const pinSchema = type({ text: "string", at: "number" });
/** One pinned text and when the user pinned it (Unix milliseconds). */
export type Pin = typeof pinSchema.infer;
const pinsSchema = pinSchema.array();

/** A session without pins: always the same array, as {@link PinBoard.pins} is while nothing changed. */
export const NO_PINS: readonly Pin[] = [];

/** The pins of a session, in the order they were pinned. */
export class PinBoard {
	readonly #file: string;
	#read: { mtimeMs: number; size: number; pins: readonly Pin[] } | undefined;
	#failed = false;

	/** The board of the session `sessionFile` belongs to: its own, or for a subagent's transcript, the main session's. */
	constructor(sessionFile: string) {
		let root = path.resolve(sessionFile);
		// A subagent's transcript lies in the folder named after the transcript of the session that spawned it.
		for (;;) {
			const parent = `${path.dirname(root)}.jsonl`;
			if (!fs.existsSync(parent)) break;
			root = parent;
		}
		this.#file = path.join(root.slice(0, -".jsonl".length), PINS_FILE);
	}

	/** What is pinned now: one stat, and the same array, while nothing changed. */
	get pins(): readonly Pin[] {
		try {
			const stat = fs.statSync(this.#file, { throwIfNoEntry: false });
			if (!stat) return NO_PINS;
			const { mtimeMs, size } = stat;
			if (this.#read?.mtimeMs !== mtimeMs || this.#read.size !== size) {
				this.#read = { mtimeMs, size, pins: pinsSchema.assert(JSON.parse(fs.readFileSync(this.#file, "utf8"))) };
			}
			this.#failed = false;
			return this.#read.pins;
		} catch (error) {
			// What cannot be read is not unpinned: the pins read last stand, and the next look tries again.
			if (!this.#failed)
				logger.warn("Could not read the session's pins", { file: this.#file, error: String(error) });
			this.#failed = true;
			return this.#read?.pins ?? NO_PINS;
		}
	}

	/**
	 * Pins what `next` makes of what is pinned, one change at a time: the session, and each app's service, are processes.
	 * Throws when what is pinned cannot be read: nothing is written over it.
	 */
	change(next: (pins: readonly Pin[]) => readonly Pin[]): void {
		fs.mkdirSync(path.dirname(this.#file), { recursive: true });
		const write = () => {
			const isThere = fs.existsSync(this.#file);
			const before = isThere ? pinsSchema.assert(JSON.parse(fs.readFileSync(this.#file, "utf8"))) : NO_PINS;
			const after = next(before);
			if (after === before) return;
			const written = `${this.#file}.next`;
			fs.writeFileSync(written, JSON.stringify(after));
			fs.renameSync(written, this.#file);
		};
		// A change takes a moment: who waits for one looks again soon.
		withFileLockSync(this.#file, write, { retries: 400, retryDelayMs: 5 });
	}
}
