/**
 * The user's own tmux keys, as their server has them: the prefix and the second prefix, how long a key bound with `-r`
 * repeats, and what each key of the prefix table runs. Read anew whenever asked: the user may bind keys at any time.
 */
import { commandLine, type Server, tmux } from "./tmux-server";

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

export async function readBindings(server: Server): Promise<Bindings> {
	const listed = await tmux(
		server,
		commandLine(
			["show-options", "-gv", "prefix"],
			["show-options", "-gv", "prefix2"],
			["show-options", "-gv", "repeat-time"],
			["list-keys", "-T", "prefix"],
		),
	);
	const [prefix = NONE, prefix2 = NONE, repeatTime = "", ...lines] = listed.split("\n");
	const keys = new Map<string, Binding>();
	for (const line of lines) {
		const bound = bindingOf(line);
		if (bound) keys.set(bound.key, { command: bound.command, repeat: bound.repeat });
	}
	return {
		prefix,
		...(prefix2 === NONE ? {} : { prefix2 }),
		repeatTime: Number(repeatTime),
		keys,
	};
}

/**
 * One line of `list-keys`: `bind-key [-r] -T <table> <key> <command>`. tmux writes a key that holds a character of
 * its own syntax escaped (`args_escape`): as `\X` when it is that one character, else in quotes.
 */
function bindingOf(line: string): { key: string; command: string; repeat: boolean } | undefined {
	let at = 0;
	const word = (): string => {
		while (line[at] === " ") at++;
		const start = at;
		while (at < line.length && line[at] !== " ") at++;
		return line.slice(start, at);
	};
	if (word() !== "bind-key") return undefined;
	let repeat = false;
	for (let flag = word(); flag !== "-T"; flag = word()) {
		if (flag === "-r") repeat = true;
		else if (!flag) return undefined;
	}
	word();
	while (line[at] === " ") at++;
	const quote = line[at];
	let key = "";
	if (quote === "\\") {
		key = line[at + 1] ?? "";
		at += 2;
	} else if (quote === '"' || quote === "'") {
		for (at++; at < line.length && line[at] !== quote; at++) {
			// In double quotes a backslash escapes the next character.
			if (quote === '"' && line[at] === "\\") at++;
			key += line[at] ?? "";
		}
		at++;
	} else key = word();
	const command = line.slice(at).trim();
	return key && command ? { key, command, repeat } : undefined;
}
