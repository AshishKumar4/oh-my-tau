/** Conversations on disk for the tests of the reader, and what reading them costs. */
import { readFileSync } from "node:fs";
import * as fs from "node:fs/promises";

/** Bytes this process has read since it started, as Linux counts them. */
export const bytesRead = () => Number(/rchar: (\d+)/.exec(readFileSync("/proc/self/io", "utf8"))![1]);

/** Bytes held, typed arrays too, once what nothing holds is collected. */
export function heldBytes(): number {
	Bun.gc(true);
	const { heapUsed, external } = process.memoryUsage();
	return heapUsed + external;
}

/**
 * A conversation of `megabytes` MB on disk, a message a kilobyte; its entries are `big0`, `big1`, …, the first after
 * `parent`. Written after what `file` has when `append`.
 */
export async function longConversation(
	file: string,
	megabytes: number,
	options: { parent?: string | null; append?: boolean } = {},
): Promise<string[]> {
	const handle = await fs.open(file, options.append ? "a" : "w");
	const ids: string[] = [];
	try {
		let parent = options.parent ?? null;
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
