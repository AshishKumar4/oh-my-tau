import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { TempDir } from "@oh-my-pi/pi-utils";
import { claudeLink, claudeStep } from "../src/agents/claude-translate";
import { ends, jsonRecords, standing, WINDOW } from "../src/history";

/** A Claude transcript's lines: typed messages and answers, each answer `size` bytes of words. */
function transcript(turns: readonly { typed: string; answer: number }[]) {
	let parent: string | null = null;
	const lines: string[] = [];
	const ids: { typed: string; answer: string }[] = [];
	for (const turn of turns) {
		const typed = crypto.randomUUID();
		const answer = crypto.randomUUID();
		lines.push(
			JSON.stringify({
				type: "user",
				uuid: typed,
				parentUuid: parent,
				message: { role: "user", content: turn.typed },
			}),
		);
		lines.push(
			JSON.stringify({
				type: "assistant",
				uuid: answer,
				parentUuid: typed,
				message: {
					role: "assistant",
					content: [{ type: "text", text: "w".repeat(turn.answer) }],
					stop_reason: "end_turn",
				},
			}),
		);
		parent = answer;
		ids.push({ typed, answer });
	}
	return { text: `${lines.join("\n")}\n`, ids };
}

describe("a conversation file's end", () => {
	it("is where its last whole line ends, however long that line, never at the file's start", async () => {
		await using dir = await TempDir.create("@history-");
		const file = dir.join("c.jsonl");
		// A turn at the start, then one whose answer alone is longer than the windows the end is read in.
		const { text, ids } = transcript([
			{ typed: "a", answer: 10 * WINDOW },
			{ typed: "b", answer: 5 * WINDOW },
		]);
		await Bun.write(file, text);
		expect(await standing(file, claudeLink, claudeStep)).toBe(ids[1]?.answer);
		const { tail, whole } = await ends(file);
		expect(whole).toBe(false);
		expect(tail.at(-1)?.uuid).toBe(ids[1]?.answer);
	});

	it("leaves a last line without its newline: the program is writing it", async () => {
		await using dir = await TempDir.create("@history-");
		const file = dir.join("c.jsonl");
		const { text, ids } = transcript([{ typed: "a", answer: 3 * WINDOW }]);
		const next = transcript([{ typed: "b", answer: 10 }]).text.split("\n")[0] ?? "";
		// The next typed message is written whole but for its newline.
		await Bun.write(file, `${text}${next}`);
		expect((await Array.fromAsync(jsonRecords(file))).map(record => record.uuid)).toEqual([
			ids[0]?.typed,
			ids[0]?.answer,
		]);
		expect(await standing(file, claudeLink, claudeStep)).toBe(ids[0]?.answer);
		await fs.appendFile(file, "\n");
		expect((await Array.fromAsync(jsonRecords(file))).length).toBe(3);
	});
});
