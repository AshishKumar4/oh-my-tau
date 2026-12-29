/**
 * Writes batches of terminal output drawn at random from what programs send a terminal of tmux-256color: cursor
 * moves, renditions, erasing, inserting and deleting, scroll regions, tabs, repeats, line drawing, wide characters,
 * the alternate screen. The same `seed` gives the same batches; Enter asks for each one.
 *
 *   sequences.ts <seed> <steps per batch>
 */
/** Steps of output for a screen of `columns` x `rows`, the same ones for the same `seed`. */
export function steps(seed: number, columns: number, rows: number): () => string {
	let state = seed >>> 0 || 1;
	const random = (n: number): number => {
		// xorshift32
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		state >>>= 0;
		return state % n;
	};
	const pick = <T>(items: readonly T[]): T => items[random(items.length)]!;
	return () => step(random, pick, columns, rows);
}

const TEXT = [
	"hello",
	"world ",
	"x",
	"abc def",
	"日本語",
	"한국",
	"🙂",
	"👍🏽",
	"e\u0301",
	"ﬁ",
	"→←",
	"a\tb",
	"wide全角",
	"  ",
	"0123456789",
];
const SGR = [
	"0",
	"1",
	"2",
	"3",
	"4",
	"4:2",
	"4:3",
	"4:4",
	"4:5",
	"5",
	"7",
	"8",
	"9",
	"21",
	"22",
	"23",
	"24",
	"25",
	"27",
	"28",
	"29",
	"53",
	"55",
	"31",
	"42",
	"93",
	"104",
	"39",
	"49",
	"38;5;208",
	"48;5;17",
	"38;2;10;200;30",
	"48;2;40;40;90",
	"58;5;196",
	"58;2;0;255;255",
	"59",
	"1;4;31",
	"0;7",
];
function step(
	random: (n: number) => number,
	pick: <T>(items: readonly T[]) => T,
	columns: number,
	rows: number,
): string {
	switch (random(26)) {
		case 0:
			return `\x1b[${random(rows) + 1};${random(columns) + 1}H`;
		case 1:
			return `\x1b[${random(5) + 1}${pick(["A", "B", "C", "D", "E", "F"])}`;
		case 2:
			return `\x1b[${random(columns) + 1}G`;
		case 3:
			return `\x1b[${random(rows) + 1}d`;
		case 4:
			return `\x1b[${pick(SGR)}m`;
		case 5:
		case 6:
		case 7:
			return pick(TEXT);
		case 8:
			return `\x1b[${random(3)}J`;
		case 9:
			return `\x1b[${random(3)}K`;
		case 10:
			return `\x1b[${random(10) + 1}X`;
		case 11:
			return `\x1b[${random(6) + 1}@`;
		case 12:
			return `\x1b[${random(6) + 1}P`;
		case 13:
			return `\x1b[${random(3) + 1}L`;
		case 14:
			return `\x1b[${random(3) + 1}M`;
		case 15: {
			const top = random(rows - 2) + 1;
			return `\x1b[${top};${top + random(rows - top) + 1}r`;
		}
		case 16:
			return pick(["\n", "\r\n", "\x1bM", "\x1bD", "\x1bE", "\x1b[S", "\x1b[2T"]);
		case 17:
			return pick(["\t", "\x1bH", "\x1b[g", "\x1b[3g", "\x1b[2Z", "\t\t"]);
		case 18:
			return `${pick(["x", "y", "-"])}\x1b[${random(8) + 1}b`;
		case 19:
			return pick(["\x1b(0lqqk\x1b(B", "\x1b)0\x0etqu\x0f", "\x1b(0x\x1b(B", "\x1b)0\x0emqj\x0fok"]);
		case 20:
			return pick(["\x1b7", "\x1b8", "\x1b[s", "\x1b[u"]);
		case 21:
			return pick(["\x1b[?7l", "\x1b[?7h", "\x1b[4h", "\x1b[4l", "\x1b[?6h", "\x1b[?6l"]);
		case 22:
			return pick(["\x1b[?1049h", "\x1b[?1049l", "\x1b[?47h", "\x1b[?47l"]);
		case 23:
			return "x".repeat(random(columns + 10));
		case 24:
			return pick(["\x1b[r", "\x1b[?25l", "\x1b[?25h", "\x1b[3 q", "\x1b[0 q"]);
		default:
			return `\x1b[${random(3)}S`;
	}
}
/** Margins and modes as each batch began, so that the next starts the same. */
export const BATCH_END = "\x1b[r\x1b[?6l\x1b[?7h\x1b[4l\x1b[0m";

if (import.meta.main) {
	const [seed = "1", count = "40"] = process.argv.slice(2);
	const next = steps(Number(seed), process.stdout.columns || 80, process.stdout.rows || 24);
	const batch = () => {
		let out = "";
		for (let at = 0; at < Number(count); at++) out += next();
		process.stdout.write(`${out}${BATCH_END}`);
	};
	process.stdin.setRawMode?.(true);
	// The first batch waits for Enter too: what a program set before Home saw it, such as a cursor saved with DECSC,
	// tmux does not tell.
	process.stdin.on("data", (data: Buffer) => {
		if (data.includes(0x03)) process.exit(0);
		if (data.includes(0x0d)) batch();
	});
}
