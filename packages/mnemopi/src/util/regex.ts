const CJK_RE = /[\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]/;

export function hasCjk(text: string): boolean {
	return CJK_RE.test(text);
}

/** Endings that turn one form of a word into another: `backup`/`backups`, `deploy`/`deployment`. */
const WORD_FORM_ENDINGS: readonly string[] = ["s", "es", "d", "ed", "ing", "er", "ers", "ment", "ments"];
/** Endings that replace a final `e`: `cache`/`caching`, `create`/`creation`. */
const SILENT_E_ENDINGS: readonly string[] = ["ing", "ion", "ions"];
/** Endings that replace a final `y`: `story`/`stories`, `copy`/`copied`. */
const FINAL_Y_ENDINGS: readonly string[] = ["ies", "ied"];

/**
 * Weak match between two forms of one word, in either direction: the longer token is the shorter
 * one plus an inflectional or common derivational ending (`facts`/`fact`, `deploy`/`deployment`,
 * `caching`/`cache`, `stories`/`story`). The shorter token needs at least four characters. Any
 * other extension or fragment never matches, so `1password`, `password` and `passport` do not
 * find `pass`, and `redis` does not find `redistribution`. This is deliberately not a stemmer.
 */
export function matchesWordForm(left: string, right: string): boolean {
	const [shorter, longer] = left.length <= right.length ? [left, right] : [right, left];
	if (shorter.length < 4 || longer.length === shorter.length) return false;
	if (longer.startsWith(shorter) && WORD_FORM_ENDINGS.includes(longer.slice(shorter.length))) return true;
	const stem = shorter.slice(0, -1);
	if (!longer.startsWith(stem)) return false;
	const ending = longer.slice(stem.length);
	if (shorter.endsWith("e")) return SILENT_E_ENDINGS.includes(ending);
	if (shorter.endsWith("y")) return FINAL_Y_ENDINGS.includes(ending);
	return false;
}

/**
 * Every word {@link matchesWordForm} pairs with `word`, as the shorter of the two or the longer: matching a word
 * against many is then a lookup of these, not a comparison with each.
 */
export function wordForms(word: string): string[] {
	const forms: string[] = [];
	if (word.length >= 4) {
		for (const ending of WORD_FORM_ENDINGS) forms.push(word + ending);
		const stem = word.slice(0, -1);
		if (word.endsWith("e")) for (const ending of SILENT_E_ENDINGS) forms.push(stem + ending);
		else if (word.endsWith("y")) for (const ending of FINAL_Y_ENDINGS) forms.push(stem + ending);
	}
	const shorter = (ending: string, replacement: string) => {
		const base = word.length - ending.length;
		if (word.endsWith(ending) && base + replacement.length >= 4) forms.push(word.slice(0, base) + replacement);
	};
	for (const ending of WORD_FORM_ENDINGS) shorter(ending, "");
	for (const ending of SILENT_E_ENDINGS) shorter(ending, "e");
	for (const ending of FINAL_Y_ENDINGS) shorter(ending, "y");
	return forms;
}
