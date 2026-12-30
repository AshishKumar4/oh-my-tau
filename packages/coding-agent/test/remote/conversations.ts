/** Conversations on disk for the tests of the reader, and what reading them costs. */
import { readlinkSync, realpathSync } from "node:fs";
import * as fs from "node:fs/promises";

/**
 * The bytes read from `file` by the file handles of this process, counted until disposed. Only that file's reads:
 * whatever else the process reads at the same time (sockets, other files, work a test left) is not its cost.
 */
export async function readsOf(file: string): Promise<{ readonly bytes: number } & Disposable> {
	const opened = await fs.open(file, "r");
	const handles: fs.FileHandle = Object.getPrototypeOf(opened);
	await opened.close();
	const target = realpathSync(file);
	const read = handles.read;
	const reads = {
		bytes: 0,
		[Symbol.dispose]() {
			handles.read = read;
		},
	};
	handles.read = async function (this: fs.FileHandle, ...args: unknown[]) {
		// Linux names what a descriptor has open; asked before the read, while the handle surely is.
		const counted = readlinkSync(`/proc/self/fd/${this.fd}`) === target;
		const result = await (read as (...args: unknown[]) => Promise<fs.FileReadResult<NodeJS.ArrayBufferView>>).apply(
			this,
			args,
		);
		if (counted) reads.bytes += result.bytesRead;
		return result;
	} as typeof read;
	return reads;
}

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
