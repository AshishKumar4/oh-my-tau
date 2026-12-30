/**
 * The alternate screen drawn by changed columns only: each screen must look, cell by cell, as the same frame drawn
 * whole on a terminal that showed nothing before, in kitty's VT core and in a real tmux.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Cell, KittyTerminal } from "kitty-vt-wasm";
import { Vt } from "./vt";

/** How a cell looks: a blank shows only what colors and marks a blank; a link counts by its target. */
function look(term: KittyTerminal, cell: Cell | null): string {
	if (!cell) return "";
	const isBlank = (cell.ch === "" || cell.ch === " ") && cell.combining.length === 0;
	const marked = cell.underline > 0 || cell.strikethrough;
	const link = cell.hyperlinkId === 0 ? "" : JSON.stringify(term.hyperlink(cell.hyperlinkId));
	return JSON.stringify([
		isBlank ? " " : cell.ch + cell.combining.join(""),
		cell.bg,
		cell.reverse,
		cell.strikethrough,
		cell.underline,
		marked ? cell.decorationFg : null,
		link,
		cell.wide,
		cell.wideTrail,
		isBlank && !cell.reverse ? null : cell.fg,
		isBlank ? null : [cell.bold, cell.dim, cell.italic, cell.blink],
	]);
}

function looks(term: KittyTerminal): string[] {
	const out: string[] = [];
	for (let y = 0; y < term.rows; y++)
		for (let x = 0; x < term.columns; x++) out.push(`${y},${x} ${look(term, term.cell(x, y))}`);
	return out;
}

/** Writes the frame on a terminal of its own that showed nothing before: every row drawn whole. */
function wholeOn(columns: number, rows: number, frame: readonly string[]): Vt {
	const vt = new Vt({ columns, rows });
	vt.present({ viewport: [], fullscreen: frame, cursor: null });
	return vt;
}

const show = (vt: Vt, frame: readonly string[]) => vt.present({ viewport: [], fullscreen: frame, cursor: null });

/** A small random source of its own, for sequences that come out the same each run. */
function random(seed: number): (below: number) => number {
	let state = seed >>> 0;
	return below => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * below);
	};
}

/** Text, some of it of a width terminals and tmux draw otherwise than counted: a skin tone, ☝, a soft hyphen. */
const TEXTS = [
	"a",
	"b",
	"xyz",
	" ",
	"   ",
	"漢",
	"字",
	"👩‍💻",
	"👨‍💻",
	"e\u0301",
	"e\u0300",
	"🇯🇵",
	"─",
	"é",
	"1",
	"👍🏽",
	"☝",
	"\u00ad",
	"\u200b",
];
const STYLES = [
	"\x1b[0m",
	"\x1b[m",
	"\x1b[1m",
	"\x1b[22m",
	"\x1b[2m",
	"\x1b[3m",
	"\x1b[31m",
	"\x1b[39m",
	"\x1b[38;5;208m",
	"\x1b[38;2;200;100;50m",
	"\x1b[41m",
	"\x1b[48;5;236m",
	"\x1b[48;2;10;20;30m",
	"\x1b[49m",
	"\x1b[4m",
	"\x1b[4:3m",
	"\x1b[58;5;1m",
	"\x1b[24m",
	"\x1b[7m",
	"\x1b[27m",
	"\x1b[9m",
	"\x1b[21m",
	"\x1b[6m",
	"\x1b[5m",
	"\x1b[25m",
	"\x1b]8;;https://a.example\x1b\\",
	"\x1b]8;;https://b.example\x07",
	"\x1b]8;;\x1b\\",
];

const ALL: Alphabet = { texts: TEXTS, styles: STYLES };
/**
 * What tmux 3.6 shows as written by any writer, the whole row too: no links, which it tells apart by each sequence
 * that opened one, so the same link opened twice captures as two; and no flags, which it leaves out written over the
 * first half of a wide character (`printf ' 漢xyz\r🇯🇵xyz'` shows `  xyz`).
 */
const TMUX: Alphabet = {
	texts: TEXTS.filter(text => !/[\u{1F1E6}-\u{1F1FF}]/u.test(text)),
	styles: STYLES.filter(style => !style.startsWith("\x1b]8;")),
};

/** A row as its pieces: text and escapes, each whole. */
type Row = readonly string[];

/** What rows are made of: text and styles. */
interface Alphabet {
	readonly texts: readonly string[];
	readonly styles: readonly string[];
}

function randomRow(next: (below: number) => number, columns: number, { texts, styles }: Alphabet): Row {
	return Array.from({ length: next(columns) }, () =>
		next(3) === 0 ? styles[next(styles.length)]! : texts[next(texts.length)]!,
	);
}

/** A row much as before: a piece changed, some added or taken from its end, a style changed, or new. */
function changedRow(next: (below: number) => number, row: Row, columns: number, alphabet: Alphabet): Row {
	const { texts, styles } = alphabet;
	const at = next(row.length + 1);
	switch (next(6)) {
		case 0:
			return row;
		case 1:
			return [...row.slice(0, at), texts[next(texts.length)]!, ...row.slice(at + next(2))];
		case 2:
			return [...row, ...(next(2) ? [styles[next(styles.length)]!] : []), texts[next(texts.length)]!];
		case 3:
			return row.slice(0, Math.max(0, row.length - 1 - next(4)));
		case 4:
			return [...row.slice(0, at), styles[next(styles.length)]!, ...row.slice(at + next(2))];
		default:
			return randomRow(next, columns, alphabet);
	}
}

/** A sequence of frames, each from the one before; now and then the rows move up, as text scrolls. */
function frames(seed: number, columns: number, rows: number, count: number, alphabet = ALL): string[][] {
	const next = random(seed);
	let frame: Row[] = Array.from({ length: rows }, () => randomRow(next, columns, alphabet));
	const out = [frame];
	for (let at = 1; at < count; at++) {
		frame =
			next(5) === 0
				? [...frame.slice(1), randomRow(next, columns, alphabet)]
				: frame.map(row => changedRow(next, row, columns, alphabet));
		out.push(frame);
	}
	return out.map(each => each.map(row => row.join("")));
}

describe("the alternate screen drawn by changed columns", () => {
	it("looks as each frame drawn whole, over random sequences, cell by cell", () => {
		for (let seed = 1; seed <= 60; seed++) {
			const [columns, rows] = [12 + (seed % 23), 3 + (seed % 5)];
			const vt = new Vt({ columns, rows });
			for (const [at, frame] of frames(seed, columns, rows, 25).entries()) {
				show(vt, frame);
				const whole = wholeOn(columns, rows, frame);
				expect({ seed, at, looks: looks(vt.term) }).toEqual({ seed, at, looks: looks(whole.term) });
			}
		}
	}, 120_000);

	it("looks as frames drawn whole across a resize between two of them", () => {
		for (let seed = 100; seed < 120; seed++) {
			const vt = new Vt({ columns: 30, rows: 5 });
			const [first, second] = [frames(seed, 30, 5, 4), frames(seed + 1, 22, 7, 4)];
			for (const frame of first) show(vt, frame);
			vt.resize(22, 7);
			for (const [at, frame] of second.entries()) {
				show(vt, frame);
				expect({ seed, at, looks: looks(vt.term) }).toEqual({ seed, at, looks: looks(wholeOn(22, 7, frame).term) });
			}
		}
	});

	it.each([
		["a wide character at the cut", "ab漢cd", "ab字cd", "字", "ab"],
		["a joined emoji at the cut", "x👩‍💻y", "x👨‍💻y", "👨‍💻", "x"],
		["a combining mark that changes", "ze\u0301z", "ze\u0300z", "e\u0300", "z"],
		[
			"a color going on past the cut",
			"\x1b[31mhello world\x1b[0m",
			"\x1b[31mhello wOrld\x1b[0m",
			"\x1b[31mO",
			"hello",
		],
		["a style that differs only at the end", "abc\x1b[41m   \x1b[0m", "abc   ", "\x1b[K", "abc"],
		[
			"a link going on past the cut",
			"\x1b]8;;https://a.example\x1b\\see here\x1b]8;;\x1b\\",
			"\x1b]8;;https://a.example\x1b\\see there\x1b]8;;\x1b\\",
			"https://a.example",
			"see",
		],
		[
			"a curly underline going on past the cut",
			"\x1b[4:3mtypo here\x1b[0m",
			"\x1b[4:3mtypo HERE\x1b[0m",
			"4:3",
			"typo",
		],
	])("sends only what changed, with %s", (_, before, after, sent, kept) => {
		const columns = 40;
		const vt = new Vt({ columns, rows: 2 });
		show(vt, [`${"\x1b[48;5;236m"}${" ".repeat(20)}\x1b[0m${before}`, "dock"]);
		const mark = vt.writes.length;
		show(vt, [`${"\x1b[48;5;236m"}${" ".repeat(20)}\x1b[0m${after}`, "dock"]);
		const bytes = vt.since(mark);
		expect(bytes).toContain(sent);
		expect(bytes).not.toContain(kept);
		expect(bytes).not.toContain(" ".repeat(20));
		expect(looks(vt.term)).toEqual(
			looks(wholeOn(columns, 2, [`\x1b[48;5;236m${" ".repeat(20)}\x1b[0m${after}`, "dock"]).term),
		);
	});

	it("closes a link opened within a grapheme, before a mark that joins it, where what is drawn ends", () => {
		const link = "\x1b]8;;https://a.example\x1b\\";
		const vt = new Vt({ columns: 20, rows: 2 });
		show(vt, [`ab ${link}\u200btext\x1b]8;;\x1b\\`, "dock"]);
		// The blank before the opener takes a color: what is drawn ends with the opener; the next row is drawn after it.
		const after = [`ab\x1b[41m \x1b[49m${link}\u200btext\x1b]8;;\x1b\\`, "dick"];
		show(vt, after);
		expect(looks(vt.term)).toEqual(looks(wholeOn(20, 2, after).term));
	});

	it("draws from before a grapheme whose width a terminal may draw otherwise: joined, or tmux's own", () => {
		for (const unsure of ["👍🏽", "☝", "a\u200d"]) {
			const vt = new Vt({ columns: 20, rows: 1 });
			show(vt, [`ab${unsure} v1`]);
			const mark = vt.writes.length;
			show(vt, [`ab${unsure} v2`]);
			expect(vt.since(mark)).toContain(`${unsure} v2`);
			expect(vt.since(mark)).not.toContain("ab");
		}
	});

	it("draws from a character of ambiguous width on, which a terminal set so draws wide", () => {
		// Box lines, arrows, Greek and accented letters: narrow here and in tmux, wide where the terminal says so.
		for (const ambiguous of ["─", "→", "α", "é"]) {
			const vt = new Vt({ columns: 20, rows: 1 });
			show(vt, [`a${ambiguous}v1`]);
			const mark = vt.writes.length;
			show(vt, [`a${ambiguous}v2`]);
			expect(vt.since(mark)).toContain(`${ambiguous}v2`);
			expect(vt.since(mark)).not.toContain("a");
		}
	});

	it("draws a row whole whose style the state cannot tell, such as a font", () => {
		const vt = new Vt({ columns: 20, rows: 1 });
		show(vt, ["\x1b[11mfancy\x1b[10m text 1"]);
		const mark = vt.writes.length;
		show(vt, ["\x1b[11mfancy\x1b[10m text 2"]);
		expect(vt.since(mark)).toContain("\x1b[11mfancy");
	});

	it("keeps a double underline, as SGR 21 makes it, and a rapid blink", () => {
		for (const [style, off] of [
			["\x1b[21m", "\x1b[24m"],
			["\x1b[6m", "\x1b[25m"],
		]) {
			const vt = new Vt({ columns: 20, rows: 1 });
			const before = `${style}marked${off} plain`;
			show(vt, [before]);
			const after = `${style}marked${off} plain!`;
			show(vt, [after]);
			// Only what was added is drawn, and the row looks as drawn whole.
			expect(looks(vt.term)).toEqual(looks(wholeOn(20, 1, [after]).term));
			const mark = vt.writes.length;
			show(vt, [`${style}marked plain!`]);
			expect(vt.since(mark)).toContain(style);
			expect(looks(vt.term)).toEqual(looks(wholeOn(20, 1, [`${style}marked plain!`]).term));
		}
	});

	it("sends nothing for a row that looks the same, written another way", () => {
		const vt = new Vt({ columns: 20, rows: 2 });
		show(vt, ["\x1b[31mred\x1b[0m text  ", "ab"]);
		const mark = vt.writes.length;
		show(vt, ["\x1b[31mre\x1b[31md\x1b[0m text", "ab"]);
		expect(vt.since(mark)).not.toMatch(/re|d|text/);
	});
});

/** The viewport of the main screen, drawn on a terminal of its own that showed nothing before: every row whole. */
function inlineWholeOn(columns: number, rows: number, viewport: readonly string[], sync: boolean): Vt {
	const vt = new Vt({ columns, rows, sync });
	vt.present({ viewport, cursor: null });
	return vt;
}

describe("the main screen's viewport drawn by changed columns", () => {
	it.each([
		["with synchronized output, row by row", true],
		["without it, its rows shifted into place", false],
	])(
		"looks as each frame drawn whole, over random sequences, cell by cell, %s",
		(_, sync) => {
			for (let seed = 300; seed < 340; seed++) {
				const [columns, rows] = [12 + (seed % 23), 3 + (seed % 5)];
				const vt = new Vt({ columns, rows, sync });
				for (const [at, viewport] of frames(seed, columns, rows, 25).entries()) {
					vt.present({ viewport, cursor: null });
					const whole = inlineWholeOn(columns, rows, viewport, sync);
					expect({ seed, at, looks: looks(vt.term) }).toEqual({ seed, at, looks: looks(whole.term) });
				}
			}
		},
		120_000,
	);

	it.each([
		["with synchronized output", true],
		["without it", false],
	])("streams a reply taller than the screen, %s: what shows is the frame drawn whole", (_, sync) => {
		for (let seed = 400; seed < 410; seed++) {
			const [columns, rows] = [14 + (seed % 9), 4];
			const next = random(seed);
			const vt = new Vt({ columns, rows, sync });
			const lines: Row[] = [[]];
			for (let at = 0; at < 40; at++) {
				// A word more on the last line, or a new line: the reply grows below the rows that scrolled away.
				const last = lines.at(-1)!;
				if (next(4) === 0 || last.length > columns / 3) lines.push(randomRow(next, columns / 3, ALL).slice(0, 2));
				else
					lines[lines.length - 1] = [
						...last,
						...(next(3) === 0 ? [STYLES[next(STYLES.length)]!] : []),
						TEXTS[next(TEXTS.length)]!,
					];
				const viewport = [...lines.map(line => line.join("")), "dock"];
				vt.present({ viewport, cursor: null });
				const whole = inlineWholeOn(columns, rows, viewport, sync);
				expect({ seed, at, looks: looks(vt.term) }).toEqual({ seed, at, looks: looks(whole.term) });
			}
		}
	});

	it("sends only the words a streamed line gained, and a typed key alone", () => {
		// The prompt's box lines are of ambiguous width: a terminal that answered it draws them narrow.
		const vt = new Vt({ columns: 60, rows: 4, ambiguousNarrow: () => true });
		const prompt = "\x1b[38;2;141;148;163m╰─ \x1b[39m\x1b[38;2;229;229;231m";
		vt.present({ viewport: ["\x1b[1mThe answer\x1b[22m so far", "", `${prompt}hel\x1b[39m`], cursor: null });
		let mark = vt.writes.length;
		vt.present({ viewport: ["\x1b[1mThe answer\x1b[22m so far and more", "", `${prompt}hel\x1b[39m`], cursor: null });
		expect(vt.since(mark)).toContain(" and more");
		expect(vt.since(mark)).not.toContain("so far");
		mark = vt.writes.length;
		vt.present({
			viewport: ["\x1b[1mThe answer\x1b[22m so far and more", "", `${prompt}hell\x1b[39m`],
			cursor: null,
		});
		expect(vt.since(mark)).toContain("l");
		expect(vt.since(mark)).not.toContain("hel");
		expect(looks(vt.term)).toEqual(
			looks(
				inlineWholeOn(60, 4, ["\x1b[1mThe answer\x1b[22m so far and more", "", `${prompt}hell\x1b[39m`], true).term,
			),
		);
	});
});

describe.skipIf(!Bun.which("tmux"))("the alternate screen drawn by changed columns, in tmux", () => {
	it("looks in tmux as the last frame drawn whole", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cells-"));
		const env = { PATH: Bun.env.PATH ?? "", HOME: dir, TMUX_TMPDIR: dir, TERM: "xterm-256color", LANG: "C.UTF-8" };
		const tmux = async (...args: string[]) => {
			const child = Bun.spawn(["tmux", "-L", "cells", "-f", "/dev/null", ...args], { env, stdout: "pipe" });
			const [out] = await Promise.all([new Response(child.stdout).text(), child.exited]);
			return out;
		};
		/** What tmux shows of `bytes`, written by a program to a pane `columns` by `rows`. */
		const shown = async (name: string, bytes: string, columns: number, rows: number) => {
			const file = path.join(dir, name);
			fs.writeFileSync(file, bytes);
			const program = `stty raw -echo; cat ${file}; tmux wait-for -S ${name}; exec sleep 600`;
			await tmux("new-session", "-d", "-s", name, "-x", String(columns), "-y", String(rows), "sh", "-c", program);
			await tmux("wait-for", name);
			// Read back cell by cell: tmux keeps apart what looks alike (a blank written or cleared, a color no mark
			// shows), so its capture is drawn again where how cells look can be told.
			const lines = (await tmux("capture-pane", "-p", "-e", "-t", `=${name}:`)).split("\n").slice(0, rows);
			const term = KittyTerminal.createSync({ columns, rows, scrollback: 0 });
			term.write(lines.map((line, y) => `\x1b[${y + 1};1H${line}`).join(""));
			return looks(term);
		};
		try {
			for (let seed = 200; seed < 212; seed++) {
				const [columns, rows] = [16 + (seed % 19), 3 + (seed % 4)];
				const vt = new Vt({ columns, rows });
				const sequence = frames(seed, columns, rows, 20, TMUX);
				for (const frame of sequence) show(vt, frame);
				const whole = wholeOn(columns, rows, sequence.at(-1)!);
				const [changed, drawn] = await Promise.all([
					shown(`changed${seed}`, vt.writes.join(""), columns, rows),
					shown(`whole${seed}`, whole.writes.join(""), columns, rows),
				]);
				expect({ seed, screen: changed }).toEqual({ seed, screen: drawn });
			}
			// tmux 3.6 draws a skin tone after its emoji in a cell of its own, ☝ wide, a soft hyphen narrow: a digit
			// changed after them goes where tmux has it.
			for (const [at, unsure] of ["👍🏽", "☝", "a\u00adb"].entries()) {
				const vt = new Vt({ columns: 20, rows: 1 });
				show(vt, [`prefix${unsure} v1`]);
				show(vt, [`prefix${unsure} v2`]);
				const whole = wholeOn(20, 1, [`prefix${unsure} v2`]);
				const [changed, drawn] = await Promise.all([
					shown(`unsure${at}`, vt.writes.join(""), 20, 1),
					shown(`unsureWhole${at}`, whole.writes.join(""), 20, 1),
				]);
				expect({ unsure, screen: changed }).toEqual({ unsure, screen: drawn });
			}
			const changes: [string, string][] = [
				["a─b v1 tail", "a─b v2 tail"],
				["x1 ─ after", "x2 ─ after"],
				["→ middle 1 end", "→ middle 2 end"],
				["ab ─ cd", "ab é cd"],
				["é─→ one", "é─→ two"],
			];
			// A terminal that answered that it draws them narrow, as tmux does by default: only what changed is drawn,
			// and it goes where the whole row puts it.
			for (const [at, [before, after]] of changes.entries()) {
				const vt = new Vt({ columns: 20, rows: 1, ambiguousNarrow: () => true });
				show(vt, [before]);
				const mark = vt.writes.length;
				show(vt, [after]);
				// None of them before what changed is drawn again.
				const first = [...after].findIndex((char, column) => char !== [...before][column]);
				for (const char of [...after].slice(0, first).filter(char => "─→é".includes(char)))
					expect(vt.since(mark)).not.toContain(char);
				const [changed, drawn] = await Promise.all([
					shown(`narrow${at}`, vt.writes.join(""), 20, 1),
					shown(`narrowWhole${at}`, wholeOn(20, 1, [after]).writes.join(""), 20, 1),
				]);
				expect({ after, screen: changed }).toEqual({ after, screen: drawn });
			}
			// A terminal that draws characters of ambiguous width wide, as tmux does when told so: what changed before
			// one, after one, or in place of one, goes where the whole row puts it.
			await tmux("set-option", "-s", "codepoint-widths", "U+2500=2,U+2192=2,U+00E9=2");
			for (const [at, [before, after]] of changes.entries()) {
				const vt = new Vt({ columns: 20, rows: 1 });
				show(vt, [before]);
				show(vt, [after]);
				const whole = wholeOn(20, 1, [after]);
				const [changed, drawn] = await Promise.all([
					shown(`wide${at}`, vt.writes.join(""), 20, 1),
					shown(`wideWhole${at}`, whole.writes.join(""), 20, 1),
				]);
				expect({ after, screen: changed }).toEqual({ after, screen: drawn });
			}
			// What a wide one moves into the last column, which holds what came last there: the row's end drawn again.
			const edge = new Vt({ columns: 10, rows: 1 });
			show(edge, ["abcdef─g1Z"]);
			show(edge, ["abcdef─g2Z"]);
			const [changed, drawn] = await Promise.all([
				shown("edge", edge.writes.join(""), 10, 1),
				shown("edgeWhole", wholeOn(10, 1, ["abcdef─g2Z"]).writes.join(""), 10, 1),
			]);
			expect(changed).toEqual(drawn);
		} finally {
			await tmux("kill-server");
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);
});
