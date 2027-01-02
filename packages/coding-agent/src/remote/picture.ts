/**
 * Pictures for an app's screen: one an agent read or a user sent has megabytes, and a preview some ten kilobytes. The
 * computer makes it as small as the app shows it, so that a far line brings it with the words around it.
 */
import * as fs from "node:fs";
import { getBlobsDir, isRecord } from "@oh-my-pi/pi-utils";
import { parseBlobRef } from "@oh-my-pi/pi-ai/utils/blob-ref";
import { BlobStore } from "../session/blob-store";

type Json = Record<string, unknown>;

/** What a client gets: WebP, base64. */
export interface Picture {
	mimeType: "image/webp";
	data: string;
}

/** A picture's longer side, in pixels: a stamp at least, and no more than a large screen has. */
const LEAST = 64;
const MOST = 4096;
const QUALITY = 78;
/** What is read at the most: a photo of 64 megapixels, which takes a quarter of a gigabyte while it is made small. */
const MOST_BYTES = 64 * 1024 * 1024;
const MOST_PIXELS = 64 * 1024 * 1024;
const TOO_LARGE = "It is too large to show";

let turn: Promise<unknown> = Promise.resolve();

/**
 * One after the other, whoever asks: the computer has other work, and each can take much memory. `bytes` finds and reads
 * the picture in its turn too, so that those that wait hold nothing.
 */
export function drawPicture(bytes: () => Promise<Uint8Array>, most: number): Promise<Picture> {
	const made = turn.then(async () => smaller(await bytes(), most));
	turn = made.catch(() => undefined);
	return made;
}

/** `bytes`, a picture, with its longer side at most `most` pixels, and never larger than it is. */
async function smaller(bytes: Uint8Array, most: number): Promise<Picture> {
	const no = (error: { code?: string }) => {
		throw new Error(error.code === "ERR_IMAGE_TOO_MANY_PIXELS" ? TOO_LARGE : "It is not a picture");
	};
	// Its head alone tells its size, before anything of it takes memory.
	const { width, height } = await new Bun.Image(bytes).metadata().catch(no);
	if (width * height > MOST_PIXELS) throw new Error(TOO_LARGE);
	const scale = Math.min(1, Math.min(MOST, Math.max(LEAST, most)) / Math.max(width, height));
	const size = [width, height].map(side => Math.max(1, Math.round(side * scale))) as [number, number];
	const picture = new Bun.Image(bytes, { maxPixels: MOST_PIXELS }).resize(...size).webp({ quality: QUALITY });
	return { mimeType: "image/webp", data: (await picture.bytes().catch(no)).toBase64() };
}

/** The bytes of the `index`th picture of a whole entry, as its transcript has it. */
export async function pictureIn(entry: Json, index: number): Promise<Uint8Array> {
	const { message } = entry;
	const blocks = isRecord(message) && Array.isArray(message.content) ? message.content.filter(isRecord) : [];
	const data = blocks.filter(({ type }) => type === "image")[index]?.data;
	if (typeof data !== "string") throw new Error("There is no such picture");
	const hash = parseBlobRef(data);
	if (!hash) return Buffer.from(data, "base64");
	const bytes = await new BlobStore(getBlobsDir()).get(hash);
	if (!bytes) throw new Error("It is not on this computer any more");
	return bytes;
}

/** The bytes of the file at `where`, if it can be a picture. */
export async function pictureAt(where: string): Promise<Uint8Array> {
	const facts = await fs.promises.stat(where);
	if (!facts.isFile()) throw new Error("It is not a file");
	if (facts.size > MOST_BYTES) throw new Error(TOO_LARGE);
	return fs.promises.readFile(where);
}
