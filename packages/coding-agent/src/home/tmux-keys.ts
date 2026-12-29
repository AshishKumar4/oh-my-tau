/**
 * The user's own tmux keys, as their server has them: the prefix and the second prefix, how long a key bound with `-r`
 * repeats, and what each key of the prefix table runs. Read anew whenever asked: the user may bind keys at any time.
 */
import { ChangedError, commandLine, type Target, tmux } from "./tmux-server";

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

/** The prefixes and the prefix table of the server `server` while it runs as `pid`; another since is no answer. */
export async function readBindings({ server, pid }: Pick<Target, "server" | "pid">): Promise<Bindings> {
	const listed = await tmux(
		server,
		commandLine(
			["display-message", "-p", "#{pid}"],
			["show-options", "-gv", "prefix"],
			["show-options", "-gv", "prefix2"],
			["show-options", "-gv", "repeat-time"],
			["list-keys", "-T", "prefix"],
		),
	);
	const [running, prefix = NONE, prefix2 = NONE, repeatTime = "", ...lines] = listed.split("\n");
	// The keys of a server that started again since are another's.
	if (running !== pid) throw new ChangedError();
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
 * One word of tmux's command syntax as `list-keys` writes it (`args_escape`), from `at`: bare, `\X` for one character,
 * or in quotes, `"…"` with backslash escapes or `'…'` as it is. `bare` says whether nothing in it was quoted or escaped.
 */
function wordAt(text: string, from: number): { word: string; end: number; bare: boolean } | undefined {
	let at = from;
	while (text[at] === " ") at++;
	if (at >= text.length) return undefined;
	let word = "";
	let bare = true;
	while (at < text.length && text[at] !== " ") {
		const char = text[at]!;
		if (char === "'" || char === '"') {
			bare = false;
			for (at++; at < text.length && text[at] !== char; at++) {
				if (char === '"' && text[at] === "\\") {
					at++;
					word += ESCAPED[text[at] ?? ""] ?? text[at] ?? "";
				} else word += text[at];
			}
			at++;
		} else if (char === "\\") {
			bare = false;
			word += text[at + 1] ?? "";
			at += 2;
		} else {
			word += char;
			at++;
		}
	}
	return { word, end: at, bare };
}

/** What a backslash and these letters stand for in double quotes (`VIS_CSTYLE`). */
const ESCAPED: Readonly<Record<string, string>> = { n: "\n", t: "\t", r: "\r" };

/** One line of `list-keys`: `bind-key [-r] -T <table> <key> <command>`. */
function bindingOf(line: string): { key: string; command: string; repeat: boolean } | undefined {
	let next = wordAt(line, 0);
	if (next?.word !== "bind-key") return undefined;
	let repeat = false;
	for (next = wordAt(line, next.end); next && next.word !== "-T"; next = wordAt(line, next.end))
		if (next.word === "-r") repeat = true;
	const table = next && wordAt(line, next.end);
	const key = table && wordAt(line, table.end);
	if (!key) return undefined;
	const command = line.slice(key.end).trim();
	return key.word && command ? { key: key.word, command, repeat } : undefined;
}

/**
 * The words of one command as `list-keys` writes it, such as `split-window -h -c "#{pane_current_path}"`; none for
 * more than one command (`;`) or commands within commands (`{ … }`), whose target cannot be put in from outside.
 */
export function commandWords(command: string): string[] | undefined {
	const words: string[] = [];
	for (let next = wordAt(command, 0); next; next = wordAt(command, next.end)) {
		if (next.bare && (next.word === "{" || next.word === "}" || next.word.endsWith(";"))) return undefined;
		words.push(next.word);
	}
	return words.length > 0 ? words : undefined;
}
