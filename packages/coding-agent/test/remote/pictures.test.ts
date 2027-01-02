/**
 * Pictures as an app asks for them, of `omp remote stdio`: one an agent read, kept beside the conversation as every
 * session keeps it, and one in a file. Each comes as small as it is asked for, and one that is gone says so.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { getBlobsDir, TempDir } from "@oh-my-pi/pi-utils";
import { BlobStore } from "../../src/session/blob-store";
import type { MeshPeer } from "../../src/irc/mesh-protocol";
import { OpenSession } from "../../src/remote/open-session";
import { PIECE } from "../../src/remote/outbox";
import { drawPicture, pictureIn } from "../../src/remote/picture";
import { until } from "../home/lab";
import { CLI, type Frame, Home, Wire } from "./wire";

/** A screenshot of `width` by `height`: lines of small marks on a page. */
async function screenshot(width: number, height: number): Promise<Uint8Array> {
	const row = Math.ceil((width * 3) / 4) * 4;
	const bmp = Buffer.alloc(54 + row * height);
	bmp.write("BM");
	bmp.writeUInt32LE(bmp.length, 2);
	bmp.writeUInt32LE(54, 10);
	bmp.writeUInt32LE(40, 14);
	bmp.writeInt32LE(width, 18);
	bmp.writeInt32LE(height, 22);
	bmp.writeUInt16LE(1, 26);
	bmp.writeUInt16LE(24, 28);
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++)
			bmp.fill(y % 28 < 12 && (x * 7 + y * 3) % 23 < 9 ? 40 : 245, 54 + y * row + x * 3, 57 + y * row + x * 3);
	return new Bun.Image(bmp).png().bytes();
}

/** What a client sees of a picture: its format, and its size. */
async function seen(picture: Uint8Array): Promise<(string | number)[]> {
	const { format, width, height } = await new Bun.Image(picture).metadata();
	return [format, width, height];
}

describe("pictures", () => {
	it("come of an agent's read as small as they show, and say so once their bytes are gone", async () => {
		using home = TempDir.createSync("@omoi-pictures-");
		const store = new BlobStore(getBlobsDir());
		const wide = (await store.put(Buffer.from(await screenshot(1600, 1000)))).ref;
		const high = Buffer.from(await screenshot(300, 900)).toString("base64");
		const image = (data: string) => ({ type: "image", mimeType: "image/png", data });
		const entry = {
			type: "message",
			id: "r1",
			parentId: null,
			timestamp: "2026-12-28T00:00:00.000Z",
			message: {
				role: "toolResult",
				toolName: "read",
				toolCallId: "c1",
				content: [
					{ type: "text", text: "Read a picture" },
					...[wide, high, `blob:sha256:${"0".repeat(64)}`].map(image),
				],
			},
		};
		const file = home.join("main.jsonl");
		const head = { type: "session", version: 3, id: "conversation-a", timestamp: entry.timestamp, cwd: home.path() };
		fs.writeFileSync(file, `${JSON.stringify(head)}\n${JSON.stringify(entry)}\n`);
		const room: MeshPeer = {
			pid: 2 ** 22 + 99,
			project: home.path(),
			sessionFile: file,
			sessionId: "conversation-a",
			status: "running",
			agents: [],
		};
		const frames: Frame[] = [];
		const open = new OpenSession(
			() => room,
			() => undefined,
			json => (frames.push(JSON.parse(json)), true),
			() => {},
		);
		open.receive({ type: "follow", id: "follow" });
		const page = await until(() => frames.find(frame => frame.id === "follow"), "the follow");
		expect(JSON.stringify(page).length).toBeLessThan(2_000);
		const whole = await open.whole("r1");
		if (!whole) throw new Error("No entry");
		const draw = (index: number, most: number) => drawPicture(() => pictureIn(whole, index), most);
		expect(await seen(await draw(0, 480))).toEqual(["webp", 480, 300]);
		// Never larger than it is, and its longer side counts.
		expect(await seen(await draw(1, 480))).toEqual(["webp", 160, 480]);
		expect(await seen(await draw(1, 4_000))).toEqual(["webp", 300, 900]);
		await expect(draw(2, 480)).rejects.toThrow("It is not on this computer any more");
		await expect(draw(3, 480)).rejects.toThrow("There is no such picture");
		// One that fails keeps none of those behind it, and only one is in memory at a time.
		let [held, most] = [0, 0];
		const asked = [0, 9, 1, 0, 1].map(index =>
			drawPicture(async () => {
				most = Math.max(most, ++held);
				await Bun.sleep(5);
				return pictureIn(whole, index).finally(() => held--);
			}, 480).then(
				() => true,
				() => false,
			),
		);
		expect(await Promise.all(asked)).toEqual([true, false, true, true, true]);
		expect(most).toBe(1);
		open.close();
	}, 20_000);

	it("come of a file, and what is none or too large says so", async () => {
		await using home = new Home();
		fs.mkdirSync(home.path("work"));
		fs.writeFileSync(home.path("work/chart.png"), await screenshot(900, 600));
		fs.writeFileSync(home.path("work/notes.md"), "# Notes\n");
		// A few bytes that say they are 20,000 by 20,000: a gigabyte and a half, if somebody believed them.
		const claim = Buffer.from(await screenshot(8, 8)).subarray(0);
		claim.writeUInt32BE(20_000, 16);
		claim.writeUInt32BE(20_000, 20);
		claim.writeUInt32BE(Bun.hash.crc32(claim.subarray(12, 29)), 29);
		fs.writeFileSync(home.path("work/claim.png"), claim);
		await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
		const ready = await wire.next(frame => frame.t === "ready");
		expect(ready.features).toContain("pictures");
		/** The picture as a client puts it together from its pieces, or why there is none. */
		const ask = async (request: Frame): Promise<Uint8Array | string> => {
			const id = crypto.randomUUID();
			const frames: Frame[] = [];
			const done = Promise.withResolvers<void>();
			wire.on(
				frame => frame.t === "read" && frame.id === id,
				frame => {
					frames.push(frame);
					if (frame.end || frame.error) done.resolve();
				},
			);
			wire.send({ id, op: "read", base: home.path("work"), ...request });
			await done.promise;
			const error = frames.at(-1)!.error;
			const bytes = Buffer.concat(frames.slice(1).map(({ data }) => Buffer.from(String(data), "base64")));
			if (!error) expect([frames[0]!.kind, frames[0]!.size]).toEqual(["file", bytes.length]);
			for (const frame of frames) expect(JSON.stringify(frame).length).toBeLessThan(PIECE + 256);
			return error ? String(error) : bytes;
		};
		const size = async (request: Frame) => seen((await ask(request)) as Uint8Array);
		expect(await size({ path: "chart.png", most: 300 })).toEqual(["webp", 300, 200]);
		expect(await size({ path: "~/work/chart.png", most: 2_000 })).toEqual(["webp", 900, 600]);
		for (const [path, error] of [
			["notes.md", "It is not a picture"],
			["claim.png", "It is too large to show"],
			["~/work", "It is not a file"],
			["gone.png", "Nothing is at this path"],
		] as const)
			expect(await ask({ path, most: 300 })).toBe(error);
		expect(await ask({ pid: 1, entry: "r1", index: 0, most: 300 })).toBe("This entry cannot be read now");
	}, 30_000);
});
