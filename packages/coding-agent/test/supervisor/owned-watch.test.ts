/** A supervisor reads an owned session on from an entry, not from a place in its file. */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { readConversation } from "@oh-my-pi/pi-coding-agent/session/conversation";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { OwnedWatch } from "@oh-my-pi/pi-coding-agent/supervisor/owned-watch";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";

describe("reading an owned session", () => {
	let dir: TempDir;

	beforeEach(() => {
		dir = TempDir.createSync("@pi-owned-watch-");
	});

	afterEach(() => {
		dir.removeSync();
	});

	it("reads nothing anew from a file written anew shorter, and goes on in a moved one from where it was left", async () => {
		const manager = SessionManager.create(dir.path(), dir.path());
		manager.appendMessage({ role: "user", content: "Hello", timestamp: Date.now() });
		manager.appendMessage(createAssistantMessage("Hello, owner"));
		manager.appendCustomEntry("note", { seen: true });
		await manager.flush();
		const file = manager.getSessionFile()!;

		// Written anew under its name, without its last entry: what was read stays read.
		const rewritten = dir.join("rewritten.jsonl");
		await fs.copyFile(file, rewritten);
		const watch = await OwnedWatch.from(rewritten);
		const lines = (await Bun.file(rewritten).text()).trim().split("\n");
		await Bun.write(rewritten, `${lines.slice(0, -1).join("\n")}\n`);
		expect(await watch.look()).toEqual({ records: [], compacted: false });

		// Moved: the new file is read on after the last record read in the old one.
		const read = (await readConversation(file)).at(-1)!;
		manager.appendMessage({ role: "user", content: "Use tabs.", timestamp: Date.now() });
		manager.appendMessage(createAssistantMessage("Tabs it is."));
		await manager.flush();
		const moved = dir.join("moved.jsonl");
		await fs.copyFile(file, moved);
		const seen = await (await OwnedWatch.from(moved, { after: read.entry, at: read.at })).look();
		expect(seen?.records.map(record => record.text)).toEqual(["Use tabs.", "Tabs it is."]);
	});
});
