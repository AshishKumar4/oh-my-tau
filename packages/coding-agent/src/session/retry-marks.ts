import type { AssistantRetryRecovery } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { SessionEntry } from "./session-entries";

/**
 * A custom entry recording the retry marks of failed replies that a later attempt superseded. Appended once the
 * retry ends, it saves the marks without rewriting the lines of the replies; journals written before it carry the
 * mark on the reply's own line, which stays valid.
 */
export const RETRY_RECOVERY_ENTRY_TYPE = "retry-recovery";

export interface RetryMark {
	entryId: string;
	retryRecovery: AssistantRetryRecovery;
}

export interface RetryRecoveryEntryData {
	marks: RetryMark[];
}

function isRetryMark(value: unknown): value is RetryMark {
	if (!isRecord(value) || typeof value.entryId !== "string" || !isRecord(value.retryRecovery)) return false;
	const { kind, status, note } = value.retryRecovery;
	return kind === "auto-retry" && (status === "recovered" || status === "superseded") && typeof note === "string";
}

/** The marks `entry` records when it is a retry entry; none for any other entry. */
export function retryMarksOf(entry: SessionEntry): RetryMark[] {
	if (entry.type !== "custom" || entry.customType !== RETRY_RECOVERY_ENTRY_TYPE) return [];
	const { data } = entry;
	return isRecord(data) && Array.isArray(data.marks) ? data.marks.filter(isRetryMark) : [];
}

/**
 * Put the marks `entry` records on the replies they name, found by `lookup`, so every reader of a reply (model
 * context, transcript, tree) knows it as if its line held the mark. A reply's own mark stays. Returns the replies
 * `entry` marks.
 */
export function applyRetryMarks(entry: SessionEntry, lookup: (id: string) => SessionEntry | undefined): SessionEntry[] {
	const replies: SessionEntry[] = [];
	for (const { entryId, retryRecovery } of retryMarksOf(entry)) {
		const reply = lookup(entryId);
		if (reply?.type !== "message" || reply.message.role !== "assistant") continue;
		reply.message.retryRecovery ??= retryRecovery;
		replies.push(reply);
	}
	return replies;
}
