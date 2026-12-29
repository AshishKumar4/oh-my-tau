/**
 * State of Home: the sessions and terminals of this PC as one list, what is on the selected one, and what the keys do.
 * Home stays alive while a window is open, so it knows meanwhile what else wants the user.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type Accessor, batch, computed, signal } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import type { KeyEvent } from "@oh-my-pi/pi-tui/events";
import { flattenLine, stripControl } from "@oh-my-pi/pi-tui/text/sanitize";
import { toError } from "@oh-my-pi/pi-utils";
import type { HubLink } from "../../../home/hub-link";
import { type Question, questionOf } from "../../../home/question";
import { BACK_KEY, type TerminalPane, type TerminalWindow, type Workspace } from "../../../home/workspace";
import type { HubSession } from "../../../remote/hub";
import type { RecentWork } from "../../../remote/pc";
import { splitCardTitle } from "../../../utils/title-card";
import { shortenPath } from "../../../utils/render-utils";
import { type PaneScreen, Selections } from "./pane-screen";

const WINDOWS_MS = 1_000;
const PICTURE_MS = 400;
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

/** The columns of ` ← omoi ` at the left end of the line above an open pane, which comes back. */
export const BACK_COLUMNS = 8;

export interface HomeOptions {
	hub: HubLink;
	workspace: Workspace;
	/** The folder Home was started in. */
	cwd: string;
	/** Opens the window of `row` within Home, as {@link HomeModel.opened}; settles once the user is back. */
	open(row: HomeRow): Promise<void>;
	/** Puts `text` on the user's clipboard. */
	copy(text: string): void;
	quit(): void;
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

/** A pane and what it runs: another process in it is another terminal. */
function paneKey({ pane }: HomeRow): string | undefined {
	return pane && `${pane.id} ${pane.pid}`;
}

/** The same conversation in the same panes. A terminal can open another one under the same pid. */
function isSame(a: HomeRow, b: HomeRow): boolean {
	const key = (row: HomeRow) => [row.key, row.session?.sessionId, paneKey(row), ...panesOf(row)].join();
	return key(a) === key(b);
}

function panesOf({ window }: HomeRow): string[] {
	return window?.panes.map(({ id }) => id) ?? [];
}

export class HomeModel {
	readonly mode = signal<Mode>("list");
	/** What is typed in the modes that type. */
	readonly input = signal("");
	readonly #picture = signal<{ of: string; rows: readonly string[] } | undefined>(undefined);
	readonly notice = signal<{ text: string; isProblem: boolean } | undefined>(undefined);
	/** The pane open within Home, under a line naming its row: what the user types goes to it. */
	readonly opened = signal<{ readonly screen: PaneScreen; readonly row: HomeRow } | undefined>(undefined);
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
	#onScreen: { row?: HomeRow; question?: string; at: number; options: number } = { at: 0, options: 0 };
	/** Window lists are asked for side by side; a late one must not undo a newer one. */
	#windowsAsked = 0;
	#windowsRead = 0;
	#isOver = false;
	/** What `rename` and `end` were asked for. */
	#subject: HomeRow | undefined;
	/** Since when the question whether to end it is on screen. */
	#askedAt = Infinity;
	#isAway = false;
	/**
	 * What the user opened while the pane they came back from was still being put away, to open once it is; and what they
	 * typed since, which is for it: in the list, the same keys close windows. Only the back key takes it back.
	 */
	#next: { readonly row: HomeRow; readonly held: (() => void)[] } | undefined;
	/** When the user last typed for an open pane, or could have. */
	#typedAt = -Infinity;
	/** Whether the user came back from the open pane by themselves. */
	#hasLeft = false;
	#isReading = false;
	/** First list line on the screen (kept by the painter). */
	top = 0;

	constructor(options: HomeOptions) {
		this.#options = options;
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

	/** What is on the screen of the selected row, once it was read. */
	readonly picture: Accessor<readonly string[]> = () => {
		const picture = this.#picture();
		const row = this.current();
		return picture && row && picture.of === paneKey(row) ? picture.rows : [];
	};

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

	/** It finished since the user last looked at it. */
	isNew(row: HomeRow): boolean {
		const { session } = row;
		return session?.status === "idle" && session.since > (this.#visits().get(session.pid) ?? this.#begun);
	}

	/** The painter tells which row the user sees as the selected one, with how many options of its question. */
	shows(row: HomeRow | undefined, options: number): void {
		if (this.mode.peek() === "end") this.#askedAt = Math.min(this.#askedAt, Date.now());
		const question = row && this.questionOf(row)?.id;
		const { question: before, at } = this.#onScreen;
		this.#onScreen = { row, question, options, at: question === before ? at : Date.now() };
	}

	/** The selected row, unless it is not what was drawn any more: nobody has seen that yet. */
	#seen(): HomeRow | undefined {
		const row = this.current();
		const { row: drawn } = this.#onScreen;
		return row && drawn && isSame(row, drawn) ? row : undefined;
	}

	readonly subject = (): HomeRow | undefined => this.#subject;

	/** Another session than `row` that wants the user. */
	newsBeside(row: HomeRow): string | undefined {
		const asking = this.#all().filter(other => other.section === "asks" && other.key !== this.latest(row)?.key);
		if (asking.length > 1) return `${asking.length} need you`;
		const [one] = asking;
		return one && `${one.name} ${one.session?.status === "asking" ? "asks you" : "stopped"}`;
	}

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
		void this.#readPicture();
		this.#timers.push(
			setInterval(() => {
				this.now.set(Date.now());
				if (this.mode.peek() !== "find" && Date.now() - this.#begun > FILL_MS) this.#pin();
				void this.#readWindows();
			}, WINDOWS_MS),
			setInterval(() => void this.#readPicture(), PICTURE_MS),
		);
	}

	dispose(): void {
		this.#isOver = true;
		for (const timer of this.#timers) clearInterval(timer);
		clearTimeout(this.#noticeTimer);
	}

	/** Goes on while a window is open: the line above it names what runs there now. */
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

	async #readPicture(): Promise<void> {
		const row = this.current();
		const of = row && paneKey(row);
		if (!row?.pane || !of || this.#isAway || this.#isReading || this.isChoosing()) return;
		this.#isReading = true;
		try {
			this.#picture.set({ of, rows: await this.#options.workspace.picture(row.pane.id) });
		} catch {
			// It closed just now; the list says so in a moment.
			this.#picture.set(undefined);
		} finally {
			this.#isReading = false;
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
		void this.#readPicture();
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

	async open(row = this.#seen(), held: readonly (() => void)[] = []): Promise<void> {
		if (row && this.#isAway) {
			if (!this.opened.peek()) this.#next = { row, held: [] };
			return;
		}
		if (!row?.window) {
			// What follows was typed for what the user thought they opened.
			this.#typedAt = performance.now();
			if (row) this.say(`${row.name} runs in a terminal outside tmux, so it cannot be opened here.`, true);
			return;
		}
		this.#isAway = true;
		this.#pin(row);
		this.#show("list");
		this.#hasLeft = false;
		let isOpen = false;
		try {
			const open = this.#options.open(row);
			isOpen = this.opened.peek() !== undefined;
			// The pane takes what was typed for it while the last one was put away.
			if (isOpen) for (const give of held) give();
			await open;
		} catch (error) {
			this.say(toError(error).message, true);
		} finally {
			// It ended by itself, or did not open: the user can be typing for it now.
			if (isOpen && !this.#hasLeft) this.#typedAt = performance.now();
			this.#isAway = false;
			if (row.session) this.#visits.set(new Map(this.#visits.peek()).set(row.session.pid, Date.now()));
			void this.#readWindows();
			void this.#readPicture();
			const next = this.#next;
			this.#next = undefined;
			if (next) void this.open(next.row, next.held);
		}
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
		const { question: seen, options, at: since } = this.#onScreen;
		if (!row?.session || !option || seen !== question?.id || at >= options) return;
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
		const row = this.#seen();
		this.#subject = row;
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
		if (!choice) return;
		this.#show("list");
		const live = this.#all().find(row => choice.sessionId && row.session?.sessionId === choice.sessionId);
		if (live) return this.open(live);
		await this.#do(async () => {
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
			if (row) await this.open(mode === "terminal" ? { ...row, name: "shell", topic: shown(choice.cwd) } : row);
		});
	}

	async #rename(): Promise<void> {
		const window = this.#subject?.window;
		const name = this.input.peek().trim();
		this.#show("list");
		if (!window || !name) return;
		await this.#do(async () => {
			await this.#options.workspace.rename(window.id, name);
			await this.#readWindows();
		});
	}

	async #end(): Promise<void> {
		// Nothing ends by an answer to a question that nobody can have read.
		if (Date.now() - this.#askedAt < NEW_QUESTION_MS) return;
		const row = this.#subject;
		this.#show("list");
		await this.#do(async () => {
			if (row?.session)
				await this.#options.hub.ask("end", { pid: row.session.pid, sessionId: row.session.sessionId });
			else if (row && this.latest(row)?.session) throw new Error("A session runs there now, so it stays open.");
			else if (row?.window)
				await this.#options.workspace.close(
					row.window.id,
					row.window.panes.map(pane => pane.id),
				);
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
		else void this.open();
	}

	cancel(): void {
		// Only `q` leaves: one step back too many must not.
		if (this.mode.peek() !== "list") this.#show("list");
	}

	#type(text: string): void {
		this.input.set(text);
		if (this.isChoosing()) {
			this.#choice.set(0);
			this.#choicesRead = this.#readChoices();
		}
	}

	/** Leaves the open pane at the user's wish: what is typed from now on is for Home, also the rest of one read. */
	#comeBack(): void {
		this.#hasLeft = true;
		this.#typedAt = -Infinity;
		this.opened.peek()?.screen.pane.close();
		this.opened.set(undefined);
	}

	/** Whether the pane ended while the user was typing for it, and still is. */
	#isStray(): boolean {
		const now = performance.now();
		if (now - this.#typedAt > TYPING_MS) return false;
		this.#typedAt = now;
		return true;
	}

	paste(text: string): boolean {
		if (this.#next) {
			this.#next.held.push(() => this.paste(text));
			return true;
		}
		const opened = this.opened.peek();
		if (opened) {
			this.#typedAt = performance.now();
			opened.screen.paste(text);
		} else if (this.#isStray()) return true;
		else if (this.isTyping()) this.#type(this.input.peek() + stripControl(text).replace(/\s+/g, " "));
		return true;
	}

	key(key: Pick<KeyEvent, "id" | "text" | "kind">): boolean {
		// The back key, too, is let go of after it has done its work.
		if (key.kind === "release") return false;
		if (this.#next) {
			if (key.id === BACK_KEY) this.#next = undefined;
			else this.#next.held.push(() => this.key(key));
			return true;
		}
		const opened = this.opened.peek();
		if (opened) {
			// Every key but Home's own goes to the pane, C-b and ctrl+c too.
			if (key.id === BACK_KEY) this.#comeBack();
			else {
				this.#typedAt = performance.now();
				opened.screen.key(key);
			}
			return true;
		}
		if (this.#isStray()) return true;
		const { id, text } = key;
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
		else return false;
		return true;
	}

	/**
	 * A mouse event at a cell of the screen. While a pane is open, a click on the left end of the line above it comes
	 * back, and the rest is the pane's; else the wheel moves through the list.
	 */
	mouse(event: MouseEvent): boolean {
		const opened = this.opened.peek();
		if (!opened) {
			if (event.button !== "wheel-up" && event.button !== "wheel-down") return false;
			this.move(event.button === "wheel-up" ? -1 : 1);
			return true;
		}
		// A press goes on wherever the mouse goes, as past the top edge.
		if (event.row > 0 || opened.screen.isHolding) opened.screen.mouse(event, event.row - 1, event.col);
		else if (event.col < BACK_COLUMNS && event.button === "left" && event.action === "press") this.#comeBack();
		return true;
	}

	/**
	 * A click on something the painter named: `row:<key>`, `choice:<key>`, `answer:<n>`, `open`, or `key:<id>` for a key
	 * hint. While one row is asked about, a click beside the hints only takes the question back.
	 */
	click(act: string): void {
		if (this.#next) return;
		const [kind, ...rest] = act.split(":");
		if (kind === "back") return this.#comeBack();
		const value = rest.join(":");
		if (this.#isConfirming() && kind !== "key") this.cancel();
		else if (kind === "open") void this.open();
		else if (kind === "row") {
			const row = this.rows().find(other => other.key === value);
			if (row && this.current()?.key === value) void this.open();
			else if (row) this.select(row);
		} else if (kind === "choice") void this.choose(value);
		else if (kind === "answer") void this.answer(Number(value));
		else if (kind === "key") this.key({ id: value, kind: "press" });
	}
}
