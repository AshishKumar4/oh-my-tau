/**
 * Conversations read back from the files a program keeps them in, as the events its agent tells of a turn: each at
 * the time it happened, along the branch the conversation is on, reading on after what an earlier reading took.
 */
import * as fs from "node:fs/promises";
import { ConcatSink, isRecord } from "@oh-my-pi/pi-utils";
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

/**
 * Each record of a JSONL file, as it reads on. A last line without its newline is one the program is writing: it is
 * not there yet.
 */
export async function* jsonRecords(file: string): AsyncGenerator<Record<string, unknown>> {
	const decoder = new TextDecoder();
	const lines = new ConcatSink();
	for await (const chunk of Bun.file(file).stream()) {
		for (const bytes of lines.appendAndFlushLines(chunk)) {
			const record = recordOf(decoder.decode(bytes));
			if (record) yield record;
		}
	}
}

function recordOf(line: string): Record<string, unknown> | undefined {
	if (!line.trim()) return undefined;
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch {
		// A line the program broke off (it stopped while writing it) is no record.
		return undefined;
	}
	return isRecord(value) ? value : undefined;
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

const NEWLINE = 0x0a;

/**
 * The records of a file's start and of its end, whole lines only. The end goes back from the file's end until it
 * holds a whole line, however long its last record is; a file read to its start that way is read whole (`whole`), and
 * then `head` holds all of it and `tail` none. A last line without its newline is being written: it is not there yet.
 */
export async function ends(
	file: string,
): Promise<{ head: Record<string, unknown>[]; tail: Record<string, unknown>[]; whole: boolean }> {
	const handle = await fs.open(file);
	try {
		const { size } = await handle.stat();
		const read = async (from: number) => {
			const bytes = Buffer.alloc(size - from);
			await handle.read(bytes, 0, bytes.length, from);
			return bytes;
		};
		const whole = async () => ({ head: linesOf(await read(0), 0), tail: [], whole: true });
		if (size <= 2 * WINDOW) return await whole();
		const head = Buffer.alloc(WINDOW);
		await handle.read(head, 0, WINDOW, 0);
		for (let back = WINDOW; back < size - WINDOW; back *= 2) {
			const end = await read(size - back);
			// The window's first line is cut; a whole one follows its newline and ends at a newline of its own.
			const first = end.indexOf(NEWLINE);
			if (first >= 0 && end.lastIndexOf(NEWLINE) > first) {
				return { head: linesOf(head, 0), tail: linesOf(end, first + 1), whole: false };
			}
		}
		return await whole();
	} finally {
		await handle.close();
	}
}

/** The records of the whole lines of `bytes` from `from` on: up to its last newline. */
function linesOf(bytes: Buffer, from: number): Record<string, unknown>[] {
	const to = bytes.lastIndexOf(NEWLINE) + 1;
	return records(bytes.toString("utf8", from, Math.max(from, to)).split("\n"));
}

export function records(lines: readonly string[]): Record<string, unknown>[] {
	return lines.flatMap(line => {
		const record = recordOf(line);
		return record ? [record] : [];
	});
}

/** The records of `records` on the branch the last of them ends, as far back as their parents are among them. */
function branchWithin(
	records: readonly Record<string, unknown>[],
	link: Link,
): { id: string; record: Record<string, unknown> }[] {
	const linked = records.flatMap(record => {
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
	return linked.filter(place => branch.has(place.id));
}

/** The records of the branch the file's last record ends, in the file's order, read whole. */
async function* branchRecords(
	file: string,
	link: Link,
): AsyncGenerator<{ id: string; record: Record<string, unknown> }> {
	const branch = await branchOf(file, link);
	for await (const record of jsonRecords(file)) {
		const place = link(record);
		if (place && branch.has(place.id)) yield { id: place.id, record };
	}
}

/**
 * Where a conversation file stands: the last message of its last whole turn, on the branch its last record ends (each
 * record's place by `link`, its part in its turn by `step`). Read from the file's end; all of it when that tells none:
 * the file's start never answers for its end.
 */
export async function standing(file: string, link: Link, step: (record: Record<string, unknown>) => Step) {
	const { head, tail, whole } = await ends(file);
	const near = new TurnEnds();
	for (const place of branchWithin(whole ? head : tail, link)) near.take(place.id, step(place.record));
	if (whole || near.cursor !== undefined) return near.cursor;
	const all = new TurnEnds();
	for await (const place of branchRecords(file, link)) all.take(place.id, step(place.record));
	return all.cursor;
}

/** The records of the last `count` messages typed on the branch the file's last record ends, oldest first. */
export async function lastTyped(
	file: string,
	link: Link,
	step: (record: Record<string, unknown>) => Step,
	count: number,
): Promise<string[]> {
	const { head, tail, whole } = await ends(file);
	const near = branchWithin(whole ? head : tail, link)
		.filter(place => step(place.record) === "typed")
		.map(place => place.id);
	if (whole || near.length >= count) return near.slice(-count);
	const last: string[] = [];
	for await (const place of branchRecords(file, link)) {
		if (step(place.record) !== "typed") continue;
		last.push(place.id);
		if (last.length > count) last.shift();
	}
	return last;
}
