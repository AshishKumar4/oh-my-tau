/**
 * The one way a transcript takes in what a program's conversation holds and the transcript lacks: as a session opens
 * it, before a turn after the session sat idle, as a conversation begun outside is first made a session, and as a
 * copy of one is made. It compares the two (see `settle`), writes what the transcript lacks, each step at the time
 * it happened, with each input's record, and notes how far it read: nothing else notes that of what happened outside.
 */
import type { UserMessage } from "@oh-my-pi/pi-ai";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { AgentConversation, AgentEvent } from "../agent";
import type { TimedEvent } from "../history";
import { Front } from "./front";
import {
	type Agreed,
	agreed,
	Comparison,
	CutTurns,
	freshInputs,
	LINE_ENTRY,
	type LineRecord,
	lineData,
	type ReadInput,
	since,
	type Words,
} from "./line";
import type { Steps } from "./steps";

/**
 * The program's conversation read back (see `SavedSource.history`): after what the transcript last read of it, or
 * `all` of it, where it went back before that or the transcript never read it.
 */
export interface Reading {
	readonly events: readonly TimedEvent[];
	readonly all: boolean;
}

/** The transcript a reading writes into. */
export interface ReadInto {
	readonly manager: SessionManager;
	/** A writer of the steps read back, each at the time `now` tells: it only appends. */
	writer(now: () => number): Steps;
	/** A user entry was written. */
	written?(): void;
}

/** A message that was on its way to the program: its words, and its entry where it arrived. */
export interface OnWay {
	readonly words: Words;
	readonly message: UserMessage;
}

/** What became of what was on its way, by its id. */
export interface ReadOut {
	/** Written: the conversation holds it. */
	readonly arrived: readonly string[];
	/** The conversation is told to lack it. */
	readonly lacking: readonly string[];
	/** Nothing tells. */
	readonly unknown: readonly string[];
}

/**
 * Brings the transcript up to the conversation `opened` by the one comparison of the two: `read`, the conversation
 * as the program's history tells it; where the program keeps none that is read, the inputs it opened with tell what
 * it holds. See {@link ReadIn}.
 */
export function readIn(
	into: ReadInto,
	opened: Pick<AgentConversation, "id" | "inputs" | "inputsFrom">,
	read: Reading | undefined,
	onWay: readonly OnWay[],
): ReadOut {
	if (read) {
		const reader = new ReadIn(into, opened, read.all, onWay);
		let turn: TimedEvent[] = [];
		for (const told of read.events) {
			turn.push(told);
			if (told.event.type !== "turn_end") continue;
			reader.turn(turn, true);
			turn = [];
		}
		if (turn.length > 0) reader.turn(turn, false);
		return reader.finish();
	}
	const held = freshInputs(opened, agreed(into.manager.getBranch()));
	// Nothing places what the program holds: what was on its way is for the user to tell.
	if (!held) return { arrived: [], lacking: [], unknown: onWay.map(item => item.words.id) };
	const reader = new ReadIn(into, opened, undefined, onWay);
	reader.turn(heldEvents(held), true);
	return reader.finish();
}

/**
 * The one comparison, a turn after another as a reading tells them (see `Comparison`). Each whole turn the
 * transcript lacks comes in whole: one typed in the program's own window, and the answer to a message that was on its
 * way; of the session's own turn that a crash cut, what follows what the transcript holds. A turn still running
 * there comes with a later reading. Steps come with the time they happened in their messages; their entries carry
 * this one's (the first making of a transcript stamps them anew). The transcript is read once, as the reading
 * begins; each turn costs what it holds.
 */
export class ReadIn {
	readonly #into: ReadInto;
	readonly #conversation: string;
	readonly #record: Agreed;
	readonly #comparison: Comparison;
	readonly #cut: CutTurns;
	readonly #onWay: Map<string, OnWay>;
	readonly #writer: Steps;
	#time = Date.now();
	/** What follows an input: written whole, not at all, or what the transcript lacks after the front it holds. */
	#writing: boolean | Front = false;
	/** Where the last whole turn leaves the program's conversation. */
	#through: string | undefined;
	readonly #arrived: string[] = [];

	/** `all`: the reading tells all of the conversation; undefined where it tells the inputs it opened with. */
	constructor(
		into: ReadInto,
		opened: Pick<AgentConversation, "id" | "inputs">,
		all: boolean | undefined,
		onWay: readonly OnWay[],
	) {
		this.#into = into;
		this.#conversation = opened.id;
		const branch = into.manager.getBranch();
		this.#record = agreed(branch);
		this.#comparison = new Comparison(
			this.#record,
			onWay.map(item => item.words),
			{
				keepsNumbers: (opened.inputs ?? []).some(input => input.id !== undefined),
				ours: all === undefined ? [] : since(branch, opened.id, this.#record, all),
			},
		);
		this.#cut = new CutTurns(branch, opened.id);
		this.#onWay = new Map(onWay.map(item => [item.words.id, item]));
		this.#writer = into.writer(() => this.#time);
	}

	#note(record: LineRecord): void {
		this.#into.manager.appendCustomEntry(LINE_ENTRY, lineData(record));
	}

	/** The next turn the reading tells; `whole`: it ended, else it still runs there. */
	turn(events: readonly Pick<TimedEvent, "at" | "event" | "cursor">[], whole: boolean): void {
		const record = this.#record;
		for (const { at, event, cursor } of events) {
			if (event.type !== "user_message") {
				if (whole && event.type === "turn_end" && cursor !== undefined) this.#through = cursor;
				this.#write(at, event);
				continue;
			}
			const { entry, origin } = event;
			const input = this.#comparison.next(
				{
					...(event.id !== undefined && { id: event.id }),
					...(entry !== undefined && { entry }),
					...(origin !== undefined && { origin }),
					text: event.text,
					...(event.images?.length && { images: event.images.length }),
				},
				event.position,
			);
			this.#writing = whole && !("known" in input);
			const place = {
				...(input.position !== undefined && { position: input.position }),
				...(entry !== undefined && { entry }),
			};
			if ("known" in input) {
				const id =
					input.id ??
					(event.id !== undefined && record.ids.has(event.id) ? event.id : undefined) ??
					(entry === undefined ? undefined : record.byEntry.get(entry)) ??
					(origin === undefined ? undefined : record.byEntry.get(origin));
				// Its record in the program's conversation is noted where the transcript lacked it; in a copy, as the
				// copy of the record it knew, so a copy of this copy is known too.
				if (entry !== undefined && !record.entries.has(entry)) {
					if (origin !== undefined && record.entries.has(origin))
						this.#note({ op: "took", ...(id !== undefined && { id }), entry, origin });
					else if (id !== undefined) this.#note({ op: "took", id, entry });
				}
				// A turn of its own the session never saw end is completed from what the program holds of it.
				const cut = whole && id !== undefined ? this.#cut.of(id) : undefined;
				if (cut) this.#writing = new Front(cut);
				continue;
			}
			this.#time = at;
			if ("arrived" in input) {
				const sent = this.#onWay.get(input.arrived);
				if (!sent) continue;
				this.#writer.user(sent.message);
				this.#into.written?.();
				// What followed it comes where its turn is whole; else with the next reading.
				this.#note(
					whole
						? { op: "took", id: input.arrived, ...place }
						: { op: "arrived", ...sent.words, ...(entry !== undefined && { entry }) },
				);
				this.#arrived.push(input.arrived);
			} else if (!whole) {
				continue;
			} else if ("placed" in input) {
				this.#note({ op: "took", id: input.placed, ...place });
			} else {
				// Typed in the agent's own window while the session did not hear it.
				this.#writer.write(event);
				this.#into.written?.();
				if (entry !== undefined || input.position !== undefined) this.#note({ op: "took", ...place });
			}
		}
	}

	#write(at: number, event: AgentEvent): void {
		const writing = this.#writing;
		if (!writing) return;
		const out = writing === true ? [event] : writing.take(event);
		if (out.length === 0) return;
		if (writing !== true) {
			for (const [call, tool] of writing.unfinished()) this.#writer.resume(call, tool);
			this.#writing = true;
		}
		this.#time = at;
		for (const step of out) this.#writer.write(step);
	}

	/** The reading ended: how far it read is noted, and what became of what was on its way is told. */
	finish(): ReadOut {
		if (this.#through !== undefined)
			this.#note({ op: "read", conversation: this.#conversation, cursor: this.#through });
		return { arrived: this.#arrived, ...this.#comparison.finish() };
	}
}

/** Held inputs as a reading without answers tells them, each now. */
function heldEvents(held: readonly ReadInput[] | undefined): Pick<TimedEvent, "at" | "event">[] {
	const now = Date.now();
	return (held ?? []).map(({ input, position }) => ({
		at: now,
		event: {
			type: "user_message",
			text: input.text,
			...(input.id !== undefined && { id: input.id }),
			...(input.entry !== undefined && { entry: input.entry }),
			...(position !== undefined && { position }),
		},
	}));
}
