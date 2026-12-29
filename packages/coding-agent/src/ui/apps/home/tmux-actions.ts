/**
 * What Home does for a command the user bound to a key of tmux's prefix table, decided by the command and not by the
 * key: what tmux can do by itself runs in tmux, on the pane, its target put in; what tmux does with a prompt, a
 * chooser or its status line, Home does its own way; anything else needs tmux itself.
 */
import { commandWords } from "../../../home/tmux-keys";

export type KeyAction =
	/** Runs in tmux as it is, on the active pane. */
	| { readonly kind: "run"; readonly command: string }
	/** The pane alone, and the rest back: Home's zoom, and tmux's with `command`. */
	| { readonly kind: "zoom"; readonly command: string }
	/** The sidebar, in place of tmux's choosers and of detaching. */
	| { readonly kind: "sidebar" }
	| { readonly kind: "rename" }
	/** Asks first, as Home asks, then ends it. */
	| { readonly kind: "kill"; readonly what: "pane" | "window" }
	/** Runs in tmux, in the tmux session of the window; Home then goes into the new window. */
	| { readonly kind: "newWindow"; readonly command: string }
	/** Another window of the same tmux session: by its number, or the next, previous or last one. */
	| { readonly kind: "window"; readonly which: "next" | "previous" | "last" | number }
	/** The next or the previous pane of the window, as tmux orders them, made the active one. */
	| { readonly kind: "pane"; readonly which: "next" | "previous" }
	/** The keys, as Home lists them after the prefix. */
	| { readonly kind: "keys" }
	| { readonly kind: "needsTmux"; readonly command: string };

/** tmux's commands by their full names, each of its short forms to it. */
const ALIASES: Readonly<Record<string, string>> = {
	splitw: "split-window",
	selectp: "select-pane",
	lastp: "last-pane",
	resizep: "resize-pane",
	swapp: "swap-pane",
	killp: "kill-pane",
	breakp: "break-pane",
	joinp: "join-pane",
	movep: "move-pane",
	nextl: "next-layout",
	prevl: "previous-layout",
	selectl: "select-layout",
	rotatew: "rotate-window",
	pasteb: "paste-buffer",
	run: "run-shell",
	send: "send-keys",
	respawnp: "respawn-pane",
	clearhist: "clear-history",
	neww: "new-window",
	next: "next-window",
	prev: "previous-window",
	last: "last-window",
	selectw: "select-window",
	renamew: "rename-window",
	killw: "kill-window",
	detach: "detach-client",
	confirm: "confirm-before",
};

/** What tmux does by itself on the window's panes: Home only shows what comes of it. */
const IN_TMUX = new Set([
	"split-window",
	"select-pane",
	"last-pane",
	"resize-pane",
	"swap-pane",
	"break-pane",
	"join-pane",
	"move-pane",
	"next-layout",
	"previous-layout",
	"select-layout",
	"rotate-window",
	"paste-buffer",
	"run-shell",
	"send-keys",
	"respawn-pane",
	"clear-history",
	"send-prefix",
]);

/** What the keys panel says a command does, in a few words; none for one it leaves out. */
export function describe(command: string): string | undefined {
	const action = actionOf(command);
	const [first = ""] = command.trim().split(/\s/, 1);
	const name = ALIASES[first] ?? first;
	if (action.kind === "zoom") return "only this pane";
	if (action.kind === "kill") return action.what === "pane" ? "close the pane" : "close the window";
	if (action.kind === "rename") return "rename";
	if (action.kind === "newWindow") return "new window";
	if (action.kind === "window")
		return typeof action.which === "number"
			? "window by number"
			: action.which === "last"
				? "last window"
				: "next, previous";
	if (action.kind === "pane") return "next pane";
	if (action.kind === "keys") return "all keys";
	if (action.kind === "sidebar") return name === "detach-client" ? "back to the list" : "the sidebar";
	if (name === "split-window") return / -h\b/.test(command) ? "split side by side" : "split below";
	return DESCRIBED[name];
}

/** The words for commands the panel shows; the rest are in all of them, after `?`. */
const DESCRIBED: Readonly<Record<string, string>> = {
	"select-pane": "go to a pane",
	"last-pane": "last pane",
	"send-prefix": "the prefix itself",
	"copy-mode": "scroll and copy, in tmux",
	"next-layout": "next layout",
	"swap-pane": "swap panes",
	"break-pane": "pane to a window",
	"rotate-window": "rotate panes",
	"paste-buffer": "paste",
};

const CHOOSERS = new Set(["choose-tree", "choose-session", "choose-window", "choose-client", "detach-client"]);

/** The commands Home asks about itself, as tmux's prompts around them name them. */
const ASKED = /(?:^|[\s{"'])(rename-window|renamew|kill-pane|killp|kill-window|killw)(?=$|[\s}"';])/;

export function actionOf(command: string): KeyAction {
	const first = command.trim().split(/\s/, 1)[0] ?? "";
	const named = ALIASES[first] ?? first;
	if (named === "confirm-before" || named === "command-prompt") {
		// Their prompt is tmux's; what Home asks about itself, it asks about its own way.
		const inner = ASKED.exec(command.slice(first.length))?.[1];
		return inner ? actionOf(inner) : { kind: "needsTmux", command };
	}
	const words = commandWords(command);
	if (!words) return { kind: "needsTmux", command };
	const [, ...args] = words;
	const name = named;
	const target = args.includes("-t") ? (args[args.indexOf("-t") + 1] ?? "") : undefined;
	if (name === "list-keys") return { kind: "keys" };
	if (name === "select-pane" && (target === ":.+" || target === ":.-"))
		return { kind: "pane", which: target === ":.+" ? "next" : "previous" };
	if (name === "resize-pane" && args.includes("-Z")) return { kind: "zoom", command };
	if (name === "kill-pane") return { kind: "kill", what: "pane" };
	if (name === "kill-window") return { kind: "kill", what: "window" };
	if (name === "rename-window") return { kind: "rename" };
	if (CHOOSERS.has(name)) return { kind: "sidebar" };
	if (name === "new-window") return { kind: "newWindow", command };
	if (name === "next-window") return { kind: "window", which: "next" };
	if (name === "previous-window") return { kind: "window", which: "previous" };
	if (name === "last-window") return { kind: "window", which: "last" };
	if (name === "select-window") {
		const number = /^:=?(\d+)$/.exec(target ?? "")?.[1];
		return number === undefined ? { kind: "needsTmux", command } : { kind: "window", which: Number(number) };
	}
	return IN_TMUX.has(name) ? { kind: "run", command } : { kind: "needsTmux", command };
}
