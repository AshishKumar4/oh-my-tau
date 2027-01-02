/**
 * A client of the screen frames that knows no terminal: it rebuilds the cells of a pane from steps alone, as
 * `docs/remote-protocol.md` says a client does, and asks for history lines. The tests compare what it has with tmux.
 */
import { type CellAttributes, defaultAttributes } from "@oh-my-pi/pi-utils/vterm";
import type { Modes, Run, Step, Style } from "../../src/remote/screen";
import type { Frame, Frames } from "./wire";

export interface Cell {
	chars: string;
	/** 2 for a wide character, 0 for its right half. */
	width: number;
	style: number;
}

export interface Line {
	cells: Cell[];
	wrapped: boolean;
}

const BLANK: Cell = { chars: " ", width: 1, style: 0 };

export class ScreenClient {
	readonly v: string | number;
	readonly #wire: Frames;
	/** How long the client waits before it acknowledges a step, as a slow network would. */
	readonly #ackMs: number;
	readonly styles = new Map<number, Style>([[0, {}]]);
	readonly history = new Map<number, Line>();
	columns = 0;
	rows = 0;
	screen: Line[] = [];
	cursor: [number, number, number, boolean] = [0, 0, 0, true];
	modes: Modes = {};
	lines: [number, number] = [0, 0];
	bells = 0;
	clips: string[] = [];
	ended: string | undefined;
	/** The pane it shows, as its last step that moved it said; none while it shows the one it opened. */
	pane: { id: string; pid: number } | undefined;
	/** Steps that said something it sent went nowhere. */
	lost = 0;
	/** The cursor's line in each picture that was complete up to an input, by its number. */
	readonly complete = new Map<number, string>();
	/** Every step, as it came. */
	readonly steps: Frame[] = [];
	#heard = Promise.withResolvers<void>();

	constructor(wire: Frames, v: string | number, ackMs = 0) {
		this.#wire = wire;
		this.v = v;
		this.#ackMs = ackMs;
	}

	/** Opens the view; its steps come as they come, until it ends. */
	open(pane: { id: string; pid: number }, columns: number, rows: number, sizes = true): void {
		this.#wire.on(
			frame => frame.v === this.v && typeof frame.n === "number",
			frame => this.#step(frame),
		);
		this.#wire.send({ v: this.v, op: "view", pane, columns, rows, sizes });
	}

	#step(frame: Frame): void {
		this.steps.push(frame);
		const { pane, lost } = frame as Step;
		if (pane) this.pane = pane;
		if (lost) this.lost++;
		this.apply(frame as Step);
		if (typeof frame.typed === "number") this.complete.set(frame.typed, this.text()[this.cursor[0]] ?? "");
		const n = Number(frame.n);
		if (this.#ackMs > 0) setTimeout(() => this.#ack(n), this.#ackMs);
		else this.#ack(n);
		this.#heard.resolve();
		this.#heard = Promise.withResolvers<void>();
	}

	#ack(n: number): void {
		if (this.ended === undefined) this.#wire.send({ v: this.v, ack: n });
	}

	/**
	 * What the user does; with `seen`, the last command whose outcome they could see, as a client of the stream; `typed`
	 * is its number.
	 */
	send(input: Frame[], seen?: number, typed?: number): void {
		this.#wire.send({ v: this.v, input, ...(seen === undefined ? {} : { seen }), typed });
	}

	/** Until no step came for `ms`. */
	async quiet(ms = 400): Promise<void> {
		for (;;) {
			const heard = this.#heard.promise.then(() => true);
			if (!(await Promise.race([heard, Bun.sleep(ms).then(() => false)]))) return;
		}
	}

	/** Until a step came that `check` finds what it waits for in. */
	async until(check: () => boolean, ms = 15_000): Promise<void> {
		const deadline = Date.now() + ms;
		while (!check()) {
			if (Date.now() > deadline)
				throw new Error(`Gave up waiting for ${check}; the screen shows:\n${this.text().join("\n").trim()}`);
			await Promise.race([this.#heard.promise, Bun.sleep(50)]);
		}
	}

	text(): string[] {
		return this.screen.map(line =>
			line.cells
				.map(cell => (cell.width === 0 ? "" : cell.chars))
				.join("")
				.trimEnd(),
		);
	}

	/** History lines `[from, to)`, asked in answers of at most 500, into {@link history}. */
	async fetch(from: number, to: number): Promise<void> {
		for (let start = from; start < to;) {
			const { data, error } = await this.#wire.ask("lines", { v: this.v, from: start, to });
			if (error) throw new Error(String(error));
			const { rows, styles } = data as Pick<Step, "rows" | "styles">;
			this.#learn(styles);
			if (!rows || rows.length === 0) return;
			for (const [number, runs, wrapped] of rows) this.history.set(number, this.#line(runs, wrapped === true));
			start = rows.at(-1)![0] + 1;
		}
	}

	/** One step, in the order the protocol gives. */
	apply(step: Step): void {
		if (step.size) {
			[this.columns, this.rows] = step.size;
			this.screen = Array.from({ length: this.rows }, () => this.#line([], false));
		}
		if (step.scroll) {
			const k = step.scroll;
			// On the normal screen the rows that leave are history now, numbered on from the top.
			if (!this.modes.alternate)
				for (let at = 0; at < k; at++) this.history.set(this.lines[1] + at, this.screen[at]!);
			this.screen = [...this.screen.slice(k), ...Array.from({ length: k }, () => this.#line([], false))];
		}
		this.#learn(step.styles);
		for (const [y, runs, wrapped] of step.rows ?? []) this.screen[y] = this.#line(runs, wrapped === true);
		if (step.cursor) this.cursor = step.cursor;
		if (step.modes) this.modes = step.modes;
		if (step.lines) {
			this.lines = step.lines;
			for (const number of this.history.keys()) if (number < step.lines[0]) this.history.delete(number);
		}
		if (step.clip !== undefined) this.clips.push(step.clip);
		if (step.bell) this.bells++;
		if (step.end !== undefined) this.ended = step.end;
	}

	#learn(styles: Step["styles"]): void {
		for (const [id, style] of Object.entries(styles ?? {})) this.styles.set(Number(id), style);
	}

	#line(runs: readonly Run[], wrapped: boolean): Line {
		const cells: Cell[] = [];
		for (const [at, run] of runs.entries()) {
			if (typeof run === "number") continue;
			const next = runs[at + 1];
			const style = typeof next === "number" ? next : 0;
			const known = this.styles.get(style);
			if (!known) throw new Error(`Style ${style} came before it was told`);
			const width = known.w ?? 1;
			for (const chars of run) {
				cells.push({ chars, width, style });
				if (width === 2) cells.push({ chars: "", width: 0, style });
			}
		}
		while (cells.length < this.columns) cells.push(BLANK);
		return { cells, wrapped };
	}

	/** The rendition a style stands for, as the terminal of the tests keeps it. */
	attrsOf(style: number): CellAttributes {
		const { f, b, u, a = "", l } = this.styles.get(style) ?? {};
		const attrs = defaultAttributes();
		const color = (value: Style["f"]): [0 | 1 | 2, number] =>
			value === undefined
				? [0, 0]
				: typeof value === "number"
					? [1, value]
					: [2, Number.parseInt(value.slice(1), 16)];
		[attrs.fgMode, attrs.fg] = color(f);
		[attrs.bgMode, attrs.bg] = color(b);
		[attrs.ulMode, attrs.ul] = color(u);
		attrs.bold = a.includes("b");
		attrs.dim = a.includes("d");
		attrs.italic = a.includes("i");
		attrs.underline = a.includes("u") ? (l ?? 1) : 0;
		attrs.inverse = a.includes("r");
		attrs.strikethrough = a.includes("s");
		attrs.overline = a.includes("o");
		attrs.blink = a.includes("k");
		attrs.invisible = a.includes("h");
		return attrs;
	}
}
