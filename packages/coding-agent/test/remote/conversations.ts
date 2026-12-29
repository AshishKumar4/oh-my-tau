/** Conversations on disk for the tests of the reader, and what reading them costs. */
import { readFileSync } from "node:fs";
import * as fs from "node:fs/promises";

/** Bytes this process has read since it started, as Linux counts them. */
export const bytesRead = () => Number(/rchar: (\d+)/.exec(readFileSync("/proc/self/io", "utf8"))![1]);

/** A conversation of `megabytes` MB on disk, a message a kilobyte; its entries are `big0`, `big1`, … */
export async function longConversation(file: string, megabytes: number): Promise<string[]> {
	const handle = await fs.open(file, "w");
	const ids: string[] = [];
	try {
		let parent: string | null = null;
		for (let block = 0; block < megabytes; block++) {
			let chunk = "";
			for (let at = 0; at < 1_000; at++) {
				const id = `big${ids.length}`;
				const text = `${id} ${"word ".repeat(190)}`;
				chunk += `${JSON.stringify({ type: "message", id, parentId: parent, timestamp: "2026-12-28T00:00:00.000Z", message: { role: "user", content: text } })}\n`;
				ids.push(id);
				parent = id;
			}
			await handle.write(chunk);
		}
	} finally {
		await handle.close();
	}
	return ids;
}
