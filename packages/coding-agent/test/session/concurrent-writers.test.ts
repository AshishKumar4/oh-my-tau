import { expect, it } from "bun:test";
import * as path from "node:path";
import { blankToolResult } from "@oh-my-pi/pi-agent-core/compaction";
import { PRUNE_ENTRY_TYPE, RETRY_RECOVERY_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/session/entry-marks";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	MemorySessionStorage,
	type SessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMsg, userMsg } from "../utilities";
import { useOwnAgentDir } from "../helpers/own-agent-dir";

useOwnAgentDir("@pi-concurrent-writers-agent-");

// Two managers on one journal: what one writes, the other's next rewrite keeps as a load would read it.
// On files both hold the claim of their process; in memory there is no claim at all.

interface Journal {
	storage: SessionStorage;
	sessionFile: string;
	sessionDir: string;
	reply: string;
	result: string;
	later: string;
}

async function journal(root: string, kind: "file" | "memory"): Promise<Journal> {
	const storage = kind === "file" ? new FileSessionStorage() : new MemorySessionStorage();
	const sessionDir = kind === "file" ? path.join(root, "sessions") : "/memory";
	const writer = SessionManager.create(root, sessionDir, storage);
	writer.appendMessage(userMsg("start"));
	const reply = writer.appendMessage(assistantMsg("the first answer"));
	const result = writer.appendMessage({
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "bash",
		content: [{ type: "text", text: "line of output\n".repeat(50) }],
		details: { exitCode: 0 },
		isError: false,
		timestamp: Date.now(),
	});
	const later = writer.appendMessage(userMsg("later"));
	writer.appendMessage(assistantMsg("later answer"));
	await writer.flush();
	const sessionFile = writer.getSessionFile()!;
	await writer.close();
	return { storage, sessionFile, sessionDir, reply, result, later };
}

const open = (at: Journal) => SessionManager.open(at.sessionFile, at.sessionDir, at.storage);

for (const kind of ["file", "memory"] as const) {
	it(`applies the prune and retry marks another writer added when it adopts them (${kind})`, async () => {
		await using root = await TempDir.create("@pi-concurrent-marks-");
		const at = await journal(root.path(), kind);
		const first = await open(at);
		const second = await open(at);
		const notice = "[Output truncated - 50 lines]";
		const result = second.getEntry(at.result);
		if (result?.type !== "message" || result.message.role !== "toolResult") throw new Error("expected a result");
		blankToolResult(result.message, notice, 1_790_000_000_000);
		second.appendCustomEntry(PRUNE_ENTRY_TYPE, {
			marks: [{ entryId: at.result, notice, prunedAt: 1_790_000_000_000 }],
		});
		const recovered = {
			kind: "auto-retry" as const,
			status: "superseded" as const,
			attempt: 1,
			recovery: "plain" as const,
			note: "retried",
		};
		second.appendCustomEntry(RETRY_RECOVERY_ENTRY_TYPE, { marks: [{ entryId: at.reply, retryRecovery: recovered }] });
		await second.flush();
		await second.close();

		// The first writer rewrites: it meets the entries the second appended and keeps them, marks and all.
		await first.rewriteEntries();
		const fresh = await open(at);
		expect(JSON.stringify(first.buildSessionContext())).toBe(JSON.stringify(fresh.buildSessionContext()));
		expect(JSON.stringify(first.getEntry(at.result))).toContain(notice);
		expect(JSON.stringify(first.getEntry(at.reply))).toContain('"retryRecovery"');
		await fresh.close();
		await first.close();
	});
}
