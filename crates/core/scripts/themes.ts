// omp's own terminal themes as the colors of the omoi apps, which the core keeps (data/themes.json) and gives every app:
// bun crates/core/scripts/themes.ts > crates/core/data/themes.json
import { join } from "node:path";

const data = join(import.meta.dir, "../../../packages/tui/src/theme/data");
const themes: Record<string, any> = { dark: await Bun.file(join(data, "dark.json")).json(), light: await Bun.file(join(data, "light.json")).json(), ...(await Bun.file(join(data, "defaults.json")).json()) };

type RGB = [number, number, number];
const parse = (hex: string): RGB => [1, 3, 5].map(at => Number.parseInt(hex.slice(at, at + 2), 16)) as RGB;
const hex = (color: RGB): string => color.map(part => Math.round(part).toString(16).padStart(2, "0")).join("");
const mix = (a: RGB, b: RGB, share: number): RGB => a.map((part, at) => part + (b[at]! - part) * share) as RGB;
const luminance = (color: RGB): number => {
	const [r, g, b] = color.map(part => (part / 255 <= 0.04045 ? part / 255 / 12.92 : ((part / 255 + 0.055) / 1.055) ** 2.4)) as RGB;
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: RGB, b: RGB): number => {
	const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
	return (high + 0.05) / (low + 0.05);
};
/** `color`, moved toward the text color until it reads on `ground`. */
const readable = (color: RGB, ground: RGB, text: RGB, least: number): RGB => {
	for (let share = 0; share < 1; share += 0.06) if (contrast(mix(color, text, share), ground) >= least) return mix(color, text, share);
	return text;
};

/** The order `Tint` names (theme.rs). */
const result = Object.entries(themes).map(([name, theme]) => {
	const { vars = {}, colors, terminal = {} } = theme;
	const find = (value: unknown, fallback: string): RGB => {
		let found = value;
		for (let hops = 0; typeof found === "string" && !found.startsWith("#") && hops < 5; hops++) found = vars[found] ?? colors[found];
		return parse(typeof found === "string" && found.length === 7 ? found : fallback);
	};
	const isDark = luminance(find(terminal.background, name.startsWith("light") ? "#ffffff" : "#101014")) < 0.3;
	const page = find(terminal.background, isDark ? "#101014" : "#ffffff");
	const ink = readable(find(terminal.foreground, isDark ? "#ececf1" : "#17171a"), page, isDark ? [255, 255, 255] : [0, 0, 0], 11);
	const card = mix(page, ink, isDark ? 0.06 : 0.045);
	const on = (value: unknown, fallback: string, least = 4): string => hex(readable(find(value, fallback), card, ink, least));
	const ansi = (at: number, fallback: string) => on(terminal.ansi?.[at], fallback, 3.6);
	const of = (key: string, fallback: string, least?: number) => on(colors[key], fallback, least);
	return [
		name,
		isDark ? 1 : 0,
		[
			hex(page), hex(card), hex(mix(page, ink, isDark ? 0.115 : 0.085)), hex(mix(page, ink, isDark ? 0.15 : 0.13)), hex(ink),
			of("muted", "#a0a0a9", 5), of("dim", "#8d8d96", 3.4), of("accent", "#00b4ff", 3.6), of("success", "#3ecf8e", 3.6), of("error", "#ff6166", 3.6), of("warning", "#f5a524", 3.6),
			ansi(2, "#3ecf8e"), ansi(4, "#4ca1ff"), ansi(6, "#4ec9b0"), ansi(3, "#e1d22a"), ansi(5, "#b281d6"),
			ansi(10, "#89d281"), ansi(12, "#7cc0ff"), ansi(14, "#7de9eb"), ansi(11, "#ffd166"), ansi(13, "#e0b7ff"),
			of("mdHeading", "#febc38"), of("mdLink", "#4ca1ff"), of("mdCode", "#e0b7ff"), of("toolDiffAdded", "#89d281"), of("toolDiffRemoved", "#ff5c61"),
			of("syntaxKeyword", "#569cd6"), of("syntaxString", "#e5946f"), of("syntaxNumber", "#a7d48e"), of("syntaxType", "#4ec9b0"), of("syntaxFunction", "#e1dc8d"), of("syntaxVariable", "#98dbff"), of("syntaxComment", "#71a05c", 3), of("syntaxPunctuation", "#a0a0a9", 3),
			of("thinkingHigh", "#b281d6"), of("thinkingText", "#a0a0a9", 5),
		].join(""),
	];
});
console.log(`[\n${result.map(theme => JSON.stringify(theme)).join(",\n")}\n]`);
