/**
 * What Home shows of an open pane against what tmux holds: for real programs and for generated output, after each
 * step, every cell of the screen (character, width, rendition) and the cursor, compared with `capture-pane -e`.
 */
import { afterAll, describe, expect } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { KeyEvent } from "@oh-my-pi/pi-tui";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type CellData, Terminal } from "@oh-my-pi/pi-utils/vterm";
import { InputStream } from "../../src/home/input-stream";
import { tmuxWorkspace } from "../../src/home/tmux";
import { columnsOf, tabsOf, writeCapture } from "../../src/home/tmux-picture";
import type { WindowView } from "../../src/home/tmux-window";
import type { PaneRef } from "../../src/home/workspace";
import { typedOf } from "../../src/ui/apps/home/window-screen";
import { labEnv } from "./lab-env";
import { ServerWatch } from "./server-watch";
import { capturesWholeRows, windowsTest } from "./tmux-at";

const COLUMNS = 100;
const ROWS = 30;
const TEST_MS = 120_000;

/** A pane as the phone's view of it shows it, and what is typed going to it in order, as the service sends it. */
class ViewedPane {
	readonly #view: WindowView;
	readonly #pane: PaneRef;
	readonly #stream: InputStream<undefined>;

	constructor(view: WindowView, pane: PaneRef) {
		this.#view = view;
		this.#pane = pane;
		this.#stream = new InputStream<undefined>(
			() => view,
			() => {},
		);
	}

	get terminal(): Terminal | undefined {
		return this.#view.panes().get(this.#pane.id)?.terminal;
	}

	version(): number {
		return this.#view.panes().get(this.#pane.id)?.version() ?? 0;
	}

	key(event: Pick<KeyEvent, "id" | "text" | "kind">): void {
		const typed = typedOf(event);
		if (typed) this.#stream.input(typed, { pane: this.#pane }, undefined);
	}

	resize(columns: number, rows: number): void {
		this.#view.resize(columns, rows);
	}

	/** Once what was typed went out, the view closes. */
	async close(): Promise<void> {
		await this.#stream.close();
		this.#view.close();
		await this.#view.closed;
	}
}

/** A tmux server of its own, by socket path, with only the configuration of the test, watched while it runs. */
class Lab implements AsyncDisposable {
	readonly #dir = TempDir.createSync("@omoi-screen-");
	readonly socket = path.join(this.#dir.path(), "tmux");
	readonly env: Record<string, string>;
	readonly #watch: ServerWatch;

	constructor() {
		this.env = labEnv(this.#dir.path());
		this.#watch = new ServerWatch(() => ["tmux", "-S", this.socket], this.env);
		fs.writeFileSync(this.path("tmux.conf"), "set -g default-terminal tmux-256color\nset -g history-limit 5000\n");
	}

	path(name: string): string {
		return path.join(this.#dir.path(), name);
	}

	async tmux(args: string[]): Promise<string> {
		const child = Bun.spawn(["tmux", "-f", this.path("tmux.conf"), "-S", this.socket, ...args], {
			env: this.env,
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		await this.#watch.watch(this.socket);
		if (code !== 0) throw new Error(`tmux ${args.join(" ")}: ${stderr.trim()}`);
		return stdout;
	}

	/** `command` in a window of its own, and Home's pane of it. */
	async open(command: readonly string[]): Promise<{ pane: ViewedPane; id: string }> {
		const shown = await this.tmux([
			"new-session",
			"-d",
			"-x",
			String(COLUMNS),
			"-y",
			String(ROWS),
			"-P",
			"-F",
			"#{pid} #{window_id} #{pane_id} #{pane_pid} #{pane_tty}",
			"--",
			...command,
		]);
		const [server, window, id, pid, tty = ""] = shown.trim().split(" ");
		const listed = { id: `${this.socket}.${server}${window}${id}`, tty, pid: Number(pid), active: true };
		const view = tmuxWorkspace({ servers: [this.socket] }).view(listed, { columns: COLUMNS, rows: ROWS }, () => {});
		view.closed.catch(() => undefined);
		const pane = new ViewedPane(view, listed);
		await until(() => pane.terminal, "the first picture");
		return { pane, id: id! };
	}

	/** Ends the server, which must not have died meanwhile. */
	async [Symbol.asyncDispose](): Promise<void> {
		try {
			await this.#watch.end([this.socket]);
		} finally {
			this.#dir.removeSync();
		}
	}
}

async function until<T>(check: () => T | Promise<T>, what: string, ms = 15_000): Promise<NonNullable<T>> {
	const deadline = Date.now() + ms;
	for (;;) {
		const value = await check();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`Gave up waiting for ${what}`);
		await Bun.sleep(25);
	}
}

/** Until the pane has written nothing for a moment. */
async function quiet(pane: ViewedPane, ms = 300): Promise<void> {
	let seen = pane.version();
	let since = Date.now();
	while (Date.now() - since < ms) {
		await Bun.sleep(25);
		const now = pane.version();
		if (now !== seen) {
			seen = now;
			since = Date.now();
		}
	}
}

interface Difference {
	row: number;
	col: number;
	ours: string;
	theirs: string;
}

function described(cell: CellData | undefined): string {
	if (!cell) return "none";
	const attrs = Object.entries(cell.attrs)
		.filter(([key, value]) => value && !(key.endsWith("Mode") && value === 0))
		.map(([key, value]) => (value === true ? key : `${key}=${value}`))
		.join(",");
	return `${JSON.stringify(cell.chars)}/${cell.width}${attrs ? ` ${attrs}` : ""}`;
}

/** The same cell to the eye and to a program reading it back: a blank is a blank, written or not. */
function sameCell(a: CellData | undefined, b: CellData | undefined): boolean {
	if (!a || !b) return a === b;
	if ((a.chars || " ") !== (b.chars || " ") || a.width !== b.width) return false;
	return described({ ...a, chars: "" }) === described({ ...b, chars: "" });
}

interface Compared {
	cells: number;
	differences: Difference[];
	/** Differences in rows `capture-pane` cannot write as they are (see {@link unwritable}). */
	unknown: number;
	cursor: { ours: string; theirs: string };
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

/** Home's screen of the pane against tmux's, cell by cell, and the cursor. */
async function compare(lab: Lab, pane: ViewedPane, id: string): Promise<Compared> {
	const format = "#{pane_width} #{pane_height} #{cursor_x} #{cursor_y} #{cursor_flag} #{pane_tabs}";
	const [facts, captured] = (
		await lab.tmux(["display-message", "-p", "-t", id, format, ";", "capture-pane", "-p", "-e", "-N", "-t", id])
	).split(/\n(.*)/s);
	const [width = 0, height = 0, x, y, visible] = facts!.split(" ").map(Number);
	const theirs = new Terminal({ cols: width, rows: height, scrollback: 0, emulate: "tmux" });
	writeCapture(theirs, captured!.replace(/\n$/, "").split("\n"), tabsOf(facts!.split(" ")[5] ?? ""));
	const ours = pane.terminal!;
	const differences: Difference[] = [];
	const unsure = unwritable(captured!.replace(/\n$/, "").split("\n"), width);
	let unknown = 0;
	for (let row = 0; row < height; row++) {
		const mine = ours.buffer.active.getLine(ours.buffer.active.baseY + row);
		const real = theirs.buffer.active.getLine(theirs.buffer.active.baseY + row);
		for (let col = 0; col < width; col++) {
			const a = mine?.cells[col];
			const b = real?.cells[col];
			if (sameCell(a, b)) continue;
			if (unsure.has(row)) unknown++;
			else differences.push({ row, col, ours: described(a), theirs: described(b) });
		}
	}
	const cursorOf = (cx: number, cy: number, shown: boolean) => `${cx},${cy}${shown ? "" : " hidden"}`;
	return {
		cells: width * height,
		differences,
		unknown,
		cursor: {
			// Past the last column, both, when the next character wraps.
			ours: cursorOf(ours.buffer.active.cursorX, ours.buffer.active.cursorY, ours.modes.cursorVisible),
			theirs: cursorOf(x!, y!, visible === 1),
		},
	};
}

/** What the comparisons found, by program and step: printed once at the end. */
const found: {
	program: string;
	step: string;
	cells: number;
	differing: number;
	unknown: number;
	cursor: boolean;
	sample: string;
}[] = [];

afterAll(() => {
	const total = found.reduce((sum, one) => sum + one.differing, 0);
	const unknown = found.reduce((sum, one) => sum + one.unknown, 0);
	const lines = found.map(
		one =>
			`${one.program.padEnd(10)} ${one.step.padEnd(24)} ${String(one.differing).padStart(5)} of ${one.cells} cells${one.unknown ? ` (+${one.unknown} in rows capture-pane cannot write)` : ""}${one.cursor ? "" : "  cursor differs"}${one.sample ? `\n    ${one.sample}` : ""}`,
	);
	console.log(
		`\n${lines.join("\n")}\n${total} cells differ in ${found.length} pictures; ${unknown} more in rows capture-pane cannot write`,
	);
});

/** Compares after the pane went quiet; output in flight gets a second and third look. */
async function check(lab: Lab, pane: ViewedPane, id: string, program: string, step: string): Promise<Compared> {
	let result: Compared | undefined;
	for (let attempt = 0; attempt < 3; attempt++) {
		await quiet(pane);
		result = await compare(lab, pane, id);
		if (result.differences.length === 0 && result.cursor.ours === result.cursor.theirs) break;
	}
	const first = result!.differences.slice(0, 3);
	found.push({
		program,
		step,
		cells: result!.cells,
		differing: result!.differences.length,
		unknown: result!.unknown,
		cursor: result!.cursor.ours === result!.cursor.theirs,
		sample: [
			...first.map(d => `${d.row},${d.col}: ours ${d.ours} | tmux ${d.theirs}`),
			...(result!.cursor.ours === result!.cursor.theirs
				? []
				: [`cursor ours ${result!.cursor.ours} | tmux ${result!.cursor.theirs}`]),
		].join("\n    "),
	});
	return result!;
}

function key(id: string, text?: string): KeyEvent {
	return text === undefined ? { id, kind: "press", raw: "" } : { id, kind: "press", raw: text, text };
}

/** Types `text` as keys would come from the terminal. */
function type(pane: ViewedPane, text: string): void {
	for (const char of text)
		pane.key(
			char === " "
				? key("space", " ")
				: key(char.toLowerCase() === char ? char : `shift+${char.toLowerCase()}`, char),
		);
}

type Step = [name: string, act: (pane: ViewedPane, lab: Lab, id: string) => Promise<void> | void];

async function program(name: string, command: readonly string[], steps: readonly Step[], settle = 500): Promise<void> {
	await using lab = new Lab();
	const { pane, id } = await lab.open(command);
	await Bun.sleep(settle);
	await check(lab, pane, id, name, "start");
	for (const [step, act] of steps) {
		await act(pane, lab, id);
		await Bun.sleep(150);
		await check(lab, pane, id, name, step);
	}
	await pane.close();
}

const SEQUENCES = path.join(import.meta.dir, "fixtures", "sequences.ts");

describe("an open pane shows what tmux shows", () => {
	windowsTest(
		"for generated output",
		async () => {
			for (const seed of [1, 2, 3, 4]) {
				const steps: Step[] = Array.from({ length: 9 }, (_, at) => [
					`seed ${seed} batch ${at + 1}`,
					pane => pane.key(key("enter")),
				]);
				await program("sequences", [process.execPath, SEQUENCES, String(seed), "40"], steps);
			}
		},
		TEST_MS,
	);

	windowsTest(
		"for output that comes right behind pictures, as the room changes size again and again",
		async () => {
			const steps: Step[] = Array.from({ length: 6 }, (_, at) => [
				`batch ${at + 1} while resized`,
				async pane => {
					pane.key(key("enter"));
					// Each size takes a new picture, while the batch is still being written.
					for (let size = 0; size < 12; size++) {
						pane.resize(COLUMNS - (size % 4) * 3, ROWS - (size % 3));
						await Bun.sleep(3);
					}
					pane.resize(COLUMNS, ROWS);
				},
			]);
			await program("resized", [process.execPath, SEQUENCES, "5", "40"], steps);
		},
		TEST_MS,
	);

	windowsTest(
		"for a shell whose long prompt is edited",
		async () => {
			const prompt = `\\[\\e[1;32m\\]${"long-prompt-".repeat(4)}\\[\\e[0m\\] \\w \\$ `;
			await program(
				"bash",
				["env", `PS1=${prompt}`, "bash", "--norc", "--noprofile", "-i"],
				[
					["type a long line", pane => type(pane, `echo ${"wrapping text ".repeat(9)}end`)],
					[
						"move and insert",
						pane => {
							for (let at = 0; at < 20; at++) pane.key(key("left"));
							type(pane, "INSERTED");
						},
					],
					[
						"delete",
						pane => {
							for (let at = 0; at < 5; at++) pane.key(key("backspace"));
							pane.key(key("ctrl+a"));
						},
					],
					["run it", pane => pane.key(key("enter"))],
					[
						"ls --color",
						pane => {
							type(pane, "ls --color=always -la / /usr/bin | head -60");
							pane.key(key("enter"));
						},
					],
					[
						"wide and emoji",
						pane => {
							type(pane, "printf '日本語のテキスト 🙂👍🏽 e\\xcc\\x81 ﬁ\\n%.0s' 1 2 3");
							pane.key(key("enter"));
						},
					],
				],
			);
		},
		TEST_MS,
	);

	windowsTest(
		"for yes, ended with ctrl+c",
		async () => {
			await program(
				"yes",
				["sh", "-i"],
				[
					[
						"yes",
						async pane => {
							type(pane, "yes 'a line of yes'");
							pane.key(key("enter"));
							await Bun.sleep(1_000);
							pane.key(key("ctrl+c"));
						},
					],
				],
			);
		},
		TEST_MS,
	);

	windowsTest(
		"for less, vi, nano, whiptail and watch",
		async () => {
			const lab = new Lab();
			const file = lab.path("text.txt");
			fs.writeFileSync(
				file,
				Array.from(
					{ length: 200 },
					(_, at) => `line ${at} ${"word ".repeat(at % 30)}needle${at % 7 === 0 ? " 日本" : ""}`,
				).join("\n"),
			);
			await program(
				"less",
				["less", "-R", file],
				[
					["page", pane => pane.key(key("space", " "))],
					[
						"search",
						pane => {
							type(pane, "/needle");
							pane.key(key("enter"));
						},
					],
					["end", pane => type(pane, "G")],
				],
			);
			await program(
				"vi",
				["vi", "-u", "NONE", file],
				[
					[
						"down",
						pane => {
							for (let at = 0; at < 40; at++) pane.key(key("down"));
						},
					],
					[
						"insert",
						pane => {
							type(pane, "Otyped in vi");
							pane.key(key("escape"));
						},
					],
					[
						"number",
						pane => {
							type(pane, ":set nu");
							pane.key(key("enter"));
						},
					],
				],
			);
			await program(
				"nano",
				["nano", file],
				[
					["type", pane => type(pane, "typed in nano ")],
					["cut", pane => pane.key(key("ctrl+k"))],
					[
						"down",
						pane => {
							for (let at = 0; at < 35; at++) pane.key(key("down"));
						},
					],
				],
			);
			await program(
				"whiptail",
				["whiptail", "--menu", "Pick one", "20", "60", "10", "a", "one", "b", "two", "c", "three"],
				[
					["down", pane => pane.key(key("down"))],
					["tab", pane => pane.key(key("tab"))],
				],
			);
			await program("watch", ["watch", "-n", "0.5", "-d", "ls -la /"], [["wait", () => Bun.sleep(1_200)]], 1_500);
			await lab[Symbol.asyncDispose]();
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
					["down", pane => pane.key(key("down"))],
					["tree", pane => pane.key(key("f5"))],
				],
				1_500,
			);
		},
		TEST_MS,
	);

	windowsTest.skipIf(!Bun.which("claude"))(
		"for Claude Code without an account",
		async () => {
			await program("claude", ["claude"], [["wait", () => Bun.sleep(2_000)]], 5_000);
		},
		TEST_MS,
	);

	windowsTest.skipIf(!Bun.which("omp"))(
		"for omp",
		async () => {
			await program("omp", ["omp"], [["wait", () => Bun.sleep(2_000)]], 5_000);
		},
		TEST_MS,
	);

	windowsTest("adds up", () => {
		expect(found.reduce((sum, one) => sum + one.differing, 0)).toBe(0);
	});
});
