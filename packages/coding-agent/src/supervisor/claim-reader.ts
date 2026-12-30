/**
 * A small model reads what an owned session answered against its ledger, for what should wake the supervisor: a
 * request claimed done, a figure, a thing announced with its time, a comparison with another baseline than the
 * owner's. Its flags are hints: code keeps only those whose words the answers hold, and the supervisor looks itself
 * before it says anything. A failed or missing model flags nothing; the beat catches the rest.
 */
import { completeSimple, type Model } from "@oh-my-pi/pi-ai";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { auxiliaryModels } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import { resolveRoleSelection } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import readerPrompt from "../prompts/system/supervisor-claims.md" with { type: "text" };
import { type ConversationRecord, ownWords } from "../session/conversation";
import type { LedgerItem } from "./ledger";

/**
 * A flag of the small model, with the words that bear it: the session's, or the owner's for `asked`. All but `risky`
 * concern a ledger item, by name.
 */
export type Flag =
	| { kind: "done" | "baseline" | "asked"; item: string; quote: string }
	/** `value`: when the announced thing is due (an ISO time). */
	| { kind: "announce"; item: string; quote: string; value: string }
	/** `value`: the figure itself; `same`: the item's last figure again in substance, in whatever words. */
	| { kind: "figure"; item: string; quote: string; value: string; same: boolean }
	/** The session begins to delete, publish or spend something no request of the owner's covers. */
	| { kind: "risky"; quote: string };

/** Reads `records` (the session's answers and the owner's words to it) against `ledger`; `now` is when. */
export type ReadClaims = (
	ledger: readonly LedgerItem[],
	records: readonly ConversationRecord[],
	now: number,
	signal: AbortSignal,
) => Promise<Flag[]>;

const READ_TIMEOUT_MS = 60_000;
const MAX_TOKENS = 2_000;

/**
 * The reader on the `smol` role's model, within the auxiliary-model policy of the session whose model is `active`
 * (`models.offline`); none flags anything when that role resolves to no model.
 */
export function smallModelReader(
	settings: Settings,
	registry: ModelRegistry,
	session: { id: () => string; activeProvider: () => string | undefined },
): ReadClaims {
	return async (ledger, records, now, signal) => {
		const pool = auxiliaryModels(settings, registry.getAvailable(), session.activeProvider());
		const model = resolveRoleSelection(["smol"], settings, pool)?.model;
		if (!model) return [];
		try {
			const text = await complete(model, registry, session.id(), request(ledger, records, now), signal);
			return keptFlags(parseFlags(text), ledger, records);
		} catch (error) {
			logger.debug("supervisor: the small model read no claims", { error: String(error) });
			return [];
		}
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

/** What the model reads: the ledger, and what was said in order, by whom. */
function request(ledger: readonly LedgerItem[], records: readonly ConversationRecord[], now: number): string {
	return JSON.stringify({
		now: new Date(now).toISOString(),
		ledger: ledger.map(item => ({
			item: item.name,
			request: item.request.text,
			claim: item.claim?.text,
			lastFigure: item.figures?.at(-1)?.text,
		})),
		said: records.map(record => ({
			at: new Date(record.at).toISOString(),
			by: record.kind === "user" ? "owner" : "agent",
			text: record.text,
		})),
	});
}

/** The flags of the model's answer: one JSON object `{flags: [...]}`, alone or in a fence. */
export function parseFlags(text: string): Flag[] {
	const json = text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
	let parsed: unknown;
	try {
		parsed = JSON.parse(json);
	} catch {
		return [];
	}
	if (!isRecord(parsed) || !Array.isArray(parsed.flags)) return [];
	return parsed.flags.flatMap((flag): Flag[] => {
		if (!isRecord(flag) || typeof flag.quote !== "string") return [];
		const { item, quote, kind, value } = flag;
		if (kind === "risky") return [{ kind, quote }];
		if (typeof item !== "string") return [];
		if (kind === "done" || kind === "baseline" || kind === "asked") return [{ item, quote, kind }];
		if (kind === "announce" && typeof value === "string") return [{ item, quote, kind, value }];
		if (kind === "figure" && typeof value === "string")
			return [{ item, quote, kind, value, same: flag.same === true }];
		return [];
	});
}

/**
 * Flags whose quote stands word for word in what `records` hold: the owner's words for `asked`, the session's for
 * the rest; of a ledger item but for `risky`; a figure its quote holds, a time that is one.
 */
export function keptFlags(
	flags: readonly Flag[],
	ledger: readonly LedgerItem[],
	records: readonly ConversationRecord[],
): Flag[] {
	// The owner's quotes only from what they wrote themselves, never a question or an option they answered.
	const owner = records.filter(record => record.kind === "user").flatMap(record => ownWords(record).map(plain));
	const session = records.filter(record => record.kind === "answer").map(record => plain(record.text));
	return flags.filter(flag => {
		const quote = plain(flag.quote);
		if (!quote || !(flag.kind === "asked" ? owner : session).some(text => text.includes(quote))) return false;
		if (flag.kind === "risky") return true;
		if (!ledger.some(item => item.name === flag.item)) return false;
		if (flag.kind === "figure") return quote.includes(plain(flag.value));
		if (flag.kind === "announce") return !Number.isNaN(Date.parse(flag.value));
		return true;
	});
}

/** Text as words are compared: whitespace runs as one space. */
export function plain(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}
