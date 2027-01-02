import { expect, it } from "bun:test";
import * as path from "node:path";
import { blankToolResult } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantRetryRecovery } from "@oh-my-pi/pi-ai";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-history";
import { PRUNE_ENTRY_TYPE, RETRY_RECOVERY_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/session/entry-marks";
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
	await using root = await TempDir.create("@pi-entry-marks-");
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
	expect(markOf(reader, failed)).toEqual(recovered);
	const branchFile = reader.createBranchedSession(reply)!;
	await reader.close();

	const branch = await SessionManager.open(branchFile, sessionDir);
	expect(markOf(branch, failed)).toEqual(recovered);
	await branch.close();
});

it("tells watchers of a reply a retry marked live, and the read-only transcript knows the mark", async () => {
	await using root = await TempDir.create("@pi-entry-marks-");
	const sessionDir = path.join(root.path(), "sessions");
	const manager = SessionManager.create(root.path(), sessionDir);
	const sessionFile = manager.getSessionFile()!;
	manager.appendMessage(userMsg("start"));
	const failed = manager.appendMessage({
		...assistantMsg("half an answer"),
		stopReason: "error",
		errorMessage: "503",
	});
	manager.appendMessage(assistantMsg("the whole answer"));
	const revision = manager.memoryOnlyRevision;
	manager.appendCustomEntry(RETRY_RECOVERY_ENTRY_TYPE, { marks: [{ entryId: failed, retryRecovery: recovered }] });
	expect(manager.memoryOnlyChangesSince(revision).map(entry => entry.id)).toEqual([failed]);
	await manager.close();

	const transcript = await loadSessionMessagesReadOnly(sessionFile);
	const reply = transcript.find(message => message.role === "assistant" && message.stopReason === "error");
	expect(reply?.role === "assistant" && reply.retryRecovery).toEqual(recovered);
});

it("reads a pruned result as its notice once its entry leaves the output on disk, and in a branch", async () => {
	await using root = await TempDir.create("@pi-entry-marks-");
	const sessionDir = path.join(root.path(), "sessions");
	const writer = SessionManager.create(root.path(), sessionDir);
	const sessionFile = writer.getSessionFile()!;
	writer.appendMessage(userMsg("start"));
	writer.appendMessage(assistantMsg("reading"));
	const output = `${"line of output\n".repeat(2000)}`;
	const result = writer.appendMessage({
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "bash",
		content: [{ type: "text", text: output }],
		details: { exitCode: 0 },
		isError: false,
		timestamp: Date.now(),
	});
	const reply = writer.appendMessage(assistantMsg("read it"));
	const notice = "[Output truncated - 1234 tokens]";
	const entry = writer.getEntry(result);
	if (entry?.type !== "message" || entry.message.role !== "toolResult") throw new Error("expected a tool result");
	blankToolResult(entry.message, notice, 1_790_000_000_000);
	writer.appendCustomEntry(PRUNE_ENTRY_TYPE, { marks: [{ entryId: result, notice, prunedAt: 1_790_000_000_000 }] });
	const later = writer.appendMessage(userMsg("later"));
	writer.appendMessage(assistantMsg("later answer"));
	writer.appendCompaction("summary", undefined, later, 1000);
	await writer.close();

	const textOf = (manager: SessionManager) => {
		const read = manager.getEntry(result);
		return read?.type === "message" && read.message.role === "toolResult" ? JSON.stringify(read.message.content) : "";
	};
	const reader = await SessionManager.open(sessionFile, sessionDir);
	// Its mark changed it in memory, so it is not its line: it stays in memory, the notice and not the output.
	expect(isColdEntry(reader.getEntry(result)!)).toBe(false);
	expect(textOf(reader)).toBe(JSON.stringify([{ type: "text", text: notice }]));
	expect(JSON.stringify(reader.getEntry(result))).not.toContain("line of output");
	const branchFile = reader.createBranchedSession(reply)!;
	await reader.close();

	const branch = await SessionManager.open(branchFile, sessionDir);
	expect(textOf(branch)).toBe(JSON.stringify([{ type: "text", text: notice }]));
	await branch.close();
});

it("gives a fork of the file the model context of the session it forks, marks applied", async () => {
	await using root = await TempDir.create("@pi-entry-marks-");
	const sessionDir = path.join(root.path(), "sessions");
	const writer = SessionManager.create(root.path(), sessionDir);
	const sessionFile = writer.getSessionFile()!;
	writer.appendMessage(userMsg("start"));
	const failed = writer.appendMessage({ ...assistantMsg("half an answer"), stopReason: "error", errorMessage: "503" });
	writer.appendMessage(assistantMsg("reading"));
	const result = writer.appendMessage({
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "bash",
		content: [{ type: "text", text: "line of output\n".repeat(200) }],
		isError: false,
		timestamp: Date.now(),
	});
	writer.appendMessage(assistantMsg("read it"));
	writer.appendCustomEntry(RETRY_RECOVERY_ENTRY_TYPE, { marks: [{ entryId: failed, retryRecovery: recovered }] });
	writer.appendCustomEntry(PRUNE_ENTRY_TYPE, {
		marks: [{ entryId: result, notice: "[Output truncated - 1234 tokens]", prunedAt: 1_790_000_000_000 }],
	});
	await writer.close();

	const parent = await SessionManager.open(sessionFile, sessionDir);
	const fork = await SessionManager.forkFrom(sessionFile, root.path(), sessionDir);
	const context = (manager: SessionManager) => JSON.stringify(manager.buildSessionContext().messages);
	expect(context(fork)).toBe(context(parent));
	expect(context(fork)).toContain("[Output truncated - 1234 tokens]");
	expect(context(fork)).not.toContain("half an answer");
	await fork.close();
	await parent.close();
});
