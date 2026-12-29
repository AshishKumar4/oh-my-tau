/**
 * The terminals of this user that outlive the window they were opened in. Home lists them, shows what is on them, and
 * opens one in place of itself; tmux keeps them running.
 */

/** One window of tmux. */
export interface TerminalWindow {
	/** Names it on this PC for as long as it lives. */
	id: string;
	/** The tmux session it is in, and its place there. */
	group: string;
	index: number;
	/** The name a person gave it. */
	name?: string;
	/** What runs in its active pane, such as `htop`; absent while its shell waits. */
	command?: string;
	cwd: string;
	/** The terminals of its panes, such as `/dev/pts/7`: a process on one of them is in this window. */
	ttys: string[];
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
	/** What is on its active pane now: one string a row, colored with SGR sequences only. Rejects once it has closed. */
	picture(id: string): Promise<string[]>;
	/** Give this terminal to a window until the user comes back. The caller has let go of the terminal. */
	open(id: string, header: WindowHeader): OpenWindow;
	/** Start a shell in `cwd`, or `command` in place of it; its first process has `pid`. */
	start(cwd: string, command?: readonly string[]): Promise<{ id: string; pid: number }>;
	rename(id: string, name: string): Promise<void>;
	/** End everything in it. */
	close(id: string): Promise<void>;
}

/** Comes back from an open window. Neither tmux nor omp uses it by default. */
export const BACK_KEY = "ctrl+\\";
