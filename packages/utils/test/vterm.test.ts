import { describe, expect, test } from "bun:test";
import { Terminal } from "../src/vterm";

interface Snapshot {
	lines: string[];
	wraps: boolean[];
	length: number;
	baseY: number;
	viewportY: number;
	cursorX: number;
	cursorY: number;
}

function snapshot(terminal: Terminal): Snapshot {
	const buffer = terminal.buffer.active;
	return {
		lines: Array.from({ length: buffer.length }, (_, row) => buffer.getLine(row)?.translateToString(true) ?? ""),
		wraps: Array.from({ length: buffer.length }, (_, row) => buffer.getLine(row)?.isWrapped ?? false),
		length: buffer.length,
		baseY: buffer.baseY,
		viewportY: buffer.viewportY,
		cursorX: buffer.cursorX,
		cursorY: buffer.cursorY,
	};
}

function screen(lines: string[], cursorX: number, cursorY: number, wrapped: number[] = [], baseY = 0): Snapshot {
	return {
		lines,
		wraps: lines.map((_, row) => wrapped.includes(row)),
		length: lines.length,
		baseY,
		viewportY: baseY,
		cursorX,
		cursorY,
	};
}

async function write(terminal: Terminal, data: string | Uint8Array): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	terminal.write(data, resolve);
	await promise;
}

describe("vterm xterm-compatible golden streams", () => {
	test("wraps command output and preserves physical-line metadata", async () => {
		const terminal = new Terminal({ cols: 8, rows: 3, scrollback: 5, allowProposedApi: true });
		await write(terminal, "command output wraps");
		expect(snapshot(terminal)).toEqual(screen(["command ", "output w", "raps"], 4, 2, [1, 2]));
	});

	test("consumes SGR while retaining palette and rendition cell data", async () => {
		const terminal = new Terminal({ cols: 12, rows: 3, scrollback: 5, allowProposedApi: true });
		await write(terminal, "\x1b[31mred\x1b[0m \x1b[1;34mbold\x1b[0m\r\n");
		expect(snapshot(terminal)).toEqual(screen(["red bold", "", ""], 0, 1));
		const line = terminal.buffer.active.getLine(0)!;
		expect(line.getCell(0)!.isFgPalette()).toBe(true);
		expect(line.getCell(0)!.getFgColor()).toBe(1);
		expect(line.getCell(4)!.isBold()).toBe(1);
		expect(line.getCell(4)!.getFgColor()).toBe(4);
	});

	test("carriage return overwrites progress in place", async () => {
		const terminal = new Terminal({ cols: 12, rows: 3, scrollback: 5 });
		await write(terminal, "Progress 10%\rProgress 90%");
		expect(snapshot(terminal)).toEqual(screen(["Progress 90%", "", ""], 12, 0));
	});

	test("enters, draws, and restores the alternate screen", async () => {
		const terminal = new Terminal({ cols: 10, rows: 3, scrollback: 5 });
		await write(terminal, "shell\r\n");
		await write(terminal, "\x1b[?1049h\x1b[2J\x1b[Htop\r\nmid\r\nbot");
		expect(snapshot(terminal)).toEqual(screen(["top", "mid", "bot"], 3, 2));
		await write(terminal, "\x1b[?1049l");
		expect(snapshot(terminal)).toEqual(screen(["shell", "", ""], 0, 1));
	});

	test("the alternate screen drops the margins, but keeps them as tmux does", async () => {
		const lines = "\x1b[2;3r\x1b[?1049h\x1b[H1\r\n2\r\n3\r\n4\r\n5";
		const xterm = new Terminal({ cols: 4, rows: 4, scrollback: 0 });
		await write(xterm, lines);
		expect(snapshot(xterm).lines).toEqual(["2", "3", "4", "5"]);
		const tmux = new Terminal({ cols: 4, rows: 4, scrollback: 0, emulate: "tmux" });
		await write(tmux, lines);
		expect(snapshot(tmux).lines).toEqual(["1", "4", "5", ""]);
	});

	test("a terminal of a picture goes on from the one it takes the place of", async () => {
		const size = { cols: 6, rows: 2, scrollback: 0 };
		const first = new Terminal(size);
		// A rendition saved with the cursor, then half a character.
		await write(first, "\x1b[2;3H\x1b[48;5;17m\x1b7\x1b[0m\x1b[H");
		await write(first, new Uint8Array([0xe7]));
		const second = new Terminal(size);
		second.continueFrom(first);
		await write(second, new Uint8Array([0x95, 0x8c]));
		expect(second.buffer.active.getLine(0)!.translateToString(true)).toBe("界");
		// Half a sequence.
		await write(second, "\x1b[3");
		const third = new Terminal(size);
		third.continueFrom(second);
		await write(third, "1mX\x1b8Y");
		const top = third.buffer.active.getLine(0)!.getCell(0)!;
		expect([top.getChars(), top.getFgColor()]).toEqual(["X", 1]);
		const saved = third.buffer.active.getLine(1)!.getCell(2)!;
		expect([saved.getChars(), saved.getBgColor()]).toEqual(["Y", 17]);
		// After a gap, what only half came is gone: the rest is text.
		const resumed = new Terminal(size);
		const paused = new Terminal(size);
		await write(paused, "\x1b[3");
		resumed.continueFrom(paused, true);
		await write(resumed, "1mX");
		expect(resumed.buffer.active.getLine(0)!.translateToString(true)).toBe("1mX");
	});

	test("tells of OSC and DCS strings up to a length; a BEL ends an OSC, and is a byte of a DCS", async () => {
		const terminal = new Terminal({ cols: 10, rows: 2, scrollback: 0 });
		const strings: string[] = [];
		terminal.onString((kind, body) => strings.push(`${kind}:${body}`), 20);
		await write(terminal, "\x1b]52;c;eA==\x07\x1bPtmux;\x1b\x1b]0;t\x07\x1b\\");
		await write(terminal, `\x1b]0;${"x".repeat(30)}\x1b\\ok`);
		expect(strings).toEqual(["osc:52;c;eA==", "dcs:tmux;\x1b\x1b]0;t\x07"]);
		expect(terminal.buffer.active.getLine(0)!.translateToString(true)).toBe("ok");
	});

	test("evicts scrollback at the configured line limit", async () => {
		const terminal = new Terminal({ cols: 6, rows: 3, scrollback: 2 });
		await write(terminal, "1\r\n2\r\n3\r\n4\r\n5\r\n6");
		expect(snapshot(terminal)).toEqual(screen(["2", "3", "4", "5", "6"], 1, 2, [], 2));
	});

	test("wraps a wide grapheme before the right boundary", async () => {
		const terminal = new Terminal({ cols: 5, rows: 3, scrollback: 3 });
		await write(terminal, new Uint8Array([0x31, 0x32, 0x33, 0x34, 0xe7]));
		await write(terminal, new Uint8Array([0x95, 0x8c, 0x5a]));
		expect(snapshot(terminal)).toEqual(screen(["1234", "界Z", ""], 3, 1, [1]));
	});

	test("reflows wrapped lines across successive resizes", async () => {
		const terminal = new Terminal({ cols: 6, rows: 3, scrollback: 5 });
		await write(terminal, "abcdefGHIJK\r\nlast");
		expect(snapshot(terminal)).toEqual(screen(["abcdef", "GHIJK", "last"], 4, 2, [1]));
		terminal.resize(4, 4);
		expect(snapshot(terminal)).toEqual(screen(["abcd", "efGH", "IJK", "last"], 3, 3, [1, 2]));
		terminal.resize(8, 2);
		expect(snapshot(terminal)).toEqual(screen(["abcdefGH", "IJK", "last"], 3, 1, [1], 1));
	});

	test("does not convert unused screen rows into scrollback on resize", async () => {
		const terminal = new Terminal({ cols: 10, rows: 6, scrollback: 20 });
		await write(terminal, "top\r\nnext");
		terminal.resize(8, 3);
		expect(snapshot(terminal)).toEqual(screen(["top", "next", ""], 4, 1));
	});

	test("applies cursor edits inside a DEC scrolling region", async () => {
		const terminal = new Terminal({ cols: 8, rows: 4 });
		await write(terminal, "aaaa\r\nbbbb\r\ncccc\r\ndddd\x1b[2;4r\x1b[2;1H\x1b[LXX\x1b[4;1H\x1b[M");
		expect(snapshot(terminal)).toEqual(screen(["aaaa", "XX", "bbbb", ""], 0, 3));
	});

	test("ignores private and intermediate CSI sequences without a handler", async () => {
		const terminal = new Terminal({ cols: 8, rows: 3 });
		// DECSC at the origin: a mis-dispatched `CSI < u` / `CSI > 1 u` would restore it.
		await write(terminal, "\x1b7top\r\nmid");
		// Kitty keyboard pop/push/query, modifyOtherKeys, XTSMGRAPHICS, DECSCUSR.
		await write(terminal, "\x1b[<u\x1b[>1u\x1b[?u\x1b[>4;1m\x1b[?2;1;0S\x1b[0 q!");
		expect(snapshot(terminal)).toEqual(screen(["top", "mid!", ""], 4, 1));
		const cell = terminal.buffer.active.getLine(1)!.getCell(3)!;
		expect(cell.isBold()).toBe(0);
		expect(cell.isUnderline()).toBe(0);
		// The unprefixed identifiers keep their meaning.
		await write(terminal, "\x1b[u\x1b[1m*");
		expect(terminal.buffer.active.getLine(0)!.translateToString(true)).toBe("*op");
		expect(terminal.buffer.active.getLine(0)!.getCell(0)!.isBold()).toBe(1);
	});

	test("keeps ASCII bases joined to combining marks and keycap sequences", async () => {
		const terminal = new Terminal({ cols: 8, rows: 2 });
		await write(terminal, "xa\u0301y1\uFE0F\u20E3z");
		const line = terminal.buffer.active.getLine(0)!;
		expect(line.getCell(0)!.getChars()).toBe("x");
		expect(line.getCell(1)!.getChars()).toBe("a\u0301");
		expect(line.getCell(2)!.getChars()).toBe("y");
		expect(line.getCell(3)!.getChars()).toBe("1\uFE0F\u20E3");
		expect(line.getCell(5)!.getChars()).toBe("z");
		expect(terminal.buffer.active.cursorX).toBe(6);
	});

	test("attaches a combining mark from a later write to the previous cell", async () => {
		const terminal = new Terminal({ cols: 6, rows: 2 });
		await write(terminal, "aa");
		await write(terminal, "\u0301b");
		const line = terminal.buffer.active.getLine(0)!;
		expect(line.getCell(0)!.getChars()).toBe("a");
		expect(line.getCell(1)!.getChars()).toBe("a\u0301");
		expect(line.getCell(2)!.getChars()).toBe("b");
		expect(terminal.buffer.active.cursorX).toBe(3);
	});

	test("a retained line cannot alter live output after reflow", async () => {
		const terminal = new Terminal({ cols: 4, rows: 2 });
		await write(terminal, "\u00e9\u00e9\u00e9\u00e9");
		const retained = terminal.buffer.active.getLine(0)!;
		terminal.resize(5, 2);
		Reflect.set(retained.cells[0]!, "chars", "X");
		expect(terminal.buffer.active.getLine(0)!.translateToString(true)).toBe("\u00e9\u00e9\u00e9\u00e9");
	});
});
