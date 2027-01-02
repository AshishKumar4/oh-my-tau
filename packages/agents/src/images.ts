/** Pictures among content parts, as pi, omp, MCP and Omoi Agent keep them: `{type: "image", data, mimeType}`. */
import * as fs from "node:fs";
import { type } from "@oh-my-pi/omptype";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { isEnoent } from "@oh-my-pi/pi-utils";

const imagePart = type({ type: "'image'", data: "string", mimeType: "string" });

export function imageParts(content: unknown): ImageContent[] {
	if (!Array.isArray(content)) return [];
	return content.flatMap(part => {
		const image = imagePart(part);
		return image instanceof type.errors
			? []
			: [{ type: "image" as const, data: image.data, mimeType: image.mimeType }];
	});
}

/**
 * The picture in the file at `file`, read now; none when it is gone. Read at once, so that it is told in its place among
 * the events around it.
 */
export function imageFile(file: string): ImageContent | undefined {
	let bytes: Buffer;
	try {
		bytes = fs.readFileSync(file);
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	return { type: "image", data: bytes.toString("base64"), mimeType: Bun.file(file).type };
}
