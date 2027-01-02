import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { isColdEntry, materializeEntry } from "@oh-my-pi/pi-coding-agent/session/cold-history";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { assistantMsg, userMsg } from "../utilities";
import { useOwnAgentDir } from "../helpers/own-agent-dir";

useOwnAgentDir("@pi-cold-history-agent-");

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

it("rewrites cold history from the lines the file holds, with the fields edited since", async () => {
	await using root = await TempDir.create("@pi-cold-rewrite-");
	const writer = SessionManager.create(root.path(), path.join(root.path(), "sessions"));
	const sessionFile = writer.getSessionFile()!;
	const users: string[] = [];
	const replies: string[] = [];
	for (let turn = 0; turn < 30; turn++) {
		users.push(writer.appendMessage(userMsg(`turn ${turn}`)));
		replies.push(writer.appendMessage(assistantMsg(`answer ${turn} ${"a".repeat(2000)}`)));
		writer.appendMessage(toolResult(`call-${turn}`, `output ${turn} ${"o".repeat(4000)}`));
	}
	writer.appendCompaction("summary of turns 0-24", undefined, users[25]!, 1000);
	await writer.close();

	const reader = await SessionManager.open(sessionFile);
	const cold = coldCount(reader);
	expect(cold).toBeGreaterThanOrEqual(50);
	const before = entriesOnDisk(sessionFile);
	// A field beside the payload changes on a cold entry, which stays cold.
	const renamed = reader.getEntry(replies[3]!)!;
	if (renamed.type !== "message" || renamed.message.role !== "assistant") throw new Error("expected a reply");
	const model = renamed.message.model;
	renamed.message.model = "renamed-model";
	expect(isColdEntry(renamed)).toBe(true);

	const parse = spyOn(JSON, "parse");
	await reader.rewriteEntries();
	const parsed = parse.mock.calls.length;
	parse.mockRestore();
	// Only the edited entry's payload is read back; the others are copied as the file held them.
	expect(parsed).toBeLessThan(cold);
	const after = entriesOnDisk(sessionFile);
	expect(after.size).toBe(before.size);
	for (const [id, line] of before) {
		if (id === renamed.id) {
			expect(after.get(id)).toContain("renamed-model");
			expect(after.get(id)).toContain(`answer 3 ${"a".repeat(2000)}`);
		} else {
			expect(after.get(id)).toBe(line);
		}
	}

	// Set back as it was when the entry went cold, the field is written back too.
	renamed.message.model = model;
	await reader.rewriteEntries();
	expect(entriesOnDisk(sessionFile).get(renamed.id)).not.toContain("renamed-model");
	await reader.close();

	const reopened = await SessionManager.open(sessionFile);
	const reread = reopened.getEntry(replies[3]!)!;
	if (reread.type !== "message" || reread.message.role !== "assistant") throw new Error("expected a reply");
	expect(reread.message.model).toBe(model);
	expect(JSON.stringify(reread.message.content)).toContain(`answer 3 ${"a".repeat(2000)}`);
	await reopened.close();
});

it("keeps history warm while its file holds a record split over lines, and rewrites it whole", async () => {
	await using root = await TempDir.create("@pi-cold-split-");
	const writer = SessionManager.create(root.path(), path.join(root.path(), "sessions"));
	const sessionFile = writer.getSessionFile()!;
	const users: string[] = [];
	const replies: string[] = [];
	for (let turn = 0; turn < 30; turn++) {
		users.push(writer.appendMessage(userMsg(`turn ${turn}`)));
		replies.push(writer.appendMessage(assistantMsg(`answer ${turn} ${"a".repeat(2000)}`)));
	}
	writer.appendCompaction("summary of turns 0-24", undefined, users[25]!, 1000);
	await writer.close();
	// Another writer split an early reply over two lines, between two of its tokens; the reader joins them.
	const split = replies[3]!;
	const lines = fs.readFileSync(sessionFile, "utf8").split("\n");
	const at = lines.findIndex(line => line.includes(`"id":"${split}"`));
	lines[at] = lines[at]!.replace(',"message":', ',\n"message":');
	fs.writeFileSync(sessionFile, lines.join("\n"));

	const reader = await SessionManager.open(sessionFile);
	expect(coldCount(reader)).toBe(0);
	await reader.rewriteEntries();
	await reader.close();

	const reopened = await SessionManager.open(sessionFile);
	expect(reopened.getEntriesView()).toHaveLength(61);
	expect(JSON.stringify(reopened.getEntry(split))).toContain(`answer 3 ${"a".repeat(2000)}`);
	// Rewritten whole, the file lets history go cold again.
	expect(coldCount(reopened)).toBeGreaterThan(0);
	await reopened.close();
});

it("leaves history cold and rewrites it when a task result's details hold a bigint", async () => {
	await using root = await TempDir.create("@pi-cold-bigint-");
	const writer = SessionManager.create(root.path(), path.join(root.path(), "sessions"));
	const sessionFile = writer.getSessionFile()!;
	const first = writer.appendMessage(userMsg("start"));
	const task = writer.appendMessage({
		role: "toolResult",
		toolCallId: "call-task",
		toolName: "task",
		content: [{ type: "text", text: `task output ${"t".repeat(4000)}` }],
		details: { rows: 12345678901234567890n },
		isError: false,
		timestamp: Date.now(),
	});
	const later = writer.appendMessage(userMsg("later"));
	writer.appendMessage(assistantMsg("reply"));
	writer.appendCompaction("summary", undefined, later, 1000);
	await writer.rewriteEntries();
	expect(isColdEntry(writer.getEntry(task)!)).toBe(true);
	await writer.rewriteEntries();
	await writer.close();

	const reopened = await SessionManager.open(sessionFile);
	expect(reopened.getEntry(first)).toBeDefined();
	expect(JSON.stringify(reopened.getEntry(task))).toContain("12345678901234567890");
	await reopened.close();
});

it("saves a journal whole before appending when its last record ends without a newline", async () => {
	await using root = await TempDir.create("@pi-cold-unterminated-");
	const writer = SessionManager.create(root.path(), path.join(root.path(), "sessions"));
	const sessionFile = writer.getSessionFile()!;
	const users: string[] = [];
	const replies: string[] = [];
	for (let turn = 0; turn < 30; turn++) {
		users.push(writer.appendMessage(userMsg(`turn ${turn}`)));
		replies.push(writer.appendMessage(assistantMsg(`answer ${turn} ${"a".repeat(2000)}`)));
	}
	await writer.close();
	// Another writer left the last reply split before its closing brace, with no newline after it.
	const text = fs.readFileSync(sessionFile, "utf8").replace(/}\n$/, "\n}");
	fs.writeFileSync(sessionFile, text);

	const reader = await SessionManager.open(sessionFile);
	expect(reader.getEntriesView()).toHaveLength(60);
	// Branching back to the last question leaves the reply it had on another branch.
	reader.branch(users[29]!);
	const appended = reader.appendMessage(assistantMsg("another answer"));
	await reader.rewriteEntries();
	await reader.close();

	const reopened = await SessionManager.open(sessionFile);
	expect(reopened.getEntriesView()).toHaveLength(61);
	expect(JSON.stringify(reopened.getEntry(replies[29]!))).toContain(`answer 29 ${"a".repeat(2000)}`);
	expect(reopened.getEntry(appended)).toBeDefined();
	await reopened.close();
});

it("appends after a whole last record that ends without a newline on a line of its own", async () => {
	await using root = await TempDir.create("@pi-cold-no-newline-");
	const writer = SessionManager.create(root.path(), path.join(root.path(), "sessions"));
	const sessionFile = writer.getSessionFile()!;
	writer.appendMessage(userMsg("question"));
	const reply = writer.appendMessage(assistantMsg("answer"));
	await writer.close();
	fs.writeFileSync(sessionFile, fs.readFileSync(sessionFile, "utf8").replace(/\n$/, ""));

	const reader = await SessionManager.open(sessionFile);
	const next = reader.appendMessage(userMsg("next question"));
	await reader.close();

	const reopened = await SessionManager.open(sessionFile);
	expect(reopened.getEntry(reply)).toBeDefined();
	expect(reopened.getEntry(next)).toBeDefined();
	await reopened.close();
});

it("leaves history of a journal with CRLF line ends on disk, and rewrites it whole", async () => {
	await using root = await TempDir.create("@pi-cold-crlf-");
	const writer = SessionManager.create(root.path(), path.join(root.path(), "sessions"));
	const sessionFile = writer.getSessionFile()!;
	const users: string[] = [];
	const replies: string[] = [];
	for (let turn = 0; turn < 30; turn++) {
		users.push(writer.appendMessage(userMsg(`turn ${turn}`)));
		replies.push(writer.appendMessage(assistantMsg(`answer ${turn} ${"a".repeat(2000)}`)));
	}
	writer.appendCompaction("summary of turns 0-24", undefined, users[25]!, 1000);
	await writer.close();
	fs.writeFileSync(sessionFile, fs.readFileSync(sessionFile, "utf8").replaceAll("\n", "\r\n"));

	const reader = await SessionManager.open(sessionFile);
	expect(coldCount(reader)).toBeGreaterThanOrEqual(25);
	await reader.rewriteEntries();
	await reader.close();

	const reopened = await SessionManager.open(sessionFile);
	expect(reopened.getEntriesView()).toHaveLength(61);
	expect(JSON.stringify(reopened.getEntry(replies[3]!))).toContain(`answer 3 ${"a".repeat(2000)}`);
	await reopened.close();
});

/** A journal of `turns` rounds, a long reply and a long result each: what a reader may hold of it stays on disk. */
async function heldJournal(root: string, turns = 20) {
	const writer = SessionManager.create(root, path.join(root, "sessions"));
	const sessionFile = writer.getSessionFile()!;
	const replies: string[] = [];
	const ids: string[] = [];
	for (let turn = 0; turn < turns; turn++) {
		ids.push(writer.appendMessage(userMsg(`turn ${turn}`)));
		replies.push(writer.appendMessage(assistantMsg(`answer ${turn} ${"a".repeat(2000)}`)));
		ids.push(writer.appendMessage(toolResult(`call-${turn}`, `output ${turn} ${"o".repeat(4000)}`)));
	}
	await writer.flush();
	await writer.close();
	const reader = await SessionManager.open(sessionFile);
	// The reader holds the conversation through the last result.
	reader.setReaderHeldThrough(ids.at(-1));
	return { reader, sessionFile, replies };
}

it("puts back on disk what a read warmed under a reader that holds it, but never an entry edited since", async () => {
	await using root = await TempDir.create("@pi-cold-held-");
	const { reader, sessionFile, replies } = await heldJournal(root.path());
	const read = reader.getEntry(replies[2]!)!;
	const edited = reader.getEntry(replies[3]!)!;
	if (read.type !== "message" || read.message.role !== "assistant") throw new Error("expected a reply");
	if (edited.type !== "message" || edited.message.role !== "assistant") throw new Error("expected a reply");
	expect(isColdEntry(read) && isColdEntry(edited)).toBe(true);
	JSON.stringify(read.message.content);
	edited.message.content = [{ type: "text", text: "edited while held" }];

	reader.setReaderHeldThrough(reader.readerHeldThrough);

	expect(isColdEntry(read)).toBe(true);
	expect(isColdEntry(edited)).toBe(false);
	await reader.rewriteEntries();
	expect(entriesOnDisk(sessionFile).get(edited.id)).toContain("edited while held");
	await reader.close();
});

it.skipIf(process.platform !== "linux")(
	"lets the journal a rewrite replaced close, whatever a read warmed in it",
	async () => {
		await using root = await TempDir.create("@pi-cold-held-");
		const { reader, sessionFile, replies } = await heldJournal(root.path());
		const read = reader.getEntry(replies[2]!)!;
		if (read.type !== "message" || read.message.role !== "assistant") throw new Error("expected a reply");
		JSON.stringify(read.message.content);
		// A reader that holds nothing: what the read warmed stays warm.
		reader.setReaderHeldThrough(undefined);
		expect(isColdEntry(read)).toBe(false);

		await reader.rewriteEntries();
		const replaced = () =>
			fs.readdirSync("/proc/self/fd").filter(fd => {
				try {
					const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
					return target.startsWith(sessionFile) && target.endsWith("(deleted)");
				} catch {
					return false;
				}
			});
		for (let pass = 0; pass < 5 && replaced().length > 0; pass++) {
			Bun.gc(true);
			await Bun.sleep(20);
		}

		expect(replaced()).toEqual([]);
		await reader.close();
	},
);

/** Descriptors this process holds open on `sessionFile` after it was replaced, each keeping a deleted journal. */
function deletedJournalsHeld(sessionFile: string): number {
	let held = 0;
	for (const fd of fs.readdirSync("/proc/self/fd")) {
		try {
			if (fs.readlinkSync(`/proc/self/fd/${fd}`) === `${sessionFile} (deleted)`) held++;
		} catch {
			// Closed while listed.
		}
	}
	return held;
}

it.skipIf(process.platform !== "linux")(
	"moves every cold entry onto the file a rewrite publishes, or reads it back: no rewrite keeps the old file",
	async () => {
		await using root = await TempDir.create("@pi-cold-rewrite-files-");
		const writer = SessionManager.create(root.path(), path.join(root.path(), "sessions"));
		const sessionFile = writer.getSessionFile()!;
		const users: string[] = [];
		const replies: string[] = [];
		for (let turn = 0; turn < 20; turn++) {
			users.push(writer.appendMessage(userMsg(`turn ${turn}`)));
			replies.push(writer.appendMessage(assistantMsg(`answer ${turn} ${"a".repeat(2000)}`)));
		}
		writer.appendCompaction("summary", undefined, users[18]!, 1000);
		await writer.flush();
		const read = (id: string) => JSON.stringify(materializeEntry(writer.getEntry(id)!));
		expect(replies.slice(0, 4).every(id => isColdEntry(writer.getEntry(id)!))).toBe(true);
		const expected = replies.map(read);

		// Each rewrite writes a new line for one cold reply, whose model changed in memory.
		for (let rewrite = 0; rewrite < 4; rewrite++) {
			const entry = writer.getEntry(replies[rewrite]!);
			if (entry?.type !== "message" || entry.message.role !== "assistant") throw new Error("expected a reply");
			entry.message.model = `model ${rewrite}`;
			expected[rewrite] = read(replies[rewrite]!);
			await writer.rewriteEntries();
		}
		Bun.gc(true);
		await Bun.sleep(20);
		Bun.gc(true);
		expect(deletedJournalsHeld(sessionFile)).toBeLessThanOrEqual(1);
		expect(replies.map(read)).toEqual(expected);
		await writer.close();
	},
);

it("leaves on disk what a line holds as the entry does, and keeps in memory what persistence takes out of it", async () => {
	await using root = await TempDir.create("@pi-cold-projected-");
	const writer = SessionManager.create(root.path(), path.join(root.path(), "sessions"));
	const users: string[] = [];
	users.push(writer.appendMessage(userMsg("call the tool")));
	writer.appendMessage(assistantMsg("calling"));
	// A spilled MCP result: its file line leaves out the structured copy, which the live entry keeps for eval.
	const spilled = writer.appendMessage({
		role: "toolResult",
		toolCallId: "call-mcp",
		toolName: "mcp_search",
		content: [{ type: "text", text: `result ${"r".repeat(20_000)}` }],
		details: {
			serverName: "search",
			mcpToolName: "query",
			structuredContent: { hits: [1, 2, 3] },
			meta: { truncation: { artifactId: "artifact-1" } },
		},
		isError: false,
		timestamp: Date.now(),
	});
	const live = JSON.stringify(writer.getEntry(spilled));
	for (let turn = 0; turn < 6; turn++) {
		users.push(writer.appendMessage(userMsg(`turn ${turn}`)));
		writer.appendMessage(assistantMsg(`answer ${turn}`));
	}
	writer.appendCompaction("summary", undefined, users[5]!, 1000);
	await writer.flush();

	const entry = writer.getEntry(spilled)!;
	expect(isColdEntry(entry)).toBe(true);
	expect(JSON.stringify(entry)).toBe(live);
	expect(fs.readFileSync(writer.getSessionFile()!, "utf8")).not.toContain('"structuredContent"');
	await writer.close();
});

it("leaves the archive of a compaction a later one superseded on disk, and reads it back when asked", async () => {
	await using root = await TempDir.create("@pi-cold-compaction-");
	const writer = SessionManager.create(root.path(), path.join(root.path(), "sessions"));
	const sessionFile = writer.getSessionFile()!;
	const archive = (name: string) => ({
		[snapcompact.PRESERVE_KEY]: {
			// No frame: a line that names a blob goes cold only in a journal gc reads (compaction-frames.test.ts).
			frames: [],
			totalChars: 100,
			truncatedChars: 0,
			text: `${name} ${"archived turn ".repeat(20_000)}`,
		},
	});
	const users: string[] = [];
	const turns = (from: number, to: number) => {
		for (let turn = from; turn < to; turn++) {
			users.push(writer.appendMessage(userMsg(`turn ${turn}`)));
			writer.appendMessage(assistantMsg(`answer ${turn}`));
		}
	};
	turns(0, 10);
	const first = writer.appendCompaction("first summary", undefined, users[8]!, 1000, {
		method: "snapcompact",
		preserveData: archive("first"),
		userWords: "the user's words up to the first",
	});
	turns(10, 20);
	const second = writer.appendCompaction("second summary", undefined, users[18]!, 1000, {
		method: "snapcompact",
		preserveData: archive("second"),
		userWords: "the user's words up to the second",
	});
	writer.appendMessage(userMsg("after both"));
	await writer.flush();

	// The latest compaction is what the model reads; the one it superseded leaves its archive on disk.
	expect(isColdEntry(writer.getEntry(second)!)).toBe(false);
	const superseded = writer.getEntry(first)!;
	expect(isColdEntry(superseded)).toBe(true);
	const reopened = await SessionManager.open(sessionFile);
	expect(JSON.stringify(writer.buildSessionContext())).toBe(JSON.stringify(reopened.buildSessionContext()));
	expect(JSON.stringify(materializeEntry(superseded))).toBe(JSON.stringify(reopened.getEntry(first)));
	// Asked for, the archive comes back whole.
	expect(superseded.type === "compaction" && snapcompact.getPreservedArchive(superseded.preserveData)?.text).toBe(
		`first ${"archived turn ".repeat(20_000)}`,
	);
	await reopened.close();
	await writer.close();
});
