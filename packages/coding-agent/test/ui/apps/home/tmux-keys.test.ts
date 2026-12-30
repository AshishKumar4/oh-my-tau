/** What Home does for the commands the user bound to keys of tmux, and how it reads and writes tmux's layouts. */
import { describe, expect, it } from "bun:test";
import { commandGroups, commandList, detachedMaking } from "../../../../src/home/tmux-keys";
import { layoutText, panePlaces, parseLayout, scaleLayout, smallest } from "../../../../src/home/tmux-layout";
import { actionOf, describe as wordsOf } from "../../../../src/ui/apps/home/tmux-actions";

describe("a key's commands, as Home does them", () => {
	it.each([
		// What tmux does by itself runs as written, all of it.
		["split-window -h", { kind: "run", written: "split-window -h" }],
		["splitw -v -c '#{pane_current_path}'", { kind: "run" }],
		["send-prefix", { kind: "run" }],
		["select-pane -t :.+", { kind: "run" }],
		["new-window", { kind: "run" }],
		['neww -c "$HOME"', { kind: "run" }],
		["break-pane", { kind: "run" }],
		["split-window -h \\; select-layout even-horizontal", { kind: "run" }],
		// Home's own, only in the exact forms it understands whole.
		["resize-pane -Z", { kind: "zoom" }],
		["resize-pane -Z -t :.1", { kind: "run" }],
		['confirm-before -p "kill-pane #P? (y/n)" kill-pane', { kind: "kill", what: "pane" }],
		['confirm-before -p "kill-window #W? (y/n)" kill-window', { kind: "kill", what: "window" }],
		["kill-pane", { kind: "kill", what: "pane" }],
		// Another pane than the one named, or one named by a target of its own: tmux's, as written, never Home's question.
		["kill-pane -a", { kind: "run" }],
		["kill-pane -t :.0", { kind: "run" }],
		['confirm-before -p "kill all? (y/n)" "kill-pane -a"', { kind: "needsTmux" }],
		['command-prompt -I "#W" { rename-window -- "%%" }', { kind: "rename" }],
		['command-prompt -I "#W" { rename-window "%%" }', { kind: "rename" }],
		['command-prompt -I "#S" { rename-session -- "%%" }', { kind: "needsTmux" }],
		// The prompt's text is no command.
		['command-prompt -p "kill-pane?" { send-keys "%%" }', { kind: "needsTmux" }],
		["next-window", { kind: "window", which: "next" }],
		["next-window -a", { kind: "run" }],
		["previous-window", { kind: "window", which: "previous" }],
		["last-window", { kind: "window", which: "last" }],
		["select-window -t :=3", { kind: "window", which: 3 }],
		["select-window -t :3", { kind: "run" }],
		["select-window -t logs", { kind: "run" }],
		["choose-tree -Zs", { kind: "sidebar" }],
		["choose-tree -Zw -F '#{window_name}'", { kind: "needsTmux" }],
		["detach-client", { kind: "sidebar" }],
		["list-keys -N", { kind: "keys" }],
		["copy-mode", { kind: "copy" }],
		["copy-mode -u", { kind: "copy" }],
		["copy-mode -e", { kind: "needsTmux" }],
		["split-window -h \\; display-menu -T x a a { send-keys a }", { kind: "needsTmux" }],
		["display-popup", { kind: "needsTmux" }],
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

describe("commands as list-keys writes them", () => {
	it("reads every command of a list, the separators tmux writes between them, quotes and blocks kept whole", () => {
		const written = String.raw`split-window -h \; display-message "a;b" \;\; send-keys "x \; y"`;
		expect(commandList(written)?.map(command => command.name)).toEqual([
			"split-window",
			"display-message",
			"send-keys",
		]);
		expect(commandList(written)?.[1]?.args).toEqual(["a;b"]);
		// A line a group, as tmux sources them: an error ends no more than its own.
		expect(commandGroups(written)).toEqual([
			String.raw`split-window -h ; display-message "a;b"`,
			String.raw`send-keys "x \; y"`,
		]);
		const block = String.raw`command-prompt -I "#W" { rename-window -- "%%" }`;
		expect(commandList(block)?.[0]?.args.at(-1)).toEqual([
			{ name: "rename-window", args: ["--", "%%"], text: 'rename-window -- "%%"', group: 0 },
		]);
		expect(commandGroups(block)).toEqual([block]);
		expect(commandList("split-window {")).toBeUndefined();
	});

	it("runs a window made by one command alone with the session's current window left as it is, naming it", () => {
		expect(detachedMaking('new-window -c "$HOME"', "made #{window_id}")).toBe(
			`new-window -d -P -F 'made #{window_id}' -c "$HOME"`,
		);
		expect(detachedMaking("break-pane", "made")).toBe("break-pane -d -P -F 'made'");
		// Already left as it is, already naming what it made, or within a list: as written.
		expect(detachedMaking("new-window -d", "made")).toBeUndefined();
		expect(detachedMaking("new-window -P -F x", "made")).toBeUndefined();
		expect(detachedMaking(String.raw`new-window \; split-window`, "made")).toBeUndefined();
		expect(detachedMaking("split-window", "made")).toBeUndefined();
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

	it("writes a layout as tmux does, with its checksum", () => {
		for (const layout of [
			"b455,120x40,0,0{24x40,0,0,0,24x40,25,0,3,70x40,50,0[70x20,50,0,1,70x19,50,21,2]}",
			"144f,5x3,0,0{1x3,0,0,0,1x3,2,0,3,1x3,4,0[1x1,4,0,1,1x1,4,2,2]}",
			"7b18,120x40,0,0{40x40,0,0,0,39x40,41,0,3,39x40,81,0[39x20,81,0,1,39x19,81,21,2]}",
		])
			expect(layoutText(parseLayout(layout)!)).toBe(layout);
	});

	it("gives each pane its share of a smaller room, not the same columns taken from each", () => {
		// 15 and 104 columns at 120; tmux alone would take as many from each, and leave the first at its least.
		const shares = panePlaces(
			layoutText(scaleLayout(parseLayout("0000,120x40,0,0{15x40,0,0,1,104x40,16,0,2}")!, 60, 20)),
		);
		expect(shares.map(place => place.columns)).toEqual([7, 52]);
		expect(shares.every(place => place.rows === 20)).toBe(true);
		// The owner's: 82 beside 156, two of 32 lines over each other, at 239x65 and at 143x40.
		const owner = "0000,239x65,0,0{82x65,0,0,1,156x65,83,0[156x32,83,0,2,156x32,83,33,3]}";
		const scaled = panePlaces(layoutText(scaleLayout(parseLayout(owner)!, 143, 40)));
		expect(scaled.map(place => [place.columns, place.rows])).toEqual([
			[49, 40],
			[93, 20],
			[93, 19],
		]);
	});

	it("keeps at least a cell for each pane, and needs a room of at least that", () => {
		const four = parseLayout("0000,120x40,0,0{100x40,0,0,1,3x40,101,0,2,5x40,105,0,3,9x40,111,0,4}")!;
		expect(smallest(four)).toEqual({ columns: 7, rows: 1 });
		const tight = panePlaces(layoutText(scaleLayout(four, 10, 5)));
		expect(tight.map(place => place.columns)).toEqual([4, 1, 1, 1]);
		expect(tight.reduce((sum, place) => sum + place.columns, 3)).toBe(10);
	});
});
