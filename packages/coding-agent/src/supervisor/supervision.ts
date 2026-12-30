/**
 * Which sessions a supervisor owns (SUPERVISOR-BUILD.md 1). Kept in its own journal by each owned session's
 * conversation id, so that a restart or `/resume` on either side changes nothing; the newest record holds.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import type { SessionEntry } from "../session/session-entries";

/** Custom entry recording what the session owns from now on: `data` is a {@link Supervision}. */
export const SUPERVISION_TYPE = "supervision";

/** A session a supervisor owns: its conversation, and the title and file it was last seen with. */
export interface OwnedSession {
	sessionId: string;
	title?: string;
	/** Where it wrote when last seen: a session that does not run now is still read from there. */
	file?: string;
}

export interface Supervision {
	owns: OwnedSession[];
}

function isOwnedSession(value: unknown): value is OwnedSession {
	return (
		isRecord(value) &&
		typeof value.sessionId === "string" &&
		(value.title === undefined || typeof value.title === "string") &&
		(value.file === undefined || typeof value.file === "string")
	);
}

export function isSupervision(value: unknown): value is Supervision {
	return isRecord(value) && Array.isArray(value.owns) && value.owns.every(isOwnedSession);
}

/** What the journal `entries` record as owned now; none when the session never supervised. */
export function supervisionOf(entries: readonly SessionEntry[]): Supervision | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type === "custom" && entry.customType === SUPERVISION_TYPE && isSupervision(entry.data))
			return entry.data;
	}
	return undefined;
}
