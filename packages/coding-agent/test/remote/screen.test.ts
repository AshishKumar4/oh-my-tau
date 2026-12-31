/**
 * A screen over the wire against tmux. A client that knows no terminal rebuilds each pane from the steps of a real
 * `omp remote stdio` alone. After each step of a program, its screen, cursor and history lines equal what
 * `capture-pane -e` writes, cell by cell: for real programs and generated output, and while it acknowledges late.
 */
import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type CellAttributes, type CellData, Terminal } from "@oh-my-pi/pi-utils/vterm";
import { columnsOf, tabsOf, writeCapture } from "../../src/home/tmux-picture";
import { ScreenEncoder, STYLES_AT_MOST } from "../../src/remote/screen";
import { capturesWholeRows, windowsTest } from "../home/tmux-at";
import { type Cell, type Line, ScreenClient } from "./screen-client";
import { CLI, type Frame, Frames, Home, Wire } from "./wire";

/** A client's link that goes nowhere: for steps a test hands to a client itself. */
class Silent extends Frames {
	send(): void {}

	protected async why(): Promise<string> {
		return "it is silent";
	}
}

const COLUMNS = 100;
const ROWS = 30;
const TEST_MS = 180_000;
const SEQUENCES = path.join(import.meta.dir, "..", "home", "fixtures", "sequences.ts");

/** The same cell to the eye and to a program reading it back: a blank is a blank, written or not. */
function described(chars: string, width: number, attrs: Readonly<CellAttributes>): string {
	const shown = Object.entries(attrs)
		.filter(([key, value]) => value && !(key.endsWith("Mode") && value === 0))
		.map(([key, value]) => (value === true ? key : `${key}=${value}`))
		.join(",");
	return `${JSON.stringify(chars || " ")}/${width}${shown ? ` ${shown}` : ""}`;
}

/**
 * The rows `capture-pane` cannot write as tmux holds them: one with a tab tmux keeps as one cell, written as `\t`
 * without its width, one with half a wide character left over, which it leaves out, and, where it stops at the last
 * cell written to ({@link capturesWholeRows}), one shorter than the pane.
 */
function unwritable(rows: readonly string[], width: number): Set<number> {
	return new Set(
		rows.flatMap((row, at) =>
			row.includes("\t") || ((row || !capturesWholeRows) && columnsOf(row) !== width) ? [at] : [],
		),
	);
}

interface Found {
	program: string;
	step: string;
	cells: number;
	differing: number;
	unknown: number;
	history: number;
	cursor: boolean;
	sample: string;
}

const found: Found[] = [];

afterAll(() => {
	const lines = found.map(
		one =>
			`${one.program.padEnd(10)} ${one.step.padEnd(26)} ${String(one.differing).padStart(5)} of ${one.cells} cells, ${one.history} history lines${one.unknown ? ` (+${one.unknown} in rows capture-pane cannot write)` : ""}${one.cursor ? "" : "  cursor differs"}${one.sample ? `\n    ${one.sample}` : ""}`,
	);
	const total = found.reduce((sum, one) => sum + one.differing, 0);
	console.log(`\n${lines.join("\n")}\n${total} cells differ in ${found.length} comparisons`);
});

/** A capture of tmux as a terminal of the tests: rows one under another, in a terminal as wide as the pane. */
function captured(rows: readonly string[], width: number, tabs: readonly number[]): Terminal {
	const terminal = new Terminal({ cols: width, rows: Math.max(1, rows.length), scrollback: 0, emulate: "tmux" });
	writeCapture(terminal, rows, tabs);
	return terminal;
}

/** Differences between the client's lines and tmux's rows, cell by cell. */
function differences(
	client: ScreenClient,
	ours: readonly (Line | undefined)[],
	theirs: Terminal,
	rows: readonly string[],
	width: number,
): { differing: string[]; unknown: number } {
	const unsure = unwritable(rows, width);
	const differing: string[] = [];
	let unknown = 0;
	for (let row = 0; row < rows.length; row++) {
		const line = ours[row];
		const real = theirs.buffer.active.getLine(row);
		for (let col = 0; col < width; col++) {
			const mine: Cell | undefined = line?.cells[col];
			const tmux: CellData | undefined = real?.cells[col];
			const a = mine ? described(mine.chars, mine.width, client.attrsOf(mine.style)) : "none";
			const b = tmux ? described(tmux.chars, tmux.width, tmux.attrs) : "none";
			if (a === b) continue;
			if (unsure.has(row)) unknown++;
			else differing.push(`${row},${col}: ours ${a} | tmux ${b}`);
		}
	}
	return { differing, unknown };
}

async function compare(home: Home, client: ScreenClient, target: string, program: string, step: string) {
	let result: Found | undefined;
	for (let attempt = 0; attempt < 3; attempt++) {
		await client.quiet();
		const format = "#{pane_width} #{pane_height} #{cursor_x} #{cursor_y} #{cursor_flag} #{pane_tabs} #{history_size}";
		const [facts = "", screen = ""] = (
			await home.tmux([
				"display-message",
				"-p",
				"-t",
				target,
				format,
				";",
				"capture-pane",
				"-p",
				"-e",
				"-N",
				"-t",
				target,
			])
		).split(/\n(.*)/s);
		const [width = 0, height = 0, x, y, visible, , history = 0] = facts.split(" ").map(Number);
		const tabs = tabsOf(facts.split(" ")[5] ?? "");
		const rows = screen.replace(/\n$/, "").split("\n");
		const shown = differences(client, client.screen, captured(rows, width, tabs), rows, width);
		// History: as many lines as tmux keeps, the newest last.
		const kept = history
			? (await home.tmux(["capture-pane", "-p", "-e", "-N", "-S", "-", "-E", "-1", "-t", target]))
					.replace(/\n$/, "")
					.split("\n")
			: [];
		const [first, top] = client.lines;
		await client.fetch(Math.max(first, top - kept.length), top);
		const ours = kept.map((_, at) => client.history.get(top - kept.length + at));
		const past = differences(client, ours, captured(kept, width, tabs), kept, width);
		const cursor = client.cursor[0] === y && client.cursor[1] === x && client.cursor[3] === (visible === 1);
		result = {
			program,
			step,
			cells: width * height,
			differing: shown.differing.length + past.differing.length + (top - first === kept.length ? 0 : 1),
			unknown: shown.unknown + past.unknown,
			history: kept.length,
			cursor,
			sample: [
				...shown.differing.slice(0, 3),
				...past.differing.slice(0, 3).map(line => `history ${line}`),
				...(top - first === kept.length ? [] : [`ours keeps ${top - first} history lines, tmux ${kept.length}`]),
				...(cursor ? [] : [`cursor ours ${client.cursor.join(",")} | tmux ${x},${y},${visible}`]),
			].join("\n    "),
		};
		if (result.differing === 0 && cursor) break;
	}
	found.push(result!);
	return result!;
}

type Act = (client: ScreenClient, home: Home, target: string) => Promise<void> | void;

const text = (value: string): Frame => ({ t: value });
const key = (name: string): Frame => ({ k: name });

/**
 * `command` in a window of its own on the home's server, seen through a view of a real stdio hub, compared with tmux
 * at the start and after each step. The client acknowledges each step `ackMs` late.
 */
async function program(
	name: string,
	command: readonly string[],
	steps: readonly [string, Act][],
	options: { settle?: number; ackMs?: number; check?: (client: ScreenClient) => void; conf?: string } = {},
): Promise<void> {
	await using home = new Home();
	fs.writeFileSync(
		home.path(".tmux.conf"),
		`set -g default-terminal tmux-256color\nset -g history-limit 5000\n${options.conf ?? ""}`,
	);
	const shown = await home.tmux([
		"new-session",
		"-d",
		"-x",
		String(COLUMNS),
		"-y",
		String(ROWS),
		"-P",
		"-F",
		"#{pid} #{window_id} #{pane_id} #{pane_pid}",
		"--",
		...command,
	]);
	const [server, window, pane, pid] = shown.trim().split(" ");
	await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
	const client = new ScreenClient(wire, "view", options.ackMs);
	client.open({ id: `default.${server}${window}${pane}`, pid: Number(pid) }, COLUMNS, ROWS);
	await client.until(() => client.rows > 0);
	await Bun.sleep(options.settle ?? 500);
	const label = options.ackMs ? `${name} (ack +${options.ackMs} ms)` : name;
	await compare(home, client, pane!, label, "start");
	for (const [step, act] of steps) {
		await act(client, home, pane!);
		await Bun.sleep(150);
		await compare(home, client, pane!, label, step);
	}
	options.check?.(client);
	wire.send({ v: "view", close: true });
}

const typed =
	(value: string): Act =>
	client =>
		client.send([text(value)]);
const entered =
	(value: string): Act =>
	client =>
		client.send([text(value), key("Enter")]);

describe("a screen over the wire is what tmux shows", () => {
	windowsTest(
		"for generated output, also with acknowledgements that come late",
		async () => {
			for (const [seed, ackMs] of [
				[1, 0],
				[2, 0],
				[3, 250],
				[4, 250],
			] as const) {
				const steps = Array.from({ length: 9 }, (_, at): [string, Act] => [
					`seed ${seed} batch ${at + 1}`,
					client => client.send([key("Enter")]),
				]);
				await program("sequences", [process.execPath, SEQUENCES, String(seed), "40"], steps, { ackMs });
			}
		},
		TEST_MS,
	);

	windowsTest(
		"for a shell whose long prompt is edited, ls, wide characters and emoji",
		async () => {
			const prompt = `\\[\\e[1;32m\\]${"long-prompt-".repeat(4)}\\[\\e[0m\\] \\w \\$ `;
			await program(
				"bash",
				["env", `PS1=${prompt}`, "bash", "--norc", "--noprofile", "-i"],
				[
					["type a long line", typed(`echo ${"wrapping text ".repeat(9)}end`)],
					[
						"move and insert",
						client => client.send([...Array.from({ length: 20 }, () => key("Left")), text("INSERTED")]),
					],
					["delete", client => client.send([...Array.from({ length: 5 }, () => key("BSpace")), key("C-a")])],
					["run it", client => client.send([key("Enter")])],
					["ls --color", entered("ls --color=always -la / /usr/bin | head -60")],
					["wide and emoji", entered("printf '日本語のテキスト 🙂👍🏽 e\\xcc\\x81 ﬁ\\n%.0s' 1 2 3")],
					["a bell", entered("printf 'ring\\a\\n'")],
				],
				{ check: client => expect(client.bells).toBe(1) },
			);
		},
		TEST_MS,
	);

	windowsTest(
		"for yes, also past the end of history, ended with ctrl+c",
		async () => {
			for (const ackMs of [0, 250])
				await program(
					"yes",
					["sh", "-i"],
					[
						[
							"yes for 3 s",
							async client => {
								client.send([text("yes 'a line of yes'"), key("Enter")]);
								await Bun.sleep(3_000);
								client.send([key("C-c")]);
							},
						],
					],
					{ ackMs },
				);
		},
		TEST_MS,
	);

	windowsTest(
		"for clearing and resetting the screen as scroll-on-clear says, and scrolling a region past its height",
		async () => {
			const clear = entered("printf '\\033[H\\033[2J'");
			await program(
				"clearing",
				["sh", "-i"],
				[
					["history", entered("seq 1 60")],
					["clear into history", clear],
					["region past its height", entered("seq 1 20; printf '\\033[5;10r\\033[40S\\033[3T\\033[r'")],
					["reset", entered("seq 1 10; printf '\\033[?25l\\033[4h\\033c'")],
					[
						"scroll-on-clear off",
						async (_client, home, target) => {
							// A tmux before 3.3 has no such option, and always clears into the history.
							if (!(await home.tmux(["show-options", "-g", "scroll-on-clear"]).catch(() => ""))) return;
							await home.tmux(["set-option", "-p", "-t", target, "scroll-on-clear", "off"]);
							// tmux tells a subscription what changed once a second.
							await Bun.sleep(1_500);
						},
					],
					["clear in place", entered("seq 1 10; printf '\\033[H\\033[2J'")],
				],
			);
			await program(
				"no scroll",
				["sh", "-i"],
				[
					["history", entered("seq 1 60")],
					["clear in place", clear],
					["reset", entered("seq 1 10; printf '\\033c'")],
				],
				{ conf: "set -g scroll-on-clear off\n" },
			);
		},
		TEST_MS,
	);

	it("answers history lines by the numbers its steps told, after the terminal dropped its oldest ones", () => {
		const terminal = new Terminal({ cols: 20, rows: 5, scrollback: 50, emulate: "tmux" });
		const encoder = new ScreenEncoder();
		for (let line = 0; line < 70; line++) terminal.write(`line ${line}\r\n`);
		const [first, top] = encoder.step(terminal, undefined).lines!;
		const told = new Map(encoder.lines(first, top).rows!.map(([number, runs]) => [number, runs]));
		// More output, and no step yet: the terminal drops a tenth of its full history, as tmux does.
		for (let line = 70; line < 90; line++) terminal.write(`line ${line}\r\n`);
		expect(terminal.buffer.normal.trimmed).toBeGreaterThan(0);
		const rows = encoder.lines(first, top).rows!;
		expect(rows.length).toBeGreaterThan(0);
		expect(rows.length).toBeLessThan(told.size);
		for (const [number, runs] of rows) expect(runs).toEqual(told.get(number)!);
	});

	it("starts its styles anew on a blank screen, so a row cleared then is blank for the client too", () => {
		const terminal = new Terminal({ cols: 80, rows: 10, scrollback: 100, emulate: "tmux" });
		const encoder = new ScreenEncoder();
		const client = new ScreenClient(new Silent(), "cleared");
		terminal.write("\x1b[6;1Ha row that goes\x1b[H");
		// 80 new colors a frame: the styles start anew in the first frame that begins past the bound.
		const anew = Math.ceil(STYLES_AT_MOST / 80);
		for (let frame = 0; frame <= anew; frame++) {
			const row = Array.from({ length: 80 }, (_, x) => `\x1b[38;2;${frame};${x};7mx`).join("");
			if (frame === anew) terminal.write("\x1b[6;1H\x1b[2K");
			terminal.write(`\x1b[H${row}\x1b[0m`);
			client.apply(encoder.step(terminal, undefined));
		}
		expect(client.text()[5]).toBe("");
		expect(client.text()[0]).toBe("x".repeat(80));
	});

	it("starts its styles anew past their bound, and a client still has every color right", () => {
		const terminal = new Terminal({ cols: 80, rows: 10, scrollback: 100, emulate: "tmux" });
		const encoder = new ScreenEncoder();
		const client = new ScreenClient(new Silent(), "colors");
		let highest = 0;
		// A gradient that changes every frame: 80 true colors a frame, 4800 in all.
		for (let frame = 0; frame < 60; frame++) {
			const row = Array.from({ length: 80 }, (_, x) => {
				const color = frame * 80 + x;
				return `\x1b[38;2;${(color >> 16) & 255};${(color >> 8) & 255};${color & 255}mx`;
			}).join("");
			terminal.write(`\x1b[H${row}\x1b[0m\r\n`);
			const step = encoder.step(terminal, undefined);
			for (const id of Object.keys(step.styles ?? {})) highest = Math.max(highest, Number(id));
			client.apply(step);
		}
		expect(highest).toBeLessThanOrEqual(STYLES_AT_MOST + 80);
		const line = terminal.buffer.active.getLine(terminal.buffer.active.baseY)!;
		for (let x = 0; x < 80; x++)
			expect(client.attrsOf(client.screen[0]!.cells[x]!.style).fg).toBe(line.cells[x]!.attrs.fg);
	});

	it("finds no move on an alternate screen of 10000 equal rows, at once", () => {
		const rows = 10_000;
		const terminal = new Terminal({ cols: 20, rows, scrollback: 0, emulate: "tmux" });
		terminal.write(`\x1b[?1049h\x1b[H${Array.from({ length: rows }, () => "─".repeat(20)).join("\r\n")}`);
		const encoder = new ScreenEncoder();
		encoder.step(terminal, undefined);
		terminal.write("\x1b[1;1HX");
		const started = performance.now();
		const step = encoder.step(terminal, undefined);
		expect(performance.now() - started).toBeLessThan(200);
		expect(step.scroll).toBeUndefined();
		expect(step.rows?.map(([y]) => y)).toEqual([0]);
	});

	windowsTest(
		"for less, vi, nano, whiptail and watch",
		async () => {
			const lines = Array.from(
				{ length: 200 },
				(_, at) => `line ${at} ${"word ".repeat(at % 30)}needle${at % 7 === 0 ? " 日本" : ""}`,
			);
			const file = path.join(fs.mkdtempSync(path.join(process.env.TMPDIR ?? "", "omoi-text-")), "text.txt");
			fs.writeFileSync(file, lines.join("\n"));
			await program(
				"less",
				["less", "-R", file],
				[
					["page", client => client.send([key("Space")])],
					["a line down", client => client.send([key("Down")])],
					["search", entered("/needle")],
					["end", typed("G")],
				],
			);
			await program(
				"vi",
				["vi", "-u", "NONE", file],
				[
					["down", client => client.send(Array.from({ length: 40 }, () => key("Down")))],
					["insert", client => client.send([text("Otyped in vi"), key("Escape")])],
					["number", entered(":set nu")],
				],
			);
			await program(
				"nano",
				["nano", file],
				[
					["type", typed("typed in nano ")],
					["cut", client => client.send([key("C-k")])],
					["down", client => client.send(Array.from({ length: 35 }, () => key("Down")))],
				],
			);
			await program(
				"whiptail",
				["whiptail", "--menu", "Pick one", "20", "60", "10", "a", "one", "b", "two", "c", "three"],
				[
					["down", client => client.send([key("Down")])],
					["tab", client => client.send([key("Tab")])],
				],
			);
			await program("watch", ["watch", "-n", "0.5", "-d", "ls -la /"], [["wait", () => Bun.sleep(1_200)]], {
				settle: 1_500,
			});
			fs.rmSync(path.dirname(file), { recursive: true, force: true });
		},
		TEST_MS,
	);

	windowsTest(
		"for htop",
		async () => {
			await program(
				"htop",
				["htop", "-d", "100"],
				[
					["down", client => client.send([key("Down")])],
					["tree", client => client.send([key("F5")])],
				],
				{ settle: 1_500 },
			);
		},
		TEST_MS,
	);

	windowsTest("adds up", () => {
		expect(found.length).toBeGreaterThan(0);
		expect(found.filter(one => one.differing > 0 || !one.cursor).map(one => `${one.program} ${one.step}`)).toEqual(
			[],
		);
	});
});
