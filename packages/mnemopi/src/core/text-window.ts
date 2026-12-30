/** Default character budget for a single embedding or fact-extraction input. */
export const DEFAULT_INPUT_CHARS = 8192;

const ELISION_MARKER = "\n\n[...]\n\n";

/**
 * The most of one row recall reads to score its words, center its preview and tell near duplicates apart.
 * Retention keeps whole transcripts in one row (tens of megabytes); reading all of one on every recall froze the
 * host for seconds. A longer row is read at its start and its end: a transcript's opening ask and its latest work.
 */
export const RECALL_ANALYZED_CHARS = 256_000;

/** The text recall reads of `text`: all of it, or its start and end within {@link RECALL_ANALYZED_CHARS}. */
export function analyzedText(text: string): string {
	if (text.length <= RECALL_ANALYZED_CHARS) return text;
	const half = RECALL_ANALYZED_CHARS / 2;
	return `${text.slice(0, half)}\n${text.slice(text.length - half)}`;
}

/**
 * Preserve the opening context and newest turns of an oversized chronological input.
 *
 * Cut points never split a surrogate pair: a lone surrogate serializes as `\ud83d`
 * in JSON, which strict OpenAI-compatible servers reject with HTTP 400.
 */
export function clipToWindow(text: string, max: number): string {
	if (text.length <= max) return text;
	if (max <= ELISION_MARKER.length + 16) return text.slice(tailStart(text, text.length - max));
	const budget = max - ELISION_MARKER.length;
	const headLen = budget >>> 1;
	const tailLen = budget - headLen;
	return clipHead(text, headLen) + ELISION_MARKER + text.slice(tailStart(text, text.length - tailLen));
}

/** Keep at most `max` UTF-16 code units from the start without cutting a surrogate pair. */
export function clipHead(text: string, max: number): string {
	if (text.length <= max) return text;
	if (max <= 0) return "";
	const unit = text.charCodeAt(max - 1);
	return text.slice(0, unit >= 0xd800 && unit <= 0xdbff ? max - 1 : max);
}

/** Pushes a tail cut forward by one unit when it would start on a low surrogate. */
function tailStart(text: string, start: number): number {
	const unit = text.charCodeAt(start);
	return unit >= 0xdc00 && unit <= 0xdfff ? start + 1 : start;
}
