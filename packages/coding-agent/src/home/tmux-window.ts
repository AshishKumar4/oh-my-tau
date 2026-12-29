/**
 * A window of tmux, open in Home or in views of the phone: one client of tmux in control mode for it, attached to its
 * session (`tmux-control.ts`), which brings what its panes write onto terminals of Home's own, the layout with the
 * pictures; and delivers what a client's stream sends, each batch to one pane while it runs what Home saw there, and
 * runs the commands of the user's keys. Views of it show all that tmux shows of it, or one pane; each holds its own
 * size of it. Home changes nothing on the server but the size of a window, which it marks with its pid and gives back.
 */
import { type Accessor, type Signal, signal } from "@oh-my-pi/pi-tui";
import { $which, logger, toError } from "@oh-my-pi/pi-utils";
import type { Terminal } from "@oh-my-pi/pi-utils/vterm";
import { commands, type Reply, TmuxControl } from "./tmux-control";
import { type Delivery, deliver, piecesOf, type Ran, runOwn, runWritten, type Stepping } from "./tmux-input";
import { type Binding, keyFactsOf, keyTableOf, runnable } from "./tmux-keys";
import { panePlaces } from "./tmux-layout";
import { fieldsOf, formatOf, PICTURE, pictureCommands, screenOf } from "./tmux-picture";
import { SIZED_BY, SIZER, WindowSize } from "./tmux-size";
import {
	ChangedError,
	checkVersion,
	EndedError,
	commandLine,
	commandText,
	FIELD,
	idOf,
	MISSING,
	quote,
	type Target,
	tmux,
} from "./tmux-server";
import type { Answer, KeyFacts, OpenWindow, PaneRef, PassCopy, ShownPane, Typed, WindowLayout } from "./workspace";

/** At most how often Home draws a pane anew, as its renderer draws frames: what the pane writes faster comes together. */
const FRAME_MS = 16;
/** How many seconds Home may fall behind a pane before tmux pauses it and Home takes a new picture. */
const PAUSE_AFTER = 1;
/**
 * Subscriptions of the client: of each pane of the session, its window, whether it still runs its program, what tmux
 * passes on of what it writes for the terminal outside, and its title, last as it may hold spaces; of the window, its
 * marks; of the session, its prefixes.
 */
const SUBSCRIPTION = "omoi-pane";
const SUBSCRIBED =
	"#{window_id} #{pane_dead} #{pane_pid} #{set-clipboard} #{allow-passthrough} #{scroll-on-clear} #{pane_active} #{pane_title}";
const MARK_SUBSCRIPTION = "omoi-mark";
const KEYS_SUBSCRIPTION = "omoi-keys";
const KEYS = `#{prefix}${FIELD}#{prefix2}${FIELD}#{repeat-time}`;

/** What the window tells with each picture, in this order. */
const WINDOW = ["pid", "window_id", "window_layout", "window_visible_layout", "window_zoomed_flag"] as const;
/** What each of its panes tells, a line each, in tmux's order. */
const PANES = [
	"pane_id",
	"pane_pid",
	"pane_dead",
	"pane_active",
	"pane_synchronized",
	"set-clipboard",
	"allow-passthrough",
] as const;

/** Names the windows of this process apart, for their marks and buffers. */
let windows = 0;

interface PaneState {
	/** tmux's `%3`, and its process. */
	readonly id: string;
	readonly pid: number;
	readonly version: Signal<number>;
	readonly title: Signal<string>;
	terminal: Terminal | undefined;
	/** It as views show it, its screen the one of the last picture. */
	readonly shown: ShownPane;
	/** What tmux passes on of what the program writes for the terminal outside. */
	passing: { clipboard: boolean; passthrough: boolean };
	redraw: Timer | undefined;
	drawn: number;
}

/** A view of the window: what it shows, where its program's copies go, and its hold on the window's size. */
interface Viewer {
	/** tmux's id of the one pane it shows; none for all that tmux shows of the window. */
	shows: string | undefined;
	readonly copy: PassCopy;
	/** Its hold on the window's size, once the window's client is there. */
	size: WindowSize | undefined;
	/** Its taking of the room as the user went in, which the first picture waits for: it shows the window at that size. */
	taking: Promise<void> | undefined;
}

/**
 * The windows open in this process, one each, shared by the views of it: a client's stream reaches the panes of any
 * of them. Each closes once its last view closed.
 */
/** A promise to settle once, which tells at once whether it was: from then on nothing more joins what it ends. */
function settledOnce(): {
	readonly promise: Promise<void>;
	readonly isSettled: boolean;
	resolve(): void;
	reject(error: unknown): void;
} {
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	let isSettled = false;
	return {
		promise,
		get isSettled() {
			return isSettled;
		},
		resolve() {
			isSettled = true;
			resolve();
		},
		reject(error) {
			isSettled = true;
			reject(error);
		},
	};
}

export class TmuxWindows {
	readonly #open = new Map<string, TmuxWindow>();

	/**
	 * The window `target` names, in its session `session`, opened at once if it is not open yet; without a session, in
	 * the one tmux finds for it.
	 */
	of(target: Target, session: string | undefined): TmuxWindow {
		const id = `${idOf({ ...target, pane: undefined })} ${session ?? ""}`;
		const open = this.#open.get(id);
		if (open && !open.isOver) return open;
		const window = new TmuxWindow(target, session, () => {
			if (this.#open.get(id) === window) this.#open.delete(id);
		});
		this.#open.set(id, window);
		return window;
	}

	/** An open window of the server `target` names, which reaches every pane of it; none while none is open. */
	onServer(target: Pick<Target, "server" | "pid">): TmuxWindow | undefined {
		for (const window of this.#open.values())
			if (window.target.server.socket === target.server.socket && window.target.pid === target.pid && !window.isOver)
				return window;
		return undefined;
	}
}

export class TmuxWindow {
	readonly target: Target;
	/** Settles once the window, its session or tmux ended, or its last view closed; rejects when it could not open. */
	readonly closed: Promise<void>;
	readonly #gone: () => void;
	readonly #leave = settledOnce();
	readonly #layout = signal<WindowLayout>({
		layout: "",
		visible: "",
		zoomed: false,
		panes: [],
		active: undefined,
	});
	readonly #shown = signal<ReadonlyMap<string, PaneState>>(new Map());
	readonly #keys = signal<KeyFacts | undefined>(undefined);
	readonly #viewers = new Set<Viewer>();
	/** Names this window's steps, files and buffers apart from those of any other. */
	readonly #name = `${process.pid}-${++windows}`;
	readonly #bufferName = `${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
	#named = 0;
	#steps = 0;
	#control: TmuxControl | undefined;
	#limit = 0;
	/** Panes of the session tmux was told to pause, whose output Home does not keep. */
	readonly #paused = new Set<string>();
	/** What the first picture also does. */
	#setup: string[] = [];
	#picturing = false;
	/** Panes to picture after the picture on its way: those tmux paused, came into view, or changed their size. */
	readonly #again = new Set<string>();
	/** Settles once a picture on its way came: what is typed waits for it, and for the first. */
	#pictured = Promise.withResolvers<void>();
	#isPictured = false;
	/** Settles once the window's client is there, or the window ended before. */
	readonly #clientReady = Promise.withResolvers<void>();
	/** Panes tmux paused while a picture was on its way: their next picture lets them go on. */
	#pausedDuring = new Set<string>();

	/** Its session, as tmux names it (`$3`): the one Home listed it in, else the one tmux finds for it as it opens. */
	#session: string;

	constructor(target: Target, session: string | undefined, gone: () => void) {
		this.target = { ...target, pane: undefined };
		this.#session = session ?? "";
		this.#gone = gone;
		// Settled by whichever comes first: the last view, the window's end, a failure; awaited only while open.
		this.#leave.promise.catch(() => undefined);
		this.closed = this.#run().finally(() => this.#finish());
		this.closed.catch(() => undefined);
	}

	/** Whether it ended, or is on its way to: a view opened now gets another. */
	get isOver(): boolean {
		return this.#leave.isSettled;
	}

	get layout(): Accessor<WindowLayout> {
		return this.#layout;
	}

	get keys(): Accessor<KeyFacts | undefined> {
		return this.#keys;
	}

	/**
	 * A view of the window in `room`: of all that tmux shows of it, or of the one pane `shows`, whose copies go to
	 * `copy` while their panes are in its view.
	 */
	view(shows: PaneRef | undefined, room: { columns: number; rows: number }, copy: PassCopy): WindowView {
		return new WindowView(this, shows, room, copy);
	}

	/** The id of the workspace of tmux's pane `pane` of window `window` of this server. */
	paneIdOf(pane: string, window = this.target.window): string {
		return idOf({ ...this.target, window, pane });
	}

	/** tmux's window and pane of the workspace's `id`, which names a pane of this server. */
	#tmuxOf(id: string): { window: string; pane: string } {
		const match = /(@\d+)(%\d+)$/.exec(id);
		const prefix = idOf({ ...this.target, window: "@", pane: undefined }).slice(0, -1);
		if (!match || !id.startsWith(prefix)) throw new Error(`${id} names no pane of this tmux server`);
		return { window: match[1]!, pane: match[2]! };
	}

	/** The pane `id` as commands name it: its session, window and pane. */
	#targetOf(id: string): string {
		const { window, pane } = this.#tmuxOf(id);
		return `${this.#session}:${window}.${pane}`;
	}

	attach(viewer: Viewer): void {
		this.#viewers.add(viewer);
		this.#showChanged();
	}

	/** Whether the window ends with this view, the last one. */
	detach(viewer: Viewer): void {
		this.#viewers.delete(viewer);
		if (this.#viewers.size === 0) this.#leave.resolve();
		else this.#showChanged();
	}

	/** Which of its panes a view now shows, by tmux's id. */
	reshow(): void {
		this.#showChanged();
	}

	/** The panes `viewer` shows, by the workspace's id, once a picture of each came. */
	panesOf(viewer: Viewer): Accessor<ReadonlyMap<string, ShownPane>> {
		return () => {
			const shown = this.#shown();
			const out = new Map<string, ShownPane>();
			for (const [id, state] of shown)
				if (viewer.shows === undefined || viewer.shows === id) out.set(state.shown.ref.id, state.shown);
			return out;
		};
	}

	/** The panes tmux shows of the window, by its ids: a zoomed one alone. */
	#visible(): Set<string> {
		return new Set(panePlaces(this.#layout.peek().visible).map(place => place.id));
	}

	/** The panes some view shows: all that tmux shows, for a view of the window; its own, for a view of a pane. */
	#wanted(): Set<string> {
		const panes = new Set(this.#layout.peek().panes.map(pane => this.#tmuxOf(pane.id).pane));
		const wanted = new Set<string>();
		for (const viewer of this.#viewers)
			for (const id of viewer.shows === undefined ? this.#visible() : [viewer.shows])
				if (panes.has(id)) wanted.add(id);
		return wanted;
	}

	/** What the views show changed: panes out of view pause and let go of their screens, those in view get pictures. */
	#showChanged(): void {
		if (!this.#control || !this.#isPictured) return;
		const wanted = this.#wanted();
		const shown = this.#shown.peek();
		const kept = new Map([...shown].filter(([id]) => wanted.has(id)));
		if (kept.size !== shown.size) {
			for (const id of shown.keys()) if (!wanted.has(id)) this.#pause(id);
			this.#shown.set(kept);
		}
		const visible = panePlaces(this.#layout.peek().visible);
		for (const id of wanted) {
			const state = kept.get(id);
			const place = visible.find(each => each.id === id);
			// One that came into view, or one tmux gave another size; a pane of a view of its own keeps its own size.
			if (
				!state?.terminal ||
				(place && (place.columns !== state.terminal.cols || place.rows !== state.terminal.rows))
			)
				this.#again.add(id);
		}
		if (this.#again.size > 0) void this.#picture().catch(() => undefined);
	}

	#pause(id: string): void {
		if (this.#paused.has(id)) return;
		this.#paused.add(id);
		void this.#control?.send(`refresh-client -A ${quote(`${id}:pause`)}`, commands(1)).catch(() => undefined);
	}

	/** The windows of its session, in tmux's order, with their numbers there. */
	async sessionWindows(): Promise<readonly { readonly id: string; readonly index: number }[]> {
		const replies = await this.#send(
			commandText(["list-windows", "-t", this.#session, "-F", "#{window_id} #{window_index}"]),
		);
		return (replies[0]?.lines ?? []).map(line => {
			const [window = "", index = ""] = line.split(" ");
			return { id: idOf({ ...this.target, window }), index: Number(index) };
		});
	}

	/** The keys of the prefix table, as the server has them now. */
	async keyTable(): Promise<ReadonlyMap<string, Binding>> {
		const replies = await this.#send(commandText(["list-keys", "-T", "prefix"]));
		return keyTableOf(replies[0]?.lines ?? []);
	}

	async #send(line: string): Promise<Reply[]> {
		const control = await this.#ready();
		const replies = await control.send(line, commands(1));
		if (replies[0]?.ok === false) throw new Error(replies[0].lines.join(" ") || "tmux refused it");
		return replies;
	}

	/** The panes `wanted` waits for: none ends a step while a picture of the window is on its way, nor before the first. */
	async #ready(): Promise<TmuxControl> {
		while (!this.#isPictured || this.#picturing) await this.#pictured.promise;
		const control = this.#control;
		if (!control) throw new Error("This window has closed");
		return control;
	}

	async deliver(pane: PaneRef, typed: readonly Typed[]): Promise<boolean> {
		const control = await this.#ready();
		const state = this.#shown.peek().get(this.#tmuxOf(pane.id).pane);
		const pieces = piecesOf(typed, state?.pid === pane.pid ? state.terminal : undefined);
		if (pieces.length === 0) return true;
		let delivery: Delivery;
		try {
			delivery = await deliver(
				control,
				pane.pid,
				this.#targetOf(pane.id),
				pieces,
				() => `${this.#bufferName}-${this.#named++}`,
			);
		} catch (error) {
			// What Home could not write, or tmux could not read: the window goes, saying why, rather than go on without it.
			const failed = new Error(`What was typed could not reach the pane: ${toError(error).message}`);
			this.#leave.reject(failed);
			throw failed;
		}
		if (delivery === "ended") throw new Error("This window has closed");
		return delivery === "delivered";
	}

	async run(written: string, pane: PaneRef): Promise<Answer> {
		const line = runnable(written);
		if (line === undefined) throw new Error(`This needs tmux itself: ${written}`);
		const control = await this.#ready();
		const { window } = this.#tmuxOf(pane.id);
		const ran = await runWritten(
			control,
			this.#stepping(),
			{ id: this.#tmuxOf(pane.id).pane, pid: pane.pid },
			this.#targetOf(pane.id),
			this.#session,
			window,
			line,
			this.#afterCommand(),
		);
		return this.#answerOf(ran);
	}

	/** Makes `pane` the active one, as a click there does. */
	select(pane: PaneRef): Promise<Answer> {
		return this.#own(pane, target => [["select-pane", "-t", target]]).then(answer => this.#required(answer));
	}

	resizePane(pane: PaneRef, axis: "x" | "y", size: number): Promise<Answer> {
		return this.#own(pane, target => [["resize-pane", "-t", target, axis === "x" ? "-x" : "-y", String(size)]]).then(
			answer => this.#required(answer),
		);
	}

	zoom(pane: PaneRef): Promise<Answer> {
		return this.#own(pane, target => [["resize-pane", "-Z", "-t", target]]).then(answer => this.#required(answer));
	}

	killPane(pane: PaneRef): Promise<Answer> {
		return this.#own(pane, target => [["kill-pane", "-t", target]]).then(answer => {
			if (!answer) throw new EndedError();
			return answer;
		});
	}

	#required(answer: Answer | undefined): Answer {
		if (!answer) throw new ChangedError();
		return answer;
	}

	async #own(pane: PaneRef, commandsOf: (target: string) => string[][]): Promise<Answer | undefined> {
		const control = await this.#ready();
		const target = this.#targetOf(pane.id);
		const ran = await runOwn(
			control,
			this.#stepping(),
			pane.pid,
			target,
			`${this.#session}:${this.#tmuxOf(pane.id).window}`,
			commandsOf(target),
			this.#afterCommand(),
		);
		if (ran.refused) throw new ChangedError();
		return ran.answer && this.#answerOf(ran);
	}

	#stepping(): Stepping {
		return { name: this.#name, step: ++this.#steps };
	}

	/** What a step adds for the sizers of views that hold the window: how it laid out the panes is theirs. */
	#afterCommand(): string[] {
		return [...this.#viewers].flatMap(viewer => viewer.size?.afterCommand() ?? []);
	}

	#answerOf(ran: Ran): Answer {
		if (ran.refused || !ran.answer) throw new ChangedError();
		if (ran.refusal) throw new Error(ran.refusal);
		const { window, pane, pid, zoomed } = ran.answer;
		return { terminal: idOf({ ...this.target, window }), pane: { id: this.paneIdOf(pane, window), pid }, zoomed };
	}

	/** A sizer of the window for a view, on this window's client once it is there. */
	sizer(holding: Signal<boolean>): Promise<WindowSize | undefined> {
		return this.#clientReady.promise.then(() => {
			const control = this.#control;
			return control && new WindowSize(control, this.target.window, this.target, holding);
		});
	}

	async #run(): Promise<void> {
		const binary = $which("tmux");
		if (!binary) throw new Error(MISSING);
		await checkVersion(binary);
		const target = this.target;
		const left: Promise<true> = this.#leave.promise.then(() => true);
		if (!this.#session) {
			const found = await Promise.race([
				tmux(target.server, ["display-message", "-p", "-t", target.window, `#{pid} #{session_id}`]),
				left,
			]);
			if (found === true) return;
			const [pid, session = ""] = found.trim().split(" ");
			if (pid !== target.pid) throw new ChangedError();
			this.#session = session;
		}
		const inWindow = `${this.#session}:${target.window}`;
		const listed = await Promise.race([
			tmux(
				target.server,
				commandLine(
					[
						"display-message",
						"-p",
						"-t",
						inWindow,
						`${formatOf(WINDOW)}${FIELD}${KEYS}${FIELD}#{input-buffer-size}`,
					],
					["list-panes", "-t", inWindow, "-F", formatOf(PANES)],
					["list-panes", "-s", "-t", this.#session, "-F", "#{pane_id} #{window_id}"],
				),
			),
			left,
		]);
		if (listed === true) return;
		const [facts = "", ...rest] = listed.trimEnd().split("\n");
		const known = fieldsOf(WINDOW, facts);
		if (known.pid !== target.pid || known.window_id !== target.window) throw new ChangedError();
		const [, , , , , prefix = "", prefix2 = "", repeatTime = "", limit = ""] = facts.split(FIELD);
		this.#keys.set(keyFactsOf(prefix, prefix2, repeatTime));
		this.#limit = Number(limit);
		const ownPanes = rest.filter(line => line.includes(FIELD)).map(line => fieldsOf(PANES, line));
		if (ownPanes.some(pane => pane.pane_synchronized === "1"))
			throw new Error(
				"This window sends what is typed to all its panes (synchronize-panes), which Home would not show: open it in tmux",
			);
		this.#layoutFrom(fieldsOf(WINDOW, facts), ownPanes);
		const control = new TmuxControl(
			[
				binary,
				"-u",
				// A server that ended since the window was listed is not started again, with the user's configuration.
				"-N",
				...target.server.flags,
				"-C",
				"attach-session",
				"-E",
				"-f",
				`ignore-size,pause-after=${PAUSE_AFTER}`,
				"-t",
				this.#session,
			],
			{ ...Bun.env, TMUX: undefined, TMUX_PANE: undefined },
			{ output: (pane, data) => this.#output(pane, data), notice: line => this.#notice(line) },
		);
		this.#control = control;
		this.#clientReady.resolve();
		// Once the window showed, its end is no failure, but for tmux not answering.
		const ended = control.ended.then(why => {
			if (this.#isPictured) return true;
			throw new Error(why);
		});
		ended.catch(() => undefined);
		const step = (work: Promise<void>) => Promise.race([work.then(() => false), left, ended]);
		try {
			// The session's other panes pause: tmux would keep their output for Home; paused, they run on unhindered.
			const sessionPanes = rest.filter(line => !line.includes(FIELD)).map(line => line.split(" "));
			const wanted = this.#wanted();
			for (const [pane = ""] of sessionPanes) if (pane && !wanted.has(pane)) this.#paused.add(pane);
			this.#setup = [
				`refresh-client -B ${quote(`${SUBSCRIPTION}:%*:${SUBSCRIBED}`)}`,
				`refresh-client -B ${quote(`${MARK_SUBSCRIPTION}:${target.window}:#{${SIZER}} #{${SIZED_BY}}`)}`,
				`refresh-client -B ${quote(`${KEYS_SUBSCRIPTION}::${KEYS}`)}`,
				...[...this.#paused].map(pane => `refresh-client -A ${quote(`${pane}:pause`)}`),
			];
			for (const pane of wanted) this.#again.add(pane);
			// A view the user went into takes the room first: the first picture is at its size.
			if (await step(Promise.all([...this.#viewers].map(viewer => viewer.taking)).then(() => undefined))) return;
			if (await step(this.#picture())) return;
			await Promise.race([left, ended]);
		} finally {
			this.#control = undefined;
			await Promise.all([...this.#viewers].map(viewer => viewer.size?.release()));
			await control.close();
		}
	}

	#finish(): void {
		this.#control = undefined;
		this.#isPictured = true;
		this.#shown.set(new Map());
		this.#pictured.resolve();
		this.#clientReady.resolve();
		this.#leave.resolve();
		this.#gone();
	}

	/** The layout and the panes as a picture, or the window's listing, tell them. */
	#layoutFrom(
		window: Record<(typeof WINDOW)[number], string>,
		panes: readonly Record<(typeof PANES)[number], string>[],
	): void {
		const refs = panes.map(pane => ({ id: this.paneIdOf(pane.pane_id), pid: Number(pane.pane_pid) }));
		const active = panes.find(pane => pane.pane_active === "1");
		this.#layout.set({
			layout: window.window_layout,
			visible: window.window_visible_layout,
			zoomed: window.window_zoomed_flag === "1",
			panes: refs,
			active: active && { id: this.paneIdOf(active.pane_id), pid: Number(active.pane_pid) },
		});
		for (const pane of panes) {
			const state = this.#shown.peek().get(pane.pane_id);
			if (state)
				state.passing = {
					clipboard: pane["set-clipboard"] === "on",
					passthrough: pane["allow-passthrough"] !== "off",
				};
		}
	}

	/**
	 * Pictures of the panes asked for, with the window's layout and its panes, in one command line: what a pane wrote
	 * before tmux ran it is in its picture, what it writes after comes as output; the parser tells which, at the last
	 * reply. The first one also does the setup; one of a pane tmux paused lets it go on.
	 */
	#picture(): Promise<void> {
		const control = this.#control;
		if (!control || this.#picturing) return Promise.resolve();
		const ids = [...this.#again].filter(id => this.#wanted().has(id));
		this.#again.clear();
		const inWindow = `${this.#session}:${this.target.window}`;
		const lines = [
			`display-message -p -t ${quote(inWindow)} ${quote(formatOf(WINDOW))}`,
			`list-panes -t ${quote(inWindow)} -F ${quote(formatOf(PANES))}`,
			...ids.flatMap(id => pictureCommands(`${inWindow}.${id}`)),
		];
		const resumes = ids.filter(id => this.#paused.has(id));
		lines.push(...this.#setup.splice(0), ...resumes.map(id => `refresh-client -A ${quote(`${id}:continue`)}`));
		this.#picturing = true;
		const pausedLately = new Set<string>();
		this.#pausedDuring = pausedLately;
		const settled = (replies: Reply[]) => this.#tookPicture(replies, ids, lines.length, resumes, pausedLately);
		return control
			.send(lines.join(" ; "), commands(lines.length), { settled })
			.then(() => undefined)
			.catch(error => {
				this.#picturing = false;
				throw error;
			});
	}

	/** The replies of a picture, at once as the parser reads the last of them. */
	#tookPicture(
		replies: readonly Reply[],
		ids: readonly string[],
		count: number,
		resumes: readonly string[],
		pausedLately: ReadonlySet<string>,
	): void {
		this.#picturing = false;
		const [facts, listed] = replies;
		const window = fieldsOf(WINDOW, facts?.lines[0] ?? "");
		if (!facts?.ok || window.pid !== this.target.pid || window.window_id !== this.target.window)
			return this.#leave.resolve();
		const panes = (listed?.ok ? listed.lines : []).map(line => fieldsOf(PANES, line));
		this.#layoutFrom(window, panes);
		// Every pane dead, kept by remain-on-exit: nothing more runs there, and nothing typed goes anywhere. One that never
		// showed says so: looking at it again opens it no more.
		if (panes.length > 0 && panes.every(pane => pane.pane_dead === "1"))
			return this.#isPictured ? this.#leave.resolve() : this.#leave.reject(new ChangedError());
		const intact = replies.length === count && replies.every(reply => reply.ok);
		if (!intact) {
			// A pane asked for went away between: the panes listed say what is there now, and what of it is in view.
			const isGone = ids.some(id => !panes.some(pane => pane.pane_id === id));
			if (!isGone) {
				const failed = replies.find(reply => !reply.ok);
				return this.#leave.reject(new Error(failed?.lines.join(" ") || "tmux took no picture of the window"));
			}
			for (const id of ids) this.#again.add(id);
			this.#settlePicture();
			return void this.#picture().catch(() => undefined);
		}
		for (const id of resumes) if (!pausedLately.has(id)) this.#paused.delete(id);
		const shown = new Map(this.#shown.peek());
		for (const [at, id] of ids.entries()) {
			const [picture, main, saved, joined] = replies.slice(2 + at * 4, 6 + at * 4);
			const facts = fieldsOf(PICTURE, picture?.lines[0] ?? "");
			const pid = Number(facts.pane_pid);
			const before = shown.get(id);
			const next = screenOf(facts, main!.lines, saved!.lines, joined!.lines);
			const state = before && before.pid === pid ? before : this.#paneState(id, pid);
			const pane = panes.find(each => each.pane_id === id);
			if (pane)
				state.passing = {
					clipboard: pane["set-clipboard"] === "on",
					passthrough: pane["allow-passthrough"] !== "off",
				};
			next.onString((kind, body) => this.#passOn(id, kind, body), this.#limit);
			// The screen it takes the place of read the pane up to the picture: what no picture shows comes from there,
			// but for what tmux dropped while the pane was paused.
			if (state.terminal) next.continueFrom(state.terminal, resumes.includes(id));
			state.terminal = next;
			state.title.set(facts.pane_title);
			shown.set(id, state);
			this.#changed(state);
		}
		this.#shown.set(shown);
		this.#settlePicture();
		if (this.#again.size > 0) void this.#picture().catch(() => undefined);
		else this.#showChanged();
	}

	/** A pane of the window with its process, before its first picture. */
	#paneState(id: string, pid: number): PaneState {
		const version = signal(0);
		const title = signal("");
		const state: PaneState = {
			id,
			pid,
			version,
			title,
			terminal: undefined,
			passing: { clipboard: false, passthrough: false },
			redraw: undefined,
			drawn: 0,
			shown: {
				ref: { id: this.paneIdOf(id), pid },
				version,
				title,
				get terminal() {
					return state.terminal;
				},
			},
		};
		return state;
	}

	/** A picture came: what waited for it goes on. */
	#settlePicture(): void {
		this.#isPictured = true;
		const pictured = this.#pictured;
		this.#pictured = Promise.withResolvers<void>();
		pictured.resolve();
	}

	/**
	 * What a program writes for the terminal outside, which tmux passes on as the server says: a copy to the clipboard,
	 * OSC 52, with set-clipboard on, or in its passthrough with allow-passthrough on. It goes to the views that show
	 * its pane, while tmux shows it; nothing else of a passthrough, as of an image, has its place in Home.
	 */
	#passOn(id: string, kind: "osc" | "dcs", body: string): void {
		const state = this.#shown.peek().get(id);
		if (!state) return;
		const passthrough = /^tmux;\x1b\x1b\](.*?)(?:\x07|\x1b\x1b\\)$/s.exec(body);
		const osc = kind === "osc" ? state.passing.clipboard && body : state.passing.passthrough && passthrough?.[1];
		const [, selections = "", data] = /^52;([cpqs0-7]*);([A-Za-z0-9+/=]+)$/.exec(osc || "") ?? [];
		const text = data && Buffer.from(data, "base64").toString("utf8");
		if (!text) return;
		const visible = this.#visible();
		for (const viewer of this.#viewers)
			if (viewer.shows === id || (viewer.shows === undefined && visible.has(id))) viewer.copy(text, selections);
	}

	/**
	 * Tells the views at once when nothing came for a frame, as of the echo of a key; what comes within the frame after
	 * it, once that frame is over.
	 */
	#changed(state: PaneState): void {
		if (state.redraw) return;
		const draw = () => state.version.set(state.version.peek() + 1);
		const wait = state.drawn + FRAME_MS - performance.now();
		if (wait <= 0) {
			state.drawn = performance.now();
			return draw();
		}
		state.redraw = setTimeout(() => {
			state.redraw = undefined;
			state.drawn = performance.now();
			draw();
		}, wait);
	}

	#output(id: string, data: Uint8Array): void {
		const state = this.#shown.peek().get(id);
		const terminal = state?.terminal;
		if (!state || !terminal) {
			// A pane out of view: tmux would keep its output for Home; paused, it runs on unhindered.
			if (!this.#again.has(id)) this.#pause(id);
			return;
		}
		// What the pane writes while a picture is on its way is in the picture; the screen it takes the place of reads it
		// for what no picture shows.
		if (this.#picturing) return terminal.write(data);
		const alternate = terminal.buffer.active === terminal.buffer.alternate;
		terminal.write(data);
		this.#changed(state);
		// tmux gives the normal screen back as it kept it, reflowed to a size that may have changed since.
		if (alternate && terminal.buffer.active !== terminal.buffer.alternate) {
			this.#again.add(id);
			void this.#picture().catch(() => undefined);
		}
	}

	#notice(line: string): void {
		const [kind = "", first = "", second = ""] = line.split(" ");
		const window = this.target.window;
		if (kind === "%pause") {
			// Home fell behind: tmux dropped what it had not sent, and a new picture takes its place.
			this.#paused.add(first);
			if (this.#picturing) this.#pausedDuring.add(first);
			if (this.#shown.peek().has(first)) {
				this.#again.add(first);
				void this.#picture().catch(() => undefined);
			}
		} else if (kind === "%layout-change" && first === window) {
			// %layout-change <window> <layout> <visible layout> <flags>: the panes come with the next picture.
			const [, , layout = "", visible = "", flags = ""] = line.split(" ");
			this.#layout.set({ ...this.#layout.peek(), layout, visible, zoomed: flags.includes("Z") });
			for (const id of this.#wanted()) this.#again.add(id);
			void this.#picture().catch(() => undefined);
		} else if (kind === "%window-pane-changed" && first === window) {
			const pane = this.#layout.peek().panes.find(each => each.id === this.paneIdOf(second));
			if (pane) this.#layout.set({ ...this.#layout.peek(), active: pane });
		} else if ((kind === "%window-close" || kind === "%unlinked-window-close") && first === window)
			this.#leave.resolve();
		// detach-on-destroy off moves a client whose session ended to another session.
		else if (kind === "%session-changed" && first !== this.#session) this.#leave.resolve();
		else if (kind === "%subscription-changed" && first === MARK_SUBSCRIPTION) {
			const value = line.slice(line.indexOf(" : ") + 3);
			const space = value.indexOf(" ");
			for (const viewer of this.#viewers) viewer.size?.marked(value.slice(0, space), value.slice(space + 1));
		} else if (kind === "%subscription-changed" && first === KEYS_SUBSCRIPTION) {
			const [prefix = "", prefix2 = "", repeatTime = ""] = line.slice(line.indexOf(" : ") + 3).split(FIELD);
			this.#keys.set(keyFactsOf(prefix, prefix2, repeatTime));
		} else if (kind === "%subscription-changed" && first === SUBSCRIPTION) this.#paneChanged(line);
		else if (kind === "%exit") this.#leave.resolve();
	}

	/** `%subscription-changed omoi-pane <session> <window> <index> <pane> : <values>`, for a pane of the session. */
	#paneChanged(line: string): void {
		const id = line.split(" ")[5] ?? "";
		const [windowId = "", dead = "", pid = "", clipboard, passthrough, scrollOnClear, active, ...title] = line
			.slice(line.indexOf(" : ") + 3)
			.split(" ");
		if (windowId !== this.target.window) return;
		const ref = { id: this.paneIdOf(id), pid: Number(pid) };
		const layout = this.#layout.peek();
		const known = layout.panes.find(pane => pane.id === ref.id);
		// Another process in it, or one tmux keeps dead: the next picture shows it as it is.
		if (known && (known.pid !== ref.pid || dead === "1")) {
			this.#again.add(id);
			void this.#picture().catch(() => undefined);
		}
		if (active === "1" && known?.pid === ref.pid && layout.active?.id !== ref.id)
			this.#layout.set({ ...layout, active: ref });
		const state = this.#shown.peek().get(id);
		if (!state || state.pid !== ref.pid) return;
		state.title.set(title.join(" "));
		state.passing = { clipboard: clipboard === "on", passthrough: passthrough === "on" || passthrough === "all" };
		if (state.terminal) state.terminal.scrollOnClear = scrollOnClear !== "0";
	}
}

/**
 * A view of an open window: all that tmux shows of it, or one pane, and its own hold on the window's size, which it
 * takes only when the user goes in.
 */
export class WindowView implements OpenWindow {
	readonly #window: TmuxWindow;
	readonly #viewer: Viewer;
	readonly #holding = signal(false);
	readonly #size: Promise<WindowSize | undefined>;
	readonly closed: Promise<void>;
	readonly panes: Accessor<ReadonlyMap<string, ShownPane>>;
	readonly #closing = Promise.withResolvers<void>();
	#room: { columns: number; rows: number };
	#isClosed = false;

	constructor(
		window: TmuxWindow,
		shows: PaneRef | undefined,
		room: { columns: number; rows: number },
		copy: PassCopy,
	) {
		this.#window = window;
		this.#room = room;
		const viewer: Viewer = { shows: undefined, copy, size: undefined, taking: undefined };
		if (shows) viewer.shows = /%\d+$/.exec(shows.id)?.[0];
		this.#viewer = viewer;
		this.#size = window.sizer(this.#holding).then(size => {
			viewer.size = size;
			return size;
		});
		this.panes = window.panesOf(viewer);
		window.attach(viewer);
		this.closed = Promise.race([window.closed, this.#closing.promise]);
		this.closed.catch(() => undefined);
	}

	get layout(): Accessor<WindowLayout> {
		return this.#window.layout;
	}

	get keys(): Accessor<KeyFacts | undefined> {
		return this.#window.keys;
	}

	get sizing(): Accessor<boolean> {
		return this.#holding;
	}

	/** The pane a view of one pane shows from now on, as tmux made it the active one after its pane ended. */
	show(pane: PaneRef): void {
		this.#viewer.shows = /%\d+$/.exec(pane.id)?.[0];
		this.#window.reshow();
	}

	keyTable(): Promise<ReadonlyMap<string, Binding>> {
		return this.#window.keyTable();
	}

	sessionWindows(): Promise<readonly { readonly id: string; readonly index: number }[]> {
		return this.#window.sessionWindows();
	}

	deliver(pane: PaneRef, typed: readonly Typed[]): Promise<boolean> {
		return this.#window.deliver(pane, typed);
	}

	run(written: string, pane: PaneRef): Promise<Answer> {
		return this.#window.run(written, pane);
	}

	select(pane: PaneRef): Promise<Answer> {
		return this.#window.select(pane);
	}

	resizePane(pane: PaneRef, axis: "x" | "y", size: number): Promise<Answer> {
		return this.#window.resizePane(pane, axis, size);
	}

	zoom(pane: PaneRef): Promise<Answer> {
		return this.#window.zoom(pane);
	}

	killPane(pane: PaneRef): Promise<Answer> {
		return this.#window.killPane(pane);
	}

	resize(columns: number, rows: number): void {
		if (columns === this.#room.columns && rows === this.#room.rows) return;
		this.#room = { columns, rows };
		void this.#size.then(size => size?.fit(this.#room)).catch(() => undefined);
	}

	takeRoom(): Promise<void> {
		const taking = this.#size.then(size => size?.take(this.#room)).catch(() => undefined);
		this.#viewer.taking = taking;
		return taking;
	}

	close(): void {
		if (this.#isClosed) return;
		this.#isClosed = true;
		void this.#size
			.then(size => size?.release())
			.catch((error: unknown) =>
				logger.debug("Could not give a tmux window its size back", { error: toError(error).message }),
			)
			.finally(() => {
				this.#window.detach(this.#viewer);
				this.#closing.resolve();
			});
	}
}
