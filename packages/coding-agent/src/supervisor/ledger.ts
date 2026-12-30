/**
 * What a supervisor holds against each owned session: the owner's requests, what the session claims of each, the
 * proof the supervisor saw itself, the figures it gave and what it announced. Forgetting is the smaller part of what
 * goes wrong in a long session; a claim without proof, a figure that does not move, a promise whose time is over are
 * the larger. Every request of the owner's comes in by code, from their words; the supervisor merges, closes and
 * judges, but leaves none out. Kept in the supervisor's journal, one entry per change, the newest per session holding.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import type { SessionEntry } from "../session/session-entries";
import { CONTEXT_CHARS, cut, QUOTE_CHARS } from "./budget";

/** Custom entry holding one owned session's ledger: `data` is a {@link Ledger}. */
export const LEDGER_TYPE = "supervision-ledger";

/** Words and when they were said or seen. */
export interface Said {
	text: string;
	at: number;
}

/** What was announced (`text`), by when it is due (`at`), and when it was said. */
export interface Due extends Said {
	said: number;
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
	/** What the session announced for it, when, and by when it is due. */
	due?: Due;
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

function isDue(value: unknown): value is Due {
	return isSaid(value) && isRecord(value) && typeof value.said === "number";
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
		(value.due === undefined || isDue(value.due)) &&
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

/**
 * The ledger as the supervisor reads it, within `chars`: its open items, what the owner asked for last and most often
 * first, whole while they fit in most of it, each quote cut to {@link QUOTE_CHARS}; the rest by name, which sink as
 * they age; the closed ones only counted.
 */
export function shownLedger(items: readonly LedgerItem[], when: (at: number) => string, chars = CONTEXT_CHARS): string {
	const quote = (said: Said) => `"${cut(said.text, QUOTE_CHARS)}"`;
	const open = items.filter(item => !item.closed).toSorted(byPriority);
	const lines: string[] = [];
	let used = 0;
	let shown = 0;
	for (const item of open) {
		const asked = (item.asked ?? 1) > 1 ? `asked ${item.asked} times, last` : "asked";
		const parts = [`- ${item.name}: ${asked} ${when(item.request.at)}: ${quote(item.request)}`];
		if (item.claim) parts.push(`  claims ${when(item.claim.at)}: ${quote(item.claim)}`);
		parts.push(
			item.proof
				? `  proof seen ${when(item.proof.at)}: ${cut(item.proof.text, QUOTE_CHARS)}`
				: "  proof seen: none",
		);
		const figures = item.figures?.slice(-3);
		if (figures?.length)
			parts.push(`  figures: ${figures.map(each => `${cut(each.text, 80)} (${when(each.at)})`).join(", ")}`);
		if (item.due) parts.push(`  announced ${when(item.due.said)}: ${quote(item.due)}, due ${when(item.due.at)}`);
		if (item.raised !== undefined) parts.push(`  you raised it ${when(item.raised)}`);
		parts.push(`  last moved ${when(item.moved)}`);
		const text = parts.join("\n");
		if (used + text.length > chars * 0.8) break;
		used += text.length + 1;
		lines.push(text);
		shown++;
	}
	const sunk = open.slice(shown).map(item => `${item.name} (${when(item.request.at)})`);
	if (sunk.length > 0) lines.push(cut(`Older, shown by name: ${sunk.join(", ")}`, Math.max(0, chars - used - 40)));
	const closed = items.length - open.length;
	if (closed > 0) lines.push(`${closed} closed.`);
	return lines.join("\n") || "empty";
}
