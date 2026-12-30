/**
 * Selecting and copying in a pane open within the real Home (`omp home` on a PTY), against a real tmux: what the
 * terminal's clipboard gets through OSC 52, what the program gets of the mouse, and how smooth it is on a slow terminal.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { signal } from "@oh-my-pi/pi-tui";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { Terminal } from "@oh-my-pi/pi-utils/vterm";
import type { OpenPane } from "../../src/home/workspace";
import { PaneScreen, Selections } from "../../src/ui/apps/home/pane-screen";
import { Home, Lab, Pty, showing, until } from "./lab";

const TEST_MS = 60_000;

/** SGR mouse reports as a terminal sends them, at column `x`, row `y` of the screen, from 1; `mods` 8 for Alt. */
const press = (x: number, y: number, mods = 0) => `\x1b[<${mods};${x};${y}M`;
const drag = (x: number, y: number, mods = 0) => `\x1b[<${32 + mods};${x};${y}M`;
const release = (x: number, y: number, mods = 0) => `\x1b[<${mods};${x};${y}m`;
const click = (x: number, y: number) => press(x, y) + release(x, y);

/** Where `text` stands on the screen, as the mouse names it: column and row from 1; on a row of no wide characters. */
async function where(pty: Pty, text: string): Promise<{ x: number; y: number }> {
	const row = await until(() => pty.rows().findIndex(line => line.includes(text)) + 1, `${text} on the screen`);
	return { x: pty.rows()[row - 1]!.indexOf(text) + 1, y: row };
}

/** Home with a window running `program` from the size Home gives it, open on a terminal of `cols` x `rows`. */
async function opened(lab: Lab, program: string, cols = 60, rows = 20, rate?: number) {
	const size = ["-x", String(cols), "-y", String(rows)];
	await lab.tmux(["new-session", "-d", "-s", "work", "-n", "shown", ...size, "--", "sh", "-c", program]);
	const pty = new Pty(cols, rows, rate);
	const home = new Home(lab, pty);
	await home.listing("shown");
	await home.open();
	return { pty, home };
}

describe.skipIf(!Bun.which("tmux"))("selecting in a terminal within Home", () => {
	it(
		"copies a drag over a line wider than the pane as one line, and a wide character whole",
		async () => {
			await using lab = new Lab();
			// Written before Home opens: it comes with the first picture.
			const long = `start-${"x".repeat(100)}-end`;
			const { pty, home } = await opened(lab, `printf '%s\\nwide 日本語 here\\n' ${long}; read line`);
			await using _pty = pty;
			await using _home = home;
			const start = await where(pty, "start-");
			const wide = await where(pty, "wide ");
			// From the first character to the right half of 語, its columns 10 and 11.
			pty.type(press(start.x, start.y) + drag(start.x + 4, start.y) + drag(11, wide.y) + release(11, wide.y));
			await until(() => pty.copies.length > 0, "the copy");
			expect(pty.copies).toEqual([`${long}\nwide 日本語`]);
			await until(() => pty.sees("Copied 2 lines"), "what was copied told");
			// It stays shown until a key.
			expect(pty.marked(start.y - 1).length).toBeGreaterThan(0);
			pty.type("x");
			await until(() => pty.marked(start.y - 1).length === 0, "the selection let go of");
		},
		TEST_MS,
	);

	it(
		"selects a word with two clicks and its line with three, without the blanks after it",
		async () => {
			await using lab = new Lab();
			const { pty, home } = await opened(lab, "printf 'alpha beta-gamma delta   \\n'; read line");
			await using _pty = pty;
			await using _home = home;
			const word = await where(pty, "beta");
			pty.type(click(word.x + 1, word.y) + click(word.x + 1, word.y));
			await until(() => pty.copies.length === 1, "the word");
			// Apart from those two: a word with the second click, its line with the third.
			await Bun.sleep(600);
			pty.type(click(word.x + 1, word.y) + click(word.x + 1, word.y) + click(word.x + 1, word.y));
			await until(() => pty.copies.length === 3, "the line");
			expect(pty.copies).toEqual(["beta-gamma", "beta-gamma", "alpha beta-gamma delta"]);
		},
		TEST_MS,
	);

	it(
		"goes on into the history while the drag stays past the top edge",
		async () => {
			await using lab = new Lab();
			const { pty, home } = await opened(lab, "seq 1 200; read line");
			await using _pty = pty;
			await using _home = home;
			const last = await where(pty, "200");
			const top = Number(pty.rows()[0]);
			// From the end of the number five rows up, to the line above the pane, held there a while.
			const from = { x: 4, y: last.y - 5 };
			const pressed = Number(pty.rows()[from.y - 1]);
			pty.type(press(from.x, from.y) + drag(1, from.y - 1) + drag(1, 1));
			await Bun.sleep(600);
			pty.type(release(1, 1));
			await until(() => pty.copies.length > 0, "the copy");
			const numbers = pty.copies[0]!.split("\n").map(Number);
			expect(numbers.at(-1)).toBe(pressed);
			expect(numbers[0]).toBeLessThan(top - 3);
			expect(numbers).toEqual(numbers.map((_, at) => numbers[0]! + at));
		},
		TEST_MS,
	);

	it(
		"stays on its text while output moves it up the screen, and goes once its text changes",
		async () => {
			await using lab = new Lab();
			// A full screen; after the first Enter, lines of output; after the second, the line kept is erased: it is nine
			// lines up by then, as each Enter echoes one.
			const program =
				"seq 1 20; echo keep this line; read go; for i in 1 2 3 4 5 6; do echo out $i; sleep 0.1; done; read go; printf '\\033[9A\\033[2K'; read line";
			const { pty, home } = await opened(lab, program);
			await using _pty = pty;
			await using _home = home;
			const kept = await where(pty, "keep this line");
			pty.type(click(kept.x, kept.y) + click(kept.x, kept.y) + click(kept.x, kept.y));
			await until(() => pty.copies.length === 2, "the copies of the word and the line");
			expect(pty.copies).toEqual(["keep", "keep this line"]);
			// Typing in Home would let go of it: the Enter comes from another client of the user's.
			await lab.tmux(["send-keys", "-t", "=work:", "Enter"]);
			await until(() => pty.sees("out 6"), "the output");
			const moved = await where(pty, "keep this line");
			expect(moved.y).toBeLessThan(kept.y);
			await until(() => pty.marked(moved.y - 1).length > 0, "the selection on its line");
			expect(pty.marked(moved.y).length).toBe(0);
			await lab.tmux(["send-keys", "-t", "=work:", "Enter"]);
			await until(() => !pty.sees("keep this line"), "the line erased");
			await until(() => pty.marked(moved.y - 1).length === 0, "the selection gone with it");
		},
		TEST_MS,
	);

	it(
		"gives a program that asked for clicks its clicks, and selects with a drag, which it cannot use",
		async () => {
			await using lab = new Lab();
			const { pty, home } = await opened(
				lab,
				"printf 'clickable words here\\n\\033[?1000h\\033[?1006h'; exec cat -v",
			);
			await using _pty = pty;
			await using _home = home;
			const words = await where(pty, "clickable");
			pty.type(click(5, 6));
			await until(() => showing(lab, "=work:", "^[[<0;5;6M^[[<0;5;6m"), "the click in the program");
			// A key, and another button, while the first is still down: the program gets all of it in the order it came.
			pty.type(`${press(5, 6)}k${release(5, 6)}`);
			await until(() => showing(lab, "=work:", "^[[<0;5;6Mk^[[<0;5;6m"), "the key after the press");
			pty.type(`\r${press(7, 6)}\x1b[<2;9;6M\x1b[<2;9;6m`);
			await until(() => showing(lab, "=work:", "^[[<0;7;6M^[[<2;9;6M^[[<2;9;6m"), "both buttons");
			pty.type(`\r${press(7, 6)}\x1b[<64;9;6M${release(7, 6)}`);
			await until(() => showing(lab, "=work:", "^[[<0;7;6M^[[<64;9;6M^[[<0;7;6m"), "the wheel after the press");
			pty.type(press(words.x, words.y) + drag(words.x + 4, words.y) + release(words.x + 8, words.y));
			await until(() => pty.copies.length > 0, "the copy");
			expect(pty.copies).toEqual(["clickable"]);
			await Bun.sleep(200);
			expect(await showing(lab, "=work:", `;${words.y}M`)).toBe(false);
		},
		TEST_MS,
	);

	it(
		"gives a program that asked for drags the drag, and selects a block with Alt",
		async () => {
			await using lab = new Lab();
			const { pty, home } = await opened(
				lab,
				"printf 'one two three\\nfour five six\\n\\033[?1002h\\033[?1006h'; exec cat -v",
			);
			await using _pty = pty;
			await using _home = home;
			const one = await where(pty, "one");
			pty.type(press(one.x, one.y) + drag(one.x + 4, one.y) + release(one.x + 4, one.y));
			const y = one.y;
			await until(
				() => showing(lab, "=work:", `^[[<0;1;${y}M^[[<32;5;${y}M^[[<0;5;${y}m`),
				"the drag in the program",
			);
			// Alt: the block of columns 5 to 7 of both lines, the program none of it.
			pty.type(press(5, one.y, 8) + drag(7, one.y + 1, 8) + release(7, one.y + 1, 8));
			await until(() => pty.copies.length > 0, "the copy");
			expect(pty.copies).toEqual(["two\n fi"]);
			await Bun.sleep(200);
			expect(await showing(lab, "=work:", "<8;")).toBe(false);
			expect(await showing(lab, "=work:", "<40;")).toBe(false);
		},
		TEST_MS,
	);

	it(
		"gives a program that did not ask for the mouse nothing of it, and what is typed lets go of the selection",
		async () => {
			await using lab = new Lab();
			const { pty, home } = await opened(lab, "printf 'plain words here\\n'; exec cat -v");
			await using _pty = pty;
			await using _home = home;
			const words = await where(pty, "plain");
			pty.type(click(words.x, words.y) + click(8, 8) + `\x1b[<64;5;6M\x1b[<65;5;6M`);
			pty.type(press(words.x, words.y) + drag(words.x + 6, words.y) + release(words.x + 9, words.y));
			await until(() => pty.copies.length > 0, "the copy");
			expect(pty.copies).toEqual(["plain word"]);
			pty.type("typed\r");
			await until(() => showing(lab, "=work:", "typed"), "the typing");
			expect(await showing(lab, "=work:", "^[")).toBe(false);
			expect(pty.marked(words.y - 1)).toEqual([]);
		},
		TEST_MS,
	);

	it(
		"passes on what a program puts on the clipboard as tmux does: in its passthrough with allow-passthrough on",
		async () => {
			await using lab = new Lab();
			const write = (text: string) =>
				`printf '\\033Ptmux;\\033\\033]52;c;%s\\a\\033\\\\' $(printf '${text}' | base64)`;
			fs.writeFileSync(lab.path("tmux.conf"), "set -g allow-passthrough on\n");
			const { pty, home } = await opened(lab, `while read go; do ${write("from the program")}; done`);
			await using _pty = pty;
			await using _home = home;
			pty.type("\r");
			await until(() => pty.copies.length > 0, "the copy");
			expect(pty.copies).toEqual(["from the program"]);
			// A tmux before 3.3 has no such option, and passes on every passthrough, as Home does there.
			if (!(await lab.tmux(["show-options", "-g", "allow-passthrough"]).catch(() => ""))) return;
			// Turned off while the pane is open, tmux passes nothing on from then, and Home neither once tmux told it.
			await lab.tmux(["set-option", "-g", "allow-passthrough", "off"]);
			await Bun.sleep(2_500);
			pty.type("\r");
			await Bun.sleep(500);
			expect(pty.copies).toEqual(["from the program"]);
			await home.back();
			await home.open();
			pty.type("\r");
			await Bun.sleep(500);
			expect(pty.copies).toEqual(["from the program"]);
		},
		TEST_MS,
	);

	it("holds a press on a picture the pane has replaced until a frame of the new one went out, then takes it there", () => {
		const theme = loadThemeSync("dark");
		let terminal = new Terminal({ cols: 40, rows: 5, scrollback: 10 });
		terminal.write("first picture");
		const pane: OpenPane = {
			closed: Promise.withResolvers<void>().promise,
			version: signal(0),
			get terminal() {
				return terminal;
			},
			key: () => {},
			paste: () => {},
			mouse: () => {},
			resize: () => {},
			close: () => {},
			isPrefix: () => false,
			knowsPrefix: () => true,
			takeRoom: () => {},
			sizing: () => false,
		};
		const copies: string[] = [];
		const screen = new PaneScreen(pane, new Selections(text => copies.push(text)));
		const left = { button: "left", mods: [] } as const;
		screen.view(40, 5, theme);
		screen.commit();
		// A new picture comes; the frame of it has not gone out when the user presses.
		terminal = new Terminal({ cols: 40, rows: 5, scrollback: 10 });
		terminal.write("second picture");
		screen.view(40, 5, theme);
		screen.mouse({ ...left, action: "press", row: 0, col: 0 }, 0, 0);
		expect(screen.isHolding).toBe(true);
		screen.mouse({ ...left, action: "drag", row: 0, col: 5 }, 0, 5);
		screen.mouse({ ...left, action: "release", row: 0, col: 5 }, 0, 5);
		expect(copies).toEqual([]);
		screen.commit();
		expect(copies).toEqual(["second"]);
		expect(screen.isHolding).toBe(false);
	});

	it("keeps what is typed and pasted behind a press that waits for the new picture", () => {
		const theme = loadThemeSync("dark");
		let terminal = new Terminal({ cols: 40, rows: 5, scrollback: 10 });
		const got: string[] = [];
		const pane: OpenPane = {
			closed: Promise.withResolvers<void>().promise,
			version: signal(0),
			get terminal() {
				return terminal;
			},
			key: event => void got.push(`key ${event.id}`),
			paste: text => void got.push(`paste ${text}`),
			mouse: event => void got.push(event.action),
			resize: () => {},
			close: () => void got.push("closed"),
			isPrefix: () => false,
			knowsPrefix: () => true,
			takeRoom: () => {},
			sizing: () => false,
		};
		const screen = new PaneScreen(pane, new Selections(() => {}));
		const left = { button: "left", mods: [] } as const;
		screen.view(40, 5, theme);
		screen.commit();
		terminal = new Terminal({ cols: 40, rows: 5, scrollback: 10 });
		terminal.write("two fields\x1b[?1000h\x1b[?1006h");
		screen.view(40, 5, theme);
		screen.mouse({ button: "none", mods: [], action: "move", row: 0, col: 1 }, 0, 1);
		// Motion holds nothing: the next click may be the sidebar's.
		expect(screen.isHolding).toBe(false);
		screen.mouse({ ...left, action: "press", row: 0, col: 5 }, 0, 5);
		screen.key({ id: "a", text: "a", kind: "press" });
		screen.paste("text");
		screen.mouse({ ...left, action: "release", row: 0, col: 5 }, 0, 5);
		expect(got).toEqual([]);
		screen.commit();
		expect(got).toEqual(["move", "press", "key a", "paste text", "release"]);
		// The user leaves before a frame of the next picture went out: all of it still reaches the pane, before it closes.
		got.length = 0;
		terminal = new Terminal({ cols: 40, rows: 5, scrollback: 10 });
		terminal.write("a command that runs\x1b[?1000h\x1b[?1006h");
		screen.mouse({ ...left, action: "press", row: 0, col: 5 }, 0, 5);
		screen.mouse({ ...left, action: "release", row: 0, col: 5 }, 0, 5);
		screen.key({ id: "ctrl+c", kind: "press" });
		screen.close();
		expect(got).toEqual(["press", "release", "key ctrl+c", "closed"]);
	});

	it("copies the text the user saw, or nothing, when the program changes it just before the release", () => {
		const theme = loadThemeSync("dark");
		const terminal = new Terminal({ cols: 40, rows: 5, scrollback: 10 });
		terminal.write("rm one.txt\r\n");
		const pane: OpenPane = {
			closed: Promise.withResolvers<void>().promise,
			version: signal(0),
			terminal,
			key: () => {},
			paste: () => {},
			mouse: () => {},
			resize: () => {},
			close: () => {},
			isPrefix: () => false,
			knowsPrefix: () => true,
			takeRoom: () => {},
			sizing: () => false,
		};
		const copies: string[] = [];
		const screen = new PaneScreen(pane, new Selections(text => copies.push(text)));
		// Drawn, and gone to the terminal.
		const show = () => {
			screen.view(40, 5, theme);
			screen.commit();
		};
		const left = { button: "left", mods: [] } as const;
		show();
		screen.mouse({ ...left, action: "press", row: 0, col: 0 }, 0, 0);
		screen.mouse({ ...left, action: "drag", row: 0, col: 9 }, 0, 9);
		show();
		terminal.write("\x1b[Hrm all.txt");
		screen.mouse({ ...left, action: "release", row: 0, col: 9 }, 0, 9);
		expect(copies).toEqual(["rm one.txt"]);
		// What is there now is not what was copied, so nothing stays marked.
		expect(screen.view(40, 5, theme).rows[0]).toBe("\x1b[0mrm all.txt\x1b[0m");
		// A line that came in between was never seen.
		terminal.write("\x1b[2J\x1b[Hone\r\ntwo\r\nthree");
		show();
		screen.mouse({ ...left, action: "press", row: 0, col: 0 }, 0, 0);
		screen.mouse({ ...left, action: "drag", row: 1, col: 2 }, 1, 2);
		show();
		terminal.write("\x1b[2;1H\x1b[Lrm all.txt");
		screen.mouse({ ...left, action: "release", row: 2, col: 2 }, 2, 2);
		expect(copies).toEqual(["rm one.txt"]);
	});

	it(
		"draws a drag smoothly on a terminal that takes 100 KB a second",
		async () => {
			await using lab = new Lab();
			const { pty, home } = await opened(lab, "seq -f 'line %g of the history' 1 300; read line", 120, 41, 100_000);
			await using _pty = pty;
			await using _home = home;
			await where(pty, "line 300 of");
			const steps: number[] = [];
			const before = pty.received;
			// The window stands right of the whole sidebar and the empty column beside it.
			const left = 37;
			pty.type(press(left + 1, 5));
			for (let y = 6; y < 36; y++) {
				const started = performance.now();
				pty.type(drag(left + 20, y));
				// Looked for each millisecond: the time it takes, not the time between looks.
				while (!pty.marked(y - 1).includes(left + 18) && performance.now() - started < 5_000) await Bun.sleep(1);
				steps.push(performance.now() - started);
			}
			pty.type(release(left + 20, 35));
			await until(() => pty.copies.length > 0, "the copy");
			const sorted = [...steps].sort((a, b) => a - b);
			const bytes = (pty.received - before) / steps.length;
			console.log(
				`drag at 100 KB/s: median ${sorted[sorted.length >> 1]!.toFixed(1)} ms, slowest ${sorted.at(-1)!.toFixed(1)} ms, ${bytes.toFixed(0)} bytes a step`,
			);
			expect(sorted.at(-1)!).toBeLessThan(250);
		},
		TEST_MS,
	);
});
