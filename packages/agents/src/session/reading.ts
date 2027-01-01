/**
 * The one way a transcript takes in what a program's conversation holds and the transcript lacks: as a session opens
 * it, before a turn after the session sat idle, as a conversation begun outside is first made a session, and as a
 * copy of one is made. It compares the two (see `settle`), writes what the transcript lacks, each step at the time
 * it happened, with each input's record, and notes how far it read: nothing else notes that of what happened outside.
 */
import type { UserMessage } from "@oh-my-pi/pi-ai";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { AgentConversation } from "../agent";
import type { TimedEvent } from "../history";
import { Front } from "./front";
import {
	agreed,
	cutTurn,
	freshInputs,
	LINE_ENTRY,
	type LineRecord,
	lineData,
	type ReadInput,
	since,
	settle,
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
 * it holds. Each whole turn the transcript lacks comes in whole: one typed in the program's own window, and the
 * answer to a message that was on its way; of the session's own turn that a crash cut, what follows what the
 * transcript holds. A turn still running there comes with a later reading. Steps come with the time they happened
 * in their messages; their entries carry this one's (the first making of a transcript stamps them anew).
 */
export function readIn(
	into: ReadInto,
	opened: Pick<AgentConversation, "id" | "inputs" | "inputsFrom">,
	read: Reading | undefined,
	onWay: readonly OnWay[],
): ReadOut {
	const { manager } = into;
	const note = (record: LineRecord) => manager.appendCustomEntry(LINE_ENTRY, lineData(record));
	const reading = read?.events;
	const branch = manager.getBranch();
	const record = agreed(branch);
	const byId = new Map(onWay.map(item => [item.words.id, item]));
	const inputs = reading ? readInputs(reading) : freshInputs(opened, record);
	const told: readonly Pick<TimedEvent, "at" | "event">[] = reading ?? heldEvents(inputs);
	const settled = settle(
		inputs,
		record,
		onWay.map(item => item.words),
		{
			keepsNumbers: [...(opened.inputs ?? []), ...(inputs ?? []).map(({ input }) => input)].some(
				input => input.id !== undefined,
			),
			ours: read ? since(branch, opened.id, record, read.all) : [],
		},
	);
	// What a turn that runs still holds comes with the next reading; what was told whole, here.
	const whole = reading ? reading.findLastIndex(({ event }) => event.type === "turn_end") + 1 : told.length;
	let time = Date.now();
	const writer = into.writer(() => time);
	const arrived: string[] = [];
	// What follows an input: written whole, not at all, or, of the session's own turn a crash cut, what the
	// transcript lacks after the front it holds.
	let writing: boolean | Front = false;
	let next = 0;
	for (const [index, { at, event }] of told.entries()) {
		const isWhole = index < whole;
		if (event.type !== "user_message") {
			if (!writing) continue;
			const out = writing === true ? [event] : writing.take(event);
			if (out.length === 0) continue;
			if (writing !== true) {
				for (const [call, tool] of writing.unfinished()) writer.resume(call, tool);
				writing = true;
			}
			time = at;
			for (const step of out) writer.write(step);
			continue;
		}
		const input = settled.inputs[next];
		const entry = inputs?.[next]?.input.entry;
		next++;
		writing = isWhole && input !== undefined && !("known" in input);
		if (!input) continue;
		const place = {
			...(input.position !== undefined && { position: input.position }),
			...(entry !== undefined && { entry }),
		};
		if ("known" in input) {
			const id =
				input.id ??
				(event.id !== undefined && record.ids.has(event.id) ? event.id : undefined) ??
				(entry === undefined ? undefined : record.byEntry.get(entry));
			// Its record in the program's conversation is noted where the transcript lacked it.
			if (entry !== undefined && !record.entries.has(entry) && id !== undefined) note({ op: "took", id, entry });
			// A turn of its own the session never saw end is completed from what the program holds of it.
			const cut = isWhole && id !== undefined ? cutTurn(branch, opened.id, id) : undefined;
			if (cut) writing = new Front(cut);
			continue;
		}
		time = at;
		if ("arrived" in input) {
			const sent = byId.get(input.arrived);
			if (!sent) continue;
			writer.user(sent.message);
			into.written?.();
			// What followed it comes where its turn is whole; else with the next reading.
			note(
				isWhole
					? { op: "took", id: input.arrived, ...place }
					: { op: "arrived", ...sent.words, ...(entry !== undefined && { entry }) },
			);
			arrived.push(input.arrived);
		} else if (!isWhole) {
			continue;
		} else if ("placed" in input) {
			note({ op: "took", id: input.placed, ...place });
		} else {
			// Typed in the agent's own window while the session did not hear it.
			writer.write(event);
			into.written?.();
			if (entry !== undefined || input.position !== undefined) note({ op: "took", ...place });
		}
	}
	const through = reading?.[whole - 1]?.cursor;
	if (through !== undefined) note({ op: "read", conversation: opened.id, cursor: through });
	return { arrived, lacking: settled.lacking, unknown: settled.unknown };
}

/** The inputs a reading tells, in its order. */
function readInputs(reading: readonly TimedEvent[]): ReadInput[] {
	return reading.flatMap(({ event }) =>
		event.type === "user_message"
			? [
					{
						input: {
							...(event.id !== undefined && { id: event.id }),
							...(event.entry !== undefined && { entry: event.entry }),
							text: event.text,
							...(event.images?.length && { images: event.images.length }),
						},
						...(event.position !== undefined && { position: event.position }),
					},
				]
			: [],
	);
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
			...(position !== undefined && { position }),
		},
	}));
}
