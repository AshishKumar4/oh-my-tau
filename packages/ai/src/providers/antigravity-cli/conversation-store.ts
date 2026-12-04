/** Paths of agy's per-conversation records, and removal of the ones an OMP host created. */
import * as fs from "node:fs/promises";
import * as path from "node:path";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Store path of a validated ACP conversation UUID; never accepts path components. */
export function conversationStorePath(geminiDir: string, id: string): string {
	if (!UUID.test(id)) throw new Error("Invalid Antigravity CLI conversation id");
	return path.join(geminiDir, "antigravity-cli", "conversations", `${id}.db`);
}

/** Path of agy's per-call log for a validated conversation UUID: one JSON record per line. */
export function conversationCallLogPath(geminiDir: string, id: string): string {
	if (!UUID.test(id)) throw new Error("Invalid Antigravity CLI conversation id");
	return path.join(geminiDir, "antigravity-cli", "brain", id, ".system_generated", "logs", "transcript_full.jsonl");
}

/** Remove only the validated conversation's store and per-conversation artifacts. */
export async function deleteConversation(geminiDir: string, id: string): Promise<void> {
	const store = conversationStorePath(geminiDir, id);
	const appDir = path.join(geminiDir, "antigravity-cli");
	await Promise.all([
		...["", "-wal", "-shm", ".checkpoints"].map(suffix => fs.rm(`${store}${suffix}`, { force: true })),
		fs.rm(path.join(appDir, "brain", id), { recursive: true, force: true }),
		fs.rm(path.join(appDir, "annotations", `${id}.pbtxt`), { force: true }),
	]);
}
