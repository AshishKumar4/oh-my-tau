/**
 * The user's own tmux keys, as their server has them: the prefix and the second prefix, how long a key bound with `-r`
 * repeats, and what each key of the prefix table runs. Read anew whenever asked: the user may bind keys at any time.
 */
import { tmuxCommandGroups, tmuxDetachedMaking, tmuxKeyTable, tmuxLaysOut } from "@oh-my-pi/pi-natives";
import { ChangedError, commandLine, recordFormat, recordsOf, type Target, tmux, tmuxTarget } from "./tmux-server";

/** What a key of the prefix table does: its command as `list-keys` prints it, and whether it repeats. */
export interface Binding {
	command: string;
	repeat: boolean;
}

export interface Bindings {
	/** As tmux names keys, such as `C-b`. */
	prefix: string;
	prefix2?: string;
	/** In ms. */
	repeatTime: number;
	/** By key, named as tmux names it, such as `%` or `M-Up`. */
	keys: ReadonlyMap<string, Binding>;
}

/** tmux's word for a prefix that is not set. */
const NONE = "None";

/** The prefixes and the repeat-time `prefix`, `prefix2` and `repeat-time` print, of a session or of the server. */
export function keyFactsOf(prefix: string, prefix2: string, repeatTime: string): Omit<Bindings, "keys"> {
	return { prefix, ...(prefix2 === NONE || !prefix2 ? {} : { prefix2 }), repeatTime: Number(repeatTime) };
}

/** The prefix table as `list-keys -T prefix` prints it, a line each, by key, as the core the omoi apps share reads it. */
export function keyTableOf(lines: readonly string[]): Map<string, Binding> {
	return new Map(tmuxKeyTable([...lines]).map(({ key, command, repeat }) => [key, { command, repeat }]));
}

/**
 * The prefixes and the prefix table of the window `target` names, while its server runs as its pid: the prefixes as
 * the window's session has them, which may differ from the server's; another server since is no answer.
 */
export async function readBindings(target: Target): Promise<Bindings> {
	const listed = await tmux(
		target.server,
		commandLine(
			["display-message", "-p", "-t", tmuxTarget(target), recordFormat(["pid", "prefix", "prefix2", "repeat-time"])],
			["list-keys", "-T", "prefix"],
		),
	);
	const [facts = "", ...lines] = listed.split("\n");
	const [running, prefix = NONE, prefix2 = NONE, repeatTime = ""] = recordsOf(facts)[0] ?? [];
	// The keys of a server that started again since are another's.
	if (running !== target.pid) throw new ChangedError();
	return { ...keyFactsOf(prefix, prefix2, repeatTime), keys: keyTableOf(lines) };
}

/**
 * Commands as `list-keys` writes them, as lines of a file tmux sources: a line a group, the commands of one separated as
 * tmux reads them there, so that an error ends no more than its own group; none for what tmux would not have written.
 */
export function commandGroups(written: string): string[] | undefined {
	return tmuxCommandGroups(written) ?? undefined;
}

/**
 * Whether `written` is one command that lays out the panes as Home knows it to: it splits, closes or resizes a pane, and
 * waits for nothing, so how the window is laid out after it is that command's doing, which Home makes its own.
 */
export function laysOut(written: string): boolean {
	return tmuxLaysOut(written);
}

/**
 * `written` when it is one command that makes a window and makes it the session's current one, such as `new-window -c
 * "$HOME"`: as tmux runs it with `-d`, which leaves the session's current window as it is, and `-P -F format`, which
 * names the window it made. None for any other, one already with any of those, or within a list.
 */
export function detachedMaking(written: string, format: string): string | undefined {
	return tmuxDetachedMaking(written, format) ?? undefined;
}
