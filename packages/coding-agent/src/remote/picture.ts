/**
 * Pictures for an app's screen: one an agent read or a user sent has megabytes, and a preview some ten kilobytes. The
 * computer makes it as small as the app shows it, so that a far line brings it with the words around it.
 */
import * as fs from "node:fs";
import { getBlobsDir, isRecord } from "@oh-my-pi/pi-utils";
import { BlobStore, resolveImageData } from "../session/blob-store";

type Json = Record<string, unknown>;

/** A picture's longer side, in pixels: a stamp at least, and no more than a large screen has. */
const LEAST = 64;
const MOST = 4096;
const QUALITY = 78;
/** A file larger than this is not read to show it. */
const MOST_BYTES = 128 * 1024 * 1024;

/** `bytes`, a picture, with its longer side at most `most` pixels; fails for what is no picture. */
async function smaller(bytes: Uint8Array, most: number): Promise<{ mimeType: string; data: string }> {
	const { width, height } = await new Bun.Image(bytes).metadata();
	const scale = Math.min(1, Math.min(MOST, Math.max(LEAST, most)) / Math.max(width, height));
	const size = [width, height].map(side => Math.max(1, Math.round(side * scale))) as [number, number];
	const small = await new Bun.Image(bytes)
		.resize(...size)
		.webp({ quality: QUALITY })
		.bytes();
	return { mimeType: "image/webp", data: small.toBase64() };
}

/** `entry` with its pictures made as small as `most` says; one that cannot be read has no `data`. */
export async function withPictures(entry: Json, most: number): Promise<Json> {
	const { message } = entry;
	if (!isRecord(message) || !Array.isArray(message.content)) return entry;
	const store = new BlobStore(getBlobsDir());
	const content: unknown[] = [];
	// One after the other: an entry can have many, and the computer has other work.
	for (const block of message.content) {
		if (!isRecord(block) || block.type !== "image" || typeof block.data !== "string") content.push(block);
		else {
			const bytes = Buffer.from(await resolveImageData(store, block.data), "base64");
			content.push({ ...block, data: undefined, ...(await smaller(bytes, most).catch(() => undefined)) });
		}
	}
	return { ...entry, message: { ...message, content } };
}

/** The picture in the file at `where`. */
export async function pictureAt(where: string, most: number): Promise<{ mimeType: string; data: string }> {
	const facts = await fs.promises.stat(where);
	if (!facts.isFile()) throw new Error("It is not a file");
	if (facts.size > MOST_BYTES) throw new Error("It is too large to show");
	const bytes = await fs.promises.readFile(where);
	return smaller(bytes, most).catch(() => {
		throw new Error("It is not a picture");
	});
}
