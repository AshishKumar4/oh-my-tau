/**
 * What Home does for the commands the user bound to a key of tmux's prefix table, decided by the commands as written,
 * flags and targets too: Home does itself only what it understands whole; what tmux does with a prompt, a menu or a
 * mode of its own needs tmux itself; everything else runs in tmux as it is written, all of it.
 */
import { type Argument, commandList, type WrittenCommand } from "../../../home/tmux-keys";

export type KeyAction =
	/** Runs in tmux as written, for the active pane; Home follows where tmux has the keys after it. */
	| { readonly kind: "run"; readonly written: string }
	/** The pane alone, and the rest back: tmux's zoom, and Home's of the window. */
	| { readonly kind: "zoom" }
	/** The sidebar, in place of tmux's choosers and of detaching. */
	| { readonly kind: "sidebar" }
	/** Home asks for the window's new name. */
	| { readonly kind: "rename" }
	/** Home asks first, about that pane or that window and its panes, then ends it. */
	| { readonly kind: "kill"; readonly what: "pane" | "window" }
	/** Another window of the same tmux session, by Home's own looking: next, previous, the last one gone into, a number. */
	| { readonly kind: "window"; readonly which: "next" | "previous" | "last" | number }
	/** The keys, as Home lists them after the prefix. */
	| { readonly kind: "keys" }
	/** tmux's copy mode, which Home has its own way to: the wheel and a drag. */
	| { readonly kind: "copy" }
	| { readonly kind: "needsTmux"; readonly written: string };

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
	lsk: "list-keys",
	displayp: "display-panes",
	menu: "display-menu",
	popup: "display-popup",
	findw: "find-window",
};

/** What tmux shows on a client of its own: a prompt, a menu, a popup, a chooser, or a mode Home does not show. */
const NEEDS_TMUX = new Set([
	"confirm-before",
	"command-prompt",
	"display-menu",
	"display-popup",
	"display-panes",
	"choose-buffer",
	"choose-client",
	"choose-tree",
	"choose-session",
	"choose-window",
	"customize-mode",
	"copy-mode",
	"clock-mode",
	"find-window",
]);

/** The flags of tmux's choosers that only say what to show, which Home's sidebar has its own way of showing. */
const SHOWING = /^-[ZswNrG]+$/;

function nameOf(command: WrittenCommand): string {
	return ALIASES[command.name] ?? command.name;
}

/** Whether `args` are exactly `want`, words only. */
function isExactly(args: readonly Argument[], ...want: string[]): boolean {
	return args.length === want.length && args.every((arg, at) => arg === want[at]);
}

/** A command `confirm-before` asks about, given as a word or a block: what Home asks about itself, if it is that. */
function confirmed(args: readonly Argument[]): KeyAction | undefined {
	const rest = args[0] === "-p" ? args.slice(2) : args;
	if (rest.length !== 1) return undefined;
	const [inner] = rest;
	const list = typeof inner === "string" ? commandList(inner) : inner;
	if (list?.length !== 1) return undefined;
	const action = alone(list[0]!);
	return action?.kind === "kill" ? action : undefined;
}

/** Whether `args` of `command-prompt` ask for the window's name and rename it with it, and nothing else. */
function isRename(args: readonly Argument[]): boolean {
	const prompt = args[0] === "-p" ? args.slice(2) : args;
	if (prompt.length !== 3 || prompt[0] !== "-I" || prompt[1] !== "#W") return false;
	const template = prompt[2]!;
	const list = typeof template === "string" ? commandList(template) : template;
	const [only] = list?.length === 1 ? list : [];
	return (
		only !== undefined &&
		nameOf(only) === "rename-window" &&
		(isExactly(only.args, "%%") || isExactly(only.args, "--", "%%"))
	);
}

/** What Home does itself for `command` on its own, understood whole; none for what it leaves to tmux. */
function alone(command: WrittenCommand): KeyAction | undefined {
	const name = nameOf(command);
	const { args } = command;
	if (name === "resize-pane" && isExactly(args, "-Z")) return { kind: "zoom" };
	if (name === "kill-pane" && args.length === 0) return { kind: "kill", what: "pane" };
	if (name === "kill-window" && args.length === 0) return { kind: "kill", what: "window" };
	if (name === "confirm-before") return confirmed(args);
	if (name === "command-prompt") return isRename(args) ? { kind: "rename" } : undefined;
	if (["choose-tree", "choose-session", "choose-window"].includes(name))
		return args.every(arg => typeof arg === "string" && SHOWING.test(arg)) ? { kind: "sidebar" } : undefined;
	if (name === "detach-client" && args.length === 0) return { kind: "sidebar" };
	if (name === "list-keys" && isExactly(args, "-N")) return { kind: "keys" };
	if (name === "copy-mode" && (args.length === 0 || isExactly(args, "-u"))) return { kind: "copy" };
	if (name === "next-window" && args.length === 0) return { kind: "window", which: "next" };
	if (name === "previous-window" && args.length === 0) return { kind: "window", which: "previous" };
	if (name === "last-window" && args.length === 0) return { kind: "window", which: "last" };
	const number =
		name === "select-window" && args.length === 2 && args[0] === "-t" && /^:=(\d+)$/.exec(String(args[1]));
	if (number) return { kind: "window", which: Number(number[1]) };
	return undefined;
}

/** Whether `command`, or one within its blocks, is one tmux shows on a client of its own. */
function needsTmux(command: WrittenCommand): boolean {
	return (
		NEEDS_TMUX.has(nameOf(command)) ||
		command.args.some(arg => typeof arg !== "string" && arg.some(inner => needsTmux(inner)))
	);
}

export function actionOf(written: string): KeyAction {
	const list = commandList(written);
	if (!list) return { kind: "needsTmux", written };
	const own = list.length === 1 ? alone(list[0]!) : undefined;
	if (own) return own;
	return list.some(needsTmux) ? { kind: "needsTmux", written } : { kind: "run", written };
}

/** What the keys panel says a command does, in a few words; none for one it leaves out. */
export function describe(written: string): string | undefined {
	const action = actionOf(written);
	if (action.kind === "zoom") return "only this pane";
	if (action.kind === "kill") return action.what === "pane" ? "close the pane" : "close the window";
	if (action.kind === "rename") return "rename";
	if (action.kind === "window")
		return typeof action.which === "number"
			? "window by number"
			: action.which === "last"
				? "last window"
				: "next, previous";
	if (action.kind === "keys") return "all keys";
	if (action.kind === "copy") return "scroll and copy";
	const list = commandList(written);
	const first = list?.[0];
	if (!first || list.length > 1) return undefined;
	const name = nameOf(first);
	if (action.kind === "sidebar") return name === "detach-client" ? "back to the list" : "the sidebar";
	if (name === "split-window") return first.args.includes("-h") ? "split side by side" : "split below";
	if (name === "select-pane" && isExactly(first.args, "-t", ":.+")) return "next pane";
	if (name === "new-window") return "new window";
	return action.kind === "run" ? DESCRIBED[name] : undefined;
}

/** The words for commands the panel shows; the rest are in all of them, after `?`. */
const DESCRIBED: Readonly<Record<string, string>> = {
	"select-pane": "go to a pane",
	"last-pane": "last pane",
	"send-prefix": "the prefix itself",
	"next-layout": "next layout",
	"swap-pane": "swap panes",
	"break-pane": "pane to a window",
	"rotate-window": "rotate panes",
	"paste-buffer": "paste",
};
