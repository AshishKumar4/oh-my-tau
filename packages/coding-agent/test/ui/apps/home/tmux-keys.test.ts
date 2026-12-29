/** What Home does for a command the user bound to a key of tmux, and where tmux's layouts place their panes. */
import { describe, expect, it } from "bun:test";
import { panePlaces } from "../../../../src/home/tmux-layout";
import { actionOf, describe as wordsOf } from "../../../../src/ui/apps/home/tmux-actions";

describe("a key's command, as Home does it", () => {
	it.each([
		["split-window -h", { kind: "run", command: "split-window -h" }],
		["splitw -v -c '#{pane_current_path}'", { kind: "run" }],
		["send-prefix", { kind: "run", command: "send-prefix" }],
		["resize-pane -Z", { kind: "zoom" }],
		["select-pane -t :.+", { kind: "pane", which: "next" }],
		["select-pane -L", { kind: "run" }],
		['confirm-before -p "kill-pane #P? (y/n)" kill-pane', { kind: "kill", what: "pane" }],
		['confirm-before -p "kill-window #W? (y/n)" kill-window', { kind: "kill", what: "window" }],
		['command-prompt -I "#W" { rename-window -- "%%" }', { kind: "rename" }],
		['command-prompt -I "#S" { rename-session -- "%%" }', { kind: "needsTmux" }],
		["new-window", { kind: "newWindow" }],
		['neww -c "$HOME"', { kind: "newWindow" }],
		["next-window", { kind: "window", which: "next" }],
		["previous-window", { kind: "window", which: "previous" }],
		["last-window", { kind: "window", which: "last" }],
		["select-window -t :=3", { kind: "window", which: 3 }],
		["choose-tree -Zs", { kind: "sidebar" }],
		["detach-client", { kind: "sidebar" }],
		["list-keys -N", { kind: "keys" }],
		["copy-mode", { kind: "needsTmux" }],
		["split-window ; select-layout even-horizontal", { kind: "needsTmux" }],
	])("%s", (command, action) => {
		expect(actionOf(command)).toMatchObject(action);
	});

	it("says in a few words what the panel shows of a command, and nothing for one it leaves out", () => {
		expect(wordsOf("split-window -h")).toBe("split side by side");
		expect(wordsOf('split-window -c "#{pane_current_path}"')).toBe("split below");
		expect(wordsOf("next-window")).toBe("next, previous");
		expect(wordsOf("display-panes")).toBeUndefined();
	});
});

describe("tmux's layouts", () => {
	it("places each pane of nested splits, in tmux's order", () => {
		expect(panePlaces("bb62,159x48,0,0[159x24,0,0,1,159x23,0,25{79x23,0,25,2,79x23,80,25,3}]")).toEqual([
			{ id: "%1", left: 0, top: 0, columns: 159, rows: 24 },
			{ id: "%2", left: 0, top: 25, columns: 79, rows: 23 },
			{ id: "%3", left: 80, top: 25, columns: 79, rows: 23 },
		]);
		expect(panePlaces("4a3f,80x24,0,0,5")).toEqual([{ id: "%5", left: 0, top: 0, columns: 80, rows: 24 }]);
		expect(panePlaces("")).toEqual([]);
	});

	it("refuses what is no layout, saying where", () => {
		expect(() => panePlaces("4a3f,80x24,0,0{80x24")).toThrow("Not a tmux layout");
	});
});
