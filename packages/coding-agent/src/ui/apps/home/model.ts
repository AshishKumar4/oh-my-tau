/**
 * State of Home: the sessions and terminals of this PC as one list in a sidebar, the window of the selected one beside
 * it, and what the keys do. The window shows as it is while the user looks; going in, what they type goes to it.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type Accessor, batch, computed, createRoot, effect, signal, untrack } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import type { KeyEvent } from "@oh-my-pi/pi-tui/events";
import { flattenLine, stripControl } from "@oh-my-pi/pi-tui/text/sanitize";
import { toError } from "@oh-my-pi/pi-utils";
import type { HubLink } from "../../../home/hub-link";
import { type Question, questionOf } from "../../../home/question";
import { InputStream, LeftError, LostError, NoCommandError, type Ticket } from "../../../home/input-stream";
import { keyName } from "../../../home/tmux-input";
import type { Binding } from "../../../home/tmux-keys";
import { ChangedError, EndedError } from "../../../home/tmux-server";
import {
	type Answer,
	BACK_KEY,
	isSamePane,
	type PaneRef,
	type PassCopy,
	type TerminalPane,
	type TerminalWindow,
	type Workspace,
} from "../../../home/workspace";
import type { HubSession } from "../../../remote/hub";
import type { RecentWork } from "../../../remote/pc";
import { splitCardTitle } from "../../../utils/title-card";
import { shortenPath } from "../../../utils/render-utils";
import { Selections } from "./pane-screen";
import { actionOf, type KeyAction } from "./tmux-actions";
import { type HomeStream, type Into, WindowScreen } from "./window-screen";

/** Why a pane the user was asked about stays: it closed, or runs another program, since. */
const PANE_CHANGED = "This pane has closed or runs another program since Home asked, so it stays";

const WINDOWS_MS = 1_000;
const NOTICE_MS = 5_000;
/** A question that has just come up takes no answer: the key was meant for what stood there before. */
const NEW_QUESTION_MS = 300;
/** Until then the list fills up, and its first row is the selected one. */
const FILL_MS = 3_000;
/** What comes this soon after a key typed for a pane that has ended was typed for it as well. */
const TYPING_MS = 500;

export type Section = "asks" | "working" | "ready" | "terminals";
export const SECTIONS: readonly Section[] = ["asks", "working", "ready", "terminals"];

/** A line of the list: a session, the window it runs in, or both. */
export interface HomeRow {
	key: string;
	section: Section;
	name: string;
	/** What it is about. */
	topic: string;
	/** Epoch ms since when it is as it is. */
	since: number;
	session?: HubSession;
	window?: TerminalWindow;
	/** What Home shows and opens of it: the pane of the session, or the one that was active in the window. */
	pane?: TerminalPane;
}

/** The selected row, and what stands in for it once it is gone: what is in its window now, or its neighbor. */
interface Pin {
	key: string;
	window?: string;
	at: number;
}

/** Something to choose from: folders, or saved sessions. */
export interface Choice {
	key: string;
	label: string;
	detail?: string;
	cwd: string;
	sessionId?: string;
	at?: number;
}

export type Mode = "list" | "find" | "session" | "terminal" | "resume" | "rename" | "end";
/** The modes that pick one of {@link HomeModel.choices}. */
const CHOOSING: ReadonlySet<Mode> = new Set<Mode>(["session", "terminal", "resume"]);
const TYPING: ReadonlySet<Mode> = new Set<Mode>(["find", "session", "terminal", "resume", "rename"]);

/** Where the user is: the list of the sidebar, or the window beside it. */
export type Focus = "sidebar" | "window";

/** The columns of the sidebar, and of its slim form, of tiles alone. */
export const SIDEBAR_COLUMNS = 36;
export const SLIM_COLUMNS = 7;
/** A window as wide as a terminal of its own leaves room for the whole sidebar. */
const WINDOW_COLUMNS = 80;
/** Narrower than this, the sidebar covers the window while it has the focus. */
const COVERS_UNDER = 70;
/** An empty column on the window's ground between the sidebar and the window, so a program's text keeps off its edge. */
const GUTTER_COLUMNS = 1;

/** Where things are on the screen: the sidebar at the left, and the window. */
export interface Layout {
	/** The sidebar's columns; 0 while the window is alone. */
	readonly side: number;
	readonly slim: boolean;
	/** The window's first column and its size: past the empty column beside the sidebar, or under the sidebar where it covers the window. */
	readonly window: { readonly left: number; readonly columns: number; readonly rows: number };
}

export function layoutOf(width: number, height: number, focus: Focus, zoomed: boolean): Layout {
	const whole = { left: 0, columns: width, rows: height };
	if (focus === "window" && (zoomed || width < COVERS_UNDER)) return { side: 0, slim: false, window: whole };
	if (width < COVERS_UNDER) return { side: Math.min(SIDEBAR_COLUMNS, width), slim: false, window: whole };
	const slim = width < SIDEBAR_COLUMNS + GUTTER_COLUMNS + WINDOW_COLUMNS;
	const side = slim ? SLIM_COLUMNS : SIDEBAR_COLUMNS;
	const left = side + GUTTER_COLUMNS;
	return { side, slim, window: { left, columns: width - left, rows: height } };
}

/** Cells of the screen: from `row`, `col`, `rows` high and `columns` wide. */
export interface Rect {
	readonly row: number;
	readonly col: number;
	readonly rows: number;
	readonly columns: number;
}

/** A cell span of one row the user can click, and what a click there does. */
export interface Act {
	readonly row: number;
	readonly col: number;
	readonly columns: number;
	/** As {@link HomeModel.click} takes it. */
	readonly act: string;
}

/**
 * What is on the screen, as the painter drew it in the last frame that went to the terminal. Mouse, digits and what a
 * program copies ask this alone: the selected row may have moved on, the window may not show it yet, and a frame the
 * terminal did not take was never seen.
 */
export interface Painted {
	/** The row the user sees selected. */
	readonly row: HomeRow | undefined;
	/** The options of its question that Home's card shows whole, by index: none unless all of them. */
	readonly answers: ReadonlySet<number>;
	/** The pane drawn in the window, where some of it shows, at the place `layout` gives it. */
	readonly pane: Shown | undefined;
	/** The row of that pane as the frame listed it: the conversation a click there goes into. */
	readonly paneRow: HomeRow | undefined;
	readonly layout: Layout;
	/** Where Home drew over the pane: the keys, the question, what it asks at the foot. */
	readonly covers: readonly Rect[];
	/** What a click does where it is: only what shows, nothing under what covers it. */
	readonly acts: readonly Act[];
	/** The row whose end Home asks about, when all of the question shows. */
	readonly asks: string | undefined;
}

/** Nothing on the screen yet, or since it changed its size: nothing to act on until a frame of it goes out. */
function unpainted(layout: Layout): Painted {
	return {
		row: undefined,
		answers: new Set(),
		pane: undefined,
		paneRow: undefined,
		layout,
		covers: [],
		acts: [],
		asks: undefined,
	};
}

/** A window beside the sidebar: the row it is of, and its panes. */
export interface Shown {
	readonly row: HomeRow;
	/** The window, as {@link windowKey} names it. */
	readonly key: string;
	readonly screen: WindowScreen;
}

/**
 * What the question whether to end asks about: a row, as the sidebar's `x` does, which ends a session of omp or closes
 * the panes of the window it saw; or, as the user's tmux keys do, one pane of the shown window, or that window with the
 * panes it had, which never ends a session of its own.
 */
type Ending =
	| { readonly kind: "row" }
	| { readonly kind: "pane"; readonly shown: Shown; readonly pane: PaneRef }
	| { readonly kind: "window"; readonly shown: Shown; readonly panes: readonly PaneRef[] };

/** How long after the prefix the keys show, so that a fast hand never sees them. */
const PREFIX_PANEL_MS = 500;

export interface HomeOptions {
	hub: HubLink;
	workspace: Workspace;
	/** The folder Home was started in. */
	cwd: string;
	/** The size of Home's screen. */
	size: { readonly columns: Accessor<number>; readonly rows: Accessor<number> };
	/** Puts `text` on the user's clipboard. */
	copy(text: string): void;
	/** What a program in a shown window copies, as tmux passes it on. */
	pass: PassCopy;
	quit(): void;
	/** Whether the terminal tells which frames went to it ({@link HomeModel.presented}); else each painted one did. */
	reportsFrames: boolean;
}

/** What a notice says of a copy: how many lines, or characters of one. */
function copied(text: string): string {
	const lines = text.split("\n").length;
	const characters = [...text].length;
	return lines > 1 ? `Copied ${lines} lines` : `Copied ${characters} character${characters === 1 ? "" : "s"}`;
}

/** Text from elsewhere on one row: titles, names and paths may hold escape sequences. */
export const plain = (text: string): string => flattenLine(stripControl(text));
const shown = (cwd: string): string => plain(shortenPath(cwd));
/** What only a press does: held down, it would go on with whatever comes next. */
const REPEATS = /^(up|down|pageUp|pageDown|j|k|backspace|ctrl\+[npw]|alt\+backspace)$/;

function rowsOf(sessions: Iterable<HubSession>, windows: readonly TerminalWindow[]): HomeRow[] {
	const taken = new Set<string>();
	const rows: HomeRow[] = [];
	for (const session of sessions) {
		const { tty, status } = session;
		const window = tty ? windows.find(({ panes }) => panes.some(pane => pane.tty === tty)) : undefined;
		if (window) taken.add(window.id);
		const card = session.title ? splitCardTitle(session.title) : undefined;
		rows.push({
			key: `s${session.pid}`,
			section: status === "asking" || session.problem ? "asks" : status === "working" ? "working" : "ready",
			name: plain(window?.name ?? session.name ?? card?.code ?? path.basename(session.cwd ?? session.project)),
			topic: plain(card?.title ?? session.title ?? shown(session.cwd ?? session.project)),
			since: session.since,
			session,
			window,
			pane: window?.panes.find(pane => pane.tty === tty),
		});
	}
	for (const window of windows) {
		if (taken.has(window.id)) continue;
		rows.push({
			key: window.id,
			section: "terminals",
			name: plain(window.name ?? window.command ?? "shell"),
			topic: plain([window.name ? window.command : undefined, shown(window.cwd)].filter(Boolean).join("  ")),
			since: window.activeAt,
			window,
			pane: window.panes.find(pane => pane.active),
		});
	}
	const place = (row: HomeRow) => SECTIONS.indexOf(row.section);
	return rows.sort(
		(a, b) =>
			place(a) - place(b) ||
			(a.section === "terminals" && a.window && b.window
				? a.window.group.localeCompare(b.window.group) || a.window.index - b.window.index
				: b.since - a.since),
	);
}

/** The folders below what was typed so far of a path. */
async function foldersAt(typed: string): Promise<string[]> {
	const full = path.resolve(typed.replace(/^~(?=\/|$)/, os.homedir()));
	const isWhole = typed.endsWith("/") || typed === "~";
	const parent = isWhole ? full : path.dirname(full);
	const start = isWhole ? "" : path.basename(full).toLowerCase();
	const entries = await fs.readdir(parent, { withFileTypes: true }).catch(() => undefined);
	if (!entries) return [];
	const below = entries.filter(
		entry =>
			entry.isDirectory() &&
			entry.name.toLowerCase().startsWith(start) &&
			(start.startsWith(".") || !entry.name.startsWith(".")),
	);
	return [...(isWhole ? [full] : []), ...below.map(entry => path.join(parent, entry.name)).sort()];
}

/** A key or a paste for the window's program, or a key for the sidebar after the prefix. */
interface WindowInput {
	readonly key?: Pick<KeyEvent, "id" | "text" | "kind">;
	readonly paste?: string;
	/** Typed in the sidebar: after the prefix, for the shown window; else for the sidebar. */
	readonly isSidebar?: boolean;
}

/**
 * What waits for Home to know the prefix, see the active pane and read the keys: what the user typed, with its place in
 * the stream and where it goes, both as Home took it; or a press of the mouse among it, which lets go of a prefix.
 */
type Waiting = { readonly input: WindowInput; readonly into: Into } | { readonly press: true };

/**
 * The user's last command, or a place it took in the stream, until a frame showed its outcome: what they type meanwhile
 * goes behind it. `from` is the window it was typed in. `shows` is where tmux has the keys after it, the window and its
 * pane by id and process, which a frame shows; null for any frame, of a command that failed or went nowhere; undefined
 * until it settled.
 */
interface Behind {
	readonly ticket: Ticket;
	readonly from: string;
	shows?: { readonly key: string; readonly pane: PaneRef } | null;
}

/**
 * What Home holds back, as the user did it, behind a key of the prefix table that came while a command of theirs was
 * pending (CONTRACT 3b): that key's action, then the keys, pastes and clicks after it, a click as the pane the frame
 * they saw showed under it.
 */
type Held =
	| { readonly kind: "action"; readonly action: KeyAction; readonly isSidebar: boolean }
	| { readonly kind: "key"; readonly key: Pick<KeyEvent, "id" | "text" | "kind"> }
	| { readonly kind: "paste"; readonly text: string }
	| { readonly kind: "click"; readonly pane: PaneRef };

/** What a key of the prefix table does without a command, which nothing holds back. */
const SAYS: ReadonlySet<KeyAction["kind"]> = new Set(["keys", "copy", "needsTmux"]);
/** How long a navigation next in line waits for the command before it; past that, what was pending is withdrawn. */
const NAVIGATION_WAITS_MS = 5_000;
/** What Home says of what the user did that went nowhere. */
const LOST = "What was typed there went nowhere: its pane ended, or a command before it failed.";

/** The first frame of a window, which what the user did there before it waits for: it shows where the keys are. */
interface FirstFrame {
	readonly shown: Shown;
	readonly ticket: Ticket;
	readonly settle: (pane: PaneRef | undefined) => void;
}

function isInside(rect: Rect, { row, col }: { row: number; col: number }): boolean {
	return row >= rect.row && row < rect.row + rect.rows && col >= rect.col && col < rect.col + rect.columns;
}

/** The window of a row, which Home shows whole: one in tmux, else none. */
export function windowKey({ window }: HomeRow): string | undefined {
	return window?.id;
}

/** A tmux session as Home tells it apart: by its server, and its id there. */
function sessionKeyOf(window: TerminalWindow): string {
	return `${window.server} ${window.session}`;
}

/** A key as tmux names it in its tables, such as `C-b`, `%` or `Space`. */
function tmuxKeyName(key: Pick<KeyEvent, "id" | "text">): string | undefined {
	if (key.text !== undefined && [...key.text].length === 1) return key.text === " " ? "Space" : key.text;
	return keyName(key.id);
}

/**
 * The same conversation in the same window. A terminal can open another one under the same pid; another pane of the
 * window coming, going or becoming the active one changes neither.
 */
function isSame(a: HomeRow, b: HomeRow): boolean {
	const key = (row: HomeRow) => [row.key, row.session?.sessionId, windowKey(row)].join();
	return key(a) === key(b);
}

export class HomeModel {
	readonly mode = signal<Mode>("list");
	/** What is typed in the modes that type. */
	readonly input = signal("");
	readonly notice = signal<{ text: string; isProblem: boolean } | undefined>(undefined);
	readonly focus = signal<Focus>("sidebar");
	/** The window alone, as `C-b z` asks for it. */
	readonly zoomed = signal(false);
	/** The keys, listed over the window while the user reads them: `?` in the sidebar. */
	readonly keysShown = signal(false);
	readonly #shown = signal<Shown | undefined>(undefined);
	/** A window opening to take the place of the shown one, once it shows. */
	readonly #pending = signal<Shown | undefined>(undefined);
	/** Why the window of a row could not open; it is not tried again while the row stays as it is. */
	readonly #failure = signal<{ key: string; why: string } | undefined>(undefined);
	/** One selection for all panes of Home; a copy of it says so. */
	readonly selections = new Selections(text => {
		this.#options.copy(text);
		this.say(copied(text));
	});
	/** Ticks once a second, for the times in the list. */
	readonly now = signal(Date.now());
	readonly choices = signal<readonly Choice[] | undefined>(undefined);
	readonly #choice = signal(0);
	readonly #windows = signal<readonly TerminalWindow[] | undefined>(undefined);
	readonly #selected = signal<Pin | undefined>(undefined);
	/** When the user last looked at a session, by pid; before that, when Home began. */
	readonly #visits = signal<ReadonlyMap<number, number>>(new Map());
	readonly #begun = Date.now();
	readonly #options: HomeOptions;
	readonly #timers: Timer[] = [];
	#noticeTimer: Timer | undefined;
	/** Asked for each time something is to be chosen. */
	#recent: Promise<RecentWork> | undefined;
	/** Settles once the choices are those of what is typed; the number names what was typed, and where. */
	#choicesRead: Promise<void> = Promise.resolve();
	#choicesTurn = 0;
	/** The selected row as the user sees it, its question and since when, and how many of the options are in sight. */
	/** What the painter drew last, with the question it showed and since when. */
	#onScreen: Painted & { question?: string; at: number } = { ...unpainted(layoutOf(0, 0, "sidebar", false)), at: 0 };
	/** What the painter drew last, until a frame of it goes to the terminal. */
	#composed: Painted | undefined;
	/** Home is closing: nothing opens any more, and what is starting is waited for. */
	#closing = false;
	readonly #starting = new Set<Promise<void>>();
	/** Window lists are asked for side by side; a late one must not undo a newer one. */
	#windowsAsked = 0;
	#windowsRead = 0;
	#isOver = false;
	/** What `rename` and `end` were asked for. */
	#subject: HomeRow | undefined;
	/** Since when the question whether to end it is on screen. */
	#askedAt = Infinity;
	/** When the user last typed for the window, or could have. */
	#typedAt = -Infinity;
	/** The prefix key typed for the window, which goes with the next key. */
	#prefixed = false;
	/** A press that went into the window: what follows of it does nothing more. */
	#focusPress = false;
	/**
	 * What was typed for the window before Home knew its prefix and saw its active pane, or after the prefix while the
	 * user's keys are read: it goes on in its order once they are there, in the places it took.
	 */
	#waiting: Waiting[] = [];
	/** What the user does now goes behind this, until a frame showed its outcome. */
	#behind: Behind | undefined;
	/** The user's last command, until a frame showed its outcome: another key of theirs waits for it. */
	#lastCommand: Behind | undefined;
	/**
	 * What Home holds back, in order, while a key of the prefix table waits for the user's command before it, or while a
	 * navigation of Home's own goes to its window; none while nothing is held.
	 */
	#held: Held[] | undefined;
	/** The window a navigation goes to, once known, until a frame of it went out: what was held goes on then. */
	#arriving: { key?: string } | undefined;
	#heldTimer: Timer | undefined;
	#firstFrame: FirstFrame | undefined;
	/** The commands the last frame drawn was drawn after, settled: once that frame went out, it shows their outcome. */
	#composedAfter: ReadonlySet<Behind> = new Set();
	/** The place in the stream of the waiting input Home goes on with now: what it does there goes into it. */
	#slotNow: Into | undefined;
	/** The keys after the prefix, read as the prefix came, for the window it came for; none until then. */
	#table: { readonly shown: Shown; readonly keys: Promise<ReadonlyMap<string, Binding>> } | undefined;
	/** The keys after the prefix as read last, which the panel lists. */
	readonly keyTable = signal<ReadonlyMap<string, Binding> | undefined>(undefined);
	/** Until when a key bound with `-r` repeats without the prefix, as tmux's `repeat-time` has it. */
	#repeatUntil = 0;
	/** The keys of the user's tmux, over the window: those after the prefix a while after it, or all of them. */
	readonly prefixPanel = signal<"prefix" | "all" | undefined>(undefined);
	#prefixTimer: Timer | undefined;
	/** The windows the user went into, by their tmux session, the latest last: tmux's `last-window` goes by them. */
	readonly #wentInto = new Map<string, string[]>();
	/** What the question whether to end asks about. */
	#ending: Ending = { kind: "row" };
	/** Who was in the window when a question came from there, and how: after the answer they are in it again. */
	#askedFrom: { readonly shown: Shown; readonly zoomed: boolean } | undefined;
	/** Windows Home let go of, until they gave their size back: Home waits for them as it closes. */
	readonly #retired = new Set<Promise<void>>();
	/** What the user does in windows, in its order, to the panes it was meant for (CONTRACT 3b). */
	readonly #stream: HomeStream;
	#stopEffects: (() => void) | undefined;
	/** First list line on the screen (kept by the painter). */
	top = 0;

	constructor(options: HomeOptions) {
		this.#options = options;
		this.#stream = new InputStream<WindowScreen>(
			pane => options.workspace.port(pane),
			() => this.say(LOST, true),
		);
	}

	readonly #all: Accessor<HomeRow[]> = computed(() =>
		rowsOf(this.#options.hub.sessions()?.values() ?? [], this.#windows() ?? []),
	);

	readonly count = (section: Section): number => this.#all().filter(row => row.section === section).length;

	/** The list, narrowed to what is searched for. */
	readonly rows: Accessor<HomeRow[]> = computed(() => {
		const words = this.mode() === "find" ? this.input().toLowerCase().split(/\s+/).filter(Boolean) : [];
		const rows = this.#all();
		if (words.length === 0) return rows;
		return rows.filter(row => {
			const text = `${row.name} ${row.topic} ${row.window?.cwd ?? row.session?.cwd ?? ""}`.toLowerCase();
			return words.every(word => text.includes(word));
		});
	});

	/** The hub starts with an empty list, so an empty one counts only after a while. */
	readonly isLoading: Accessor<boolean> = () =>
		!this.#windows() || (!this.#options.hub.sessions()?.size && this.now() - this.#begun < FILL_MS);

	readonly current: Accessor<HomeRow | undefined> = () => {
		const rows = this.rows();
		const pin = this.#selected();
		if (!pin) return rows[0];
		return (
			rows.find(row => row.key === pin.key) ??
			rows.find(row => pin.window !== undefined && row.window?.id === pin.window) ??
			rows[Math.min(pin.at, rows.length - 1)]
		);
	};

	/** Keep `row` selected wherever the list moves it: a key must act on what the user saw. */
	#pin(row = this.current()): void {
		if (row) this.#selected.set({ key: row.key, window: row.window?.id, at: this.rows().indexOf(row) });
	}

	/** The window beside the sidebar. */
	readonly shown: Accessor<Shown | undefined> = () => this.#shown();

	/** Why the selected row's window could not open. */
	readonly failure: Accessor<string | undefined> = () => {
		const failure = this.#failure();
		const row = this.current();
		return failure && row && windowKey(row) === failure.key ? failure.why : undefined;
	};

	readonly layout: Accessor<Layout> = () =>
		layoutOf(this.#options.size.columns(), this.#options.size.rows(), this.focus(), this.zoomed());

	/** What the selected session asks. */
	readonly question: Accessor<Question | undefined> = () => {
		const row = this.current();
		return row && this.questionOf(row);
	};

	questionOf({ session }: HomeRow): Question | undefined {
		return session?.status === "asking" ? questionOf(session) : undefined;
	}

	readonly isChoosing: Accessor<boolean> = () => CHOOSING.has(this.mode());
	readonly isTyping: Accessor<boolean> = () => TYPING.has(this.mode());
	readonly choice: Accessor<number> = () => Math.min(this.#choice(), Math.max(0, (this.choices()?.length ?? 1) - 1));

	/** It finished since the user last looked at it, and is not before their eyes now. */
	isNew(row: HomeRow): boolean {
		const { session } = row;
		if (session?.status !== "idle" || this.#shown()?.row.session?.pid === session.pid) return false;
		return session.since > (this.#visits().get(session.pid) ?? this.#begun);
	}

	/** The painter tells what it drew; it is on the screen once a frame of it goes to the terminal. */
	paints(painted: Painted): void {
		this.#composed = painted;
		this.#composedAfter = new Set(
			[this.#behind, this.#lastCommand].filter((each): each is Behind => each?.shows !== undefined),
		);
		if (!this.#options.reportsFrames) this.presented();
	}

	/** A frame went to the terminal: what the painter drew last is what the user sees. */
	presented(): void {
		const painted = this.#composed;
		if (!painted) return;
		// What the mouse points at in the pane is of this frame from now on.
		painted.pane?.screen.commit();
		this.#shownOutcome(painted.pane);
		// The time to read whether to end a row starts as all of that question first stands there.
		if (painted.asks !== this.#onScreen.asks) this.#askedAt = painted.asks === undefined ? Infinity : Date.now();
		const question = painted.row && this.questionOf(painted.row)?.id;
		const { question: before, answers: answered, at } = this.#onScreen;
		// The time to read starts as the whole question first stands there.
		const isStill = question === before && answered.size > 0 && painted.answers.size > 0;
		this.#onScreen = { ...painted, question, at: isStill ? at : Date.now() };
		// What waited for this frame goes on, as the user sees it.
		this.#advanceHeld();
	}

	/**
	 * A frame of `pane` went out: the user's last command whose outcome it shows, drawn after it settled, is behind
	 * them; so is the first frame of a window that waited for one. It shows the outcome with the pane tmux answered
	 * active, by id and process; or with another, once the window as tmux listed it after the command has another
	 * active, by someone else's doing since or as that pane ended: what the user sees is what they act on then.
	 */
	#shownOutcome(pane: Shown | undefined): void {
		const first = this.#firstFrame;
		if (first && first.shown === pane && pane.screen.isSeen) {
			this.#firstFrame = undefined;
			first.settle(pane.screen.activeSeen());
		}
		for (const behind of this.#composedAfter) {
			const { shows } = behind;
			const isShown =
				shows === null ||
				(shows !== undefined &&
					shows.key === pane?.key &&
					(isSamePane(pane.screen.activeSeen(), shows.pane) ||
						!isSamePane(pane.screen.window.layout().active, shows.pane)));
			if (!isShown) continue;
			if (this.#behind === behind) this.#behind = undefined;
			if (this.#lastCommand === behind) this.#lastCommand = undefined;
		}
	}

	/**
	 * Where what the user does in `shown` now goes, as Home takes it: behind their last command whose outcome no frame
	 * showed yet; to the pane the frame they saw showed active; or, before a frame of the window went out, where its
	 * first frame shows the keys.
	 */
	#into(shown: Shown): Into {
		const behind = this.#behind;
		if (behind) return { to: { behind: behind.ticket } };
		const active = shown.screen.activeSeen();
		if (active) return { to: { pane: active } };
		if (this.#firstFrame?.shown !== shown) {
			// One of another window that showed none: what waited for it goes nowhere.
			this.#firstFrame?.settle(undefined);
			const keys = Promise.withResolvers<PaneRef | undefined>();
			const ran = Promise.reject(new NoCommandError());
			ran.catch(() => undefined);
			this.#firstFrame = { shown, ticket: { ran, keys: keys.promise }, settle: keys.resolve };
		}
		return { to: { behind: this.#firstFrame.ticket } };
	}

	/** Where what the user does now goes: into the place the waiting input Home goes on with took, else as {@link #into}. */
	#take(shown: Shown): Into {
		const now = this.#slotNow;
		this.#slotNow = undefined;
		return now ?? this.#into(shown);
	}

	/** A command of the user's in `shown`, made by `make` where it goes: what they do after it goes behind it. */
	#userCommand(shown: Shown, make: (into: Into) => Ticket): Ticket {
		const into = this.#take(shown);
		const ticket = make(into);
		// A place reserved for it stands where it is among what the user typed already.
		if (into.slot) this.#lastCommand = this.#watch(ticket, shown);
		else this.#track(ticket, shown);
		return ticket;
	}

	/** `ticket` is the user's last command, typed in `shown`: what they do next goes behind it. */
	#track(ticket: Ticket, shown: Shown): void {
		const behind = this.#watch(ticket, shown);
		this.#behind = behind;
		this.#lastCommand = behind;
	}

	/**
	 * `ticket`, typed in `shown`, until a frame showed its outcome. A place that held no command shows where what was
	 * typed there went.
	 */
	#watch(ticket: Ticket, shown: Shown): Behind {
		const behind: Behind = { ticket, from: shown.key };
		const settle = (shows: Behind["shows"]) => {
			behind.shows = shows;
			if (this.#behind === behind || this.#lastCommand === behind) this.#shown.peek()?.screen.redraw();
		};
		ticket.ran.then(
			answer => settle({ key: answer.terminal, pane: answer.pane }),
			async () => {
				const pane = await ticket.keys;
				settle(pane ? { key: pane.id.replace(/%\d+$/, ""), pane } : null);
			},
		);
		return behind;
	}

	/** A place in the stream for what the user did now in `shown`, which Home fills once it knows what that is. */
	#reserve(shown: Shown): Into {
		const { to } = this.#into(shown);
		const slot = this.#stream.reserve(to, shown.screen);
		this.#behind = this.#watch(slot.ticket, shown);
		return { to, slot };
	}

	/** The pane the user sees in the window, if it is the one Home holds open. */
	#paintedPane(): Shown | undefined {
		const { pane } = this.#onScreen;
		return pane === this.#shown.peek() ? pane : undefined;
	}

	/** The selected row, unless it is not what was drawn any more: nobody has seen that yet. */
	#seen(): HomeRow | undefined {
		const row = this.current();
		const { row: drawn } = this.#onScreen;
		return row && drawn && isSame(row, drawn) ? row : undefined;
	}

	readonly subject = (): HomeRow | undefined => this.#subject;

	/** `row` as it is now: a session that joins takes the place of the window it was started in. */
	latest(row: HomeRow): HomeRow | undefined {
		const rows = this.#all();
		return (
			rows.find(other => other.key === row.key) ??
			rows.find(other => other.window && other.window.id === row.window?.id)
		);
	}

	run(): void {
		void this.#readWindows();
		this.#timers.push(
			setInterval(() => {
				this.now.set(Date.now());
				if (this.mode.peek() !== "find" && Date.now() - this.#begun > FILL_MS) this.#pin();
				void this.#readWindows();
			}, WINDOWS_MS),
		);
		this.#stopEffects = createRoot(dispose => {
			// The window beside the sidebar is the selected row's, unless what is to be chosen stands there.
			effect(() => {
				if (this.isChoosing()) return;
				const row = this.current();
				untrack(() => this.#look(row));
			});
			// A screen of another size shows nothing the user has seen: nothing acts until a frame of it goes out.
			effect(() => {
				this.#options.size.columns();
				this.#options.size.rows();
				untrack(() => {
					this.#composed = undefined;
					this.#onScreen = { ...unpainted(this.layout()), at: 0 };
					this.#askedAt = Infinity;
				});
			});
			// It takes the place of the one shown once it shows: a picture of it is there.
			effect(() => {
				const pending = this.#pending();
				if (pending?.screen.hasPicture()) untrack(() => this.#swap(pending));
			});
			effect(() => {
				const shown = this.#shown();
				const { window } = this.layout();
				shown?.screen.resize(window.columns, window.rows);
			});
			// What was typed before the window told its prefix and showed its active pane goes on once it has.
			effect(() => {
				const shown = this.#shown();
				if (shown?.screen.hasPicture() && shown.screen.window.keys() && !this.#table)
					untrack(() => this.#typeWaiting(shown));
			});
			return dispose;
		});
	}

	dispose(): void {
		this.#isOver = true;
		clearTimeout(this.#prefixTimer);
		for (const timer of this.#timers) clearInterval(timer);
		clearTimeout(this.#noticeTimer);
		this.#stopEffects?.();
	}

	/**
	 * Closes the windows Home holds, once what the user did there went out, which gives a window it sized its own size
	 * back; one still starting, and those let go of before, too.
	 */
	async close(): Promise<void> {
		this.#closing = true;
		this.#letGo();
		const screens = [this.#shown.peek(), this.#pending.peek()].flatMap(held => (held ? [held.screen] : []));
		for (const screen of screens) this.#retire(screen);
		// A command of the user's that runs on, or waits, from any window, ends with Home.
		this.#stream.leave();
		// A start on its way opens nothing any more; it is waited for, beside the windows giving their size back.
		await Promise.allSettled([...this.#starting, ...this.#retired]);
		await this.#stream.close();
	}

	/** Lets go of `screen`, which Home waits for as it closes. */
	#retire(screen: WindowScreen): void {
		this.#gone(screen);
		screen.close();
		const closed = screen.closed.catch(() => undefined);
		this.#retired.add(closed);
		void closed.finally(() => this.#retired.delete(closed));
	}

	/**
	 * `screen` ends, as Home lets go of it or as it ended by itself, could not open or go on: what waited for its first
	 * frame goes nowhere, and so does what waited for the keys in it, the window shown, their places given up. Every way
	 * a window's screen ends comes here.
	 */
	#gone(screen: WindowScreen): void {
		if (this.#firstFrame?.shown.screen === screen) {
			this.#firstFrame.settle(undefined);
			this.#firstFrame = undefined;
		}
		if (this.#shown.peek()?.screen !== screen) return;
		this.#dropWaiting();
		this.#dropHeld();
	}

	/**
	 * Shows the window of `row` beside the sidebar, as it is: it opens, and takes the place of the one shown once it
	 * shows. While the user is in a window, it stays.
	 */
	#look(row: HomeRow | undefined): void {
		const key = row && windowKey(row);
		const shown = this.#shown.peek();
		const pending = this.#pending.peek();
		if (pending ? key === pending.key : key === shown?.key) return;
		if (shown && this.focus.peek() === "window") return;
		// What opened for a row the user moved on from goes again.
		if (pending) this.#retire(pending.screen);
		this.#pending.set(undefined);
		if (key === shown?.key) return;
		if (!row?.window || !key || this.#failure.peek()?.key === key || this.#closing) return this.#replace(undefined);
		const { window } = this.layout();
		const room = { columns: window.columns, rows: window.rows };
		// What its program copies reaches the user's clipboard while the user sees it, and only then.
		const pass: PassCopy = (text, selections) => {
			if (this.#paintedPane() === next) this.#options.pass(text, selections);
		};
		const screen = new WindowScreen(
			this.#options.workspace.openWindow(row.window, room, pass),
			this.#stream,
			this.selections,
		);
		const next: Shown = { row, key, screen };
		this.#pending.set(next);
		screen.closed.then(
			() => this.#ended(next),
			(error: unknown) => this.#ended(next, error),
		);
	}

	#swap(next: Shown): void {
		if (this.#pending.peek() !== next) return;
		this.#pending.set(undefined);
		this.#replace(next);
	}

	/** `next` is the window shown; the one before closes, seen up to now. */
	#replace(next: Shown | undefined): void {
		const before = this.#shown.peek();
		if (before === next) return;
		this.#shown.set(next);
		if (before) this.#retire(before.screen);
		const visits = new Map(this.#visits.peek());
		for (const seen of [before, next]) if (seen?.row.session) visits.set(seen.row.session.pid, Date.now());
		this.#visits.set(visits);
	}

	/**
	 * A window Home held closed: by itself, or it could not open or go on, saying why. One that failed is not opened
	 * again by looking, only by going in.
	 */
	#ended(entry: Shown, error?: unknown): void {
		this.#gone(entry.screen);
		const why = error === undefined ? undefined : toError(error).message;
		if (why) this.#failure.set({ key: entry.key, why });
		if (this.#pending.peek() === entry) this.#pending.set(undefined);
		if (this.#shown.peek() === entry) {
			this.#shown.set(undefined);
			if (why && this.focus.peek() === "window") this.say(why, true);
			if (this.focus.peek() === "window") {
				// What the user goes on typing was for the window, which ended under their hands.
				this.#typedAt = performance.now();
				this.#toSidebar();
			}
		}
		void this.#readWindows();
	}

	/** Back to the sidebar, with the rest of the screen. */
	#toSidebar(): void {
		this.#prefixed = false;
		this.#repeatUntil = 0;
		this.#table = undefined;
		this.#hidePrefixPanel();
		this.#dropWaiting();
		batch(() => {
			this.focus.set("sidebar");
			this.zoomed.set(false);
		});
	}

	/** What Home asks to end, beyond a row of the sidebar: a pane of the shown window, or that window. */
	endsWhat(): "row" | "pane" | "window" {
		return this.#ending.kind;
	}

	/** What the question whether to end asks about, as the painter names it: a row, a pane, or a window with its panes. */
	ending(): string | undefined {
		const row = this.#subject;
		const ending = this.#ending;
		if (!row) return undefined;
		if (ending.kind === "pane") return `${row.key} pane ${ending.pane.id}=${ending.pane.pid}`;
		if (ending.kind === "window")
			return `${row.key} window ${ending.panes.map(pane => `${pane.id}=${pane.pid}`).join(",")}`;
		return row.key;
	}

	/** How many panes the question whether to end a window of tmux's own keys names. */
	endsPanes(): number {
		return this.#ending.kind === "window" ? this.#ending.panes.length : 0;
	}

	/** The windows of tmux, read again: the sidebar names what runs in each now. */
	async #readWindows(): Promise<void> {
		const turn = ++this.#windowsAsked;
		try {
			const windows = await this.#options.workspace.windows();
			if (turn < this.#windowsRead) return;
			this.#windowsRead = turn;
			this.#windows.set(windows);
		} catch (error) {
			this.#windows.set(this.#windows.peek() ?? []);
			this.say(toError(error).message, true);
		}
	}

	say(text: string, isProblem = false): void {
		// What was still under way ends with Home.
		if (this.#isOver) return;
		this.notice.set({ text: plain(text), isProblem });
		clearTimeout(this.#noticeTimer);
		this.#noticeTimer = setTimeout(() => this.notice.set(undefined), NOTICE_MS);
	}

	select(row: HomeRow): void {
		this.#pin(row);
	}

	/** Move by `step` in the list, or in what there is to choose from. */
	move(step: number): void {
		if (this.#isConfirming()) return;
		if (this.isChoosing()) {
			const count = this.choices.peek()?.length ?? 0;
			this.#choice.set(Math.max(0, Math.min(count - 1, this.choice() + step)));
			return;
		}
		const rows = this.rows();
		const at = rows.findIndex(row => row.key === this.current()?.key);
		const next = rows[Math.max(0, Math.min(rows.length - 1, at + step))];
		if (next) this.select(next);
	}

	/** Goes into the window of `row`: what is typed goes to it, and a window of it alone takes Home's size. */
	open(row = this.#seen()): void {
		if (this.#closing) return;
		if (!row?.window) {
			// What follows was typed for what the user thought they opened.
			this.#typedAt = performance.now();
			if (row) this.say(`${row.name} runs in a terminal outside tmux, so it cannot be opened here.`, true);
			return;
		}
		this.#pin(row);
		this.#show("list");
		const key = windowKey(row);
		this.#failure.set(undefined);
		this.#look(row);
		const pending = this.#pending.peek();
		if (pending && pending.key === key) this.#swap(pending);
		const shown = this.#shown.peek();
		if (!shown || shown.key !== key) return;
		// A command of another window that the user left behind: what they do here is for what they see here. One that
		// led here goes on.
		const isElsewhere = (behind: Behind | undefined) => behind && behind.from !== key && behind.shows?.key !== key;
		if (isElsewhere(this.#behind)) this.#behind = undefined;
		if (isElsewhere(this.#lastCommand)) this.#lastCommand = undefined;
		this.focus.set("window");
		shown.screen.takeRoom();
		// tmux's `last-window` goes by the windows the user went into, in their session.
		const session = sessionKeyOf(row.window);
		const went = (this.#wentInto.get(session) ?? []).filter(id => id !== row.window?.id);
		this.#wentInto.set(session, [...went, row.window.id]);
	}

	/**
	 * To the window of `row` from another one, as tmux's keys go to another window: in it, the zoom kept, when the user
	 * was `inside`; else it is selected in the sidebar.
	 */
	#goTo(row: HomeRow, inside: boolean): void {
		const zoomed = this.zoomed.peek();
		batch(() => {
			this.focus.set("sidebar");
			this.#pin(row);
		});
		if (!inside) return;
		this.open(row);
		this.zoomed.set(zoomed && this.focus.peek() === "window");
	}

	/** Whether one row is asked about, and everything else waits. */
	#isConfirming(): boolean {
		return this.mode.peek() === "end" || this.mode.peek() === "rename";
	}

	/** Answers the question the user sees, never one that took its place. */
	async answer(at: number): Promise<void> {
		const row = this.#seen();
		const question = row && this.questionOf(row);
		const option = question?.options[at];
		const { question: seen, answers, at: since } = this.#onScreen;
		if (!row?.session || !option || seen !== question?.id || !answers.has(at)) return;
		if (Date.now() - since < NEW_QUESTION_MS) return;
		const { pid } = row.session;
		await this.#do(async () => {
			await this.#options.hub.ask("answer", { pid, response: option.response });
			this.say(`Answered: ${option.label}`);
		});
	}

	async #do(work: () => Promise<void>): Promise<void> {
		try {
			await work();
		} catch (error) {
			this.say(toError(error).message, true);
		}
	}

	#show(mode: Mode, input = ""): void {
		batch(() => {
			this.mode.set(mode);
			this.input.set(input);
			this.choices.set(undefined);
			this.#choice.set(0);
		});
		this.#choicesTurn++;
		if (CHOOSING.has(mode)) this.#choicesRead = this.#readChoices();
	}

	/** Open one of the modes the hints name. */
	enter(mode: Mode): void {
		const seen = this.#seen();
		// What ends is the row as the user saw it, with the panes it had then: tmux checks them as it closes.
		const row = mode === "end" && seen ? this.#onScreen.row : seen;
		this.#subject = row;
		// Asked about a pane or a window of tmux's keys, only by those keys.
		this.#ending = { kind: "row" };
		this.#askedFrom = undefined;
		if (mode === "rename") {
			if (!row?.window) return this.say("Only a window has a name to change.", true);
			return this.#show(mode, row.window.name ?? "");
		}
		if (mode === "end") {
			if (!row) return;
			this.#askedAt = Infinity;
		}
		if (CHOOSING.has(mode)) {
			this.#recent = this.#options.hub.ask("recent");
			// Whoever needs it hears of it; for a typed path nobody does.
			this.#recent.catch(() => {});
		}
		this.#show(mode);
	}

	async #readChoices(): Promise<void> {
		const turn = ++this.#choicesTurn;
		const typed = this.input.peek().trim();
		const isResuming = this.mode.peek() === "resume";
		await this.#do(async () => {
			const choices = isResuming ? await this.#savedSessions(typed) : await this.#folders(typed);
			if (turn === this.#choicesTurn) this.choices.set(choices);
		});
	}

	async #folders(typed: string): Promise<Choice[]> {
		const isPath = /^[~/.]/.test(typed);
		const recent = isPath ? undefined : await this.#recent;
		const places = isPath
			? (await foldersAt(typed)).map(cwd => ({ cwd, at: undefined }))
			: [{ cwd: this.#options.cwd, at: undefined }, ...(recent?.projects ?? [])].filter(({ cwd }) =>
					cwd.toLowerCase().includes(typed.toLowerCase()),
				);
		const once = new Map(places.map(place => [place.cwd, place] as const));
		return [...once.values()].map(({ cwd, at }) => ({
			key: cwd,
			label: plain(path.basename(cwd) || cwd),
			detail: cwd === this.#options.cwd && !isPath ? `${shown(cwd)}  (here)` : shown(cwd),
			cwd,
			at,
		}));
	}

	async #savedSessions(typed: string): Promise<Choice[]> {
		const live = new Set([...(this.#options.hub.sessions()?.values() ?? [])].map(session => session.sessionId));
		const recent = await this.#recent;
		return (recent?.sessions ?? [])
			.filter(saved => !live.has(saved.sessionId))
			.filter(saved => `${saved.title} ${saved.cwd}`.toLowerCase().includes(typed.toLowerCase()))
			.map(saved => ({ ...saved, key: saved.sessionId, label: plain(saved.title), detail: shown(saved.cwd) }));
	}

	/** The choices for what is typed now. A path pasted a moment ago has not been looked at yet. */
	async #choicesOfNow(): Promise<readonly Choice[] | undefined> {
		const turn = this.#choicesTurn;
		await this.#choicesRead;
		return turn === this.#choicesTurn ? this.choices.peek() : undefined;
	}

	/** Go on typing below the chosen folder. */
	async #complete(): Promise<void> {
		const chosen = (await this.#choicesOfNow())?.[this.choice()];
		if (chosen) this.#type(`${shortenPath(chosen.cwd)}/`);
	}

	/** Start or resume what is chosen, or the choice that `key` names, and go there. */
	async choose(key?: string): Promise<void> {
		const mode = this.mode.peek();
		const choices = await this.#choicesOfNow();
		const choice = key === undefined ? choices?.[this.choice()] : choices?.find(other => other.key === key);
		if (!choice || this.#closing) return;
		this.#show("list");
		const live = this.#all().find(row => choice.sessionId && row.session?.sessionId === choice.sessionId);
		if (live) return this.open(live);
		const starting = this.#do(async () => {
			this.say(mode === "terminal" ? "Opening a terminal…" : "Starting a session…");
			const window =
				mode === "terminal"
					? (await this.#options.workspace.start(choice.cwd)).id
					: (
							await this.#options.hub.ask("start", {
								cwd: choice.cwd,
								sessionId: choice.sessionId,
							})
						).window;
			await this.#readWindows();
			const row = this.#all().find(other => other.window?.id === window);
			this.notice.set(undefined);
			// Until its shell has started, tmux only sees itself in it.
			if (row) this.open(mode === "terminal" ? { ...row, name: "shell", topic: shown(choice.cwd) } : row);
		});
		this.#starting.add(starting);
		await starting;
		this.#starting.delete(starting);
	}

	async #rename(): Promise<void> {
		const window = this.#subject?.window;
		const name = this.input.peek().trim();
		this.#leaveQuestion();
		if (!window || !name) return;
		await this.#do(async () => {
			await this.#options.workspace.rename(window.id, name);
			await this.#readWindows();
		});
	}

	async #end(): Promise<void> {
		const row = this.#subject;
		// Nothing ends by an answer to a question that nobody can have read, all of it, a while.
		if (!row || this.#onScreen.asks !== this.ending() || Date.now() - this.#askedAt < NEW_QUESTION_MS) return;
		const ending = this.#ending;
		this.#ending = { kind: "row" };
		if (ending.kind === "pane") {
			// The window goes on, its other panes too: whoever asked from there is in it again.
			this.#leaveQuestion();
			// What the user types next goes where tmux has the keys after it, or nowhere once the window ended with it.
			const ticket = ending.shown.screen.killPane(ending.pane);
			this.#track(ticket, ending.shown);
			return this.#do(async () => {
				try {
					await ticket.ran;
				} catch (error) {
					// The window ended with its last pane: Home is in the sidebar now, as it would be.
					if (error instanceof EndedError) return;
					// What was asked about is not there to close: another program runs in the pane, or none.
					if (error instanceof ChangedError) throw new Error(PANE_CHANGED);
					throw error;
				}
			});
		}
		if (ending.kind === "window") {
			this.#leaveQuestion(true);
			const window = ending.shown.row.window;
			return this.#do(async () => {
				if (window) await this.#options.workspace.close(window.id, ending.panes);
				this.say(`Closed ${row.name}.`);
				await this.#readWindows();
			});
		}
		this.#leaveQuestion(true);
		await this.#do(async () => {
			if (row?.session)
				await this.#options.hub.ask("end", { pid: row.session.pid, sessionId: row.session.sessionId });
			else if (row && this.latest(row)?.session) throw new Error("A session runs there now, so it stays open.");
			else if (row?.window) await this.#options.workspace.close(row.window.id, row.window.panes);
			if (row) this.say(row.session ? `${row.name} saves and ends.` : `Closed ${row.name}.`);
			await this.#readWindows();
		});
	}

	/** Accept what the open mode asks for. */
	confirm(): void {
		const mode = this.mode.peek();
		if (CHOOSING.has(mode)) void this.choose();
		else if (mode === "rename") void this.#rename();
		else if (mode === "end") void this.#end();
		else this.open();
	}

	cancel(): void {
		// Only `q` leaves: one step back too many must not.
		if (this.mode.peek() === "end" || this.mode.peek() === "rename") this.#leaveQuestion();
		else if (this.mode.peek() !== "list") this.#show("list");
	}

	/**
	 * The question is answered or let go of: whoever was in the window when it came from there is in it again, as it
	 * was, while it is the one shown. `isGone` when the answer ends that window: what they type on until they see the
	 * sidebar goes nowhere.
	 */
	#leaveQuestion(isGone = false): void {
		const from = this.#askedFrom;
		this.#askedFrom = undefined;
		this.#show("list");
		if (!from) return;
		if (isGone || this.#shown.peek() !== from.shown) {
			this.#typedAt = performance.now();
			return;
		}
		batch(() => {
			this.focus.set("window");
			this.zoomed.set(from.zoomed);
		});
	}

	#type(text: string): void {
		this.input.set(text);
		if (this.isChoosing()) {
			this.#choice.set(0);
			this.#choicesRead = this.#readChoices();
		}
	}

	/** Whether the pane ended while the user was typing for it, and still is. */
	#isStray(): boolean {
		const now = performance.now();
		if (now - this.#typedAt > TYPING_MS) return false;
		this.#typedAt = now;
		return true;
	}

	paste(text: string): boolean {
		if (this.#held) {
			this.#held.push({ kind: "paste", text });
			return true;
		}
		const shown = this.#shown.peek();
		if (shown && this.focus.peek() === "window") this.#toWindow({ paste: text }, shown);
		else if (this.#isStray()) return true;
		else if (this.isTyping()) this.#type(this.input.peek() + stripControl(text).replace(/\s+/g, " "));
		return true;
	}

	key(key: Pick<KeyEvent, "id" | "text" | "kind">): boolean {
		// The back key, too, is let go of after it has done its work.
		if (key.kind === "release") return false;
		if (this.#held) {
			this.#held.push({ kind: "key", key });
			return true;
		}
		const shown = this.#shown.peek();
		if (shown && this.focus.peek() === "window") {
			this.#toWindow({ key }, shown);
			return true;
		}
		if (this.#isStray()) return true;
		// The prefix of the shown window's tmux, and the key after it, do there what they do from inside it.
		if (shown && this.mode.peek() === "list" && !this.keysShown.peek() && this.#prefixInSidebar(key, shown))
			return true;
		return this.#sidebarKey(key);
	}

	#sidebarKey(key: Pick<KeyEvent, "id" | "text" | "kind">): boolean {
		const { id, text } = key;
		// The list of keys goes with the next key, which does what it does.
		if (this.keysShown.peek()) {
			this.keysShown.set(false);
			if (id === "?" || id === "escape") return true;
		}
		// To the window, and back with the same key.
		if (id === BACK_KEY) {
			this.open();
			return true;
		}
		if (key.kind === "repeat" && !REPEATS.test(id) && !(this.isTyping() && text)) return true;
		if (this.mode.peek() === "list") this.#pin();
		if (id === "ctrl+c") this.#options.quit();
		else if (this.mode.peek() === "end") {
			if (id === "y" || id === "enter") this.confirm();
			else this.cancel();
		} else if (id === "escape") this.cancel();
		else if (id === "enter") this.confirm();
		else if (id === "up" || id === "ctrl+p") this.move(-1);
		else if (id === "down" || id === "ctrl+n") this.move(1);
		else if (id === "pageUp") this.move(-10);
		else if (id === "pageDown") this.move(10);
		else if (id === "home") this.move(-Infinity);
		else if (id === "end") this.move(Infinity);
		else if (this.isTyping()) return this.#edit(id, text);
		else return this.#command(id);
		return true;
	}

	/**
	 * The prefix of the shown window's tmux in the sidebar, and the key after it: what the user's table binds it to,
	 * for that window, the focus staying in the sidebar. What comes while the table is read waits for it, in its place.
	 */
	#prefixInSidebar(key: Pick<KeyEvent, "id" | "text" | "kind">, shown: Shown): boolean {
		if (this.#waiting.length > 0 || this.#table) {
			this.#waiting.push({ input: { key, isSidebar: true }, into: this.#reserve(shown) });
			return true;
		}
		const name = tmuxKeyName(key);
		if (this.#prefixed) {
			this.#prefixed = false;
			this.#hidePrefixPanel();
			this.#afterPrefix(name, shown, true);
			return true;
		}
		const facts = shown.screen.window.keys();
		if (!facts || name === undefined || (name !== facts.prefix && name !== facts.prefix2)) return false;
		this.#prefix(shown, facts.missing);
		return true;
	}

	/**
	 * The prefix came: the user's keys after it are read now, and listed a while after it. A tmux too old for them says
	 * so, and the prefix does nothing more.
	 */
	#prefix(shown: Shown, missing: string | undefined): void {
		if (missing) return this.say(missing, true);
		this.#prefixed = true;
		const keys = shown.screen.window.keyTable();
		const table = { shown, keys };
		this.#table = table;
		keys.then(
			read => {
				if (this.#table !== table) return;
				this.keyTable.set(read);
				this.#table = undefined;
				this.#typeWaiting(shown);
			},
			(error: unknown) => {
				if (this.#table !== table) return;
				this.#table = undefined;
				this.#prefixed = false;
				this.#dropWaiting();
				this.say(toError(error).message, true);
			},
		);
		clearTimeout(this.#prefixTimer);
		this.#prefixTimer = setTimeout(() => this.prefixPanel.set("prefix"), PREFIX_PANEL_MS);
	}

	/** What waited goes nowhere, its places in the stream given up. */
	#dropWaiting(): void {
		for (const waiting of this.#waiting) if ("into" in waiting) waiting.into.slot?.skip();
		this.#waiting = [];
	}

	/** The key `name` after the prefix: what the user's keys, as read for this prefix, bind it to. */
	#afterPrefix(name: string | undefined, shown: Shown, isSidebar: boolean): void {
		const binding = name === undefined ? undefined : this.keyTable.peek()?.get(name);
		if (!binding) return;
		if (binding.repeat) this.#repeatUntil = performance.now() + (shown.screen.window.keys()?.repeatTime ?? 0);
		this.#act(actionOf(binding.command), shown, isSidebar);
	}

	/**
	 * A key or a paste for the window, in the order typed. Every key but Home's own goes to the active pane's program,
	 * ctrl+c too. The prefix of its tmux and the key after it do what the user's own table binds that key to, read as
	 * the prefix came, as tmux would: a key bound with `-r` goes on doing so a while without the prefix; one bound to
	 * nothing does nothing. Until Home knows the prefix and the active pane shows, and while the table is read, what is
	 * typed waits, in the place in the stream it took as Home took it.
	 */
	#toWindow(input: WindowInput, shown: Shown): void {
		const { key } = input;
		const { screen } = shown;
		if (key?.id === BACK_KEY) {
			this.#typedAt = -Infinity;
			return this.#toSidebar();
		}
		this.#typedAt = performance.now();
		const facts = screen.window.keys();
		if (this.#waiting.length > 0 || this.#table || !facts || !screen.hasPicture()) {
			this.#waiting.push({ input, into: this.#reserve(shown) });
			return;
		}
		// All of the keys go with the next key, which does what it does; Escape and q only put them away.
		if (this.prefixPanel.peek() === "all" && !this.#prefixed) {
			this.#hidePrefixPanel();
			if (key?.id === "escape" || key?.id === "q") return;
		}
		const name = key && tmuxKeyName(key);
		const repeats =
			performance.now() < this.#repeatUntil &&
			name !== undefined &&
			this.keyTable.peek()?.get(name)?.repeat === true;
		this.#repeatUntil = 0;
		if (this.#prefixed || repeats) {
			this.#prefixed = false;
			this.#hidePrefixPanel();
			// What a paste brings is the user's: it goes on, the prefix does not.
			if (input.paste !== undefined) return screen.paste(input.paste, this.#take(shown));
			return this.#afterPrefix(name, shown, false);
		}
		if (input.paste !== undefined) screen.paste(input.paste, this.#take(shown));
		else if (name !== undefined && (name === facts.prefix || name === facts.prefix2))
			this.#prefix(shown, facts.missing);
		else if (key) screen.key(key, this.#take(shown));
	}

	/** A press of the mouse in the window, as Home takes it; a prefix before it, typed or waiting, is let go of. */
	#mouseInWindow(event: MouseEvent, row: number, col: number, shown: Shown): void {
		if (event.action === "press") {
			if (this.#waiting.length > 0) this.#waiting.push({ press: true });
			else if (this.#prefixed) {
				this.#prefixed = false;
				this.#hidePrefixPanel();
			}
		}
		const selected = shown.screen.mouse(event, row, col, this.#lastCommand !== undefined);
		if (selected) this.#track(selected, shown);
	}

	#hidePrefixPanel(): void {
		clearTimeout(this.#prefixTimer);
		this.prefixPanel.set(undefined);
	}

	/**
	 * What waited for Home to know the prefix, see the active pane and read the keys, now that it does: each in the
	 * place it took. Once Home's focus left the window, as for a question, what is left goes where the user's keys go
	 * now, its places given up.
	 */
	#typeWaiting(shown: Shown): void {
		const waiting = this.#waiting;
		this.#waiting = [];
		for (const [at, entry] of waiting.entries()) {
			// The table is read again for a prefix among them: the rest waits for it.
			if (this.#table) {
				this.#waiting.push(...waiting.slice(at));
				return;
			}
			// Held behind a key among them: the rest, as typed, its places given up.
			if (this.#held) {
				if (!("into" in entry)) continue;
				entry.into.slot?.skip();
				const { key, paste } = entry.input;
				if (key) this.#held.push({ kind: "key", key });
				else if (paste !== undefined) this.#held.push({ kind: "paste", text: paste });
				continue;
			}
			if (!("into" in entry)) {
				this.#prefixed = false;
				this.#hidePrefixPanel();
				continue;
			}
			const { input, into } = entry;
			const isInside = this.#shown.peek() === shown && this.focus.peek() === "window";
			if (!input.isSidebar && !isInside) {
				into.slot?.skip();
				if (input.key) this.key(input.key);
				else if (input.paste !== undefined) this.paste(input.paste);
				continue;
			}
			this.#slotNow = into;
			if (input.isSidebar && input.key) this.key(input.key);
			else this.#toWindow(input, shown);
			// Nothing went into its place: what stands behind it goes where it would have gone.
			if (this.#slotNow === into) into.slot?.skip();
			this.#slotNow = undefined;
		}
	}

	/**
	 * Does what a key of the user's tmux table is bound to, in the shown window; from the sidebar, the focus stays
	 * there.
	 */
	#act(action: KeyAction, shown: Shown, isSidebar: boolean): void {
		const { screen } = shown;
		// A command of the user's is pending: the key waits for its outcome,
		// and all after it (CONTRACT 3b). So no command runs in a window it was not typed in.
		if (this.#lastCommand && !SAYS.has(action.kind)) return this.#hold({ kind: "action", action, isSidebar });
		switch (action.kind) {
			case "run": {
				const ticket = this.#userCommand(shown, into => screen.run(action.written, into));
				return this.#follow(ticket, shown, !isSidebar);
			}
			case "zoom": {
				// The pane alone: tmux's zoom among the panes, and Home's of the window, as tmux has it after.
				if (screen.window.layout().panes.length < 2) return this.zoomed.set(!this.zoomed.peek());
				this.#userCommand(shown, into => screen.zoom(into)).ran.then(
					answer => {
						if (this.#shown.peek() === shown && !isSidebar) this.zoomed.set(answer.zoomed);
					},
					(error: unknown) => this.#told(error),
				);
				return;
			}
			case "sidebar":
				this.#typedAt = -Infinity;
				return this.#toSidebar();
			case "rename":
				return this.#askFromWindow(shown, isSidebar, () => this.enter("rename"));
			case "kill": {
				// The pane the user sees typing goes to; none while a command's outcome is not on the screen yet.
				const to = this.#slotNow?.to ?? (this.#behind ? undefined : this.#into(shown).to);
				const pane = to && "pane" in to ? to.pane : undefined;
				if (action.what === "pane" && !pane) return;
				const { panes } = screen.window.layout();
				return this.#askFromWindow(shown, isSidebar, () => {
					this.enter("end");
					if (this.mode.peek() !== "end" || this.#subject?.key !== shown.row.key) return this.cancel();
					this.#ending =
						pane && action.what === "pane" ? { kind: "pane", shown, pane } : { kind: "window", shown, panes };
				});
			}
			case "window":
				return this.#navigate(action.which, shown, isSidebar);
			case "keys":
				return this.prefixPanel.set("all");
			case "copy":
				return this.say("In Home the mouse wheel scrolls back, and a drag selects and copies.");
			case "needsTmux": {
				const session = shown.row.window?.group ?? "";
				return this.say(`${action.written}: that needs tmux itself, as with tmux attach -t ${session}`, true);
			}
		}
	}

	/** Home asks, in the sidebar; whoever was in the window is in it again after the answer. */
	#askFromWindow(shown: Shown, isSidebar: boolean, ask: () => void): void {
		const zoomed = this.zoomed.peek();
		this.#typedAt = -Infinity;
		if (!isSidebar) this.#toSidebar();
		ask();
		if (!isSidebar && this.#isConfirming()) this.#askedFrom = { shown, zoomed };
	}

	/** What tmux said against a command, or that it went nowhere; a pane that changed says nothing more. */
	#told(error: unknown): void {
		if (error instanceof ChangedError || error instanceof EndedError || error instanceof NoCommandError) return;
		this.say(error instanceof LostError || error instanceof LeftError ? error.message : toError(error).message, true);
	}

	/**
	 * After a command of the user's: where tmux has the keys is where Home is, another window too, as tmux's client
	 * would follow it; in it when the user was `inside`, else beside the sidebar.
	 */
	#follow(ticket: Ticket, shown: Shown, inside: boolean): void {
		ticket.ran.then(
			answer => void this.#followTo(answer, ticket, shown, inside),
			(error: unknown) => this.#told(error),
		);
	}

	async #followTo(answer: Answer, ticket: Ticket, shown: Shown, inside: boolean): Promise<void> {
		if (answer.terminal === shown.key || this.#shown.peek() !== shown) return;
		let row = this.#all().find(each => each.window?.id === answer.terminal);
		if (!row) {
			await this.#readWindows();
			row = this.#all().find(each => each.window?.id === answer.terminal);
		}
		if (row && this.#shown.peek() === shown) return this.#goTo(row, inside && this.focus.peek() === "window");
		// No frame of that window will come: what the user does next is for what they see.
		const behind = this.#behind;
		if (behind?.ticket === ticket) {
			behind.shows = null;
			this.#shown.peek()?.screen.redraw();
		}
	}

	/**
	 * Another window, by Home's own looking, which changes nothing in tmux: from `shown`, the window on the screen, at
	 * once; what the user does meanwhile waits for it to show, and goes on there. As tmux's keys go, the next or previous
	 * of its session, round; the last one the user went into in the session; or the one of a number there. A session of
	 * one window goes on through the sidebar. The windows as tmux has them now, read anew: a read that fails, or a window
	 * there is none of, is a navigation that fails, which Home says.
	 */
	#navigate(which: "next" | "previous" | "last" | number, shown: Shown, isSidebar: boolean): void {
		const arriving: { key?: string } = {};
		this.#arriving = arriving;
		this.#held ??= [];
		this.#lookFor(which, shown).then(
			row => {
				if (this.#arriving !== arriving) return;
				arriving.key = windowKey(row);
				this.#goTo(row, !isSidebar && this.focus.peek() === "window");
				this.#advanceHeld();
			},
			(error: unknown) => {
				if (this.#arriving !== arriving) return;
				this.say(toError(error).message, true);
				this.#release();
			},
		);
	}

	/** The row of the window `which` names from the window of `shown`, as tmux has them now. */
	async #lookFor(which: "next" | "previous" | "last" | number, shown: Shown): Promise<HomeRow> {
		const windows = await this.#options.workspace.windows({ fresh: true });
		this.#windows.set(windows);
		const of = windows.find(window => window.id === shown.key);
		if (!of) throw new Error("This window has closed.");
		const session = windows
			.filter(window => sessionKeyOf(window) === sessionKeyOf(of))
			.sort((a, b) => a.index - b.index);
		const rowOf = (window: TerminalWindow | undefined) =>
			window && this.#all().find(row => row.window?.id === window.id);
		let row: HomeRow | undefined;
		if (which === "last") {
			const last = (this.#wentInto.get(sessionKeyOf(of)) ?? []).filter(id => id !== of.id).at(-1);
			row = rowOf(session.find(window => window.id === last));
			if (!row) throw new Error("This tmux session has no last window.");
		} else if (typeof which === "number") {
			row = rowOf(session.find(window => window.index === which));
			if (!row) throw new Error(`This tmux session has no window ${which}.`);
		} else if (session.length > 1) {
			const at = session.indexOf(of);
			const step = which === "next" ? 1 : -1;
			row = rowOf(session[(at + step + session.length) % session.length]);
		} else {
			const step = which === "next" ? 1 : -1;
			const rows = this.rows();
			const at = rows.findIndex(each => each.window?.id === of.id);
			for (let next = at + step; at >= 0 && !row && next >= 0 && next < rows.length; next += step)
				if (rows[next]!.window && rows[next]!.window!.id !== of.id) row = rows[next];
		}
		if (!row) throw new Error(`There is no ${which} window.`);
		return row;
	}

	/**
	 * `input` waits, with all after it, behind the user's command that is pending, or for a navigation to show its
	 * window. A navigation next in line waits {@link NAVIGATION_WAITS_MS} at most.
	 */
	#hold(input: Held): void {
		if (this.#held) {
			this.#held.push(input);
			return;
		}
		this.#held = [input];
		if (input.kind === "action" && input.action.kind === "window")
			this.#heldTimer = setTimeout(() => this.#giveUpPending(), NAVIGATION_WAITS_MS);
	}

	/**
	 * What is held goes on once what it waits for is there: the window a navigation went to, shown; or the outcome of the
	 * command before it, shown where it led.
	 */
	#advanceHeld(): void {
		if (!this.#held) return;
		const arriving = this.#arriving;
		if (arriving) {
			const painted = this.#paintedPane();
			if (!arriving.key || painted?.key !== arriving.key || !painted.screen.isSeen) return;
		} else if (this.#lastCommand) return;
		this.#release();
	}

	/**
	 * The command a navigation next in line waited for too long: it is given up, and what was typed behind it goes
	 * nowhere, as when a view closes. The navigation goes on from the window on the screen.
	 */
	#giveUpPending(): void {
		const shown = this.#shown.peek();
		if (!this.#held || this.#arriving || !shown) return;
		this.#stream.leave(shown.screen);
		this.#stream.withdraw(shown.screen);
		this.#behind = undefined;
		this.#lastCommand = undefined;
		this.#advanceHeld();
	}

	/** What was held, which is held no more: nothing waits for anything. */
	#letGo(): Held[] {
		const held = this.#held ?? [];
		this.#held = undefined;
		this.#arriving = undefined;
		clearTimeout(this.#heldTimer);
		return held;
	}

	/** What was held is read again, in order, as if the user did it now. */
	#release(): void {
		const held = this.#letGo();
		for (const [at, input] of held.entries()) {
			// One of them holds what comes after it again.
			if (this.#held) {
				this.#held.push(...held.slice(at));
				return;
			}
			if (input.kind === "key") this.key(input.key);
			else if (input.kind === "paste") this.paste(input.text);
			else if (input.kind === "click") this.#clickPane(input.pane);
			else {
				const shown = this.#shown.peek();
				if (shown) this.#act(input.action, shown, input.isSidebar);
			}
		}
	}

	/** What was held goes nowhere, as the user left the window, or it ended; Home says so. */
	#dropHeld(): void {
		if (this.#letGo().length > 0) this.say(LOST, true);
	}

	/** A click that waited, for the pane the user saw: there if the window on the screen shows it still, else nowhere. */
	#clickPane(pane: PaneRef): void {
		const shown = this.#shown.peek();
		if (!shown || this.focus.peek() !== "window") return;
		if (!shown.screen.window.layout().panes.some(each => isSamePane(each, pane))) return;
		const selected = shown.screen.select(pane, this.#lastCommand !== undefined);
		if (selected) this.#track(selected, shown);
	}

	#edit(id: string, text: string | undefined): boolean {
		const typed = this.input.peek();
		if (id === "backspace") this.#type([...typed].slice(0, -1).join(""));
		else if (id === "ctrl+u") this.#type("");
		else if (id === "ctrl+w" || id === "alt+backspace") this.#type(typed.replace(/[^\s/]*[\s/]*$/, ""));
		else if (id === "tab" && this.isChoosing() && this.mode.peek() !== "resume") void this.#complete();
		else if (text && !/[\x00-\x1f\x7f]/.test(text)) this.#type(typed + text);
		else return false;
		return true;
	}

	#command(id: string): boolean {
		if (/^[1-9]$/.test(id)) void this.answer(Number(id) - 1);
		else if (id === "j") this.move(1);
		else if (id === "k") this.move(-1);
		else if (id === "n") this.enter("session");
		else if (id === "t") this.enter("terminal");
		else if (id === "r") this.enter("resume");
		else if (id === "e") this.enter("rename");
		else if (id === "x") this.enter("end");
		else if (id === "/") this.enter("find");
		else if (id === "q") this.#options.quit();
		else if (id === "?") this.keysShown.set(true);
		else return false;
		return true;
	}

	/**
	 * A mouse event at a cell of the screen. In the window, it is the window's, and a press there goes in; a press goes
	 * on in it wherever the mouse goes. In the sidebar, the wheel moves through the list, and a click is the painter's.
	 */
	mouse(event: MouseEvent): boolean {
		if (this.#focusPress) {
			if (event.action === "release") this.#focusPress = false;
			return true;
		}
		// As the frame the user sees drew it: not what is selected since, nor what stands over what.
		const { pane, layout, covers, acts } = this.#onScreen;
		const { side, window } = layout;
		if (this.#held && event.action === "press") {
			// A click in the window waits for its turn, as the pane under it; one elsewhere leaves what is held behind.
			const inWindow = pane && event.col >= side && !covers.some(rect => isInside(rect, event));
			const under = inWindow && event.button === "left" && pane.screen.paneAt(event.row, event.col - window.left);
			if (under) {
				this.#held.push({ kind: "click", pane: under });
				return true;
			}
			if (inWindow) return true;
			this.#dropHeld();
		} else if (this.#held) return true;
		const isHolding = pane?.screen.isHolding === true;
		if (!isHolding && event.action === "press" && event.button === "left") {
			const act = acts.find(
				each => event.row === each.row && event.col >= each.col && event.col < each.col + each.columns,
			);
			if (act) {
				this.click(act.act);
				return true;
			}
		}
		const inPane = event.col >= side && !covers.some(rect => isInside(rect, event));
		if (pane && (inPane || isHolding)) {
			const held = this.#paintedPane();
			if (event.action === "press" && event.button === "left" && this.focus.peek() === "sidebar") {
				this.#focusPress = true;
				// Into the window clicked, and the pane there, while Home holds it and a row is still the conversation the
				// frame showed there; else what is typed next was meant for it, and goes nowhere.
				const painted = this.#onScreen.paneRow;
				const row = held && painted ? this.rows().find(each => isSame(each, painted)) : undefined;
				if (held && row) {
					this.open(row);
					const pane = held.screen.paneAt(event.row, event.col - window.left);
					const selected = pane && held.screen.select(pane, this.#lastCommand !== undefined);
					if (selected) this.#track(selected, held);
				} else this.#typedAt = performance.now();
				return true;
			}
			// A press on the empty column beside the window counts as one on its first.
			const col = event.col >= side ? Math.max(0, event.col - window.left) : event.col - window.left;
			if (held) this.#mouseInWindow(event, event.row, col, held);
			return true;
		}
		if (event.col < side && (event.button === "wheel-up" || event.button === "wheel-down"))
			this.move(event.button === "wheel-up" ? -1 : 1);
		// All of the screen is Home's: nothing else takes its mouse.
		return true;
	}

	/**
	 * A click on something the painter named: `row:<key>`, `choice:<key>`, `answer:<n>`, `open`, or `key:<id>` for a key
	 * hint. While one row is asked about, a click beside the hints only takes the question back.
	 */
	click(act: string): void {
		// A click in the sidebar is the sidebar's, as the back key is: what is typed next is for it, and the user stays
		// there after a question it answers.
		this.#askedFrom = undefined;
		if (this.focus.peek() === "window") {
			this.#typedAt = -Infinity;
			this.#toSidebar();
		}
		const [kind, ...rest] = act.split(":");
		const value = rest.join(":");
		if (this.#isConfirming() && kind !== "key") this.cancel();
		else if (kind === "open") this.open();
		else if (kind === "row") {
			const row = this.rows().find(other => other.key === value);
			if (row && this.current()?.key === value) this.open();
			else if (row) this.select(row);
		} else if (kind === "choice") void this.choose(value);
		else if (kind === "answer") void this.answer(Number(value));
		else if (kind === "key") this.key({ id: value, kind: "press" });
	}
}
