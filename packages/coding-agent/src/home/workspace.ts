/**
 * The terminals of this user that outlive the window they were opened in. Home lists them, shows what is on them, and
 * opens one in place of itself; tmux keeps them running.
 */

/** One window of tmux. */
export interface TerminalWindow {
	/** Names it on this PC for as long as it and its tmux server live. */
	id: string;
	/** The tmux session it is in, and its place there. */
	group: string;
	index: number;
	/** The name a person gave it. */
	name?: string;
	/** What runs in its active pane, such as `htop`; absent while its shell waits. */
	command?: string;
	cwd: string;
	/**
	 * Its panes, each with an id of the same kind as the window's and its terminal, such as `/dev/pts/7`: a process on
	 * that terminal runs in that pane.
	 */
	panes: { id: string; tty: string }[];
	/** Epoch ms of its last output. */
	activeAt: number;
}

/** The line above an open window. */
export interface WindowHeader {
	title: string;
	/** What it is about, quieter than the title. */
	detail?: string;
	/** News from elsewhere, such as another session that asks something. */
	news?: string;
	/** As `#rrggbb`. */
	colors: { ground: string; ink: string; soft: string; accent: string };
}

export interface OpenWindow {
	/** Settles once the user came back, or the window or its tmux ended; rejects, saying why, when it could not open. */
	readonly closed: Promise<void>;
	/** Changes the line above it. */
	show(header: WindowHeader): void;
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
	 * Give this terminal to a window until the user comes back, showing the pane `id` names, or the window's active one.
	 * What the user's other terminals show of it stays as it is. The caller has let go of the terminal.
	 */
	open(id: string, header: WindowHeader): OpenWindow;
	/** Start a shell in the folder `cwd`, or `command` in place of it; its first process has `pid`. */
	start(cwd: string, command?: readonly string[]): Promise<{ id: string; pid: number }>;
	/** Of a window; refuses one that is not the window Home listed. */
	rename(id: string, name: string): Promise<void>;
	/** End everything in a window; refuses one that is not the window Home listed, or holds other panes than `panes`. */
	close(id: string, panes?: readonly string[]): Promise<void>;
	/**
	 * Once, as Home starts: the windows a Home that ended without coming back left in its views go to the user's
	 * sessions, and those views end.
	 */
	tidy(): Promise<void>;
}

/** Comes back from an open window. Neither tmux nor omp uses it by default. */
export const BACK_KEY = "ctrl+\\";
