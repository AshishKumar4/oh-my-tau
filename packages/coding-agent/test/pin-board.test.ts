/** The pins of a session have several writers: the session's process, and the service of each app that unpins. */
import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { PinBoard } from "../src/session/pin-board";

const BOARD = path.join(import.meta.dir, "..", "src", "session", "pin-board.ts");

/** A process that runs `change` on the board `times` times, with the number of the time as `n`. */
function writer(session: string, change: string, times: number): Bun.Subprocess<"ignore", "ignore", "pipe"> {
	const code = `
		const { PinBoard } = await import(${JSON.stringify(BOARD)});
		const board = new PinBoard(${JSON.stringify(session)});
		for (let n = 0; n < ${times}; n++) board.change(pins => ${change});
	`;
	return Bun.spawn([process.execPath, "-e", code], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
}

it("writes nothing over pins it cannot read", () => {
	using dir = TempDir.createSync("@pins-");
	const session = path.join(dir.path(), "session.jsonl");
	const board = new PinBoard(session);
	board.change(() => [{ text: "Never push.", at: 1 }]);
	expect(board.pins).toHaveLength(1);
	const file = path.join(dir.path(), "session", ".pins.json");
	fs.writeFileSync(file, '[{"text":"Never push."');
	expect(() => board.change(pins => [...pins, { text: "Ask first.", at: 2 }])).toThrow();
	expect(fs.readFileSync(file, "utf8")).toBe('[{"text":"Never push."');
	// What was read last still shows.
	expect(board.pins).toEqual([{ text: "Never push.", at: 1 }]);
});

it("loses no pin and no unpin while several processes change the board at once", async () => {
	using dir = TempDir.createSync("@pins-");
	const session = path.join(dir.path(), "session.jsonl");
	const board = new PinBoard(session);
	const old = Array.from({ length: 100 }, (_, at) => ({ text: `old ${at}`, at }));
	board.change(() => old);
	const writers = [
		writer(session, '[...pins, { text: "keep " + n, at: 1000 + n }]', 100),
		writer(session, '[...pins, { text: "more " + n, at: 2000 + n }]', 100),
		writer(session, "pins.filter(pin => pin.at !== n)", 100),
	];
	const ends = await Promise.all(
		writers.map(async child => ({ code: await child.exited, error: await new Response(child.stderr).text() })),
	);
	expect(ends).toEqual(writers.map(() => ({ code: 0, error: "" })));
	const times = board.pins.map(pin => pin.at);
	expect(times.filter(at => at < 1000)).toEqual([]);
	expect(times.toSorted((a, b) => a - b)).toEqual([1000, 2000].flatMap(from => old.map(pin => from + pin.at)));
}, 60_000);
