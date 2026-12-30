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
	/** The newest of the session's records read against it to their end. */
	read?: { entry: string; at: number };
	/** The message after it, read in part: how many of its characters. */
	partial?: { entry: string; chars: number };
	/** Findings that wait for the beat, of the item they are of: they outlast a restart until they were told. */
	waiting?: { text: string; at: number; item?: string }[];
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
			(isRecord(value.read) && typeof value.read.entry === "string" && typeof value.read.at === "number")) &&
		(value.partial === undefined ||
			(isRecord(value.partial) &&
				typeof value.partial.entry === "string" &&
				typeof value.partial.chars === "number")) &&
		(value.waiting === undefined ||
			(Array.isArray(value.waiting) &&
				value.waiting.every(
					each => isSaid(each) && isRecord(each) && (each.item === undefined || typeof each.item === "string"),
				)))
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

/** An item without a new word this long sinks to its name, unless the owner asked for it {@link KEPT_ASKS} times. */
const SINK_MS = 24 * 60 * 60_000;
const KEPT_ASKS = 3;

/** One item whole, as the supervisor reads it: its request, claim, proof, figures, what was announced; closed, why. */
export function shownItem(item: LedgerItem, when: (at: number) => string): string {
	const quote = (said: Said) => `"${cut(said.text, QUOTE_CHARS)}"`;
	if (item.closed) return `- ${item.name}: closed ${when(item.closed.at)}: ${cut(item.closed.text, QUOTE_CHARS)}`;
	const asked = (item.asked ?? 1) > 1 ? `asked ${item.asked} times, last` : "asked";
	const parts = [`- ${item.name}: ${asked} ${when(item.request.at)}: ${quote(item.request)}`];
	if (item.claim) parts.push(`  claims ${when(item.claim.at)}: ${quote(item.claim)}`);
	parts.push(
		item.proof ? `  proof seen ${when(item.proof.at)}: ${cut(item.proof.text, QUOTE_CHARS)}` : "  proof seen: none",
	);
	const figures = item.figures?.slice(-3);
	if (figures?.length)
		parts.push(`  figures: ${figures.map(each => `${cut(each.text, 80)} (${when(each.at)})`).join(", ")}`);
	if (item.due) parts.push(`  announced ${when(item.due.said)}: ${quote(item.due)}, due ${when(item.due.at)}`);
	if (item.raised !== undefined) parts.push(`  you raised it ${when(item.raised)}`);
	parts.push(`  last moved ${when(item.moved)}`);
	return parts.join("\n");
}

/** One open item in a line: how often and when it was asked, and where it stands, without the words. */
export function shortItem(item: LedgerItem, when: (at: number) => string): string {
	const asked =
		(item.asked ?? 1) > 1
			? `asked ${item.asked} times, last ${when(item.request.at)}`
			: `asked ${when(item.request.at)}`;
	const facts = [
		asked,
		item.claim ? `claims ${when(item.claim.at)}` : undefined,
		item.proof ? `proof seen ${when(item.proof.at)}` : "no proof seen",
		item.figures?.length ? `figure ${cut(item.figures.at(-1)!.text, 40)}` : undefined,
		item.due ? `due ${when(item.due.at)}` : undefined,
		item.raised !== undefined ? `you raised it ${when(item.raised)}` : undefined,
	].filter(Boolean);
	return `- ${item.name}: ${facts.join("; ")}`;
}

/** The open items in the order they are read: what the owner asked for last and most often first; those sunk apart. */
function openItems(items: readonly LedgerItem[], now: number): { shown: LedgerItem[]; sunk: LedgerItem[] } {
	const isSunk = (item: LedgerItem) => now - item.moved > SINK_MS && (item.asked ?? 1) < KEPT_ASKS;
	const open = items.filter(item => !item.closed).toSorted(byPriority);
	return { shown: open.filter(item => !isSunk(item)), sunk: open.filter(isSunk) };
}

/** The tail of a rendered ledger: the sunk ones by name, within `room`, and how many are closed. */
function ledgerTail(
	items: readonly LedgerItem[],
	sunk: readonly LedgerItem[],
	when: (at: number) => string,
	room: number,
): string[] {
	const lines: string[] = [];
	if (sunk.length > 0) {
		const names = sunk.map(item => `${item.name} (${when(item.moved)})`).join(", ");
		lines.push(cut(`Quiet for a day or past the room, by name: ${names}`, Math.max(0, room - 60)));
	}
	const closed = items.filter(item => item.closed).length;
	if (closed > 0) lines.push(`${closed} closed.`);
	return lines;
}

/**
 * The ledger as the supervisor reads it at `now`, within `chars`: its open items, what the owner asked for last and
 * most often first, whole while they fit in most of it, each quote cut to {@link QUOTE_CHARS}; by name those without a
 * new word for a day (but what the owner asked for three times or more) and those past the budget; the closed ones
 * only counted. A new word brings an item back whole.
 */
export function shownLedger(
	items: readonly LedgerItem[],
	when: (at: number) => string,
	now: number,
	chars = CONTEXT_CHARS,
): string {
	const { shown, sunk } = openItems(items, now);
	const lines: string[] = [];
	let used = 0;
	for (const item of shown) {
		const text = shownItem(item, when);
		if (used + text.length > chars * 0.8) {
			sunk.push(item);
			continue;
		}
		used += text.length + 1;
		lines.push(text);
	}
	lines.push(...ledgerTail(items, sunk, when, chars - used));
	return lines.join("\n") || "empty";
}

/** The ledger in short, within `chars`: each open item in a line, the sunk ones by name, the closed ones counted. */
export function shortLedger(
	items: readonly LedgerItem[],
	when: (at: number) => string,
	now: number,
	chars = CONTEXT_CHARS,
): string {
	const { shown, sunk } = openItems(items, now);
	const lines: string[] = [];
	let used = 0;
	for (const item of shown) {
		const text = shortItem(item, when);
		if (used + text.length > chars * 0.8) {
			sunk.push(item);
			continue;
		}
		used += text.length + 1;
		lines.push(text);
	}
	lines.push(...ledgerTail(items, sunk, when, chars - used));
	return lines.join("\n") || "empty";
}
