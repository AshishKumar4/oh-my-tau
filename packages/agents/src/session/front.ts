/**
 * A turn the session ran itself and never saw end, a crash having cut it: what the transcript holds of it is the
 * front of what the program holds, and the rest, as the program's history tells it, is written after it.
 */
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { AgentEvent, AgentToolCall } from "../agent";

export class Front {
	/** The words the transcript holds of the turn, in order: each the program tells is found at the next place. */
	readonly #text: string;
	#textAt = 0;
	/** Calls the transcript holds the start of, by their ids. */
	readonly #calls = new Map<string, AgentToolCall>();
	/** Calls the transcript holds the end of. */
	readonly #results = new Set<string>();
	/**
	 * Thinking told since the last step the transcript holds: the transcript keeps thinking only with the step it
	 * belongs to, so it is written with that step where the step is new.
	 */
	#thinking: AgentEvent[] = [];
	#cut = false;

	/** `entries`: what the transcript holds after the turn's input, up to the next input. */
	constructor(entries: readonly SessionEntry[]) {
		let text = "";
		for (const entry of entries) {
			if (entry.type !== "message") continue;
			const { message } = entry;
			if (message.role === "toolResult") this.#results.add(message.toolCallId);
			if (message.role !== "assistant") continue;
			for (const block of message.content) {
				if (block.type === "text") text += block.text;
				else if (block.type === "toolCall") {
					this.#calls.set(block.id, { tool: block.name, args: isRecord(block.arguments) ? block.arguments : {} });
				}
			}
		}
		this.#text = text;
	}

	/**
	 * The events to write for `event`, the next of the turn: none while the transcript holds what they tell; from the
	 * first it lacks on, that one and every later one, after the thinking that came just before it.
	 */
	take(event: AgentEvent): AgentEvent[] {
		if (this.#cut) return [event];
		switch (event.type) {
			case "thinking":
				this.#thinking.push(event);
				return [];
			case "text":
				if (!this.#text.startsWith(event.delta, this.#textAt)) break;
				this.#textAt += event.delta.length;
				this.#thinking = [];
				return [];
			case "tool_start":
				if (!this.#calls.has(event.call)) break;
				this.#thinking = [];
				return [];
			case "tool_end":
				if (!this.#results.has(event.call)) break;
				return [];
			case "turn_end":
				break;
			default:
				// What the transcript keeps nothing of apart from the steps: it goes with the step it belongs to.
				return [];
		}
		this.#cut = true;
		const out = [...this.#thinking, event];
		this.#thinking = [];
		return out;
	}

	/** Calls whose start the transcript holds and whose end it lacks: their end, when it comes, is written. */
	unfinished(): [string, AgentToolCall][] {
		return [...this.#calls].filter(([call]) => !this.#results.has(call));
	}
}
