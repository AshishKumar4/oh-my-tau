/**
 * A pane a client looks at. It is opened as Home opens a pane (`TmuxPane`), which keeps its screen and passes on what
 * the user does, by its rules: to this pane only, while it runs what was listed. The screen goes to the client as
 * steps (`screen.ts`): the next one once fewer than two are on the way, with the newest state, never more than 60 a
 * second. So a slow network shows the newest screen, not a backlog.
 *
 * With `sizes`, the window takes the size of the client's room, as Home gives it when the user goes in: the latest
 * view to ask has it, here or in any other Home or service; one that lost it goes on looking and hears `sizes:false`.
 *
 *   client {v, op:"view", pane:{id, pid}, columns, rows, sizes}
 *   hub    {v, n, ...step}                              the last one has `end`
 *   client {v, ack:n}   {v, input:[...]}   {v, size:[columns, rows]}   {v, sizes:true}   {v, close:true}
 */
import { createRoot, effect, untrack } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { isRecord, toError } from "@oh-my-pi/pi-utils";
import { TmuxPane } from "../home/tmux-pane";
import { ChangedError } from "../home/tmux-server";
import type { TerminalPane } from "../home/workspace";
import { ScreenEncoder, type Step } from "./screen";
import { paneNamed } from "./terminals";

/** At most 60 steps a second. */
const STEP_MS = 1000 / 60;
/** Steps that may be on the way to the client at once. */
const ON_THE_WAY = 2;

/** The client's name of a view. */
export type ViewName = string | number;

const ACTIONS: ReadonlySet<string> = new Set(["press", "release", "move", "drag"]);
const BUTTONS: ReadonlySet<string> = new Set([
	"left",
	"middle",
	"right",
	"wheel-up",
	"wheel-down",
	"wheel-left",
	"wheel-right",
	"none",
]);
const MODIFIERS: Readonly<Record<string, MouseEvent["mods"][number]>> = { S: "shift", M: "alt", C: "ctrl" };

function isAction(value: unknown): value is MouseEvent["action"] {
	return typeof value === "string" && ACTIONS.has(value);
}

function isButton(value: unknown): value is MouseEvent["button"] {
	return typeof value === "string" && BUTTONS.has(value);
}

function isCount(value: unknown): value is number {
	return Number.isInteger(value) && Number(value) > 0;
}

function isCell(value: unknown): value is number {
	return Number.isInteger(value) && Number(value) >= 0;
}

export class PaneView {
	/** The pane, as the list names it. */
	readonly pane: Pick<TerminalPane, "id" | "pid">;
	readonly #v: ViewName;
	readonly #send: (frame: object) => void;
	readonly #pane: TmuxPane;
	readonly #encoder = new ScreenEncoder();
	readonly #stopWatching: () => void;
	/** Settles once the pane closed and gave back what it changed. */
	readonly closed: Promise<void>;
	#n = 0;
	#acked = 0;
	/** The screen changed since the last step. */
	#changed = true;
	#sentAt = -STEP_MS;
	#timer: NodeJS.Timeout | undefined;
	/** What the program copied since the last step. */
	#clip: string | undefined;
	/** Whether the client last heard that this view sizes the window. */
	#sizing = false;
	/** The client closed it: it hears nothing more. */
	#closing = false;
	#ended = false;

	/**
	 * Opens `pane` in a room of `columns` x `rows` for `send`, and gives its window that size if `sizes`; `gone` hears
	 * that nothing more comes.
	 */
	constructor(
		v: ViewName,
		pane: { id: string; pid: number },
		room: { columns: number; rows: number },
		sizes: boolean,
		send: (frame: object) => void,
		gone: () => void,
	) {
		this.#v = v;
		this.pane = pane;
		this.#send = send;
		this.#pane = new TmuxPane(pane, room, text => {
			this.#clip = text;
			this.#changes();
		});
		if (sizes) this.#pane.takeRoom();
		this.#stopWatching = createRoot(dispose => {
			effect(() => {
				this.#pane.version();
				this.#pane.sizing();
				this.#pane.title();
				untrack(() => this.#changes());
			});
			return dispose;
		});
		this.closed = this.#pane.closed.then(
			() => this.#end("closed"),
			(error: unknown) => this.#end(error instanceof ChangedError ? "changed" : toError(error).message),
		);
		void this.closed.finally(gone);
	}

	/**
	 * The view a `{v, op:"view", pane:{id, pid}, columns, rows, sizes}` request asks for, or why it cannot be opened, as
	 * the client hears it in `end`.
	 */
	static open(
		v: ViewName,
		request: Record<string, unknown>,
		send: (frame: object) => void,
		gone: () => void,
	): PaneView | string {
		const { columns, rows } = request;
		const pane = paneNamed(request.pane);
		if (!pane) return "Name the pane and its pid";
		if (!isCount(columns) || !isCount(rows)) return "Give the room as columns and rows";
		try {
			return new PaneView(v, pane, { columns, rows }, request.sizes === true, send, gone);
		} catch (error) {
			return toError(error).message;
		}
	}

	/** One frame of the client for this view. */
	receive(frame: Record<string, unknown>): void {
		const pane = this.#pane;
		if (typeof frame.ack === "number") {
			this.#acked = Math.min(this.#n, Math.max(this.#acked, frame.ack));
			this.#next();
		}
		if (Array.isArray(frame.input)) for (const input of frame.input) if (isRecord(input)) this.#input(input);
		if (Array.isArray(frame.size) && isCount(frame.size[0]) && isCount(frame.size[1]))
			pane.resize(frame.size[0], frame.size[1]);
		if (frame.sizes === true) pane.takeRoom();
		if (frame.close === true) this.close();
	}

	/** Runs a command bound to a key of the user's on the pane: false when the pane is not the one opened any more. */
	run(command: string): Promise<boolean> {
		return this.#pane.run(command);
	}

	/** History lines `[from, to)` as the client numbers them. */
	lines(from: number, to: number): Pick<Step, "rows" | "styles"> {
		return this.#encoder.lines(from, to);
	}

	/** The client is done with it: what it typed still reaches the pane, and it hears nothing more. */
	close(): void {
		this.#closing = true;
		this.#pane.close();
	}

	#input(input: Record<string, unknown>): void {
		const pane = this.#pane;
		if (typeof input.t === "string") pane.key({ id: "", kind: "press", text: input.t });
		else if (typeof input.k === "string") pane.tmuxKey(input.k);
		else if (typeof input.p === "string") pane.paste(input.p);
		else if (Array.isArray(input.m)) {
			const [action, button, y, x, mods] = input.m;
			if (!isAction(action) || !isButton(button) || !isCell(y) || !isCell(x)) return;
			const held = typeof mods === "string" ? [...mods].flatMap(mod => MODIFIERS[mod] ?? []) : [];
			pane.mouse({ action, button, row: y, col: x, mods: held }, x, y);
		}
	}

	#changes(): void {
		this.#changed = true;
		this.#next();
	}

	/** Sends what changed as soon as a step may go. */
	#next(): void {
		if (!this.#changed || this.#timer || this.#ended || this.#n - this.#acked >= ON_THE_WAY) return;
		const wait = this.#sentAt + STEP_MS - performance.now();
		if (wait > 0) {
			this.#timer = setTimeout(() => {
				this.#timer = undefined;
				this.#next();
			}, wait);
			return;
		}
		const terminal = this.#pane.terminal;
		// Before the first picture there is nothing to show; the picture changes the version.
		if (!terminal) return;
		this.#changed = false;
		const step = this.#encoder.step(terminal, this.#pane.title() || undefined);
		if (this.#clip !== undefined) step.clip = this.#clip;
		this.#clip = undefined;
		const sizing = this.#pane.sizing();
		if (sizing !== this.#sizing) step.sizes = this.#sizing = sizing;
		if (Object.keys(step).length === 0) return;
		this.#sentAt = performance.now();
		this.#send({ v: this.#v, n: ++this.#n, ...step });
	}

	#end(reason: string): void {
		this.#ended = true;
		clearTimeout(this.#timer);
		this.#stopWatching();
		if (!this.#closing) this.#send({ v: this.#v, n: ++this.#n, end: reason });
	}
}
