/**
 * What a supervisor holds against each owned session: the owner's requests, what the session claims of each, the
 * proof the supervisor saw itself, the figures it gave and what it announced. Forgetting is the smaller part of what
 * goes wrong in a long session; a claim without proof, a figure that does not move, a promise whose time is over are
 * the larger. Every request of the owner's comes in by code, from their words; the supervisor merges, closes and
 * judges, but leaves none out. Kept in the supervisor's journal, one entry per change, the newest per session holding.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import type { SessionEntry } from "../session/session-entries";

/** Custom entry holding one owned session's ledger: `data` is a {@link Ledger}. */
export const LEDGER_TYPE = "supervision-ledger";

/** Words and when they were said or seen. */
export interface Said {
	text: string;
	at: number;
}

/** One request of the owner's and what became of it. */
export interface LedgerItem {
	/** The supervisor's short name for it. */
	name: string;
	/** The owner's own words that ask for it, the last time they asked. */
	request: Said;
	/** How often the owner asked for it; once when unset. */
	asked?: number;
	/** When the supervisor last raised it with the session. */
	raised?: number;
	/** What the session last said of its state, in its own words. */
	claim?: Said;
	/** What the supervisor saw itself that bears the claim out. */
	proof?: Said;
	/** Figures the session gave for it, oldest first. */
	figures?: Said[];
	/** What the session announced for it, and by when (`at`). */
	due?: Said;
	/** The time of `due` the supervisor was told is over: it is told once. */
	overdueTold?: number;
	/** Settled, withdrawn or merged, and why: it leaves the view, and comes back when the owner asks for it again. */
	closed?: Said;
	/** When anything of it last changed. */
	moved: number;
}

export interface Ledger {
	sessionId: string;
	items: LedgerItem[];
	/** The newest of the session's records read against it. */
	read?: { entry: string; at: number };
}

function isSaid(value: unknown): value is Said {
	return isRecord(value) && typeof value.text === "string" && typeof value.at === "number";
}

function isLedgerItem(value: unknown): value is LedgerItem {
	return (
		isRecord(value) &&
		typeof value.name === "string" &&
		isSaid(value.request) &&
		(value.asked === undefined || typeof value.asked === "number") &&
		(value.raised === undefined || typeof value.raised === "number") &&
		(value.claim === undefined || isSaid(value.claim)) &&
		(value.proof === undefined || isSaid(value.proof)) &&
		(value.figures === undefined || (Array.isArray(value.figures) && value.figures.every(isSaid))) &&
		(value.due === undefined || isSaid(value.due)) &&
		(value.overdueTold === undefined || typeof value.overdueTold === "number") &&
		(value.closed === undefined || isSaid(value.closed)) &&
		typeof value.moved === "number"
	);
}

export function isLedger(value: unknown): value is Ledger {
	return (
		isRecord(value) &&
		typeof value.sessionId === "string" &&
		Array.isArray(value.items) &&
		value.items.every(isLedgerItem) &&
		(value.read === undefined ||
			(isRecord(value.read) && typeof value.read.entry === "string" && typeof value.read.at === "number"))
	);
}

/** The newest ledger of each session in the journal `entries`. */
export function ledgersOf(entries: readonly SessionEntry[]): Map<string, Ledger> {
	const ledgers = new Map<string, Ledger>();
	for (const entry of entries) {
		if (entry.type === "custom" && entry.customType === LEDGER_TYPE && isLedger(entry.data))
			ledgers.set(entry.data.sessionId, entry.data);
	}
	return ledgers;
}

/** Which item comes first: what the owner asked for last, then what they asked for most often. */
export function byPriority(a: LedgerItem, b: LedgerItem): number {
	return b.request.at - a.request.at || (b.asked ?? 1) - (a.asked ?? 1);
}

/** Open items the view shows whole; older ones sink to a line of names. */
const SHOWN_ITEMS = 20;

/**
 * The ledger as the supervisor reads it: its open items, what the owner asked for last and most often first, the
 * newest {@link SHOWN_ITEMS} whole and the rest by name; closed ones only counted.
 */
export function shownLedger(items: readonly LedgerItem[], when: (at: number) => string): string {
	const open = items.filter(item => !item.closed).toSorted(byPriority);
	const lines = open.slice(0, SHOWN_ITEMS).map(item => {
		const asked = (item.asked ?? 1) > 1 ? `asked ${item.asked} times, last` : "asked";
		const lines = [`- ${item.name}: ${asked} ${when(item.request.at)}: "${item.request.text}"`];
		if (item.claim) lines.push(`  claims ${when(item.claim.at)}: "${item.claim.text}"`);
		lines.push(item.proof ? `  proof seen ${when(item.proof.at)}: ${item.proof.text}` : "  proof seen: none");
		const figures = item.figures?.slice(-3);
		if (figures?.length)
			lines.push(`  figures: ${figures.map(each => `${each.text} (${when(each.at)})`).join(", ")}`);
		if (item.due) lines.push(`  announced: ${item.due.text}, by ${when(item.due.at)}`);
		if (item.raised !== undefined) lines.push(`  you raised it ${when(item.raised)}`);
		lines.push(`  last moved ${when(item.moved)}`);
		return lines.join("\n");
	});
	const sunk = open.slice(SHOWN_ITEMS);
	if (sunk.length > 0) {
		lines.push(
			`Older, not asked for since: ${sunk.map(item => `${item.name} (${when(item.request.at)})`).join(", ")}`,
		);
	}
	const closed = items.length - open.length;
	if (closed > 0) lines.push(`${closed} closed.`);
	return lines.join("\n") || "empty";
}
