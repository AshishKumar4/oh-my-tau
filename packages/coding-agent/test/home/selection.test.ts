/**
 * Selecting and copying in a pane open within the real Home (`omp home` on a PTY), against a real tmux: what the
 * terminal's clipboard gets through OSC 52, what the program gets of the mouse, and how smooth it is on a slow terminal.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { effect, signal } from "@oh-my-pi/pi-tui";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { Terminal } from "@oh-my-pi/pi-utils/vterm";
import { InputStream } from "../../src/home/input-stream";
import type { OpenWindow, PaneRef, ShownPane, WindowLayout } from "../../src/home/workspace";
import { PaneScreen, Selections } from "../../src/ui/apps/home/pane-screen";
import { WindowScreen } from "../../src/ui/apps/home/window-screen";
import { Home, Lab, Pty, showing, until } from "./lab";

const TEST_MS = 60_000;

const edge = (text: string) => text;

/**
 * A window of one pane, 40 by 5, whose picture the test replaces, or whose program another takes the place of, and
 * which notes what reaches its pane, and the pid it was sent for.
 */
function oneWindow(
	text: string,
): OpenWindow & { replace(text: string): void; respawn(text: string): void; got: string[]; pids: number[] } {
	let ref = { id: "%1", pid: 1 };
	let terminal = new Terminal({ cols: 40, rows: 5, scrollback: 10 });
	terminal.write(text);
	const version = signal(1);
	const paneOf = (shown: PaneRef): ShownPane => ({
		ref: shown,
		version,
		title: signal(""),
		get terminal() {
			return terminal;
		},
	});
	const layout = signal<WindowLayout>({
		layout: "c0de,40x5,0,0,1",
		visible: "c0de,40x5,0,0,1",
		zoomed: false,
		panes: [ref],
		active: ref,
	});
	const closed = Promise.withResolvers<void>();
	const got: string[] = [];
	const pids: number[] = [];
	const answer = { terminal: "@1", pane: ref, zoomed: false };
	const panes = signal<ReadonlyMap<string, ShownPane>>(new Map([[ref.id, paneOf(ref)]]));
	return {
		got,
		pids,
		replace(next) {
			terminal = new Terminal({ cols: 40, rows: 5, scrollback: 10 });
			terminal.write(next);
			version.set(version.peek() + 1);
		},
		respawn(next) {
			ref = { id: ref.id, pid: ref.pid + 1 };
			terminal = new Terminal({ cols: 40, rows: 5, scrollback: 10 });
			terminal.write(next);
			layout.set({ ...layout.peek(), panes: [ref], active: ref });
			panes.set(new Map([[ref.id, paneOf(ref)]]));
		},
		closed: closed.promise,
		layout,
		panes,
		keys: signal({ prefix: "C-b", repeatTime: 500 }),
		keyTable: async () => new Map(),
		sessionWindows: async () => [],
		async deliver(pane, typed) {
			for (const each of typed) {
				pids.push(pane.pid);
				got.push(
					each.kind === "mouse"
						? each.event.action
						: `${each.kind} ${each.kind === "key" ? each.name : each.text}`,
				);
			}
			return true;
		},
		run: async () => answer,
		select: async () => answer,
		resizePane: async () => answer,
		zoom: async () => answer,
		killPane: async () => answer,
		resize() {},
		takeRoom: async () => {},
		sizing: () => false,
		close() {
			got.push("closed");
			closed.resolve();
		},
	};
}

function streamOf(window: OpenWindow) {
	return new InputStream<WindowScreen>(
		() => window,
		() => {},
	);
}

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

	it("holds a press on a picture the pane has replaced until a frame of the new one went out, then takes it there", async () => {
		const theme = loadThemeSync("dark");
		const window = oneWindow("first picture");
		const copies: string[] = [];
		const screen = new WindowScreen(window, streamOf(window), new Selections(text => copies.push(text)));
		const left = { button: "left", mods: [] } as const;
		screen.view(40, 5, theme, edge);
		screen.commit();
		// A new picture comes; the frame of it has not gone out when the user presses.
		window.replace("second picture");
		screen.view(40, 5, theme, edge);
		screen.mouse({ ...left, action: "press", row: 0, col: 0 }, 0, 0);
		expect(screen.isHolding).toBe(true);
		screen.mouse({ ...left, action: "drag", row: 0, col: 5 }, 0, 5);
		screen.mouse({ ...left, action: "release", row: 0, col: 5 }, 0, 5);
		expect(copies).toEqual([]);
		screen.commit();
		expect(copies).toEqual(["second"]);
		expect(screen.isHolding).toBe(false);
	});

	it("keeps what is typed and pasted behind a press that waits for the new picture", async () => {
		const theme = loadThemeSync("dark");
		const window = oneWindow("");
		const screen = new WindowScreen(window, streamOf(window), new Selections(() => {}));
		const left = { button: "left", mods: [] } as const;
		screen.view(40, 5, theme, edge);
		screen.commit();
		window.replace("two fields\x1b[?1000h\x1b[?1006h");
		screen.view(40, 5, theme, edge);
		screen.mouse({ button: "none", mods: [], action: "move", row: 0, col: 1 }, 0, 1);
		// Motion holds nothing: the next click may be the sidebar's.
		expect(screen.isHolding).toBe(false);
		screen.mouse({ ...left, action: "press", row: 0, col: 5 }, 0, 5);
		screen.key({ id: "a", text: "a", kind: "press" });
		screen.paste("text");
		screen.mouse({ ...left, action: "release", row: 0, col: 5 }, 0, 5);
		await Bun.sleep(1);
		expect(window.got).toEqual([]);
		screen.commit();
		await Bun.sleep(1);
		expect(window.got).toEqual(["move", "press", "text a", "paste text", "release"]);
		// The user leaves before a frame of the next picture went out: all of it still reaches the pane, before it closes.
		window.got.length = 0;
		window.replace("a command that runs\x1b[?1000h\x1b[?1006h");
		screen.mouse({ ...left, action: "press", row: 0, col: 5 }, 0, 5);
		screen.mouse({ ...left, action: "release", row: 0, col: 5 }, 0, 5);
		screen.key({ id: "ctrl+c", kind: "press" });
		screen.close();
		await screen.closed;
		expect(window.got).toEqual(["press", "release", "key C-c", "closed"]);
	});

	it("sends what the user does on a frame to the program it showed, not one that took the pane over since", async () => {
		const theme = loadThemeSync("dark");
		const mouse = "\x1b[?1000h\x1b[?1006h";
		const window = oneWindow(`old program${mouse}`);
		const screen = new WindowScreen(window, streamOf(window), new Selections(() => {}));
		const left = { button: "left", mods: [] } as const;
		screen.view(40, 5, theme, edge);
		screen.commit();
		// Another program takes the pane over; a frame of it is drawn, and has not gone to the terminal yet.
		window.respawn(`new program${mouse}`);
		screen.view(40, 5, theme, edge);
		screen.mouse({ ...left, action: "press", row: 0, col: 1 }, 0, 1);
		screen.mouse({ ...left, action: "release", row: 0, col: 1 }, 0, 1);
		screen.key({ id: "a", text: "a", kind: "press" });
		await Bun.sleep(1);
		// The click on a program that is gone goes nowhere; what is typed is for it, which tmux refuses then.
		expect(window.got).toEqual(["text a"]);
		expect(window.pids).toEqual([1]);
		screen.commit();
		screen.mouse({ ...left, action: "press", row: 0, col: 1 }, 0, 1);
		screen.mouse({ ...left, action: "release", row: 0, col: 1 }, 0, 1);
		await Bun.sleep(1);
		expect(window.got).toEqual(["text a", "press", "release"]);
		expect(window.pids).toEqual([1, 2, 2]);
	});

	it("types into the active pane again after a command tmux refused, once a frame showed nothing changed", async () => {
		const theme = loadThemeSync("dark");
		const window = oneWindow("");
		window.run = async () => {
			throw new Error("can't find window: @9");
		};
		const screen = new WindowScreen(window, streamOf(window), new Selections(() => {}));
		let frames = 0;
		effect(() => {
			screen.view(40, 5, theme, edge);
			frames++;
		});
		screen.commit();
		const refused = screen.run("select-window -t @9");
		screen.key({ id: "a", text: "a", kind: "press" });
		await expect(refused.ran).rejects.toThrow("can't find window");
		// Typed behind it, as the user had it, it goes nowhere; the refusal asks for a frame, though tmux changed nothing.
		expect(frames).toBe(2);
		screen.commit();
		screen.key({ id: "b", text: "b", kind: "press" });
		await Bun.sleep(1);
		expect(window.got).toEqual(["text b"]);
	});

	it("copies the text the user saw, or nothing, when the program changes it just before the release", () => {
		const theme = loadThemeSync("dark");
		const terminal = new Terminal({ cols: 40, rows: 5, scrollback: 10 });
		terminal.write("rm one.txt\r\n");
		const pane: ShownPane = { ref: { id: "%1", pid: 1 }, version: signal(0), title: signal(""), terminal };
		const copies: string[] = [];
		const screen = new PaneScreen(pane, new Selections(text => copies.push(text)), () => {});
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
