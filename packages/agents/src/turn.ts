/** A turn's life as an agent tells it: begun once, ended once, whatever order its program's frames come in. */
import type { AgentEvent, TurnEndReason } from "./agent";

/**
 * One turn's two outcomes, each settled once whatever order the program's answer, updates and exit come in: that
 * the program took the turn's first input (`turn_start`, then `input`), and how the turn ended (`turn_end`). A turn
 * that ends before the program took its input never began: its prompt is refused with why, and nothing is told.
 */
export class TurnLife {
	/** The turn's id; it may change until the turn begins. */
	id: string;
	readonly #input: string | undefined;
	readonly #emit: (event: AgentEvent) => void;
	readonly #taken = Promise.withResolvers<void>();
	#state: "waiting" | "running" | "over" = "waiting";

	/** `input`: the id of the message that starts it; none for a turn the program began by itself. */
	constructor(id: string, input: string | undefined, emit: (event: AgentEvent) => void) {
		this.id = id;
		this.#input = input;
		this.#emit = emit;
		// Its caller may hear of a refusal only later; the refusal is settled now.
		this.#taken.promise.catch(() => {});
	}

	/** Resolves once the program took the input; rejects with why when the turn ended before. */
	get taken(): Promise<void> {
		return this.#taken.promise;
	}

	get running(): boolean {
		return this.#state === "running";
	}

	/**
	 * The program took the input: the turn begins. True the one time it does. `position`: the input's place among the
	 * conversation's inputs as the program counts them; none for one it ran without keeping it (a command of its own).
	 */
	begin(position?: number): boolean {
		if (this.#state !== "waiting") return false;
		this.#state = "running";
		this.#emit({ type: "turn_start", turn: this.id });
		if (this.#input !== undefined) {
			this.#emit({ type: "input", id: this.#input, ...(position !== undefined && { position }) });
		}
		this.#taken.resolve();
		return true;
	}

	/**
	 * The turn ends: told when it began, its prompt refused when it did not. True the one time it does. `cursor`: where
	 * the program's saved conversation stands now.
	 */
	end(reason: TurnEndReason, error: string | undefined, cursor?: string): boolean {
		if (this.#state === "over") return false;
		const began = this.#state === "running";
		this.#state = "over";
		if (began) {
			this.#emit({ type: "turn_end", turn: this.id, reason, ...(error && { error }), ...(cursor && { cursor }) });
		} else this.#taken.reject(new Error(error ?? "The agent ended before it took the prompt"));
		return true;
	}
}
