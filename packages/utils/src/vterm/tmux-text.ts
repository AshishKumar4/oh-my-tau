/**
 * Text as tmux 3.6 puts it into cells (`screen_write_combine` in `screen-write.c`, `utf8-combined.c`): one codepoint
 * at a time, each as wide as the system's `wcwidth` says, and joined to the cell before it only in a few cases. A
 * program under tmux counts columns this way, so a screen of a tmux pane must too.
 */

/** Codepoints tmux gives a width of its own (`utf8_default_width_cache`), as `[first, last, width]`. */
const TMUX_WIDTHS: readonly (readonly [number, number, number])[] = [
	[0x261d, 0x261d, 2],
	[0x26f9, 0x26f9, 2],
	[0x270a, 0x270d, 2],
	[0x1f1e6, 0x1f1ff, 1],
	[0x1f385, 0x1f385, 2],
	[0x1f3c2, 0x1f3c4, 2],
	[0x1f3c7, 0x1f3c7, 2],
	[0x1f3ca, 0x1f3cc, 2],
	[0x1f3fb, 0x1f3ff, 2],
	[0x1f442, 0x1f443, 2],
	[0x1f446, 0x1f450, 2],
	[0x1f466, 0x1f469, 2],
	[0x1f46b, 0x1f46e, 2],
	[0x1f470, 0x1f478, 2],
	[0x1f47c, 0x1f47c, 2],
	[0x1f481, 0x1f483, 2],
	[0x1f485, 0x1f487, 2],
	[0x1f48f, 0x1f48f, 2],
	[0x1f491, 0x1f491, 2],
	[0x1f4aa, 0x1f4aa, 2],
	[0x1f574, 0x1f575, 2],
	[0x1f57a, 0x1f57a, 2],
	[0x1f590, 0x1f590, 2],
	[0x1f595, 0x1f596, 2],
	[0x1f645, 0x1f647, 2],
	[0x1f64b, 0x1f64f, 2],
	[0x1f6a3, 0x1f6a3, 2],
	[0x1f6b4, 0x1f6b6, 2],
	[0x1f6c0, 0x1f6c0, 2],
	[0x1f6cc, 0x1f6cc, 2],
	[0x1f90c, 0x1f90c, 2],
	[0x1f90f, 0x1f90f, 2],
	[0x1f918, 0x1f91f, 2],
	[0x1f926, 0x1f926, 2],
	[0x1f930, 0x1f939, 2],
	[0x1f93d, 0x1f93e, 2],
	[0x1f977, 0x1f977, 2],
	[0x1f9b5, 0x1f9b6, 2],
	[0x1f9b8, 0x1f9b9, 2],
	[0x1f9bb, 0x1f9bb, 2],
	[0x1f9cd, 0x1f9cf, 2],
	[0x1f9d1, 0x1f9dd, 2],
	[0x1fac3, 0x1fac5, 2],
	[0x1faf0, 0x1faf8, 2],
];

/** Where glibc's `wcwidth`, which tmux asks, differs from Bun's widths: soft hyphen, an unassigned one, a filler. */
const WCWIDTH: ReadonlyMap<number, number> = new Map([
	[0xad, 1],
	[0x2065, 1],
	[0xffa0, 0],
]);

export const ZWJ = 0x200d;
export const VS16 = 0xfe0f;
/** tmux drops U+3164 HANGUL FILLER. */
export const HANGUL_FILLER = 0x3164;

/** How many columns tmux gives a codepoint. */
export function tmuxWidth(codepoint: number): number {
	for (const [first, last, width] of TMUX_WIDTHS) if (codepoint >= first && codepoint <= last) return width;
	return WCWIDTH.get(codepoint) ?? Bun.stringWidth(String.fromCodePoint(codepoint));
}

type Jamo = "lead" | "vowel" | "tail" | undefined;

/** The part of a Hangul syllable a conjoining jamo is, as tmux tells them apart. */
function jamoOf(codepoint: number): Jamo {
	if ((codepoint >= 0x1100 && codepoint <= 0x115f) || (codepoint >= 0xa960 && codepoint <= 0xa97c)) return "lead";
	if ((codepoint >= 0x1160 && codepoint <= 0x11a7) || (codepoint >= 0xd7b0 && codepoint <= 0xd7c6)) return "vowel";
	if ((codepoint >= 0x11a8 && codepoint <= 0x11ff) || (codepoint >= 0xd7cb && codepoint <= 0xd7fb)) return "tail";
	return undefined;
}

/** Emoji that join a skin tone tmux saw before them (`utf8_should_combine`). */
const TONED = new Set([
	0x1f44b, 0x1f44c, 0x1f44d, 0x1f44e, 0x1f44f, 0x1f450, 0x1f466, 0x1f467, 0x1f468, 0x1f469, 0x1f46e, 0x1f470, 0x1f471,
	0x1f472, 0x1f473, 0x1f474, 0x1f475, 0x1f476, 0x1f477, 0x1f478, 0x1f47c, 0x1f481, 0x1f482, 0x1f485, 0x1f486, 0x1f487,
	0x1f4aa, 0x1f575, 0x1f57a, 0x1f590, 0x1f595, 0x1f596, 0x1f645, 0x1f646, 0x1f647, 0x1f64b, 0x1f64c, 0x1f64d, 0x1f64e,
	0x1f64f, 0x1f6b4, 0x1f6b5, 0x1f6b6, 0x1f926, 0x1f937, 0x1f938, 0x1f939, 0x1f93d, 0x1f93e, 0x1f9b5, 0x1f9b6, 0x1f9b8,
	0x1f9b9, 0x1f9cd, 0x1f9ce, 0x1f9cf, 0x1f9d1, 0x1f9d2, 0x1f9d3, 0x1f9d4, 0x1f9d5, 0x1f9d6, 0x1f9d7, 0x1f9d8, 0x1f9d9,
	0x1f9da, 0x1f9db, 0x1f9dc, 0x1f9dd, 0x1f9de, 0x1f9df,
]);

/** What tmux does with `codepoint` after a cell holding `before`. */
export type Joining =
	/** It goes into a cell of its own. */
	| "apart"
	/** It joins the cell before. */
	| "join"
	/** It joins the cell before, which becomes two columns wide if it was one. */
	| "widen"
	/** tmux drops it. */
	| "drop";

/**
 * How tmux joins `codepoint`, `width` columns wide, to the cell before the cursor: `before` holds its characters, a
 * blank its space; undefined at the start of a row.
 */
export function joining(codepoint: number, width: number, before: string | undefined): Joining {
	const zero = codepoint === ZWJ || codepoint === VS16 || width === 0;
	if (before === undefined) return zero ? "drop" : "apart";
	// tmux's `variation-selector-always-wide` is on unless the user turns it off.
	if (zero) return codepoint === VS16 ? "widen" : "join";
	const jamo = jamoOf(codepoint);
	const last = before.codePointAt(
		before.length - (before.length > 1 && before.charCodeAt(before.length - 1) >= 0xdc00 ? 2 : 1),
	)!;
	if (jamo === "lead") return "apart";
	if (jamo === "vowel") return jamoOf(last) === "lead" ? "join" : "drop";
	if (jamo === "tail") return jamoOf(last) === "vowel" ? "join" : "drop";
	const single = [...before].length === 1;
	if (single && codepoint >= 0x1f1e6 && codepoint <= 0x1f1ff && last >= 0x1f1e6 && last <= 0x1f1ff) return "widen";
	if (single && TONED.has(codepoint) && last >= 0x1f3fb && last <= 0x1f3ff) return "widen";
	return before.endsWith("\u200d") ? "join" : "apart";
}
