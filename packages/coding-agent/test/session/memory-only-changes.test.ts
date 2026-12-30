import { expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistantMsg, userMsg } from "../utilities";

function compactedSession(): { manager: SessionManager; compaction: string } {
	const manager = SessionManager.inMemory();
	const kept = manager.appendMessage(userMsg("question"));
	manager.appendMessage(assistantMsg("answer"));
	const compaction = manager.appendCompaction("Earlier turns", undefined, kept, 1000, { tokensAfter: 100 });
	const entry = manager.getEntry(compaction);
	if (entry?.type !== "compaction") throw new Error("expected a compaction");
	entry.tokensAfter = 250;
	manager.noteMemoryOnlyChange(entry);
	return { manager, compaction };
}

it("reports an entry changed in memory only as it is now, until its history is released or replaced", async () => {
	const { manager, compaction } = compactedSession();
	const [changed] = manager.memoryOnlyChangesSince(0);
	expect(changed?.id).toBe(compaction);
	expect(changed?.type === "compaction" ? changed.tokensAfter : undefined).toBe(250);
	expect(manager.memoryOnlyChangesSince(manager.memoryOnlyRevision)).toEqual([]);

	manager.releaseRetainedEntries();
	expect(manager.memoryOnlyChangesSince(0)).toEqual([]);

	const reset = compactedSession().manager;
	await reset.newSession();
	expect(reset.memoryOnlyChangesSince(0)).toEqual([]);
});
