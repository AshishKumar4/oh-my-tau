/**
 * Home's colors, taken from the theme as the iPhone app takes them (`scripts/themes.ts` of omp-ios): grounds between
 * the background of the terminal the theme was made for and its text, colors that read on them, and the color a name
 * always has (`Color.own`), so that a session looks the same on both.
 */
import { bgSgr, fgSgr } from "@oh-my-pi/pi-tui/theme/color";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { mixHex, relativeLuminance } from "@oh-my-pi/pi-utils";

/** Colors as `#rrggbb`. */
export interface Palette {
	readonly page: string;
	/** The sidebar's own ground, between the page and a card. */
	readonly side: string;
	readonly card: string;
	readonly raised: string;
	readonly ink: string;
	readonly quiet: string;
	readonly faint: string;
	readonly accent: string;
	readonly good: string;
	readonly bad: string;
	readonly attention: string;
	/** The colors names take, in the order of `Color.own`. */
	readonly hues: readonly string[];
	readonly fg: (hex: string) => string;
	readonly bg: (hex: string) => string;
}

function contrast(a: string, b: string): number {
	const [high, low] = [relativeLuminance(a) ?? 0, relativeLuminance(b) ?? 0].sort((x, y) => y - x) as [number, number];
	return (high + 0.05) / (low + 0.05);
}

/** `color`, moved toward `text` in the app's steps until it reads on `ground` at `least`. */
function readable(color: string, ground: string, text: string, least: number): string {
	for (let share = 0; share < 1; share += 0.06) {
		const mixed = mixHex(color, text, share);
		if (contrast(mixed, ground) >= least) return mixed;
	}
	return text;
}

const palettes = new WeakMap<Theme, Palette>();

/** The palette of `theme`, worked out once. */
export function paletteOf(theme: Theme): Palette {
	let palette = palettes.get(theme);
	if (!palette) {
		palette = derive(theme);
		palettes.set(theme, palette);
	}
	return palette;
}

function derive(theme: Theme): Palette {
	const { dark, depth } = theme;
	const page = theme.terminalHex("background") ?? (dark ? "#101014" : "#ffffff");
	const ink = readable(
		theme.terminalHex("foreground") ?? (dark ? "#ececf1" : "#17171a"),
		page,
		dark ? "#ffffff" : "#000000",
		11,
	);
	const card = mixHex(page, ink, dark ? 0.06 : 0.045);
	const on = (hex: string, least: number) => readable(hex, card, ink, least);
	const key = (name: string, fallback: string, least = 4) => on(theme.has(name) ? theme.hex(name) : fallback, least);
	const ansi = (slot: number, fallback: string) => on(theme.paletteHex(slot) ?? fallback, 3.6);
	const attention = key("warning", "#f5a524", 3.6);
	return {
		page,
		side: mixHex(page, ink, dark ? 0.03 : 0.022),
		card,
		raised: mixHex(page, ink, dark ? 0.115 : 0.085),
		ink,
		quiet: key("muted", "#a0a0a9", 5),
		faint: key("dim", "#8d8d96", 3.4),
		accent: key("accent", "#00b4ff", 3.6),
		good: key("success", "#3ecf8e", 3.6),
		bad: key("error", "#ff6166", 3.6),
		attention,
		hues: [
			ansi(12, "#7cc0ff"),
			ansi(11, "#ffd166"),
			ansi(5, "#b281d6"),
			ansi(6, "#4ec9b0"),
			ansi(10, "#89d281"),
			attention,
			ansi(13, "#e0b7ff"),
			ansi(4, "#4ca1ff"),
		],
		fg: hex => fgSgr(hex, depth),
		bg: hex => bgSgr(hex, depth),
	};
}

const MASK = (1n << 64n) - 1n;

/** The same number for the same name in every launch, as `String.stableHash` of the app gives it. */
export function stableHash(name: string): bigint {
	let hash = 14_695_981_039_346_656_037n;
	for (const byte of new TextEncoder().encode(name)) hash = ((hash ^ BigInt(byte)) * 1_099_511_628_211n) & MASK;
	// The last letters alone decide the low bits otherwise.
	hash ^= hash >> 33n;
	return ((hash * 0xff51_afd7_ed55_8ccdn) & MASK) >> 7n;
}

/** The color `name` always has. */
export function ownHue(palette: Palette, name: string): string {
	return palette.hues[Number(stableHash(name) % BigInt(palette.hues.length))]!;
}
