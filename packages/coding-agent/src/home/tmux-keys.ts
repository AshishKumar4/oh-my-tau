/**
 * The user's own tmux keys, as their server has them: the prefix and the second prefix, how long a key bound with `-r`
 * repeats, and what each key of the prefix table runs. Read anew whenever asked: the user may bind keys at any time.
 */
import { ChangedError, commandLine, FIELD, type Target, tmux, tmuxTarget } from "./tmux-server";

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

/** The prefix table as `list-keys -T prefix` prints it, a line each, by key. */
export function keyTableOf(lines: readonly string[]): Map<string, Binding> {
	const keys = new Map<string, Binding>();
	for (const line of lines) {
		const bound = bindingOf(line);
		if (bound) keys.set(bound.key, { command: bound.command, repeat: bound.repeat });
	}
	return keys;
}

/**
 * The prefixes and the prefix table of the window `target` names, while its server runs as its pid: the prefixes as
 * the window's session has them, which may differ from the server's; another server since is no answer.
 */
export async function readBindings(target: Target): Promise<Bindings> {
	const listed = await tmux(
		target.server,
		commandLine(
			[
				"display-message",
				"-p",
				"-t",
				tmuxTarget(target),
				`#{pid}${FIELD}#{prefix}${FIELD}#{prefix2}${FIELD}#{repeat-time}`,
			],
			["list-keys", "-T", "prefix"],
		),
	);
	const [facts = "", ...lines] = listed.split("\n");
	const [running, prefix = NONE, prefix2 = NONE, repeatTime = ""] = facts.split(FIELD);
	// The keys of a server that started again since are another's.
	if (running !== target.pid) throw new ChangedError();
	return { ...keyFactsOf(prefix, prefix2, repeatTime), keys: keyTableOf(lines) };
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

/** A word of a command as tmux reads it, or a block of commands in braces, `{ … }`. */
export type Argument = string | readonly WrittenCommand[];

/** One command as `list-keys` writes it: its name, its arguments, and its text as it is written. */
export interface WrittenCommand {
	readonly name: string;
	readonly args: readonly Argument[];
	readonly text: string;
}

/**
 * The commands of `written`, as `list-keys` writes a key's (`cmd_list_print`): `\\;` between them, `\\;\\;` between
 * groups of them, and blocks in braces with `;` between the commands within; none for what tmux would not have written.
 */
export function commandList(written: string): WrittenCommand[] | undefined {
	let at = 0;
	/** Commands up to `close`, `}` within a block, the end at the top; separated by `separates`. */
	const list = (close: "}" | undefined): WrittenCommand[] | undefined => {
		const commands: WrittenCommand[] = [];
		let args: Argument[] = [];
		let from = at;
		const end = (upTo: number): boolean => {
			const [name, ...rest] = args;
			if (typeof name !== "string" || !name) return false;
			commands.push({ name, args: rest, text: written.slice(from, upTo).trim() });
			args = [];
			return true;
		};
		for (;;) {
			const before = at;
			const next = wordAt(written, at);
			if (!next) return close === undefined && end(written.length) ? commands : undefined;
			const raw = written.slice(written.slice(before).search(/\S/) + before, next.end);
			at = next.end;
			if (next.bare && next.word === close) return end(before) ? commands : undefined;
			const separates = close === undefined ? raw === "\\;" || raw === "\\;\\;" : next.bare && next.word === ";";
			if (separates) {
				if (!end(before)) return undefined;
				from = at;
			} else if (next.bare && next.word === "{") {
				const block = list("}");
				if (!block) return undefined;
				args.push(block);
			} else args.push(next.word);
		}
	};
	return list(undefined);
}

/** Commands as `list-keys` writes them, as one command line of tmux: the separators as tmux reads them there. */
export function runnable(written: string): string | undefined {
	return commandList(written)
		?.map(command => command.text)
		.join(" ; ");
}
