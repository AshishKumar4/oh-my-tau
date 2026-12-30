/**
 * Which sessions a supervisor follows (SUPERVISOR-BUILD.md 1), with the token each gave it. Kept in its own journal
 * and bound to its own conversation id: a fork, another conversation, takes up nothing of it. The newest record in
 * the file holds, on whatever branch the session is. Who supervises a session is that session's own record
 * (`supervised.ts`); this follows it.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import type { SessionEntry } from "../session/session-entries";

/** Custom entry recording what a supervisor follows from now on: `data` is a {@link Supervision}. */
export const SUPERVISION_TYPE = "supervision";

/** A session a supervisor owns: its conversation, and the title and file it was last seen with. */
export interface OwnedSession {
	sessionId: string;
	title?: string;
	/** Where it wrote when last seen: a session that does not run now is still read from there. */
	file?: string;
}

/** An owned session, the token its own record gave the supervisor, and since when that record holds. */
export interface Held extends OwnedSession {
	token: string;
	since: number;
}

export interface Supervision {
	/** The conversation that supervises: the record holds for it alone. */
	supervisor: string;
	owns: Held[];
	/** Sessions let go of while they did not run: told once they run again. */
	releasing: { sessionId: string; token: string }[];
}

function isHeld(value: unknown): value is Held {
	return (
		isRecord(value) &&
		typeof value.sessionId === "string" &&
		typeof value.token === "string" &&
		typeof value.since === "number" &&
		(value.title === undefined || typeof value.title === "string") &&
		(value.file === undefined || typeof value.file === "string")
	);
}

function isReleasing(value: unknown): value is Supervision["releasing"][number] {
	return isRecord(value) && typeof value.sessionId === "string" && typeof value.token === "string";
}

export function isSupervision(value: unknown): value is Supervision {
	return (
		isRecord(value) &&
		typeof value.supervisor === "string" &&
		Array.isArray(value.owns) &&
		value.owns.every(isHeld) &&
		Array.isArray(value.releasing) &&
		value.releasing.every(isReleasing)
	);
}

/** What the journal `entries` record as followed now by the conversation `supervisor`; none when it never did. */
export function supervisionOf(entries: readonly SessionEntry[], supervisor: string): Supervision | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type !== "custom" || entry.customType !== SUPERVISION_TYPE || !isSupervision(entry.data)) continue;
		if (entry.data.supervisor === supervisor) return entry.data;
	}
	return undefined;
}
