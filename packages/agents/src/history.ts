/**
 * Conversations read back from the files a program keeps them in, as the events its agent tells of a turn: each at
 * the time it happened, along the branch the conversation is on, reading on after what an earlier reading took.
 */
import { isRecord, readLines } from "@oh-my-pi/pi-utils";
import type { AgentEvent } from "./agent";

/** An event of a conversation read back, at the time it happened, and the record it came of. */
export interface TimedEvent {
	readonly at: number;
	readonly event: AgentEvent;
	/** Where the conversation was read to: what a later reading goes on after. */
	readonly cursor: string;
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
