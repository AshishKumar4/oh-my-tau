/**
 * Pictures as an app asks for them, of `omp remote stdio`: one an agent read, kept beside the conversation as every
 * session keeps it, and one in a file. Each comes as small as it is asked for, and one that is gone says so.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { getBlobsDir, TempDir } from "@oh-my-pi/pi-utils";
import { BlobStore } from "../../src/session/blob-store";
import { OpenSession } from "../../src/remote/open-session";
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
async function seen(picture: Frame): Promise<(string | number)[]> {
	const { format, width, height } = await new Bun.Image(Buffer.from(String(picture.data), "base64")).metadata();
	return [String(picture.mimeType), format, width, height];
}

describe("pictures", () => {
	it("come of an agent's read as small as they show, each, and without bytes once those are gone", async () => {
		using home = TempDir.createSync("@omoi-pictures-");
		const [wide, high] = [await screenshot(1600, 1000), await screenshot(300, 900)];
		const store = new BlobStore(getBlobsDir());
		const refs = [(await store.put(Buffer.from(wide))).ref, `blob:sha256:${"0".repeat(64)}`];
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
					image(refs[0]!),
					image(Buffer.from(high).toString("base64")),
					image(refs[1]!),
				],
			},
		};
		const file = home.join("main.jsonl");
		fs.writeFileSync(
			file,
			`${JSON.stringify({ type: "session", version: 3, id: "conversation-a", timestamp: entry.timestamp, cwd: home.path() })}\n${JSON.stringify(entry)}\n`,
		);
		const room = {
			pid: 2 ** 22 + 99,
			project: home.path(),
			sessionFile: file,
			sessionId: "conversation-a",
			status: "running" as const,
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
		open.receive({ type: "get_entry", id: "small", entryId: "r1", pictures: 480 });
		const answer = await until(() => frames.find(frame => frame.id === "small"), "the pictures");
		const { content } = (answer.data as { entry: { message: { content: Frame[] } } }).entry.message;
		expect(content[0]).toMatchObject({ type: "text", text: "Read a picture" });
		expect(await seen(content[1]!)).toEqual(["image/webp", "webp", 480, 300]);
		// Never larger than it is, and its longer side counts.
		expect(await seen(content[2]!)).toEqual(["image/webp", "webp", 160, 480]);
		expect(content[3]).toEqual({ type: "image", mimeType: "image/png" });
		open.close();
	}, 20_000);

	it("come of a file, and what is none says so", async () => {
		await using home = new Home();
		fs.mkdirSync(home.path("work"));
		fs.writeFileSync(home.path("work/chart.png"), await screenshot(900, 600));
		fs.writeFileSync(home.path("work/notes.md"), "# Notes\n");
		await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
		const ready = await wire.next(frame => frame.t === "ready");
		expect(ready.features).toContain("pictures");
		const shown = await wire.ask("picture", { path: "chart.png", base: home.path("work"), most: 300 });
		expect(await seen(shown.data as Frame)).toEqual(["image/webp", "webp", 300, 200]);
		// Asked larger than it is, it comes as it is.
		expect(await seen((await wire.ask("picture", { path: "~/work/chart.png", most: 2_000 })).data as Frame)).toEqual([
			"image/webp",
			"webp",
			900,
			600,
		]);
		expect((await wire.ask("picture", { path: "~/work/notes.md", most: 300 })).error).toBe("It is not a picture");
		expect((await wire.ask("picture", { path: "~/work", most: 300 })).error).toBe("It is not a file");
		expect((await wire.ask("picture", { path: "~/work/gone.png", most: 300 })).error).toBe("Nothing is at this path");
	}, 30_000);
});
