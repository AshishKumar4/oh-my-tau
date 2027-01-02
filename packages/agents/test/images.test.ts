import { describe, expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { imageFile } from "../src/images";

describe("a picture an agent looked at or made", () => {
	it("is read from its file, and is none once the file is gone", async () => {
		await using dir = await TempDir.create("@images-");
		await Bun.write(dir.join("seen.png"), Buffer.from("aGk=", "base64"));
		expect(imageFile(dir.join("seen.png"))).toEqual({ type: "image", data: "aGk=", mimeType: "image/png" });
		expect(imageFile(dir.join("gone.png"))).toBeUndefined();
	});
});
