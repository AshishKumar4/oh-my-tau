import { describe, expect, it } from "bun:test";
import { tmuxPanes } from "../native/index.js";

describe("tmuxPanes", () => {
	it("tells where each pane of a window stands, from the core the apps share", () => {
		const window = tmuxPanes("bb62,159x48,0,0{79x48,0,0,1,79x48,80,0[79x24,80,0,2,79x23,80,25,3]}");
		expect(window).toEqual({
			columns: 159,
			rows: 48,
			panes: [
				{ pane: 1, x: 0, y: 0, columns: 79, rows: 48 },
				{ pane: 2, x: 80, y: 0, columns: 79, rows: 24 },
				{ pane: 3, x: 80, y: 25, columns: 79, rows: 23 },
			],
		});
	});

	it("answers null for text that is no layout", () => {
		expect(tmuxPanes("x,10x")).toBeNull();
	});
});
