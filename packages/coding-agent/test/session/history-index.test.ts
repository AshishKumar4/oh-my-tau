import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-history";
import { historyIndexPath } from "@oh-my-pi/pi-coding-agent/session/history-index";
import { loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMsg, userMsg } from "../utilities";

/** Output of one tool call: long enough that a session of some dozens of them is a long one to load. */
const OUTPUT_BYTES = 160_000;

function toolCallReply(turn: number) {
	const reply = assistantMsg(`answer ${turn} ${"a".repeat(1500)}`);
	return {
		...reply,
		content: [
			{ type: "thinking" as const, thinking: `thinking ${turn} "quoted" \\ back\nslash ✓` },
			...reply.content,
			{ type: "toolCall" as const, id: `call-${turn}`, name: "bash", arguments: { command: `echo ${turn}` } },
		],
		stopReason: "toolUse" as const,
	};
}

function toolResult(turn: number, toolName = "bash", details: unknown = { exitCode: 0, turn }) {
	return {
		role: "toolResult" as const,
		toolCallId: `call-${turn}`,
		toolName,
		content: [{ type: "text" as const, text: `output ${turn} {"not":"json"} \\" ${"o".repeat(OUTPUT_BYTES)}` }],
		details,
		isError: false,
		timestamp: Date.now(),
	};
}

interface LongSession {
	sessionFile: string;
	writer: SessionManager;
	users: string[];
	replies: string[];
	checkpoint: string;
}

/**
 * A session over the size that loads cold: turns of tool work, notices, side entries, subagent and checkpoint
 * results, a rewind that leaves a branch behind, labels, and two compactions, the last near its end.
 */
function writeLongSession(root: string): LongSession {
	const writer = SessionManager.create(root, path.join(root, "sessions"));
	const sessionFile = writer.getSessionFile()!;
	const users: string[] = [];
	const replies: string[] = [];
	let checkpoint = "";
	writer.appendModelChange("anthropic/test");
	for (let turn = 0; turn < 64; turn++) {
		users.push(writer.appendMessage(userMsg(`turn ${turn}`)));
		replies.push(writer.appendMessage(toolCallReply(turn)));
		writer.appendMessage(toolResult(turn));
		if (turn % 7 === 0) {
			writer.appendCustomMessageEntry("job-notice", `job ${turn} finished ${"n".repeat(2000)}`, true, { turn });
			writer.appendCustomEntry("todo_hud_state", { items: [`item ${turn}`] });
			writer.appendThinkingLevelChange(turn % 2 === 0 ? "high" : "low");
			writer.appendLabelChange(users[turn]!, `label ${turn}`);
		}
		if (turn === 12) {
			writer.appendMessage(
				toolResult(turn, "task", { usage: assistantMsg("").usage, results: [{ output: "sub" }] }),
			);
			checkpoint = writer.appendMessage(toolResult(turn, "checkpoint", { startedAt: "2026-01-01T00:00:00.000Z" }));
		}
		if (turn === 40) writer.branch(users[36]!);
		if (turn === 30) writer.appendCompaction("summary of turns 0-24", undefined, users[25]!, 1000);
	}
	writer.appendCompaction("summary of turns 0-61", undefined, users[62]!, 2000);
	writer.appendMessage(userMsg("after the compaction"));
	writer.appendMessage(assistantMsg("the newest reply"));
	return { sessionFile, writer, users, replies, checkpoint };
}

const coldCount = (manager: SessionManager) => manager.getEntriesView().filter(isColdEntry).length;

/** Bytes this process has read through system calls, cached or not. */
function bytesRead(): number {
	const io = fs.readFileSync("/proc/self/io", "utf8");
	return Number(/^rchar: (\d+)$/m.exec(io)![1]);
}

/** What a reader of the session gets from every way of asking for its history. */
function readings(manager: SessionManager) {
	return {
		leaf: manager.getLeafId(),
		branch: manager.getBranch().map(entry => entry.id),
		context: JSON.stringify(manager.buildSessionContext().messages),
		usage: manager.getUsageStatistics(),
		tree: JSON.stringify(manager.getTree()),
		entries: JSON.stringify(manager.getEntriesView()),
	};
}

it("opens a long session from the skeletons of its history and reads it as it was written", async () => {
	await using root = await TempDir.create("@pi-history-index-");
	const { sessionFile, writer, replies, checkpoint } = writeLongSession(root.path());
	await writer.flush();
	expect(fs.statSync(sessionFile).size).toBeGreaterThan(10 * 1024 * 1024);
	const written = readings(writer);
	await writer.close();

	for (const pass of ["walked", "indexed"]) {
		const reader = await SessionManager.open(sessionFile);
		// History before the last compaction stays on disk, what the model reads does not, nor checkpoint state.
		expect(isColdEntry(reader.getEntry(replies[3]!)!)).toBe(true);
		expect(isColdEntry(reader.getEntry(replies[63]!)!)).toBe(false);
		expect(isColdEntry(reader.getEntry(checkpoint)!)).toBe(false);
		const cold = coldCount(reader);
		expect(cold).toBeGreaterThan(100);
		expect(JSON.stringify(reader.buildSessionContext().messages)).toBe(written.context);
		expect(coldCount(reader)).toBe(cold);
		expect(readings(reader)).toEqual(written);
		if (pass === "walked") await reader.writeHistoryIndex();
		await reader.close();
	}
	expect(fs.existsSync(historyIndexPath(sessionFile)!)).toBe(true);
});

it("opens a long session again from its index and the history the model reads, not the payloads before", async () => {
	await using root = await TempDir.create("@pi-history-index-read-");
	const { sessionFile, writer } = writeLongSession(root.path());
	await writer.close();
	const first = await SessionManager.open(sessionFile);
	await first.writeHistoryIndex();
	await first.close();
	const size = fs.statSync(sessionFile).size;

	const before = bytesRead();
	const reader = await SessionManager.open(sessionFile);
	const read = bytesRead() - before;
	expect(read).toBeLessThan(size * 0.25);
	expect(JSON.stringify(reader.buildSessionContext().messages)).toContain("the newest reply");
	await reader.close();
});

it("reads the file as it is when its index no longer describes it", async () => {
	await using root = await TempDir.create("@pi-history-index-stale-");
	const { sessionFile, writer, replies, users } = writeLongSession(root.path());
	await writer.close();
	const indexFile = historyIndexPath(sessionFile)!;
	const indexAgain = async () => {
		fs.rmSync(indexFile, { force: true });
		const manager = await SessionManager.open(sessionFile);
		await manager.writeHistoryIndex();
		await manager.close();
		expect(fs.existsSync(indexFile)).toBe(true);
	};

	// Lines another writer, one that knows no index, appends after it are read.
	await indexAgain();
	const lastLine = fs.readFileSync(sessionFile, "utf8").trimEnd().split("\n").at(-1)!;
	const appended = { ...JSON.parse(lastLine), id: "appended1", parentId: JSON.parse(lastLine).id };
	appended.message = assistantMsg("appended by another writer");
	fs.appendFileSync(sessionFile, `${JSON.stringify(appended)}\n`);
	let reader = await SessionManager.open(sessionFile);
	expect(reader.getLeafId()).toBe("appended1");
	expect(JSON.stringify(reader.buildSessionContext().messages)).toContain("appended by another writer");

	// A full rewrite publishes another file: an early entry edited there reads as edited.
	const edited = reader.getEntry(replies[4]!)!;
	if (edited.type !== "message" || edited.message.role !== "assistant") throw new Error("expected a reply");
	edited.message.content = [{ type: "text", text: "edited in a rewrite" }];
	await reader.rewriteEntries();
	await reader.close();
	reader = await SessionManager.open(sessionFile);
	expect(JSON.stringify(reader.getEntry(replies[4]!))).toContain("edited in a rewrite");
	await reader.close();

	// The same file changed in place since the index was written, at the same size.
	await indexAgain();
	const text = fs.readFileSync(sessionFile, "utf8");
	fs.writeFileSync(sessionFile, text.replace(`"turn 5"`, `"turn X"`));
	reader = await SessionManager.open(sessionFile);
	expect(JSON.stringify(reader.getEntry(users[5]!))).toContain("turn X");
	await reader.close();

	// One that is not an index at all.
	fs.writeFileSync(indexFile, "not an index\n[1,2,3]\n");
	reader = await SessionManager.open(sessionFile);
	expect(readings(reader).branch.at(-1)).toBe("appended1");
	await reader.close();
});

it("leaves the session file as it was: a reader without the index reads all of it", async () => {
	await using root = await TempDir.create("@pi-history-index-file-");
	const { sessionFile, writer } = writeLongSession(root.path());
	await writer.close();
	const bytes = fs.readFileSync(sessionFile);
	const reader = await SessionManager.open(sessionFile);
	await reader.writeHistoryIndex();
	await reader.close();
	expect(fs.readFileSync(sessionFile).equals(bytes)).toBe(true);
	// The index lives with the session's other files, where moving or deleting the session takes it along.
	expect(path.dirname(historyIndexPath(sessionFile)!)).toBe(sessionFile.slice(0, -".jsonl".length));
});

/** Ways a line goes bad: the same edit lands in a payload left on disk, or in the fields kept in memory. */
const CORRUPTIONS: Record<string, { payload: (line: string) => string; kept: (line: string) => string }> = {
	"a bad escape": {
		payload: line => line.replace('"text":"', '"text":"\\q'),
		kept: line => line.replace('"timestamp":"', '"timestamp":"\\q'),
	},
	"unbalanced braces": {
		payload: line => line.replace('"content":[{', '"content":[[{'),
		kept: line => line.replace('"message":{', '"message":{{'),
	},
	"a bare invalid number": {
		payload: line => line.replace('"type":"text",', '"type":"text","n":01,'),
		kept: line => line.replace('"message":{', '"message":{"n":01,'),
	},
	"an invalid literal": {
		payload: line => line.replace('"type":"text",', '"type":"text","b":tru,'),
		kept: line => line.replace('"message":{', '"message":{"b":nul,'),
	},
	"NUL bytes from a crash": {
		payload: line => line.replace('"text":"', '"text":"\u0000\u0000'),
		kept: line => line.replace('"timestamp":"', '"timestamp":"\u0000\u0000'),
	},
	"a cut record": {
		payload: line => line.slice(0, line.indexOf('"content":[') + 40),
		kept: line => line.slice(0, line.indexOf('"message":{') + 12),
	},
};

it("opens a long session with a bad record as the full load does, with or without its index", async () => {
	await using root = await TempDir.create("@pi-history-index-bad-");
	const { sessionFile, writer } = writeLongSession(root.path());
	await writer.close();
	const template = fs.readFileSync(sessionFile, "utf8");
	const lines = template.split("\n").slice(0, -1);
	// A tool result in the middle, its output left on disk; the newest reply at the end.
	const middle = lines.findIndex(line => line.includes('"toolCallId":"call-20"') && line.includes('"toolResult"'));
	const last = lines.length - 1;
	let run = 0;
	for (const [name, corruption] of Object.entries(CORRUPTIONS)) {
		for (const part of ["payload", "kept"] as const) {
			for (const at of [middle, last]) {
				for (const indexed of [false, true]) {
					const file = path.join(path.dirname(sessionFile), `case-${run++}.jsonl`);
					fs.writeFileSync(file, template);
					if (indexed) {
						const manager = await SessionManager.open(file);
						await manager.writeHistoryIndex();
						await manager.close();
					}
					const bad = [...lines];
					bad[at] = corruption[part](bad[at]!);
					expect(bad[at]).not.toBe(lines[at]);
					// A crash cuts the last record short without its newline.
					const cutAtEnd = at === last && name === "a cut record";
					fs.writeFileSync(file, `${bad.join("\n")}${cutAtEnd ? "" : "\n"}`);

					const full = await loadSessionFile(file);
					expect(full.malformedRecords).toBeGreaterThan(0);
					const reader = await SessionManager.open(file);
					const label = `${name} in the ${part === "payload" ? "payload" : "kept fields"} of the ${at === last ? "last" : "middle"} line, ${indexed ? "with" : "without"} an index`;
					// Every payload is read, as a reader of all history does: none fails, and all is as the full load read it.
					expect({ label, entries: JSON.stringify(reader.getEntries()) }).toEqual({
						label,
						entries: JSON.stringify(full.entries.slice(1)),
					});
					await reader.close();
				}
			}
		}
	}
}, 180_000);
