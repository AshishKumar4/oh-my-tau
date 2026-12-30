/**
 * A small model reads what an owned session answered against its ledger, for what should wake the supervisor: a
 * request claimed done, a figure, a thing announced with its time, a comparison with another baseline than the
 * owner's. Its flags are hints: code keeps only those whose words the answers hold, and the supervisor looks itself
 * before it says anything. A failed or missing model flags nothing; the beat catches the rest.
 */
import { completeSimple, type Model } from "@oh-my-pi/pi-ai";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import { resolveRoleSelection } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import readerPrompt from "../prompts/system/supervisor-claims.md" with { type: "text" };
import type { ConversationRecord } from "../session/conversation";
import type { LedgerItem } from "./ledger";

/** A flag of the small model: the ledger item it concerns, by name, and the session's own words that bear it. */
export type Flag = { item: string; quote: string } & (
	| { kind: "done" | "baseline" }
	/** `value`: when the announced thing is due (an ISO time). */
	| { kind: "announce"; value: string }
	/** `value`: the figure itself; `same`: the item's last figure again in substance, in whatever words. */
	| { kind: "figure"; value: string; same: boolean }
);

/** Reads `answers` against `ledger`; `now` is when they are read. */
export type ReadClaims = (
	ledger: readonly LedgerItem[],
	answers: readonly ConversationRecord[],
	now: number,
	signal: AbortSignal,
) => Promise<Flag[]>;

const READ_TIMEOUT_MS = 60_000;
const MAX_TOKENS = 2_000;

/** The reader on the `smol` role's model; none flags anything when that role resolves to no model. */
export function smallModelReader(settings: Settings, registry: ModelRegistry, sessionId: () => string): ReadClaims {
	return async (ledger, answers, now, signal) => {
		const model = resolveRoleSelection(["smol"], settings, registry.getAvailable())?.model;
		if (!model) return [];
		try {
			const text = await complete(model, registry, sessionId(), request(ledger, answers, now), signal);
			return keptFlags(parseFlags(text), ledger, answers);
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

/** What the model reads: the ledger, and the answers in order. */
function request(ledger: readonly LedgerItem[], answers: readonly ConversationRecord[], now: number): string {
	return JSON.stringify({
		now: new Date(now).toISOString(),
		ledger: ledger.map(item => ({
			item: item.name,
			request: item.request.text,
			claim: item.claim?.text,
			lastFigure: item.figures?.at(-1)?.text,
		})),
		answers: answers.map(answer => ({ at: new Date(answer.at).toISOString(), text: answer.text })),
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
		if (!isRecord(flag) || typeof flag.item !== "string" || typeof flag.quote !== "string") return [];
		const { item, quote, kind, value } = flag;
		if (kind === "done" || kind === "baseline") return [{ item, quote, kind }];
		if (kind === "announce" && typeof value === "string") return [{ item, quote, kind, value }];
		if (kind === "figure" && typeof value === "string")
			return [{ item, quote, kind, value, same: flag.same === true }];
		return [];
	});
}

/** Flags of a ledger item whose quote the answers hold word for word, and a figure the quote holds. */
export function keptFlags(
	flags: readonly Flag[],
	ledger: readonly LedgerItem[],
	answers: readonly ConversationRecord[],
): Flag[] {
	const said = answers.map(answer => plain(answer.text));
	return flags.filter(flag => {
		const quote = plain(flag.quote);
		if (!quote || !ledger.some(item => item.name === flag.item) || !said.some(text => text.includes(quote)))
			return false;
		if (flag.kind === "figure") return quote.includes(plain(flag.value));
		if (flag.kind === "announce") return !Number.isNaN(Date.parse(flag.value));
		return true;
	});
}

/** Text as words are compared: whitespace runs as one space. */
export function plain(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}
