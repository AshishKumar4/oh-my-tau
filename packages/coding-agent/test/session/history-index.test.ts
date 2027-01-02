import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { holdsCheckpointState } from "@oh-my-pi/pi-coding-agent/session/checkpoint-entries";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-history";
import { historyIndexPath } from "@oh-my-pi/pi-coding-agent/session/history-index";
import { copySessionArtifacts } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { packSession } from "@oh-my-pi/pi-coding-agent/session/session-transfer";
import { loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMsg, userMsg } from "../utilities";
import { useOwnAgentDir } from "../helpers/own-agent-dir";

useOwnAgentDir("@pi-history-index-agent-");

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
		// Nothing of the history is read at open but checkpoint state; what the model reads is read when it is asked.
		expect(isColdEntry(reader.getEntry(replies[3]!)!)).toBe(true);
		expect(isColdEntry(reader.getEntry(replies[63]!)!)).toBe(true);
		expect(isColdEntry(reader.getEntry(checkpoint)!)).toBe(false);
		expect(JSON.stringify(reader.buildSessionContext().messages)).toBe(written.context);
		expect(isColdEntry(reader.getEntry(replies[63]!)!)).toBe(false);
		// History before the last compaction stays on disk.
		expect(isColdEntry(reader.getEntry(replies[3]!)!)).toBe(true);
		expect(coldCount(reader)).toBeGreaterThan(100);
		expect(readings(reader)).toEqual(written);
		if (pass === "walked") await reader.writeHistoryIndex();
		await reader.close();
	}
	expect(fs.existsSync(historyIndexPath(sessionFile)!)).toBe(true);
});

it("opens a long session again reading its file once and parsing none of its payloads", async () => {
	await using root = await TempDir.create("@pi-history-index-read-");
	const { sessionFile, writer } = writeLongSession(root.path());
	await writer.close();
	const first = await SessionManager.open(sessionFile);
	await first.writeHistoryIndex();
	await first.close();
	const size = fs.statSync(sessionFile).size;

	// The JSON text parsed while the session opens.
	let parsed = 0;
	const parseJson = JSON.parse;
	const spy = spyOn(JSON, "parse").mockImplementation((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
		parsed += text.length;
		return parseJson(text, reviver);
	});
	const before = bytesRead();
	const reader = await SessionManager.open(sessionFile);
	const read = bytesRead() - before;
	spy.mockRestore();
	// The file is read once, each line proven by the index; only skeletons and the index are parsed.
	expect(read).toBeLessThan(size * 1.5);
	expect(parsed).toBeLessThan(size * 0.25);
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

/** Open `sessionFile` once and write its history index. */
async function indexSession(sessionFile: string): Promise<void> {
	const manager = await SessionManager.open(sessionFile);
	await manager.writeHistoryIndex();
	await manager.close();
	expect(fs.existsSync(historyIndexPath(sessionFile)!)).toBe(true);
}

/** The entries as the full loader reads the file, every payload included. */
async function fullyLoaded(sessionFile: string): Promise<string> {
	return JSON.stringify((await loadSessionFile(sessionFile)).entries.slice(1));
}

/** Every file below `directory`, by its path relative to it. */
function filesBelow(directory: string): string[] {
	return fs
		.readdirSync(directory, { recursive: true, encoding: "utf8" })
		.filter(name => fs.statSync(path.join(directory, name)).isFile());
}

it("reads what the file holds after an edit in place of the same length and growth, and a rewrite keeps it", async () => {
	await using root = await TempDir.create("@pi-history-index-edit-");
	const { sessionFile, writer, users, replies } = writeLongSession(root.path());
	await writer.close();
	await indexSession(sessionFile);
	// Another tool edits a kept user turn and an output left on disk in place, then a writer appends.
	const text = fs.readFileSync(sessionFile, "utf8");
	fs.writeFileSync(sessionFile, text.replace('"turn 5"', '"turn X"').replace("output 7 ", "OUTPUT 7 "));
	const lastLine = text.trimEnd().split("\n").at(-1)!;
	const appended = {
		...JSON.parse(lastLine),
		id: "grown001",
		parentId: JSON.parse(lastLine).id,
		message: assistantMsg("grown"),
	};
	fs.appendFileSync(sessionFile, `${JSON.stringify(appended)}\n`);

	const reader = await SessionManager.open(sessionFile);
	expect(JSON.stringify(reader.getEntry(users[5]!))).toContain("turn X");
	expect(JSON.stringify(reader.getEntriesView())).toBe(await fullyLoaded(sessionFile));
	const edited = reader.getEntry(replies[9]!)!;
	if (edited.type !== "message" || edited.message.role !== "assistant") throw new Error("expected a reply");
	edited.message.content = [{ type: "text", text: "edited in memory" }];
	await reader.rewriteEntries();
	await reader.close();
	const rewritten = fs.readFileSync(sessionFile, "utf8");
	expect(rewritten).toContain('"turn X"');
	expect(rewritten).not.toContain('"turn 5"');
	expect(rewritten).toContain("OUTPUT 7 ");
});

it("reads the file as it is whatever character of its index is changed", async () => {
	await using root = await TempDir.create("@pi-history-index-damaged-");
	const { sessionFile, writer } = writeLongSession(root.path());
	await writer.close();
	await indexSession(sessionFile);
	const indexFile = historyIndexPath(sessionFile)!;
	const index = fs.readFileSync(indexFile, "latin1");
	const full = await fullyLoaded(sessionFile);
	const damages = 24;
	for (let damage = 0; damage < damages; damage++) {
		// A character of the same class, so most damage leaves the index JSON.
		let at = Math.floor((index.length * (damage + 0.5)) / damages);
		while (!/[0-9a-z]/.test(index[at]!)) at++;
		const char = index[at]!;
		const other = /[0-9]/.test(char)
			? String((Number(char) + 1) % 10)
			: char === "z"
				? "a"
				: String.fromCharCode(char.charCodeAt(0) + 1);
		fs.writeFileSync(indexFile, `${index.slice(0, at)}${other}${index.slice(at + 1)}`, "latin1");
		const reader = await SessionManager.open(sessionFile);
		expect({ at, entries: JSON.stringify(reader.getEntriesView()) }).toEqual({ at, entries: full });
		await reader.close();
	}
	// Not an index at all, a `null` in its place, or cut short.
	for (const damaged of ["null\n", "[]\n[1]\n", index.slice(0, index.length >> 1)]) {
		fs.writeFileSync(indexFile, damaged, "latin1");
		const reader = await SessionManager.open(sessionFile);
		expect(JSON.stringify(reader.getEntriesView())).toBe(full);
		await reader.close();
	}
}, 120_000);

it("takes no history index into a copy of the artifacts or a pack, and keeps one readable by its owner alone", async () => {
	await using root = await TempDir.create("@pi-history-index-copies-");
	const { sessionFile, writer } = writeLongSession(root.path());
	await writer.close();
	await indexSession(sessionFile);
	const indexFile = historyIndexPath(sessionFile)!;
	expect(fs.statSync(indexFile).mode & 0o777).toBe(0o600);
	// A subagent's own index, and a write of one in progress, deeper in the tree.
	const artifacts = sessionFile.slice(0, -".jsonl".length);
	fs.mkdirSync(path.join(artifacts, "Sub1"), { recursive: true });
	fs.writeFileSync(path.join(artifacts, "Sub1.jsonl"), "");
	fs.writeFileSync(path.join(artifacts, "Sub1", "history.v2.idx"), "{}\n");
	fs.writeFileSync(path.join(artifacts, "history.v2.idx.1.abc.tmp"), "{}\n");
	fs.writeFileSync(path.join(artifacts, "Sub1", "notes.txt"), "kept\n");

	const fork = path.join(path.dirname(sessionFile), "fork.jsonl");
	fs.copyFileSync(sessionFile, fork);
	await copySessionArtifacts(sessionFile, fork);
	expect(filesBelow(fork.slice(0, -".jsonl".length)).sort()).toEqual(["Sub1.jsonl", path.join("Sub1", "notes.txt")]);

	const pack = path.join(root.path(), "session.tar");
	await packSession(sessionFile, pack);
	const packed = fs.readFileSync(pack, "latin1");
	expect(packed).toContain("notes.txt");
	expect(packed).not.toContain("history.v");
});

it("leaves an index of another version unread and removes it with the next write", async () => {
	await using root = await TempDir.create("@pi-history-index-version-");
	const { sessionFile, writer, users } = writeLongSession(root.path());
	await writer.close();
	const artifacts = sessionFile.slice(0, -".jsonl".length);
	const older = path.join(artifacts, "history.v1.idx");
	fs.mkdirSync(artifacts, { recursive: true });
	fs.writeFileSync(older, `${JSON.stringify({ v: 1 })}\n[0,0,"x",null,{"type":"message","id":"${users[5]}"}]\n`);
	const reader = await SessionManager.open(sessionFile);
	expect(JSON.stringify(reader.getEntriesView())).toBe(await fullyLoaded(sessionFile));
	await reader.writeHistoryIndex();
	await reader.close();
	expect(fs.existsSync(older)).toBe(false);
	expect(fs.existsSync(historyIndexPath(sessionFile)!)).toBe(true);
});

it("keeps checkpoint state in memory whatever spelling its line gives the keys that tell it", async () => {
	await using root = await TempDir.create("@pi-history-index-escapes-");
	const writer = SessionManager.create(root.path(), path.join(root.path(), "sessions"));
	const sessionFile = writer.getSessionFile()!;
	const dispatch = {
		tool: "checkpoint",
		mode: "execute",
		exitCode: 0,
		inner: { startedAt: "2026-01-01T00:00:00.000Z" },
	};
	writer.appendMessage(userMsg("start"));
	writer.appendMessage(toolCallReply(0));
	const viaBash = writer.appendMessage(toolResult(0, "bash", { exitCode: 0, toolCommands: [dispatch] }));
	for (let turn = 1; turn < 64; turn++) {
		writer.appendMessage(userMsg(`turn ${turn}`));
		writer.appendMessage(toolCallReply(turn));
		writer.appendMessage(toolResult(turn));
	}
	const last = writer.appendMessage(userMsg("last"));
	writer.appendCompaction("summary", undefined, last, 1000);
	await writer.close();
	// Another writer spelled the key with an escape: the same JSON.
	const text = fs.readFileSync(sessionFile, "utf8");
	fs.writeFileSync(sessionFile, text.replace('"toolCommands"', '"tool\\u0043ommands"'));
	expect(fs.readFileSync(sessionFile, "utf8")).toContain("tool\\u0043ommands");

	for (const pass of ["walked", "indexed"]) {
		const reader = await SessionManager.open(sessionFile);
		const entry = reader.getEntry(viaBash)!;
		expect({ pass, cold: isColdEntry(entry) }).toEqual({ pass, cold: false });
		expect(holdsCheckpointState(entry)).toBe(true);
		if (pass === "walked") await reader.writeHistoryIndex();
		await reader.close();
	}
});

it("reads at open none of a long history the model does not read: past a /clear, or all before the first ask", async () => {
	await using root = await TempDir.create("@pi-history-index-clear-");
	const writer = SessionManager.create(root.path(), path.join(root.path(), "sessions"));
	const sessionFile = writer.getSessionFile()!;
	const replies: string[] = [];
	for (let turn = 0; turn < 64; turn++) {
		writer.appendMessage(userMsg(`turn ${turn}`));
		replies.push(writer.appendMessage(toolCallReply(turn)));
		writer.appendMessage(toolResult(turn));
	}
	writer.appendResetBoundary();
	writer.appendMessage(userMsg("after the clear"));
	writer.appendMessage(assistantMsg("the newest reply"));
	await writer.close();

	const reader = await SessionManager.open(sessionFile);
	// Nothing is read back at open, long as the branch is without a compaction.
	expect(replies.every(id => isColdEntry(reader.getEntry(id)!))).toBe(true);
	expect(JSON.stringify(reader.buildSessionContext().messages)).toContain("the newest reply");
	// What the /clear ended stays on disk.
	expect(replies.every(id => isColdEntry(reader.getEntry(id)!))).toBe(true);
	await reader.close();
});

it("opens a session whatever stands in the way of its index, and writes one or says why not", async () => {
	await using root = await TempDir.create("@pi-history-index-blocked-");
	const { sessionFile, writer } = writeLongSession(root.path());
	await writer.close();
	const full = await fullyLoaded(sessionFile);
	const artifacts = sessionFile.slice(0, -".jsonl".length);
	fs.rmSync(artifacts, { recursive: true, force: true });

	// The artifacts path is a file.
	fs.writeFileSync(artifacts, "not a directory\n");
	let reader = await SessionManager.open(sessionFile);
	expect(JSON.stringify(reader.getEntriesView())).toBe(full);
	await reader.writeHistoryIndex();
	await reader.close();
	fs.rmSync(artifacts);

	// The index path is a directory with something in it: publishing fails.
	fs.mkdirSync(path.join(historyIndexPath(sessionFile)!, "inside"), { recursive: true });
	reader = await SessionManager.open(sessionFile);
	expect(JSON.stringify(reader.getEntriesView())).toBe(full);
	await reader.writeHistoryIndex();
	await reader.close();
	expect(fs.readdirSync(artifacts).filter(name => name.endsWith(".tmp"))).toEqual([]);
	fs.rmSync(historyIndexPath(sessionFile)!, { recursive: true });

	// The folder cannot be written.
	fs.chmodSync(artifacts, 0o500);
	try {
		reader = await SessionManager.open(sessionFile);
		expect(JSON.stringify(reader.getEntriesView())).toBe(full);
		await reader.writeHistoryIndex();
		await reader.close();
	} finally {
		fs.chmodSync(artifacts, 0o700);
	}
	expect(fs.existsSync(historyIndexPath(sessionFile)!)).toBe(false);
});

it("writes its index under a name of its own beside another writer's, and removes only writes left long ago", async () => {
	await using root = await TempDir.create("@pi-history-index-writers-");
	const { sessionFile, writer } = writeLongSession(root.path());
	await writer.close();
	const artifacts = sessionFile.slice(0, -".jsonl".length);
	fs.mkdirSync(artifacts, { recursive: true });
	const busy = path.join(artifacts, "history.v2.idx.4242.busy.tmp");
	const left = path.join(artifacts, "history.v2.idx.4243.left.tmp");
	fs.writeFileSync(busy, "in progress\n");
	fs.writeFileSync(left, "abandoned\n");
	const longAgo = new Date(Date.now() - 2 * 60 * 60_000);
	fs.utimesSync(left, longAgo, longAgo);

	await indexSession(sessionFile);
	expect(fs.readFileSync(busy, "utf8")).toBe("in progress\n");
	expect(fs.existsSync(left)).toBe(false);
});

it("never copies a cold line another writer changed where it stands: a rewrite fails rather than publish it", async () => {
	await using root = await TempDir.create("@pi-history-index-shifted-");
	const { sessionFile, writer, replies } = writeLongSession(root.path());
	await writer.close();
	const reader = await SessionManager.open(sessionFile);
	// Another writer makes one early result a byte longer and the next a byte shorter: the file keeps its size.
	const text = fs.readFileSync(sessionFile, "utf8");
	const shifted = text
		.replace("output 3 ", "output 3  ")
		.replace("output 4  ", "output 4 ")
		.replace("output 4 {", "output 4{");
	expect(Buffer.byteLength(shifted)).toBe(Buffer.byteLength(text));
	fs.writeFileSync(sessionFile, shifted);
	const edited = reader.getEntry(replies[60]!)!;
	if (edited.type !== "message" || edited.message.role !== "assistant") throw new Error("expected a reply");
	edited.message.content = [{ type: "text", text: "edited in memory" }];
	let failed = false;
	try {
		await reader.rewriteEntries();
	} catch {
		failed = true;
	}
	expect(failed).toBe(true);
	// The failure stays with the session, which does not write its file again.
	await reader.close().catch(() => undefined);
	const onDisk = await loadSessionFile(sessionFile);
	expect(onDisk.malformedRecords).toBe(0);
	expect(fs.readFileSync(sessionFile, "utf8")).toContain("output 3  ");
});

it("never puts an edit back on disk under its old line, over a reader that holds it", async () => {
	await using root = await TempDir.create("@pi-history-index-held-");
	const { sessionFile, writer, replies, users } = writeLongSession(root.path());
	await writer.close();
	const reader = await SessionManager.open(sessionFile);
	// The reader holds what the model reads up to the last turn.
	reader.setReaderHeldThrough(users[63]);
	const edited = reader.getEntry(replies[62]!)!;
	if (edited.type !== "message" || edited.message.role !== "assistant") throw new Error("expected a reply");
	edited.message.content = [{ type: "text", text: "edited while held" }];
	reader.setReaderHeldThrough(reader.readerHeldThrough);
	expect(isColdEntry(edited)).toBe(false);
	await reader.rewriteEntries();
	await reader.close();
	const reopened = await SessionManager.open(sessionFile);
	expect(JSON.stringify(reopened.getEntry(replies[62]!))).toContain("edited while held");
	await reopened.close();
});

it("leaves a user's own file named like an index where a copy or a pack finds it", async () => {
	await using root = await TempDir.create("@pi-history-index-own-");
	const { sessionFile, writer } = writeLongSession(root.path());
	await writer.close();
	await indexSession(sessionFile);
	const artifacts = sessionFile.slice(0, -".jsonl".length);
	fs.mkdirSync(path.join(artifacts, "local"), { recursive: true });
	fs.writeFileSync(path.join(artifacts, "local", "history.v2.idx"), "a user's notes\n");

	const fork = path.join(path.dirname(sessionFile), "fork.jsonl");
	fs.copyFileSync(sessionFile, fork);
	await copySessionArtifacts(sessionFile, fork);
	expect(filesBelow(fork.slice(0, -".jsonl".length))).toEqual([path.join("local", "history.v2.idx")]);
	const pack = path.join(root.path(), "session.tar");
	await packSession(sessionFile, pack);
	expect(fs.readFileSync(pack, "latin1")).toContain("a user's notes");
});

it("knows the tool calls of a reply left on disk as the parse does, not by how they are spelled", async () => {
	await using root = await TempDir.create("@pi-history-index-calls-");
	const { sessionFile, writer } = writeLongSession(root.path());
	// Before the last compaction: a call whose arguments look like a call of their own, and a call spelled with an
	// escape that has no result.
	const calls = toolCallReply(100);
	const lookalike: AssistantMessage = {
		...calls,
		content: [
			...calls.content,
			{ type: "toolCall", id: "call-100b", name: "task", arguments: { plan: [{ type: "toolCall", id: "ghost" }] } },
		],
	};
	const escaped: AssistantMessage = {
		...calls,
		content: [...calls.content.slice(0, -1), { type: "toolCall", id: "escaped", name: "bash", arguments: {} }],
	};
	writer.branch(writer.getBranch().find(entry => entry.type === "compaction")!.id);
	writer.appendMessage(userMsg("turn 100"));
	writer.appendMessage(lookalike);
	writer.appendMessage(toolResult(100));
	writer.appendMessage({ ...toolResult(100), toolCallId: "call-100b" });
	writer.appendMessage(escaped);
	writer.appendMessage(toolResult(101));
	writer.appendCompaction("summary of the calls", undefined, writer.appendMessage(userMsg("after the calls")), 3000);
	writer.appendMessage(assistantMsg("the newest reply"));
	await writer.close();
	const text = fs.readFileSync(sessionFile, "utf8");
	fs.writeFileSync(
		sessionFile,
		text.replace('{"type":"toolCall","id":"escaped"', '{"type":"tool\\u0043all","id":"escaped"'),
	);

	const storage = new MemorySessionStorage();
	storage.writeTextSync("/memory/session.jsonl", fs.readFileSync(sessionFile, "utf8"));
	const full = await SessionManager.open("/memory/session.jsonl", "/memory", storage);
	const transcript = (manager: SessionManager) => JSON.stringify(manager.buildSessionContext({ transcript: true }));
	const expected = transcript(full);
	// The call spelled with an escape is one the transcript marks as dropped; the one in arguments is none.
	expect(expected).toContain('"strippedToolCalls":1');
	expect(expected.match(/"strippedToolCalls"/g)).toHaveLength(1);
	await full.close();

	const walked = await SessionManager.open(sessionFile);
	expect(coldCount(walked)).toBeGreaterThan(100);
	expect(transcript(walked)).toBe(expected);
	await walked.writeHistoryIndex();
	await walked.close();
	const indexed = await SessionManager.open(sessionFile);
	expect(coldCount(indexed)).toBeGreaterThan(100);
	expect(transcript(indexed)).toBe(expected);
	await indexed.close();
});
