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
import { LeftError } from "./input-stream";
import { commands, lines, type Reply, TmuxControl } from "./tmux-control";
import {
	type Delivery,
	deliver,
	madeFormat,
	piecesOf,
	type Ran,
	runOwn,
	runWritten,
	type Stepping,
} from "./tmux-input";
import { type Binding, commandGroups, detachedMaking, keyFactsOf, keyTableOf, laysOut } from "./tmux-keys";
import { panePlaces } from "./tmux-layout";
import { allFieldsOf, fieldsOf, formatOf, namedOf, PICTURE, pictureCommands, screenOf } from "./tmux-picture";
import { SIZED_BY, SIZER, WindowSize } from "./tmux-size";
import {
	ChangedError,
	checkFolder,
	EndedError,
	commandLine,
	commandText,
	idOf,
	MISSING,
	quote,
	recordsOf,
	type Target,
	tmux,
	isFrom,
	versionOf,
} from "./tmux-server";
import {
	type Answer,
	isSamePane,
	type KeyFacts,
	type OpenWindow,
	type PaneRef,
	type PassCopy,
	type ShownPane,
	type Typed,
	type WindowLayout,
	type WindowPort,
} from "./workspace";

/** At most how often Home draws a pane anew, as its renderer draws frames: what the pane writes faster comes together. */
const FRAME_MS = 16;
/** For how long after something is typed into a pane what it writes is taken for the answer, and drawn at once. */
const ANSWER_MS = 100;
/** At most how often the answer is drawn: a pane that writes all the time must not be drawn for each piece. */
const ANSWER_FRAME_MS = 3;
/** How many seconds Home may fall behind a pane before tmux pauses it and Home takes a new picture. */
const PAUSE_AFTER = 1;
/** How Home's clients attach: of no size of their own. */
const CLIENT_FLAGS = "ignore-size";
/** The tmux that runs the user's keys in Home: `source-file -t`, which runs them for the pane in view, came with 3.4. */
export const KEYS_FROM = [3, 4] as const;
/**
 * Subscriptions of the client, each of the window, a target tmux 3.6 checks safely once the client has no session any
 * more (those of the session, or of all panes, read the session it does not have, and end the server): of each pane of
 * the window, dead ones too, a record a pane, its id, whether it still runs its program, what tmux passes on of what it
 * writes for the terminal outside, and its title, last as it may hold spaces; of the window, its marks; of its session,
 * the prefixes.
 */
const SUBSCRIPTION = "omoi-pane";
/** Between the records of the panes. */
const PANE_RECORD = "\x1e";
const SUBSCRIBED = `#{P:#{pane_id} #{pane_dead} #{pane_pid} #{set-clipboard} #{allow-passthrough} #{scroll-on-clear} #{pane_active} #{pane_title}${PANE_RECORD}}`;
const MARK_SUBSCRIPTION = "omoi-mark";
const KEYS_SUBSCRIPTION = "omoi-keys";
/** The prefixes of the session and how long a key bound with -r repeats. */
const KEYS = ["prefix", "prefix2", "repeat-time"] as const;
/** How long a string of a program tmux before 3.6 reads, which has no `input-buffer-size`. */
const INPUT_LIMIT_BEFORE_OPTION = 1_048_576;

/**
 * What tmux passes on of a program's strings for the terminal outside, as the options of the pane say: a copy with
 * `set-clipboard on`; a passthrough unless `allow-passthrough` is off, `off` or `0` while it was a flag (3.3); a tmux
 * before 3.3 has no such option, and passes every passthrough on.
 */
function passingOf(clipboard: string | undefined, passthrough: string | undefined): PaneState["passing"] {
	return { clipboard: clipboard === "on", passthrough: passthrough !== "off" && passthrough !== "0" };
}

/** What the window tells with each picture, in this order. */
const WINDOW = ["pid", "window_id", "window_layout", "window_visible_layout", "window_zoomed_flag"] as const;
/** What each pane of its session tells as the window opens: the session's other panes pause. */
const SESSION_PANES = ["pane_id", "window_id"] as const;
/** What each of its panes tells, a record each, in tmux's order. */
const PANES = [
	"pane_id",
	"pane_pid",
	"pane_dead",
	"pane_active",
	"pane_synchronized",
	"set-clipboard",
	"allow-passthrough",
] as const;

/** Whether a pane's place in the layout is the cell its picture was of. */
function isSameCell(
	place: { columns: number; rows: number },
	cell: { columns: number; rows: number } | undefined,
): boolean {
	return cell !== undefined && place.columns === cell.columns && place.rows === cell.rows;
}

/** Names the windows of this process apart, for their marks and buffers. */
let windows = 0;

interface PaneState {
	/** tmux's `%3`, and its process. */
	readonly id: string;
	readonly pid: number;
	/** The cell the layout gave it as its last picture was asked for: another one asks for a new picture. */
	cell: { columns: number; rows: number } | undefined;
	readonly version: Signal<number>;
	readonly title: Signal<string>;
	terminal: Terminal | undefined;
	/** It as views show it, its screen the one of the last picture. */
	readonly shown: ShownPane;
	/** What tmux passes on of what the program writes for the terminal outside. */
	passing: { clipboard: boolean; passthrough: boolean };
	redraw: Timer | undefined;
	drawn: number;
	/** When something was typed into it last. */
	typed: number;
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
	/** The session of each window Home knows of, by the workspace's id of it: as listed, or as a command answered it. */
	readonly #sessions = new Map<string, string>();

	/**
	 * The window `target` names, in its session `session`, opened at once if it is not open yet; without a session, in
	 * the one Home knows it in, else the one tmux finds for it.
	 */
	of(target: Target, session: string | undefined): TmuxWindow {
		const window = idOf({ ...target, pane: undefined });
		const known = session ?? this.#sessions.get(window);
		const id = `${window} ${known ?? ""}`;
		const open = this.#open.get(id);
		if (open && !open.isOver) return open;
		const made = new TmuxWindow(target, known, this, () => {
			if (this.#open.get(id) === made) this.#open.delete(id);
		});
		this.#open.set(id, made);
		return made;
	}

	/** Window `window`, by the workspace's id of it, is in session `session`: as listed, or as a command answered. */
	note(window: string, session: string): void {
		this.#sessions.set(window, session);
	}

	/**
	 * What delivers to the panes of the window `target` names: one open of it, else one opened for that alone, which
	 * closes again once nothing more goes through it and no view holds it.
	 */
	port(target: Target): WindowPort {
		const window = idOf({ ...target, pane: undefined });
		const open = () =>
			[...this.#open.values()].find(each => !each.isOver && idOf({ ...each.target, pane: undefined }) === window) ??
			this.of(target, undefined);
		return {
			deliver: (pane, typed) => open().leased(made => made.deliver(pane, typed)),
			run: (written, pane, signal) => open().leased(made => made.run(written, pane, signal)),
		};
	}
}

/** The same panes, where they stand and with their processes, and the same one active. */
function isSameLayout(a: WindowLayout, b: WindowLayout): boolean {
	const isSameActive = a.active === undefined ? b.active === undefined : isSamePane(a.active, b.active);
	return (
		a.layout === b.layout &&
		a.visible === b.visible &&
		a.zoomed === b.zoomed &&
		isSameActive &&
		a.panes.length === b.panes.length &&
		a.panes.every((pane, at) => isSamePane(pane, b.panes[at]))
	);
}

export class TmuxWindow {
	readonly target: Target;
	/** Settles once the window, its session or tmux ended, or its last view closed; rejects when it could not open. */
	readonly closed: Promise<void>;
	/**
	 * Rejects as the window fails once open, as when tmux does not answer: before {@link closed}, which waits for the
	 * sizes to go back, and each of those can wait as long for a tmux that does not answer.
	 */
	readonly failed: Promise<never>;
	readonly #failed = Promise.withResolvers<never>();
	readonly #gone: () => void;
	readonly #leave = settledOnce();
	/** As tmux lists it: one listed again the same is no change, which a frame on the screen shows already. */
	readonly #layout = signal<WindowLayout>(
		{ layout: "", visible: "", zoomed: false, panes: [], active: undefined },
		{ equals: isSameLayout },
	);
	readonly #shown = signal<ReadonlyMap<string, PaneState>>(new Map());
	readonly #keys = signal<KeyFacts | undefined>(undefined);
	readonly #viewers = new Set<Viewer>();
	/** What goes through it for a port while no view may hold it: it stays open for that. */
	#leases = 0;
	readonly #windows: TmuxWindows;
	/**
	 * Clients of its own for the user's commands, which may take their time: a script holds nothing else up. Each runs
	 * one command at a time, so that giving up one, which ends its client, gives up no other; those free wait for more.
	 */
	readonly #runners = new Set<TmuxControl>();
	#free: TmuxControl[] = [];
	/** What tmux could not read of a file of the user's commands, by the file's name. */
	readonly #unread = new Map<string, string>();
	/** Names this window's steps, files and buffers apart from those of any other. */
	readonly #name = `${process.pid}-${++windows}`;
	readonly #bufferName = `${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
	#named = 0;
	#steps = 0;
	#control: TmuxControl | undefined;
	#limit = 0;
	/** Panes of the session tmux was told to pause, whose output Home does not keep. */
	readonly #paused = new Set<string>();
	#picturing = false;
	/** Panes to picture after the picture on its way: those tmux paused, came into view, or changed their size. */
	readonly #again = new Set<string>();
	/** The layout changed: the next picture lists the panes anew, if of none of them. */
	#relist = false;
	/** Settles once a picture on its way came: what is typed waits for it, and for the first. */
	#pictured = Promise.withResolvers<void>();
	#isPictured = false;
	/** Settles once the window's client is there, or the window ended before. */
	readonly #clientReady = Promise.withResolvers<void>();
	/**
	 * The window's client is in its session (`%session-changed` to it). tmux reads a client's lines from the start, before
	 * it ran the attach, and answers a command of the client's own before it "no current client".
	 */
	readonly #attached = Promise.withResolvers<void>();
	/** Panes tmux paused while a picture was on its way: their next picture lets them go on. */
	#pausedDuring = new Set<string>();
	/** The panes of the picture on its way: what they write meanwhile is in it. */
	#inPicture: ReadonlySet<string> = new Set();

	/** Its session, as tmux names it (`$3`): the one Home listed it in, else the one tmux finds for it as it opens. */
	#session: string;
	#missing: string | undefined;

	constructor(target: Target, session: string | undefined, windows: TmuxWindows, gone: () => void) {
		this.target = { ...target, pane: undefined };
		this.#session = session ?? "";
		this.#windows = windows;
		this.#gone = gone;
		// Settled by whichever comes first: the last view, the window's end, a failure; awaited only while open.
		this.#leave.promise.catch(() => undefined);
		this.failed = this.#failed.promise;
		this.failed.catch(() => undefined);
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
		this.#endIfUnheld();
		this.#showChanged();
	}

	/** `work` on this window, which stays open for it. */
	async leased<T>(work: (window: TmuxWindow) => Promise<T>): Promise<T> {
		this.#leases++;
		try {
			return await work(this);
		} finally {
			this.#leases--;
			this.#endIfUnheld();
		}
	}

	#endIfUnheld(): void {
		if (this.#viewers.size === 0 && this.#leases === 0) this.#leave.resolve();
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
			// One that came into view, or whose cell tmux changed since its picture: the cell, not the screen, which a
			// border or a pane of one column makes another size; a pane of a view of its own keeps its own.
			if (!state?.terminal || (place && !isSameCell(place, state.cell))) this.#again.add(id);
		}
		if (this.#again.size > 0 || this.#relist) void this.#picture().catch(() => undefined);
	}

	#pause(id: string): void {
		if (this.#paused.has(id)) return;
		this.#paused.add(id);
		void this.#control?.send(`refresh-client -A ${quote(`${id}:pause`)}`, commands(1)).catch(() => undefined);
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
		const terminal = state?.pid === pane.pid ? state.terminal : undefined;
		// The mouse of a pane Home shows not, or not with that program: what it asked for is not known.
		if (!terminal && typed.some(each => each.kind === "mouse")) return false;
		const pieces = piecesOf(typed, terminal);
		if (pieces.length === 0) return true;
		if (state) this.#expectAnswer(state);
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

	/**
	 * Runs `written` for the user at `pane`, as tmux would for a client in its window, on a client of its own that runs
	 * nothing else meanwhile; `signal` gives it up, ending that client. A command that makes a window and alone makes it
	 * the session's current one runs with that left as it is, and Home goes into the window it made. How a command that
	 * lays out the panes as Home knows lays them out is the sizers' own; after any other, a layout that changed is the
	 * user's. Answers once the window's own client listed what came of it.
	 */
	async run(written: string, pane: PaneRef, signal?: AbortSignal): Promise<Answer> {
		const stepping = this.#stepping();
		const making = detachedMaking(written, madeFormat(stepping));
		const groups = making === undefined ? commandGroups(written) : [making];
		if (!groups) throw new Error(`This needs tmux itself: ${written}`);
		await this.#ready();
		// A tmux too old to run them for the pane in view: the command, from Home or an app, says so in one line.
		if (this.#missing) throw new Error(this.#missing);
		const runner = this.#freeRunner() ?? (await this.#startRunner());
		const { window, pane: id } = this.#tmuxOf(pane.id);
		const known = making !== undefined || laysOut(written);
		const ran = await runWritten(
			runner,
			stepping,
			{ id, pid: pane.pid },
			this.#session,
			window,
			groups,
			known ? { first: this.#layoutGivenUp(), last: this.#layoutAdopted() } : { first: [], last: [] },
			known ? [] : this.#layoutGivenUp(),
			this.#unread,
			signal,
		)
			.catch((error: unknown) => {
				throw signal?.aborted ? new LeftError() : error;
			})
			.finally(() => {
				if (!runner.isOver) this.#free.push(runner);
			});
		await this.#listed();
		return this.#answerOf(ran);
	}

	/** A client that runs no command now, if one is there; one that tmux ended meanwhile is none. */
	#freeRunner(): TmuxControl | undefined {
		let runner = this.#free.pop();
		while (runner?.isOver) runner = this.#free.pop();
		return runner;
	}

	/** A client the user's commands run on: of its session, with no output, Home's own, until it or the window ends. */
	async #startRunner(): Promise<TmuxControl> {
		const binary = $which("tmux");
		if (!binary) throw new Error(MISSING);
		// The folder of its socket, as tmux checks it by label, before Home attaches by the socket.
		await checkFolder(this.target.server);
		const runner = await TmuxControl.start(
			[
				binary,
				"-u",
				"-N",
				"-S",
				this.target.server.socket,
				"-C",
				"attach-session",
				"-E",
				"-f",
				`${CLIENT_FLAGS},no-output`,
				"-t",
				this.#session,
			],
			{ ...Bun.env, TMUX: undefined, TMUX_PANE: undefined },
			{
				output: () => {},
				// `%config-error <file>:<line>: <what>`, as tmux parses a file before it runs any of it; tmux 3.4 and 3.5
				// write the same words alone on their line.
				notice: line => {
					const [, file, what] = /^(?:%config-error )?(\/.*):\d+: (.*)$/.exec(line) ?? [];
					if (file && what) this.#unread.set(file, what);
				},
			},
		);
		this.#runners.add(runner);
		// Who waits for one of its commands hears why it ended.
		void runner.ended
			.catch(() => undefined)
			.finally(() => {
				this.#runners.delete(runner);
				this.#free = this.#free.filter(each => each !== runner);
			});
		return runner;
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

	/**
	 * Runs Home's own `commandsOf` the pane's target on `pane`, whose layout the sizers make theirs; answers, once the
	 * window's client listed what came of them, where its window has the keys after them, none when that window ended
	 * with them: tmux names another window then, the session's current one.
	 */
	async #own(pane: PaneRef, commandsOf: (target: string) => string[][]): Promise<Answer | undefined> {
		const control = await this.#ready();
		const target = this.#targetOf(pane.id);
		const { window } = this.#tmuxOf(pane.id);
		const ran = await runOwn(
			control,
			this.#stepping(),
			pane.pid,
			target,
			`${this.#session}:${window}`,
			commandsOf(target),
			this.#layoutGivenUp(),
			this.#layoutAdopted(),
		);
		if (ran.refused) throw new ChangedError();
		await this.#listed();
		return ran.answer?.window === window ? this.#answerOf(ran) : undefined;
	}

	#stepping(): Stepping {
		return { name: this.#name, step: ++this.#steps };
	}

	/**
	 * What the sizers of views that hold the window do around a step: one whose panes are not as it laid them out gives
	 * up the layout before, which is the user's now.
	 */
	#layoutGivenUp(): string[] {
		return [...this.#viewers].flatMap(viewer => viewer.size?.layoutGivenUp() ?? []);
	}

	/** What the sizers of views that hold the window do right after a step of a known outcome: its layout is theirs. */
	#layoutAdopted(): string[] {
		return [...this.#viewers].flatMap(viewer => viewer.size?.layoutAdopted() ?? []);
	}

	#answerOf(ran: Ran): Answer {
		if (ran.refused) throw new ChangedError();
		if (ran.refusal) throw new Error(ran.refusal);
		if (!ran.answer) throw new ChangedError();
		const { window, pane, pid, zoomed } = ran.answer;
		const terminal = idOf({ ...this.target, window });
		this.#windows.note(terminal, this.#session);
		return { terminal, pane: { id: this.paneIdOf(pane, window), pid }, zoomed };
	}

	/** A sizer of the window for a view, on this window's client once it is there. */
	sizer(holding: Signal<boolean>, shows: () => PaneRef | undefined): Promise<WindowSize | undefined> {
		return this.#clientReady.promise.then(() => {
			const control = this.#control;
			return control && new WindowSize(control, this.target.window, this.target, holding, shows);
		});
	}

	async #run(): Promise<void> {
		const binary = $which("tmux");
		if (!binary) throw new Error(MISSING);
		const { text: running, at: version } = await versionOf(binary);
		// What the user's keys need that this tmux has not: typing goes on, and the prefix says so.
		const missing = isFrom(version, KEYS_FROM)
			? undefined
			: `Your tmux keys need tmux ${KEYS_FROM.join(".")} or newer in Home; this PC has ${running}. Typing works.`;
		this.#missing = missing;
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
					["display-message", "-p", "-t", inWindow, formatOf([...WINDOW, ...KEYS, "input-buffer-size"])],
					["list-panes", "-t", inWindow, "-F", formatOf(PANES)],
					["list-panes", "-s", "-t", this.#session, "-F", formatOf(SESSION_PANES)],
				),
			),
			left,
		]);
		if (listed === true) return;
		// The window's record, then one of each of its panes, then one of each pane of its session.
		const [facts = [], ...rest] = recordsOf(listed);
		const known = namedOf(WINDOW, facts);
		if (known.pid !== target.pid || known.window_id !== target.window) throw new ChangedError();
		const [prefix = "", prefix2 = "", repeatTime = "", limit = ""] = facts.slice(WINDOW.length);
		this.#keys.set(this.#keyFacts(prefix, prefix2, repeatTime));
		this.#limit = Number(limit || INPUT_LIMIT_BEFORE_OPTION);
		const ownPanes = rest.filter(record => record.length === PANES.length).map(record => namedOf(PANES, record));
		if (ownPanes.some(pane => pane.pane_synchronized === "1"))
			throw new Error(
				"This window sends what is typed to all its panes (synchronize-panes), which Home would not show: open it in tmux",
			);
		this.#layoutFrom(known, ownPanes);
		// The folder of its socket, as tmux checks it by label, before Home attaches by the socket.
		await checkFolder(target.server);
		const control = await TmuxControl.start(
			[
				binary,
				"-u",
				// A server that ended since the window was listed is not started again, with the user's configuration.
				"-N",
				"-S",
				target.server.socket,
				"-C",
				"attach-session",
				"-E",
				"-f",
				`${CLIENT_FLAGS},pause-after=${PAUSE_AFTER}`,
				"-t",
				this.#session,
			],
			{ ...Bun.env, TMUX: undefined, TMUX_PANE: undefined },
			{ output: (pane, data) => this.#output(pane, data), notice: line => this.#notice(line), follows: true },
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
			const sessionPanes = rest.filter(record => record.length === SESSION_PANES.length);
			const wanted = this.#wanted();
			for (const [pane = ""] of sessionPanes) if (pane && !wanted.has(pane)) this.#paused.add(pane);
			// The client's own, once it is in its session; meanwhile the picture is on its way. A subscription tells what
			// it watches as it begins, so nothing that changed before goes untold. Each a line of its own, so that none
			// goes with another that tmux refuses, as of a pane gone since.
			void this.#attached.promise
				.then(() => {
					const setup = [
						`refresh-client -B ${quote(`${SUBSCRIPTION}:${target.window}:${SUBSCRIBED}`)}`,
						`refresh-client -B ${quote(`${MARK_SUBSCRIPTION}:${target.window}:#{${SIZER}} #{${SIZED_BY}}`)}`,
						`refresh-client -B ${quote(`${KEYS_SUBSCRIPTION}:${target.window}:${formatOf(KEYS)}`)}`,
						...[...this.#paused].map(pane => `refresh-client -A ${quote(`${pane}:pause`)}`),
					];
					return control.send(setup.join("\n"), lines(setup.length));
				})
				.catch(() => undefined);
			for (const pane of wanted) this.#again.add(pane);
			// A view the user went into takes the room first: the first picture is at its size.
			if (await step(Promise.all([...this.#viewers].map(viewer => viewer.taking)).then(() => undefined))) return;
			if (await step(this.#picture())) return;
			await Promise.race([left, ended]);
		} catch (error) {
			this.#failed.reject(error);
			throw error;
		} finally {
			this.#control = undefined;
			// A command of the user's that runs on is given up with the window.
			for (const runner of this.#runners.values()) runner.abandon("This window has closed");
			await Promise.all([...this.#viewers].map(viewer => viewer.size?.release()));
			await control.close();
		}
	}

	/** What tmux has the user's keys as, and what they need that it has not. */
	#keyFacts(prefix: string, prefix2: string, repeatTime: string): KeyFacts {
		const facts = keyFactsOf(prefix, prefix2, repeatTime);
		return this.#missing === undefined ? facts : { ...facts, missing: this.#missing };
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
			if (state) state.passing = passingOf(pane["set-clipboard"], pane["allow-passthrough"]);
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
		this.#relist = false;
		const inWindow = `${this.#session}:${this.target.window}`;
		const picture = [...this.#listing(), ...ids.flatMap(id => pictureCommands(`${inWindow}.${id}`))];
		const resumes = ids.filter(id => this.#paused.has(id));
		picture.push(...resumes.map(id => `refresh-client -A ${quote(`${id}:continue`)}`));
		// The cell of each as the layout has it now: the picture is of that, and of none before.
		const visible = panePlaces(this.#layout.peek().visible);
		const cells = new Map(ids.map(id => [id, visible.find(place => place.id === id)]));
		this.#picturing = true;
		this.#inPicture = new Set(ids);
		const pausedLately = new Set<string>();
		this.#pausedDuring = pausedLately;
		const settled = (replies: Reply[]) =>
			this.#tookPicture(replies, ids, picture.length, resumes, pausedLately, cells);
		return control
			.send(picture.join(" ; "), commands(picture.length), { settled })
			.then(() => undefined)
			.catch(error => {
				this.#picturing = false;
				this.#inPicture = new Set();
				throw error;
			});
	}

	/** The window's facts and its panes, which begin a picture. */
	#listing(): string[] {
		const inWindow = `${this.#session}:${this.target.window}`;
		return [
			`display-message -p -t ${quote(inWindow)} ${quote(formatOf(WINDOW))}`,
			`list-panes -t ${quote(inWindow)} -F ${quote(formatOf(PANES))}`,
		];
	}

	/**
	 * The layout and the panes as tmux has them now, listed by the window's own client after what ran on another: what
	 * comes later of the window, it hears after this too, so no frame is drawn from what was before.
	 */
	async #listed(): Promise<void> {
		const control = this.#control;
		if (!control) return;
		const listing = this.#listing();
		const [facts, listed] = await control.send(listing.join(" ; "), commands(listing.length)).catch(() => []);
		const window = fieldsOf(WINDOW, facts?.lines.join("\n") ?? "");
		if (!facts?.ok || !listed?.ok || window.pid !== this.target.pid || window.window_id !== this.target.window)
			return;
		const panes = allFieldsOf(PANES, listed.lines.join("\n"));
		this.#layoutFrom(window, panes);
		// A pane another process took over, as a respawn of the same size does: a picture of it, of the new one.
		for (const pane of panes) if (this.#isAnew(pane.pane_id, Number(pane.pane_pid))) this.#again.add(pane.pane_id);
		if (this.#again.size > 0) void this.#picture().catch(() => undefined);
	}

	/** Whether the screen of pane `id` Home holds is of another process than `pid`, which took the pane over since. */
	#isAnew(id: string, pid: number): boolean {
		const state = this.#shown.peek().get(id);
		return state !== undefined && state.pid !== pid;
	}

	/** The replies of a picture, at once as the parser reads the last of them. */
	#tookPicture(
		replies: readonly Reply[],
		ids: readonly string[],
		count: number,
		resumes: readonly string[],
		pausedLately: ReadonlySet<string>,
		cells: ReadonlyMap<string, { columns: number; rows: number } | undefined>,
	): void {
		this.#picturing = false;
		this.#inPicture = new Set();
		const [facts, listed] = replies;
		const window = fieldsOf(WINDOW, facts?.lines.join("\n") ?? "");
		if (!facts?.ok || window.pid !== this.target.pid || window.window_id !== this.target.window)
			return this.#leave.resolve();
		const panes = listed?.ok ? allFieldsOf(PANES, listed.lines.join("\n")) : [];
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
			const facts = fieldsOf(PICTURE, picture?.lines.join("\n") ?? "");
			const pid = Number(facts.pane_pid);
			const before = shown.get(id);
			const next = screenOf(facts, main!.lines, saved!.lines, joined!.lines);
			const state = before && before.pid === pid ? before : this.#paneState(id, pid);
			const pane = panes.find(each => each.pane_id === id);
			if (pane) state.passing = passingOf(pane["set-clipboard"], pane["allow-passthrough"]);
			next.onString((kind, body) => this.#passOn(id, kind, body), this.#limit);
			// The screen it takes the place of read the pane up to the picture: what no picture shows comes from there,
			// but for what tmux dropped while the pane was paused.
			if (state.terminal) next.continueFrom(state.terminal, resumes.includes(id));
			state.terminal = next;
			state.cell = cells.get(id);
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
			cell: undefined,
			version,
			title,
			terminal: undefined,
			passing: { clipboard: false, passthrough: false },
			redraw: undefined,
			drawn: 0,
			typed: Number.NEGATIVE_INFINITY,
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

	/** What the pane writes next can be the answer to a key: neither it nor what waits to be drawn waits for a frame. */
	#expectAnswer(state: PaneState): void {
		state.typed = performance.now();
		if (!state.redraw) return;
		clearTimeout(state.redraw);
		state.redraw = undefined;
		this.#changed(state);
	}

	/**
	 * Tells the views at once when nothing came for a frame, as of the echo of a key; what comes within the frame after
	 * it, once that frame is over. The answer to a key waits for no frame, also while the pane writes on.
	 */
	#changed(state: PaneState): void {
		if (state.redraw) return;
		const draw = () => state.version.set(state.version.peek() + 1);
		const now = performance.now();
		const wait = state.drawn + (now - state.typed < ANSWER_MS ? ANSWER_FRAME_MS : FRAME_MS) - now;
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
			// A pane out of view: tmux would keep its output for Home; paused, it runs on unhindered. One in view waits for
			// its picture, which has all of this: paused now, it would stand still from that picture on.
			if (!this.#wanted().has(id)) this.#pause(id);
			return;
		}
		// What the pane writes while a picture of it is on its way is in the picture; the screen it takes the place of
		// reads it for what no picture shows.
		if (this.#inPicture.has(id)) return terminal.write(data);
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
		const [kind = "", first = "", second = "", third = ""] = line.split(" ");
		const window = this.target.window;
		if (kind === "%pause") {
			// Home fell behind: tmux dropped what it had not sent, and a new picture takes its place.
			this.#paused.add(first);
			if (this.#picturing) this.#pausedDuring.add(first);
			// One in view that has no picture yet waits for its first: that lets it go on only if it asks again.
			if (this.#wanted().has(first)) {
				this.#again.add(first);
				// The first picture waits for the window's size, and takes this one along.
				if (this.#isPictured) void this.#picture().catch(() => undefined);
			}
		} else if (kind === "%layout-change" && first === window) {
			// %layout-change <window> <layout> <visible layout> <flags>: the panes come with the next picture.
			const [, , layout = "", visible = "", flags = ""] = line.split(" ");
			this.#layout.set({ ...this.#layout.peek(), layout, visible, zoomed: flags.includes("Z") });
			// Pictures of the panes that came into view or whose cells changed; the rest go on as they are. The panes,
			// listed anew, come with the next picture.
			this.#relist = true;
			this.#showChanged();
		} else if (kind === "%window-pane-changed" && first === window) {
			const pane = this.#layout.peek().panes.find(each => each.id === this.paneIdOf(second));
			if (pane) this.#layout.set({ ...this.#layout.peek(), active: pane });
		} else if ((kind === "%window-close" || kind === "%unlinked-window-close") && first === window)
			void this.#checkStillThere();
		// detach-on-destroy off moves a client whose session ended to another session.
		else if (kind === "%session-changed" && first !== this.#session) this.#leave.resolve();
		else if (kind === "%session-changed") this.#attached.resolve();
		else if (kind === "%subscription-changed" && first === MARK_SUBSCRIPTION) {
			const value = line.slice(line.indexOf(" : ") + 3);
			const space = value.indexOf(" ");
			for (const viewer of this.#viewers) viewer.size?.marked(value.slice(0, space), value.slice(space + 1));
		} else if (kind === "%subscription-changed" && first === KEYS_SUBSCRIPTION) {
			const [prefix = "", prefix2 = "", repeatTime = ""] = recordsOf(line.slice(line.indexOf(" : ") + 3))[0] ?? [];
			this.#keys.set(this.#keyFacts(prefix, prefix2, repeatTime));
		} else if (kind === "%subscription-changed" && first === SUBSCRIPTION && third === window) {
			for (const record of line.slice(line.indexOf(" : ") + 3).split(PANE_RECORD))
				if (record) this.#paneChanged(record);
		} else if (kind === "%exit") this.#leave.resolve();
	}

	/**
	 * tmux told of the window closing, which it also tells of a link to it that another session let go of: the window
	 * ends once it is not in its session any more.
	 */
	async #checkStillThere(): Promise<void> {
		const control = this.#control;
		if (!control) return;
		const listed = await control
			.send(commandText(["list-windows", "-t", this.#session, "-F", "#{window_id}"]), commands(1))
			.catch(() => undefined);
		const [reply] = listed ?? [];
		if (!reply?.ok || !reply.lines.includes(this.target.window)) this.#leave.resolve();
	}

	/** A pane's record of `%subscription-changed omoi-pane <session> <window> <index> - : <records>`, of the window. */
	#paneChanged(record: string): void {
		const [id = "", dead = "", pid = "", clipboard, passthrough, scrollOnClear, active, ...title] = record.split(" ");
		const ref = { id: this.paneIdOf(id), pid: Number(pid) };
		const layout = this.#layout.peek();
		const known = layout.panes.find(pane => pane.id === ref.id);
		// Another process in it than its screen is of, or one tmux keeps dead: the next picture shows it as it is.
		if (this.#isAnew(id, ref.pid) || (known && dead === "1")) {
			this.#again.add(id);
			void this.#picture().catch(() => undefined);
		}
		if (active === "1" && known?.pid === ref.pid && layout.active?.id !== ref.id)
			this.#layout.set({ ...layout, active: ref });
		const state = this.#shown.peek().get(id);
		if (!state || state.pid !== ref.pid) return;
		state.title.set(title.join(" "));
		state.passing = passingOf(clipboard, passthrough);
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
	/** The pane a view of one pane shows, with its process, which its sizer sizes the window only for. */
	#shows: PaneRef | undefined;

	constructor(
		window: TmuxWindow,
		shows: PaneRef | undefined,
		room: { columns: number; rows: number },
		copy: PassCopy,
	) {
		this.#window = window;
		this.#room = room;
		this.#shows = shows;
		const viewer: Viewer = { shows: undefined, copy, size: undefined, taking: undefined };
		if (shows) viewer.shows = /%\d+$/.exec(shows.id)?.[0];
		this.#viewer = viewer;
		this.#size = window
			.sizer(this.#holding, () => this.#shows)
			.then(size => {
				viewer.size = size;
				return size;
			});
		this.panes = window.panesOf(viewer);
		window.attach(viewer);
		// The window's end gives back the size of each view before it settles; a view's own close does so itself. Its
		// failure is told at once.
		this.closed = Promise.race([window.closed, window.failed, this.#closing.promise]);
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
		this.#shows = pane;
		this.#viewer.shows = /%\d+$/.exec(pane.id)?.[0];
		this.#window.reshow();
	}

	keyTable(): Promise<ReadonlyMap<string, Binding>> {
		return this.#window.keyTable();
	}

	deliver(pane: PaneRef, typed: readonly Typed[]): Promise<boolean> {
		return this.#window.deliver(pane, typed);
	}

	run(written: string, pane: PaneRef, signal?: AbortSignal): Promise<Answer> {
		return this.#window.run(written, pane, signal);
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
		// A view closed before its window's client came takes nothing from whoever holds the window by then.
		const taking = this.#size
			.then(size => (this.#isClosed ? undefined : size?.take(this.#room)))
			.catch(() => undefined);
		this.#viewer.taking = taking;
		return taking;
	}

	/** Closes it; {@link closed} settles once the size it took went back and the window let go of it. */
	close(): void {
		if (this.#isClosed) return;
		this.#isClosed = true;
		void this.#size
			.then(async size => {
				await this.#viewer.taking;
				await size?.release();
			})
			.catch((error: unknown) =>
				logger.debug("Could not give a tmux window its size back", { error: toError(error).message }),
			)
			.finally(() => {
				this.#window.detach(this.#viewer);
				this.#closing.resolve();
			});
	}
}
