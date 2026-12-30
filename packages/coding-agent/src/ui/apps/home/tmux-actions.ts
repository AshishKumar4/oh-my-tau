/**
 * What Home does for the commands the user bound to a key of tmux's prefix table, as the core the omoi apps share
 * decides by the commands as written: what Home does itself, in the exact forms it understands whole, and what it runs
 * in tmux as written.
 */
import { tmuxKeyAction, tmuxKeyWords } from "@oh-my-pi/pi-natives";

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

export function actionOf(written: string): KeyAction {
	const action = tmuxKeyAction(written);
	switch (action.kind) {
		case "run":
		case "needsTmux":
			return { kind: action.kind, written };
		case "kill":
			return { kind: "kill", what: action.what as "pane" | "window" };
		case "window":
			return {
				kind: "window",
				which: action.which === "number" ? action.number! : (action.which as "next" | "previous" | "last"),
			};
		default:
			return { kind: action.kind as "zoom" | "sidebar" | "rename" | "keys" | "copy" };
	}
}

/** What the keys panel says a command does, in a few words; none for one it leaves out. */
export function describe(written: string): string | undefined {
	return tmuxKeyWords(written) ?? undefined;
}
