/**
 * One budget for everything a supervisor's sessions say that goes to a model: the supervisor's own (its view, its
 * wakes, the owner's words, its reads, its ledger) and the small model's. Each input is bounded before it is built.
 */

/** Characters of the sessions' words one input to a model holds at most. */
export const CONTEXT_CHARS = 60_000;
/** Characters one message keeps where it is shown; the whole one is a `read` away. */
export const RECORD_CHARS = 1_500;
/** Characters a quote keeps in the ledger as it is shown. */
export const QUOTE_CHARS = 300;

/** `text` cut to `chars`, saying so. */
export function cut(text: string, chars: number, rest = "…"): string {
	return text.length > chars ? `${text.slice(0, chars)}${rest}` : text;
}
