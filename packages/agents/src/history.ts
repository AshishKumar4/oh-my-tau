/**
 * Conversations read back from the files a program keeps them in, as the events its agent tells of a turn: each at
 * the time it happened, along the branch the conversation is on, reading on after what an earlier reading took.
 */
import * as fs from "node:fs/promises";
import { isRecord, readLines } from "@oh-my-pi/pi-utils";
import type { AgentEvent } from "./agent";

/** An event of a conversation read back, at the time it happened, and where its turn ends. */
export interface TimedEvent {
	readonly at: number;
	readonly event: AgentEvent;
	/**
	 * Where the conversation was read to: the last message of the event's turn, which a later reading goes on after; it
	 * is where the program's file stood when that turn ended. None for a turn still running at the file's end: its
	 * events come without a `turn_end`, and again with it once the turn is whole.
	 */
	readonly cursor?: string;
}

/** A reading was to go on after a point no longer on the conversation's branch: the program went back before it. */
export class WentBack extends Error {
	constructor(program: string) {
		super(`${program}'s conversation went back before what Omoi took of it`);
		this.name = "WentBack";
	}
}

/**
 * What a record is to the turns of a conversation: a message the user typed, which begins one; a message of a
 * turn still running (a call, its result); one that ends it (the model's answer); a record that ends it and is no
 * message (Claude's words for a stopped turn). Any other is none of these.
 */
export type Step = "typed" | "work" | "end" | "closes" | undefined;

/**
 * Where a conversation read forward stands: the last message of its last whole turn. A turn is whole when it ended,
 * or when a message was typed after it. Records before the first typed one belong to a turn begun before them.
 */
export class TurnEnds {
	#whole: string | undefined;
	#current: { cursor: string; whole: boolean } | undefined;

	/** Takes the next record, of id `id`. */
	take(id: string, step: Step): void {
		if (step === "typed") {
			if (this.#current) this.#whole = this.#current.cursor;
			this.#current = { cursor: id, whole: false };
		} else if (step === "work" || step === "end") {
			this.#current = { cursor: id, whole: step === "end" };
		} else if (step === "closes" && this.#current) {
			this.#current.whole = true;
		}
	}

	/** The last message of the last whole turn so far. */
	get cursor(): string | undefined {
		return this.#current?.whole ? this.#current.cursor : this.#whole;
	}

	/** The turn read now is whole. */
	get whole(): boolean {
		return this.#current?.whole ?? false;
	}
}

/** Each record of a JSONL file, as it reads on; lines the program is writing now are left. */
export async function* jsonRecords(file: string): AsyncGenerator<Record<string, unknown>> {
	const decoder = new TextDecoder();
	for await (const bytes of readLines(Bun.file(file).stream())) {
		let value: unknown;
		try {
			value = JSON.parse(decoder.decode(bytes));
		} catch {
			continue;
		}
		if (isRecord(value)) yield value;
	}
}

/** A record's id and its parent's, where it is one of a conversation's branches. */
export type Link = (record: Record<string, unknown>) => { id: string; parent: string | undefined } | undefined;

/**
 * The ids of the records on the branch the file's last record ends: each names its parent (`link`; undefined for a
 * record of no branch). Only the ids stay in memory.
 */
export async function branchOf(file: string, link: Link): Promise<Set<string>> {
	const parents = new Map<string, string | undefined>();
	let last: string | undefined;
	for await (const record of jsonRecords(file)) {
		const linked = link(record);
		if (!linked) continue;
		parents.set(linked.id, linked.parent);
		last = linked.id;
	}
	const branch = new Set<string>();
	for (let at = last; at !== undefined && !branch.has(at); at = parents.get(at)) branch.add(at);
	return branch;
}

/** How much of a conversation file's start and of its end is read to list it. */
export const WINDOW = 64 * 1024;

/** The records of the start and of the end of a file, each a window long, the end only where it goes past the start. */
export async function ends(
	file: string,
): Promise<{ head: Record<string, unknown>[]; tail: Record<string, unknown>[] }> {
	const handle = await fs.open(file);
	try {
		const { size } = await handle.stat();
		const head = Buffer.alloc(Math.min(size, WINDOW));
		await handle.read(head, 0, head.length, 0);
		const tailStart = Math.max(head.length, size - WINDOW);
		const tail = Buffer.alloc(size - tailStart);
		await handle.read(tail, 0, tail.length, tailStart);
		const headLines = head.toString("utf8").split("\n");
		// A window's cut line is no record: the head's last when the file goes on, the tail's first when it starts within.
		if (head.length < size) headLines.pop();
		const tailLines = tail.toString("utf8").split("\n");
		if (tailStart > head.length) tailLines.shift();
		return { head: records(headLines), tail: records(tailLines) };
	} finally {
		await handle.close();
	}
}

export function records(lines: readonly string[]): Record<string, unknown>[] {
	return lines.flatMap(line => {
		if (!line.trim()) return [];
		try {
			const value: unknown = JSON.parse(line);
			return isRecord(value) ? [value] : [];
		} catch {
			// The program is writing that line now.
			return [];
		}
	});
}

/**
 * Where a conversation file stands: the last message of its last whole turn, on the branch its last record ends (each
 * record's place by `link`, its part in its turn by `step`). Read from the file's end; all of it when that tells none.
 */
export async function standing(file: string, link: Link, step: (record: Record<string, unknown>) => Step) {
	const { head, tail } = await ends(file);
	// The branch within the end: back from its last record as far as the parents are in it.
	const linked = (tail.length > 0 ? tail : head).flatMap(record => {
		const place = link(record);
		return place ? [{ ...place, record }] : [];
	});
	const byId = new Map(linked.map(place => [place.id, place]));
	const branch = new Set<string>();
	for (
		let at = linked.at(-1);
		at && !branch.has(at.id);
		at = at.parent === undefined ? undefined : byId.get(at.parent)
	) {
		branch.add(at.id);
	}
	const near = new TurnEnds();
	for (const place of linked) if (branch.has(place.id)) near.take(place.id, step(place.record));
	if (near.cursor !== undefined) return near.cursor;
	const whole = await branchOf(file, link);
	const all = new TurnEnds();
	for await (const record of jsonRecords(file)) {
		const place = link(record);
		if (place && whole.has(place.id)) all.take(place.id, step(record));
	}
	return all.cursor;
}
