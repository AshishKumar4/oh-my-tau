import { blankToolResult, type PrunedResult } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantRetryRecovery } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { SessionEntry } from "./session-entries";

/**
 * Marks that change entries already written, saved as one appended custom entry instead of a rewrite of their lines.
 * Where entries enter a session they are put on the entries they name, so every reader sees the marked entries as if
 * their lines held the change. An older omp ignores the mark entries.
 */

/** Retry marks of failed replies a later attempt superseded. Journals before it carry the mark on the reply's line. */
export const RETRY_RECOVERY_ENTRY_TYPE = "retry-recovery";
/** Tool results a prune blanked. Journals before it carry the blanked result on its line. */
export const PRUNE_ENTRY_TYPE = "prune";

export interface RetryMark {
	entryId: string;
	retryRecovery: AssistantRetryRecovery;
}

export interface RetryRecoveryEntryData {
	marks: RetryMark[];
}

export interface PruneEntryData {
	marks: PrunedResult[];
}

/** The data of one mark entry, by its custom type. */
export type MarkEntry =
	| { customType: typeof RETRY_RECOVERY_ENTRY_TYPE; data: RetryRecoveryEntryData }
	| { customType: typeof PRUNE_ENTRY_TYPE; data: PruneEntryData };

function isRetryMark(value: unknown): value is RetryMark {
	if (!isRecord(value) || typeof value.entryId !== "string" || !isRecord(value.retryRecovery)) return false;
	const { kind, status, note } = value.retryRecovery;
	return kind === "auto-retry" && (status === "recovered" || status === "superseded") && typeof note === "string";
}

function isPrunedResult(value: unknown): value is PrunedResult {
	return (
		isRecord(value) &&
		typeof value.entryId === "string" &&
		typeof value.notice === "string" &&
		typeof value.prunedAt === "number"
	);
}

/** The marks of `entry` when it is a mark entry; none for any other entry, whose data is not read. */
export function marksOf(entry: SessionEntry): MarkEntry | undefined {
	if (entry.type !== "custom") return undefined;
	if (entry.customType !== RETRY_RECOVERY_ENTRY_TYPE && entry.customType !== PRUNE_ENTRY_TYPE) return undefined;
	if (!isRecord(entry.data) || !Array.isArray(entry.data.marks)) return undefined;
	const { marks } = entry.data;
	if (entry.customType === RETRY_RECOVERY_ENTRY_TYPE) {
		return { customType: RETRY_RECOVERY_ENTRY_TYPE, data: { marks: marks.filter(isRetryMark) } };
	}
	if (entry.customType === PRUNE_ENTRY_TYPE) {
		return { customType: PRUNE_ENTRY_TYPE, data: { marks: marks.filter(isPrunedResult) } };
	}
	return undefined;
}

/**
 * Put the marks `entry` records on the entries they name, found by `lookup`. A reply's own retry mark stays; a
 * prune blanks its result as the prune did. Returns the entries `entry` marks.
 */
export function applyMarks(entry: SessionEntry, lookup: (id: string) => SessionEntry | undefined): SessionEntry[] {
	const marked = marksOf(entry);
	const changed: SessionEntry[] = [];
	if (marked?.customType === RETRY_RECOVERY_ENTRY_TYPE) {
		for (const { entryId, retryRecovery } of marked.data.marks) {
			const reply = lookup(entryId);
			if (reply?.type !== "message" || reply.message.role !== "assistant") continue;
			reply.message.retryRecovery ??= retryRecovery;
			changed.push(reply);
		}
	} else if (marked?.customType === PRUNE_ENTRY_TYPE) {
		for (const { entryId, notice, prunedAt } of marked.data.marks) {
			const result = lookup(entryId);
			if (result?.type !== "message" || result.message.role !== "toolResult") continue;
			// The prune that recorded it blanked it already in this process, or its line holds the blanked result.
			if (result.message.prunedAt !== prunedAt) blankToolResult(result.message, notice, prunedAt);
			changed.push(result);
		}
	}
	return changed;
}

/**
 * The mark entries a branch of `entries` keeping `keptIds` needs: the marks of kept entries whose mark entry stays
 * behind (a branch made between an entry and its mark), one entry per kind.
 */
export function marksToCarry(entries: readonly SessionEntry[], keptIds: ReadonlySet<string>): MarkEntry[] {
	const retry: RetryMark[] = [];
	const pruned: PrunedResult[] = [];
	for (const entry of entries) {
		if (keptIds.has(entry.id)) continue;
		const marked = marksOf(entry);
		if (marked?.customType === RETRY_RECOVERY_ENTRY_TYPE) {
			retry.push(...marked.data.marks.filter(mark => keptIds.has(mark.entryId)));
		} else if (marked?.customType === PRUNE_ENTRY_TYPE) {
			pruned.push(...marked.data.marks.filter(mark => keptIds.has(mark.entryId)));
		}
	}
	const carried: MarkEntry[] = [];
	if (retry.length > 0) carried.push({ customType: RETRY_RECOVERY_ENTRY_TYPE, data: { marks: retry } });
	if (pruned.length > 0) carried.push({ customType: PRUNE_ENTRY_TYPE, data: { marks: pruned } });
	return carried;
}
