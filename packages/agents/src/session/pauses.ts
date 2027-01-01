/** The first pause before something that failed is tried again, and the longest. */
const FIRST_MS = 1_000;
const LONGEST_MS = 5 * 60_000;

/** How long the session waits before it tries again what failed: each failure doubles it, up to five minutes. */
export class Pauses {
	#next = FIRST_MS;

	/** The pause before the next try; the one after it is longer. */
	next(): number {
		const pause = this.#next;
		this.#next = Math.min(pause * 2, LONGEST_MS);
		return pause;
	}

	/** It worked: the next failure waits the shortest pause again. */
	reset(): void {
		this.#next = FIRST_MS;
	}
}
