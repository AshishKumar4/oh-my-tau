import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { isColdEntry, materializeEntry } from "@oh-my-pi/pi-coding-agent/session/cold-history";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMsg, userMsg } from "../utilities";

function toolResult(toolCallId: string, text: string) {
	return {
		role: "toolResult" as const,
		toolCallId,
		toolName: "bash",
		content: [{ type: "text" as const, text }],
		details: { output: text },
		isError: false,
		timestamp: Date.now(),
	};
}

/** The entries exactly as the session file holds them, by id. */
function entriesOnDisk(sessionFile: string): Map<string, string> {
	const lines = fs.readFileSync(sessionFile, "utf8").split("\n");
	const byId = new Map<string, string>();
	for (const line of lines) {
		if (!line.startsWith("{")) continue;
		const entry: SessionEntry = JSON.parse(line);
		if (entry.type !== "message" && entry.type !== "custom" && entry.type !== "compaction") continue;
		byId.set(entry.id, JSON.stringify(entry));
	}
	return byId;
}

const coldCount = (manager: SessionManager) => manager.getEntriesView().filter(isColdEntry).length;

it("leaves compacted history in the session file and reads it back exactly on every path", async () => {
	await using root = await TempDir.create("@pi-cold-history-");
	const writer = SessionManager.create(root.path(), path.join(root.path(), "sessions"));
	const sessionFile = writer.getSessionFile()!;
	const users: string[] = [];
	const replies: string[] = [];
	for (let turn = 0; turn < 40; turn++) {
		users.push(writer.appendMessage(userMsg(`turn ${turn}`)));
		replies.push(writer.appendMessage(assistantMsg(`answer ${turn} ${"a".repeat(2000)}`)));
		writer.appendMessage(toolResult(`call-${turn}`, `output ${turn} ${"o".repeat(4000)}`));
		writer.appendCustomEntry("tool_execution_start", { toolCallId: `call-${turn}`, toolName: "bash" });
		if (turn === 35) writer.appendCompaction("summary of turns 0-29", undefined, users[30]!, 1000);
	}
	await writer.flush();

	// The live session leaves what the compaction replaced on disk and keeps the rest.
	const writerEntry = (id: string) => writer.getEntry(id)!;
	expect(isColdEntry(writerEntry(replies[0]!))).toBe(true);
	expect(isColdEntry(writerEntry(replies[29]!))).toBe(true);
	expect(isColdEntry(writerEntry(replies[30]!))).toBe(false);
	expect(isColdEntry(writerEntry(replies[39]!))).toBe(false);
	const expectedContext = JSON.stringify(writer.buildSessionContext().messages);
	await writer.close();

	// A resume does the same, and building the model context reads nothing back.
	const reader = await SessionManager.open(sessionFile);
	const cold = coldCount(reader);
	expect(cold).toBeGreaterThanOrEqual(90);
	expect(JSON.stringify(reader.buildSessionContext().messages)).toBe(expectedContext);
	expect(coldCount(reader)).toBe(cold);

	// Detached copies match the file without warming anything.
	const onDisk = entriesOnDisk(sessionFile);
	for (const entry of reader.getEntriesView()) {
		const line = onDisk.get(entry.id);
		if (line) expect(JSON.stringify(materializeEntry(entry))).toBe(line);
	}
	expect(coldCount(reader)).toBe(cold);

	// Reading a cold entry directly gives the same value, and an edit to it survives a full rewrite.
	const early = reader.getEntry(replies[2]!)!;
	expect(JSON.stringify(early)).toBe(onDisk.get(early.id)!);
	expect(isColdEntry(early)).toBe(false);
	const edited = reader.getEntry(replies[5]!)!;
	if (edited.type !== "message" || edited.message.role !== "assistant") throw new Error("expected a reply");
	edited.message.content = [{ type: "text", text: "edited after the fact" }];
	await reader.rewriteEntries();
	const rewritten = entriesOnDisk(sessionFile);
	for (const [id, line] of onDisk) {
		if (id === edited.id) expect(rewritten.get(id)).toContain("edited after the fact");
		else expect(rewritten.get(id)).toBe(line);
	}

	// Moving to an older branch leaves the abandoned turns cold, and its context matches a fully warm read.
	reader.branch(users[10]!);
	expect(isColdEntry(reader.getEntry(replies[39]!)!)).toBe(true);
	const branchContext = JSON.stringify(reader.buildSessionContext().messages);
	for (const entry of reader.getEntriesView()) JSON.stringify(entry);
	expect(coldCount(reader)).toBe(0);
	expect(JSON.stringify(reader.buildSessionContext().messages)).toBe(branchContext);
	await reader.close();

	const reopened = await SessionManager.open(sessionFile);
	const reread = reopened.getEntry(replies[5]!)!;
	expect(JSON.stringify(reread)).toContain("edited after the fact");
	await reopened.close();
});
