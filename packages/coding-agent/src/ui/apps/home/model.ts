/**
 * State of Home: the sessions and terminals of this PC as one list, what is on the selected one, and what the keys do.
 * Home stays alive while a window is open, so it knows meanwhile what else wants the user.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type Accessor, batch, computed, signal } from "@oh-my-pi/pi-tui";
import type { KeyEvent } from "@oh-my-pi/pi-tui/events";
import { toError } from "@oh-my-pi/pi-utils";
import type { HubLink } from "../../../home/hub-link";
import { type Question, questionOf } from "../../../home/question";
import type { TerminalWindow, Workspace } from "../../../home/workspace";
import type { HubSession } from "../../../remote/hub";
import type { RecentWork } from "../../../remote/pc";
import { splitCardTitle } from "../../../utils/title-card";
import { shortenPath } from "../../../utils/render-utils";

const WINDOWS_MS = 1_000;
const PICTURE_MS = 400;
const NOTICE_MS = 5_000;
/** Until then the list fills up, and its first row is the selected one. */
const FILL_MS = 3_000;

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

export interface HomeOptions {
	hub: HubLink;
	workspace: Workspace;
	/** The folder Home was started in. */
	cwd: string;
	/** Give the terminal to a window; settles once the user is back. */
	open(row: HomeRow): Promise<void>;
	quit(): void;
}

const shown = (cwd: string): string => shortenPath(cwd);

function rowsOf(sessions: Iterable<HubSession>, windows: readonly TerminalWindow[]): HomeRow[] {
	const taken = new Set<string>();
	const rows: HomeRow[] = [];
	for (const session of sessions) {
		const { tty, status } = session;
		const window = tty ? windows.find(({ ttys }) => ttys.includes(tty)) : undefined;
		if (window) taken.add(window.id);
		const card = session.title ? splitCardTitle(session.title) : undefined;
		rows.push({
			key: `s${session.pid}`,
			section: status === "asking" || session.problem ? "asks" : status === "working" ? "working" : "ready",
			name: session.name ?? card?.code ?? path.basename(session.cwd ?? session.project),
			topic: card?.title ?? session.title ?? shown(session.cwd ?? session.project),
			since: session.since,
			session,
			window,
		});
	}
	for (const window of windows) {
		if (taken.has(window.id)) continue;
		rows.push({
			key: window.id,
			section: "terminals",
			name: window.name ?? window.command ?? "shell",
			topic: [window.name ? window.command : undefined, shown(window.cwd)].filter(Boolean).join("  "),
			since: window.activeAt,
			window,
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
	const entries = await fs.readdir(parent, { withFileTypes: true }).catch(() => []);
	const below = entries.filter(
		entry =>
			entry.isDirectory() &&
			entry.name.toLowerCase().startsWith(start) &&
			(start.startsWith(".") || !entry.name.startsWith(".")),
	);
	return [...(isWhole ? [full] : []), ...below.map(entry => path.join(parent, entry.name)).sort()];
}

export class HomeModel {
	readonly mode = signal<Mode>("list");
	/** What is typed in the modes that type. */
	readonly input = signal("");
	readonly picture = signal<readonly string[]>([]);
	readonly notice = signal<{ text: string; isProblem: boolean } | undefined>(undefined);
	/** Ticks once a second, for the times in the list. */
	readonly now = signal(Date.now());
	readonly choices = signal<readonly Choice[] | undefined>(undefined);
	readonly #choice = signal(0);
	readonly #windows = signal<readonly TerminalWindow[] | undefined>(undefined);
	readonly #selected = signal<Pin | undefined>(undefined);
	/** When the user last looked at a session, by pid; before that, when Home began. */
	readonly #seen = signal<ReadonlyMap<number, number>>(new Map());
	readonly #begun = Date.now();
	readonly #options: HomeOptions;
	readonly #timers: Timer[] = [];
	#noticeTimer: Timer | undefined;
	#recent: Promise<RecentWork> | undefined;
	/** What `rename` and `end` were asked for. */
	#subject: HomeRow | undefined;
	#isAway = false;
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
		return session?.status === "idle" && session.since > (this.#seen().get(session.pid) ?? this.#begun);
	}

	readonly subject = (): HomeRow | undefined => this.#subject;

	/** Another session than `row` that wants the user. */
	newsBeside(row: HomeRow): string | undefined {
		const asking = this.#all().filter(other => other.section === "asks" && other.key !== row.key);
		if (asking.length > 1) return `${asking.length} need you`;
		const [one] = asking;
		return one && `${one.name} ${one.session?.status === "asking" ? "asks you" : "stopped"}`;
	}

	/** `row` as it is now. */
	latest(row: HomeRow): HomeRow | undefined {
		return this.#all().find(other => other.key === row.key);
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
		for (const timer of this.#timers) clearInterval(timer);
		clearTimeout(this.#noticeTimer);
	}

	/** Goes on while a window is open: the line above it names what runs there now. */
	async #readWindows(): Promise<void> {
		try {
			this.#windows.set(await this.#options.workspace.windows());
		} catch (error) {
			this.#windows.set(this.#windows.peek() ?? []);
			this.say(toError(error).message, true);
		}
	}

	async #readPicture(): Promise<void> {
		const window = this.current()?.window;
		if (this.#isAway || this.#isReading || this.isChoosing()) return;
		if (!window) return this.picture.set([]);
		this.#isReading = true;
		try {
			const rows = await this.#options.workspace.picture(window.id);
			if (this.current()?.window?.id === window.id) this.picture.set(rows);
		} catch {
			// It closed just now; the list says so in a moment.
			this.picture.set([]);
		} finally {
			this.#isReading = false;
		}
	}

	say(text: string, isProblem = false): void {
		this.notice.set({ text, isProblem });
		clearTimeout(this.#noticeTimer);
		this.#noticeTimer = setTimeout(() => this.notice.set(undefined), NOTICE_MS);
	}

	select(row: HomeRow): void {
		const isShown = this.current()?.key === row.key;
		this.#pin(row);
		if (isShown) return;
		this.picture.set([]);
		void this.#readPicture();
	}

	/** Move by `step` in the list, or in what there is to choose from. */
	move(step: number): void {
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

	async open(row = this.current()): Promise<void> {
		if (!row || this.#isAway) return;
		if (!row.window) {
			this.say(`${row.name} runs in a terminal outside tmux, so it cannot be opened here.`, true);
			return;
		}
		this.#isAway = true;
		this.#pin(row);
		this.#show("list");
		try {
			await this.#options.open(row);
		} catch (error) {
			this.say(toError(error).message, true);
		} finally {
			this.#isAway = false;
			if (row.session) this.#seen.set(new Map(this.#seen.peek()).set(row.session.pid, Date.now()));
			void this.#readWindows();
			void this.#readPicture();
		}
	}

	async answer(at: number): Promise<void> {
		const session = this.current()?.session;
		const option = this.question()?.options[at];
		if (!session || !option) return;
		await this.#do(async () => {
			await this.#options.hub.ask("answer", { pid: session.pid, response: option.response });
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
		if (CHOOSING.has(mode)) void this.#readChoices();
	}

	/** Open one of the modes the hints name. */
	enter(mode: Mode): void {
		const row = this.current();
		this.#subject = row;
		if (mode === "rename") {
			if (!row?.window) return this.say("Only a window has a name to change.", true);
			return this.#show(mode, row.window.name ?? "");
		}
		if (mode === "end" && !row) return;
		if (CHOOSING.has(mode)) this.#recent ??= this.#options.hub.ask("recent");
		this.#show(mode);
	}

	async #readChoices(): Promise<void> {
		const mode = this.mode.peek();
		const typed = this.input.peek().trim();
		await this.#do(async () => {
			const choices = mode === "resume" ? await this.#savedSessions(typed) : await this.#folders(typed);
			if (this.mode.peek() === mode && this.input.peek().trim() === typed) this.choices.set(choices);
		});
	}

	async #folders(typed: string): Promise<Choice[]> {
		const isPath = /^[~/.]/.test(typed);
		const recent = await this.#recent;
		const places = isPath
			? (await foldersAt(typed)).map(cwd => ({ cwd, at: undefined }))
			: [{ cwd: this.#options.cwd, at: undefined }, ...(recent?.projects ?? [])].filter(({ cwd }) =>
					cwd.toLowerCase().includes(typed.toLowerCase()),
				);
		const once = new Map(places.map(place => [place.cwd, place] as const));
		return [...once.values()].map(({ cwd, at }) => ({
			key: cwd,
			label: path.basename(cwd) || cwd,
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
			.map(saved => ({ ...saved, key: saved.sessionId, label: saved.title, detail: shown(saved.cwd) }));
	}

	/** Start or resume what is chosen, and go there. */
	async choose(at = this.choice()): Promise<void> {
		const mode = this.mode.peek();
		const choice = this.choices.peek()?.[at];
		if (!choice) return;
		this.#show("list");
		this.#recent = undefined;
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
			if (row) await this.open(row);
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
		const row = this.#subject;
		this.#show("list");
		await this.#do(async () => {
			if (row?.session) await this.#options.hub.ask("end", { pid: row.session.pid });
			else if (row?.window) await this.#options.workspace.close(row.window.id);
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
			void this.#readChoices();
		}
	}

	paste(text: string): boolean {
		if (this.isTyping()) this.#type(this.input.peek() + text.replace(/\s+/g, " "));
		return true;
	}

	key(key: Pick<KeyEvent, "id" | "text" | "kind">): boolean {
		if (key.kind === "release") return false;
		const { id, text } = key;
		if (this.mode.peek() === "list") this.#pin();
		if (id === "ctrl+c") this.#options.quit();
		else if (id === "escape") this.cancel();
		else if (id === "enter") this.confirm();
		else if (id === "up" || id === "ctrl+p") this.move(-1);
		else if (id === "down" || id === "ctrl+n") this.move(1);
		else if (id === "pageUp") this.move(-10);
		else if (id === "pageDown") this.move(10);
		else if (id === "home") this.move(-Infinity);
		else if (id === "end") this.move(Infinity);
		else if (this.isTyping()) return this.#edit(id, text);
		else if (this.mode.peek() === "end") {
			if (id === "y") this.confirm();
			else if (id !== "x") this.cancel();
		} else return this.#command(id);
		return true;
	}

	#edit(id: string, text: string | undefined): boolean {
		const typed = this.input.peek();
		const chosen = this.choices.peek()?.[this.choice()];
		if (id === "backspace") this.#type([...typed].slice(0, -1).join(""));
		else if (id === "ctrl+u") this.#type("");
		else if (id === "ctrl+w" || id === "alt+backspace") this.#type(typed.replace(/[^\s/]*[\s/]*$/, ""));
		else if (id === "tab" && this.mode.peek() !== "resume" && chosen) this.#type(`${shown(chosen.cwd)}/`);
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

	/** A click on something the painter named: `row:<key>`, `choice:<n>`, `answer:<n>`, or what a hint does. */
	click(act: string): void {
		const [kind, ...rest] = act.split(":");
		const value = rest.join(":");
		if (kind === "row") {
			const row = this.rows().find(other => other.key === value);
			if (row && this.current()?.key === value) void this.open(row);
			else if (row) this.select(row);
		} else if (kind === "choice") void this.choose(Number(value));
		else if (kind === "answer") void this.answer(Number(value));
		else if (kind === "confirm") this.confirm();
		else if (kind === "cancel") this.cancel();
		else if (kind === "key") this.key({ id: value, kind: "press" });
	}
}
