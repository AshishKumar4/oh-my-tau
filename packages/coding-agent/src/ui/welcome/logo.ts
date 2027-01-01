/**
 * Omoi's mark for terminals: a ring around a dot in half-blocks, painted with a
 * diagonal gradient from amber over coral to violet, the `omoi` wordmark, and
 * the intro animation (the gradient sweeping round while a highlight crosses
 * it).
 */
import type { ColorDepth } from "@oh-my-pi/pi-tui/theme/color";

/** Samples across a pixel, each way: one more than half covered is drawn. */
const SAMPLES = 5;

/** The ring around its dot, `rows` high and twice as many columns wide, two pixels a cell. */
export function ring(rows: number): string[] {
	const size = rows * 2;
	const radius = size / 2;
	const isInk = (x: number, y: number): boolean => {
		let covered = 0;
		for (let sample = 0; sample < SAMPLES ** 2; sample++) {
			const dx = x + ((sample % SAMPLES) + 0.5) / SAMPLES - radius;
			const dy = y + (Math.floor(sample / SAMPLES) + 0.5) / SAMPLES - radius;
			const from = Math.hypot(dx, dy) / radius;
			if (from <= 0.3 || (from >= 0.7 && from <= 1)) covered++;
		}
		return covered > SAMPLES ** 2 / 2;
	};
	return Array.from({ length: rows }, (_, row) =>
		Array.from({ length: size }, (_, x) => {
			const upper = isInk(x, row * 2);
			const lower = isInk(x, row * 2 + 1);
			return upper ? (lower ? "█" : "▀") : lower ? "▄" : " ";
		}).join(""),
	);
}

/** The logo beside the wordmark. */
export const LOGO: readonly string[] = ring(5);

/** Columns of {@link LOGO}. */
export const LOGO_WIDTH = 10;

/** The `omoi` wordmark in half-blocks, set beside the logo from its second row, and what of Omoi this is below it. */
export const WORDMARK: readonly string[] = ["▄▀▀▄ █▀▄▀▄ ▄▀▀▄ ▀", "▀▄▄▀ █ █ █ ▀▄▄▀ █"];
export const PRODUCT = "Agent";

/** Columns of {@link WORDMARK}. */
export const WORDMARK_WIDTH = 17;

/** Gradient stops along the diagonal (truecolor). */
const STOPS: readonly (readonly [number, number, number])[] = [
	[255, 192, 106],
	[255, 106, 94],
	[143, 92, 247],
];

/** The gradient on the 256-color palette. */
const RAMP_256 = [215, 209, 203, 168, 133, 98, 99];

/** Half-width of the highlight band along the diagonal. */
const SHINE_HALF_WIDTH = 0.18;

/** A white highlight band: `strength` in [0, 1] at diagonal position `pos`. */
export interface Shine {
	readonly strength: number;
	readonly pos: number;
}

/** Foreground SGR of the gradient at diagonal position `t` in [0, 1], under an optional highlight. */
export function gradientSgr(t: number, depth: ColorDepth, shine?: Shine): string {
	const intensity =
		shine && shine.strength > 0 ? Math.max(0, 1 - Math.abs(t - shine.pos) / SHINE_HALF_WIDTH) * shine.strength : 0;
	if (depth === "truecolor") {
		const at = t * (STOPS.length - 1);
		const i = Math.min(STOPS.length - 2, Math.floor(at));
		const f = at - i;
		const from = STOPS[i]!;
		const to = STOPS[i + 1]!;
		const channel = (c: number) => {
			const value = from[c]! + (to[c]! - from[c]!) * f;
			return Math.round(value + (255 - value) * intensity);
		};
		return `\x1b[38;2;${channel(0)};${channel(1)};${channel(2)}m`;
	}
	const index =
		intensity > 0.5
			? RAMP_256.length - 1
			: Math.min(RAMP_256.length - 1, Math.max(0, Math.floor(t * (RAMP_256.length - 1) + 0.5)));
	return `\x1b[38;5;${RAMP_256[index]}m`;
}

/** `art` painted with the gradient running top-left to bottom-right, shifted by `phase` (wrapping at 1). */
export function gradientArt(art: readonly string[], depth: ColorDepth, phase = 0, shine?: Shine): string[] {
	const width = Math.max(...art.map(row => row.length));
	const xSpan = Math.max(1, width - 1);
	const ySpan = Math.max(1, art.length - 1);
	const shift = ((phase % 1) + 1) % 1;
	return art.map((row, y) => {
		let out = "";
		for (let x = 0; x < row.length; x++) {
			const ch = row[x]!;
			if (ch === " ") {
				out += ch;
				continue;
			}
			const base = (x / xSpan + y / ySpan) / 2;
			out += `${gradientSgr(shift === 0 ? base : (base + shift) % 1, depth, shine)}${ch}\x1b[0m`;
		}
		return out;
	});
}

/** Length of the intro animation. */
export const INTRO_MS = 3000;
/** Full gradient turns the intro sweeps through. */
const INTRO_SWEEPS = 2.5;
/** Times the highlight crosses the logo during the intro. */
const INTRO_SHINE_PASSES = 3;

/** The logo at intro progress `progress` in [0, 1): an eased-out sweep and a fading highlight; at 1, the resting logo. */
export function introLogo(progress: number, depth: ColorDepth): string[] {
	if (progress >= 1) return gradientArt(LOGO, depth);
	const eased = 1 - (1 - progress) ** 3;
	const phase = ((((1 - eased) * INTRO_SWEEPS) % 1) + 1) % 1;
	const pos = (((progress * INTRO_SHINE_PASSES) % 1) + 1) % 1;
	return gradientArt(LOGO, depth, phase, { strength: (1 - eased) ** 1.5, pos });
}
