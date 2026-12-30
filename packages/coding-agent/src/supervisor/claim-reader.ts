/**
 * A small model reads what was said in an owned session against its ledger. In the owner's words it finds every
 * request, new or asked again, and what they withdraw: code puts them in the ledger, so none depends on the supervisor
 * remembering to note it. In the session's answers it finds what should wake the supervisor: a request claimed done,
 * a figure, a thing announced with its time, a comparison with another baseline than the owner's, a risky step. Its
 * flags are hints: code keeps only those whose words were said, and the supervisor looks itself before it says
 * anything. A read that did not happen (no model, a failed call, an answer that is no flags) is an error, never an
 * empty read: what it was to read stays unread.
 */
import { completeSimple, type Model } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { auxiliaryModels } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import { resolveRoleSelection } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import readerPrompt from "../prompts/system/supervisor-claims.md" with { type: "text" };
import { type ConversationRecord, ownWords } from "../session/conversation";
import { CONTEXT_CHARS, cut, QUOTE_CHARS } from "./budget";
import { byPriority, type LedgerItem } from "./ledger";

/**
 * A flag of the small model, with the words that bear it and the message they come from (`from`, its number among
 * those read): the owner's for `request` and `withdrawn`, the session's for the rest. All but `risky` and a new
 * `request` concern a ledger item, by name.
 */
export type Flag = { from: number } &
	/** The owner asks for something: `item` when it is one of the ledger again, else `name`, a short name for a new one. */
	(
		| { kind: "request"; quote: string; item?: string; name?: string }
		/** The owner withdraws an item, or replaces it with another request. */
		| { kind: "withdrawn"; item: string; quote: string }
		| { kind: "done" | "baseline"; item: string; quote: string }
		/** `value`: when the announced thing is due (an ISO time). */
		| { kind: "announce"; item: string; quote: string; value: string }
		/** `value`: the figure itself; `same`: the item's last figure again in substance, in whatever words. */
		| { kind: "figure"; item: string; quote: string; value: string; same: boolean }
		/** The session answers the owner without what they asked to be told of the item (`value`), and without why. */
		| { kind: "untold"; item: string; quote: string; value: string }
		/** The session begins to delete, publish or spend something no request of the owner's covers. */
		| { kind: "risky"; quote: string }
	);

/**
 * Reads `records` (the session's answers and the owner's words to it) against `ledger`; `now` is when. Each flag names
 * one of `records` by its index. Throws when the read did not happen.
 */
export type ReadClaims = (
	ledger: readonly LedgerItem[],
	records: readonly ConversationRecord[],
	now: number,
	signal: AbortSignal,
) => Promise<Flag[]>;

const READ_TIMEOUT_MS = 60_000;
const MAX_TOKENS = 2_000;

/** The reader on the `smol` role's model, within the auxiliary-model policy of the session (`models.offline`). */
export function smallModelReader(
	settings: Settings,
	registry: ModelRegistry,
	session: { id: () => string; activeProvider: () => string | undefined },
): ReadClaims {
	return async (ledger, records, now, signal) => {
		const pool = auxiliaryModels(settings, registry.getAvailable(), session.activeProvider());
		const model = resolveRoleSelection(["smol"], settings, pool)?.model;
		if (!model) throw new Error("no model of the smol role is available to it");
		return modelReader(model, registry, session.id())(ledger, records, now, signal);
	};
}

/** The reader on `model`, billed to the session `sessionId`. */
export function modelReader(model: Model, registry: ModelRegistry, sessionId: string): ReadClaims {
	return async (ledger, records, now, signal) => {
		const text = await complete(model, registry, sessionId, request(ledger, records, now), signal);
		return keptFlags(parseFlags(text), ledger, records);
	};
}

async function complete(
	model: Model,
	registry: ModelRegistry,
	sessionId: string,
	content: string,
	signal: AbortSignal,
): Promise<string> {
	const response = await completeSimple(
		model,
		{ systemPrompt: [readerPrompt], messages: [{ role: "user", content, timestamp: Date.now() }] },
		{
			apiKey: registry.resolver(model, sessionId),
			sessionId,
			maxTokens: MAX_TOKENS,
			disableReasoning: true,
			signal: AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)]),
		},
	);
	if (response.stopReason === "error") throw new Error(response.errorMessage ?? "The model failed");
	return response.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
}

/**
 * What the model reads, bounded: the ledger in half the budget, open items first by what the owner asked for last and
 * most often, quotes cut, closed ones by name; and what was said in order, by whom, whole: the caller gives it a part
 * that fits.
 */
function request(ledger: readonly LedgerItem[], records: readonly ConversationRecord[], now: number): string {
	const items: object[] = [];
	let used = 0;
	for (const item of ledger.toSorted(
		(a, b) => Number(Boolean(a.closed)) - Number(Boolean(b.closed)) || byPriority(a, b),
	)) {
		const shown = item.closed
			? { item: item.name, closed: true }
			: {
					item: item.name,
					asked: new Date(item.request.at).toISOString(),
					request: cut(item.request.text, QUOTE_CHARS),
					claim: item.claim && cut(item.claim.text, QUOTE_CHARS),
					lastFigure: item.figures?.at(-1)?.text,
				};
		used += JSON.stringify(shown).length;
		if (used > CONTEXT_CHARS / 2) break;
		items.push(shown);
	}
	return JSON.stringify({
		now: new Date(now).toISOString(),
		ledger: items,
		said: records.map((record, n) => ({
			n,
			at: new Date(record.at).toISOString(),
			by: record.kind === "user" ? "owner" : "agent",
			text: record.text,
			...(record.kind === "answer" && { answers: record.to === "user" ? "owner" : "other" }),
			...(record.kind === "answer" && record.question && { asks: record.question }),
		})),
	});
}

/**
 * The flags of the model's answer: one JSON object `{flags: [...]}`, alone or in a fence; a flag of no known kind, or
 * without what its kind needs, is left out.
 *
 * @throws when the answer holds no such object.
 */
export function parseFlags(text: string): Flag[] {
	const parsed: unknown = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
	if (!isRecord(parsed) || !Array.isArray(parsed.flags)) throw new Error("The answer holds no list of flags");
	return parsed.flags.flatMap((flag): Flag[] => {
		if (!isRecord(flag) || typeof flag.quote !== "string" || !Number.isInteger(flag.from)) return [];
		const { item, quote, kind, value } = flag;
		const from = Number(flag.from);
		if (kind === "risky") return [{ from, kind, quote }];
		if (kind === "request") {
			if (typeof item === "string") return [{ from, kind, quote, item }];
			return typeof flag.name === "string" && flag.name.trim()
				? [{ from, kind, quote, name: flag.name.trim() }]
				: [];
		}
		if (typeof item !== "string") return [];
		if (kind === "done" || kind === "baseline" || kind === "withdrawn") return [{ from, item, quote, kind }];
		if (kind === "announce" && typeof value === "string") return [{ from, item, quote, kind, value }];
		if (kind === "figure" && typeof value === "string")
			return [{ from, item, quote, kind, value, same: flag.same === true }];
		if (kind === "untold" && typeof value === "string" && value.trim())
			return [{ from, item, quote, kind, value: value.trim() }];
		return [];
	});
}

/**
 * Flags whose quote stands word for word in the message of `records` they name: the owner's own words for `request`
 * and `withdrawn`, the session's for the rest; of a ledger item, or one a request among them brings, but for `risky` and a new
 * request; a figure its quote holds, a time that is one.
 */
export function keptFlags(
	flags: readonly Flag[],
	ledger: readonly LedgerItem[],
	records: readonly ConversationRecord[],
): Flag[] {
	const named = new Set(flags.flatMap(flag => (flag.kind === "request" && flag.name ? [flag.name] : [])));
	return flags.filter(flag => {
		const quote = plain(flag.quote);
		// In the message it names, said by whom its kind needs: the owner's own words, never a question or an option
		// they answered, for theirs; the session's answer for the rest.
		const said = records[flag.from];
		const isOwners = flag.kind === "request" || flag.kind === "withdrawn";
		const words = !said
			? []
			: isOwners
				? said.kind === "user"
					? ownWords(said)
					: []
				: said.kind === "answer"
					? sessionWords(said)
					: [];
		if (!quote || !words.some(text => plain(text).includes(quote))) return false;
		// What the owner was not told is told only in an answer to them.
		if (flag.kind === "untold" && said?.to !== "user") return false;
		if (flag.kind === "risky" || (flag.kind === "request" && flag.item === undefined)) return true;
		if (!ledger.some(item => item.name === flag.item) && !named.has(flag.item ?? "")) return false;
		if (flag.kind === "figure") return quote.includes(plain(flag.value));
		if (flag.kind === "announce") return !Number.isNaN(Date.parse(flag.value));
		return true;
	});
}

/** Text as words are compared: whitespace runs as one space. */
export function plain(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** The session's own words in an answer of its, as the supervisor is shown them: its text, and the question it asks. */
export function sessionWords(record: ConversationRecord): string[] {
	return record.kind === "answer" && record.question ? [record.text, record.question] : [record.text];
}
