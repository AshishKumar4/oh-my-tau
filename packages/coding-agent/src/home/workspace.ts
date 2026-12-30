/**
 * The terminals of this user that outlive the window they were opened in. Home lists them, shows what is on them, and
 * opens one within itself; tmux keeps them running.
 */
import type { Accessor } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import type { Terminal } from "@oh-my-pi/pi-utils/vterm";
import type { Binding } from "./tmux-keys";

/** One pane of a window. */
export interface TerminalPane {
	/** Of the same kind as the window's. */
	id: string;
	/** Its terminal, such as `/dev/pts/7`: a process on that terminal runs in that pane. */
	tty: string;
	/** The process it runs, which others start from: another one, and it is another terminal in the same place. */
	pid: number;
	/** Whether what is typed in the window goes to it. */
	active: boolean;
}

/** One window of tmux. */
export interface TerminalWindow {
	/** Names it on this PC for as long as it and its tmux server live. */
	id: string;
	/** Names its tmux server, while that lives: two servers can both have a session `0`. */
	server: string;
	/** The tmux session it is in, as tmux names it (`$3`), which no rename changes; of those it is in, the first. */
	session: string;
	/** The name of that session, or of its group, and its place there. */
	group: string;
	index: number;
	/** The name a person gave it. */
	name?: string;
	/** What runs in its active pane, such as `htop`; absent while its shell waits. */
	command?: string;
	cwd: string;
	panes: TerminalPane[];
	/** How tmux lays out its panes, as `#{window_layout}`: `<checksum>,<width>x<height>,<x>,<y>` and the panes in it. */
	layout: string;
	/** Epoch ms of its last output. */
	activeAt: number;
}

/** Takes what a program copies, for the selections of the terminal it named, as OSC 52 letters them; none is its own. */
export type PassCopy = (text: string, selections: string) => void;

/** A pane as the workspace and the wire name it: its id, such as `default.4242@3%7`, and its process. */
export interface PaneRef {
	readonly id: string;
	readonly pid: number;
}

/** Whether two refs name the same pane running the same process: another process in it is another terminal. */
export function isSamePane(a: PaneRef | undefined, b: PaneRef | undefined): boolean {
	return a !== undefined && b !== undefined && a.id === b.id && a.pid === b.pid;
}

/**
 * What a client does for a pane, in its order: a key by tmux's name, as `send-keys` takes it, text, a paste, or a mouse
 * event at a cell of the pane, which goes as its program asked for the mouse, if it did.
 */
export type Typed =
	| { readonly kind: "key"; readonly name: string }
	| { readonly kind: "text" | "paste"; readonly text: string }
	| { readonly kind: "mouse"; readonly event: MouseEvent; readonly x: number; readonly y: number };

/** Where tmux has the keys after a command: the window, its active pane, and whether tmux zooms that pane. */
export interface Answer {
	readonly terminal: string;
	readonly pane: PaneRef;
	readonly zoomed: boolean;
}

/** The delivering side of an open tmux window: it reaches any pane of its server, as tmux's targets name them whole. */
export interface WindowPort {
	/**
	 * Passes `typed` to `pane` as one batch, in one guarded step of tmux: true once tmux took it; false when the pane
	 * is not that one any more, gone, running another process, dead or synchronized, and nothing of it reached the pane.
	 * Rejects when the window's client ended, or tmux could not read what was written for it.
	 */
	deliver(pane: PaneRef, typed: readonly Typed[]): Promise<boolean>;
	/**
	 * Runs `written`, commands of a key as `list-keys` writes them, for the user at `pane`, as tmux runs them for a client
	 * with that pane before it: resolves with where tmux has the keys after them. Rejects with a {@link ChangedError}
	 * when the pane is not that one any more, and with tmux's own words when it refused one of them. tmux may take its
	 * time, as for a script, until `signal` gives it up.
	 */
	run(written: string, pane: PaneRef, signal?: AbortSignal): Promise<Answer>;
}

/** How tmux lays out an open window now. */
export interface WindowLayout {
	/** As `#{window_layout}`: all its panes. */
	readonly layout: string;
	/** As `#{window_visible_layout}`: the zoomed pane alone while tmux zooms it. */
	readonly visible: string;
	readonly zoomed: boolean;
	/** Its panes, in tmux's order, each with its process. */
	readonly panes: readonly PaneRef[];
	/** The pane tmux has the keys in, as soon as tmux says so. */
	readonly active: PaneRef | undefined;
}

/** A pane of an open window, as a view shows it. */
export interface ShownPane {
	readonly ref: PaneRef;
	/** Changes whenever what it shows does. */
	readonly version: Accessor<number>;
	/** Its screen and history as Home holds them, with the modes its program asked for; none until it first showed. */
	readonly terminal: Terminal | undefined;
	/** As its program set it, where allow-set-title lets it. */
	readonly title: Accessor<string>;
}

/** The user's own keys of a window's session as tmux has them now: the prefixes, and how long a key with `-r` repeats. */
export interface KeyFacts {
	/** As tmux names keys, such as `C-b`. */
	readonly prefix: string;
	readonly prefix2?: string;
	/** In ms. */
	readonly repeatTime: number;
	/** What the keys after the prefix need that this tmux has not, as the user is told. */
	readonly missing?: string;
}

/** A window of a session, in tmux's order: its number there, and the pane tmux has the keys in. */
export interface SessionWindow {
	readonly id: string;
	readonly index: number;
	readonly active: PaneRef;
}

/**
 * A window of tmux open in Home: all that tmux shows of its panes, where tmux lays them out, under a line of its own;
 * what its programs copy goes to the `copy` it was opened with while they are in view. Typing goes through a stream of
 * its client to the panes, which it delivers.
 */
export interface OpenWindow extends WindowPort {
	/** Settles once Home closed it, or the window, its session or tmux ended; rejects, saying why, when it could not open. */
	readonly closed: Promise<void>;
	readonly layout: Accessor<WindowLayout>;
	/** The panes it shows, by id: those tmux shows of the window, once Home has a picture of each. */
	readonly panes: Accessor<ReadonlyMap<string, ShownPane>>;
	/** The keys of its session; none until it opened. */
	readonly keys: Accessor<KeyFacts | undefined>;
	/** What the keys after the prefix run, as the session's server has them now. */
	keyTable(): Promise<ReadonlyMap<string, Binding>>;
	/** The windows of its session, in tmux's order. */
	sessionWindows(): Promise<readonly SessionWindow[]>;
	/** Makes `pane` the active one, as a click there does. */
	select(pane: PaneRef): Promise<Answer>;
	/** Sizes `pane` along `axis` to `size` cells, as dragging the edge after it does. */
	resizePane(pane: PaneRef, axis: "x" | "y", size: number): Promise<Answer>;
	/** Zooms `pane`, or lets go of the zoom. */
	zoom(pane: PaneRef): Promise<Answer>;
	/** Ends `pane` alone; fails with an {@link EndedError} when its window ended with it. */
	killPane(pane: PaneRef): Promise<Answer>;
	/** The room Home has for it changed. */
	resize(columns: number, rows: number): void;
	/**
	 * The user went in: the window takes the room's size, from whoever held it, and follows the room while it holds it;
	 * until then it is as it is. Settles once it was taken, or could not be.
	 */
	takeRoom(): Promise<void>;
	/** Whether it holds the size of its window; another that took the room since holds it now. */
	readonly sizing: Accessor<boolean>;
	/** Back to Home: it closes, and gives back the size it held. */
	close(): void;
}

export interface Workspace {
	/** Every window of the user; none when tmux does not run. */
	windows(): Promise<TerminalWindow[]>;
	/**
	 * What is on a pane now, the one `id` names or the active one of the window it names: one string a row, colored
	 * with SGR sequences only. Rejects once it has closed.
	 */
	picture(id: string): Promise<string[]>;
	/**
	 * Opens `pane` in `room`; fails once it is gone or runs another process than when it was listed, since the user
	 * can type for it before they see it. What their other terminals show stays as it is, but a window of that pane
	 * alone takes the size of the room while it is open.
	 */
	openWindow(window: TerminalWindow, room: { columns: number; rows: number }, copy: PassCopy): OpenWindow;
	/** What delivers to `pane`: the window it is in, opened for that while Home holds it open nowhere. */
	port(pane: PaneRef): WindowPort;
	/** Start a shell in the folder `cwd`, or `command` in place of it; its first process has `pid`. */
	start(cwd: string, command?: readonly string[]): Promise<{ id: string; pid: number }>;
	/** Of a window; refuses one that is not the window Home listed. */
	rename(id: string, name: string): Promise<void>;
	/**
	 * End everything in a window; refuses one that is not the window Home listed, or holds other panes than `panes`, or
	 * one of them with another process: tmux keeps a pane's id when another program takes it over.
	 */
	close(id: string, panes?: readonly Pick<TerminalPane, "id" | "pid">[]): Promise<void>;
	/** Once, as Home starts: windows that a Home which has ended gave its size get their own size back. */
	tidy(): Promise<void>;
}

/** Comes back from an open window. Neither tmux nor omp uses it by default. */
export const BACK_KEY = "ctrl+\\";
