import { expect, it } from "bun:test";
import * as path from "node:path";
import type { AssistantRetryRecovery } from "@oh-my-pi/pi-ai";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-history";
import { RETRY_RECOVERY_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/session/retry-marks";
import { loadSessionMessagesReadOnly } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMsg, userMsg } from "../utilities";

const recovered: AssistantRetryRecovery = {
	kind: "auto-retry",
	status: "superseded",
	attempt: 1,
	recovery: "plain",
	note: "retried",
};

function markOf(manager: SessionManager, id: string): AssistantRetryRecovery | undefined {
	const entry = manager.getEntry(id);
	return entry?.type === "message" && entry.message.role === "assistant" ? entry.message.retryRecovery : undefined;
}

it("carries the retry mark of a reply that stays on disk into a branch made at the reply that superseded it", async () => {
	await using root = await TempDir.create("@pi-retry-marks-");
	const sessionDir = path.join(root.path(), "sessions");
	const writer = SessionManager.create(root.path(), sessionDir);
	const sessionFile = writer.getSessionFile()!;
	writer.appendMessage(userMsg("start"));
	const failed = writer.appendMessage({ ...assistantMsg("half an answer"), stopReason: "error", errorMessage: "503" });
	const reply = writer.appendMessage(assistantMsg("the whole answer"));
	writer.appendCustomEntry(RETRY_RECOVERY_ENTRY_TYPE, { marks: [{ entryId: failed, retryRecovery: recovered }] });
	const later = writer.appendMessage(userMsg("later"));
	writer.appendMessage(assistantMsg("later answer"));
	writer.appendCompaction("summary", undefined, later, 1000);
	await writer.close();

	const reader = await SessionManager.open(sessionFile, sessionDir);
	expect(isColdEntry(reader.getEntry(failed)!)).toBe(true);
	expect(markOf(reader, failed)).toEqual(recovered);
	const branchFile = reader.createBranchedSession(reply)!;
	await reader.close();

	const branch = await SessionManager.open(branchFile, sessionDir);
	expect(markOf(branch, failed)).toEqual(recovered);
	await branch.close();
});

it("tells watchers of a reply a retry marked live, and the read-only transcript knows the mark", async () => {
	await using root = await TempDir.create("@pi-retry-marks-");
	const sessionDir = path.join(root.path(), "sessions");
	const manager = SessionManager.create(root.path(), sessionDir);
	const sessionFile = manager.getSessionFile()!;
	manager.appendMessage(userMsg("start"));
	const failed = manager.appendMessage({ ...assistantMsg("half an answer"), stopReason: "error", errorMessage: "503" });
	manager.appendMessage(assistantMsg("the whole answer"));
	const revision = manager.memoryOnlyRevision;
	manager.appendCustomEntry(RETRY_RECOVERY_ENTRY_TYPE, { marks: [{ entryId: failed, retryRecovery: recovered }] });
	expect(manager.memoryOnlyChangesSince(revision).map(entry => entry.id)).toEqual([failed]);
	await manager.close();

	const transcript = await loadSessionMessagesReadOnly(sessionFile);
	const reply = transcript.find(message => message.role === "assistant" && message.stopReason === "error");
	expect(reply?.role === "assistant" && reply.retryRecovery).toEqual(recovered);
});
