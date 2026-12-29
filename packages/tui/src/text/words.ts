/** Words of a line of text, as a double click selects them. */

/** How soon a second click comes after the first to make a double click, and a third a triple one. */
export const MULTI_CLICK_MS = 500;

let words: Intl.Segmenter | undefined;
// pi follows iTerm's path-like word joiners. Keep Intl word boundaries between adjacent scripts.
const JOINERS = "/-+\\~_.";

/** The word of `text` at the UTF-16 `offset`, or the run of other characters there: `[start, end)`. */
export function wordAt(text: string, offset: number): [number, number] {
	let start = 0;
	let end = 0;
	let previousWord = false;
	let previousJoiner = false;
	words ??= new Intl.Segmenter(undefined, { granularity: "word" });
	for (const part of words.segment(text)) {
		const joiner = part.segment.length === 1 && JOINERS.includes(part.segment);
		const word = !!part.isWordLike || joiner;
		if (!(previousWord && word && (previousJoiner || joiner))) {
			if (end > offset) break;
			start = part.index;
		}
		end = part.index + part.segment.length;
		previousWord = word;
		previousJoiner = joiner;
	}
	return [start, end];
}
