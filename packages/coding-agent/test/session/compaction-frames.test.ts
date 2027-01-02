import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RpcSessionCommands } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-session-commands";
import { RpcSessionEventForwarder } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-session-events";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { isColdEntry, materializeEntry } from "@oh-my-pi/pi-coding-agent/session/cold-history";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	type SessionStorageWriteOptions,
	type SessionStorageWriter,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import { getAgentDir, getBlobsDir, getCustomSessionFilesDir, getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { useOwnAgentDir } from "../helpers/own-agent-dir";
import { assistantMsg, userMsg } from "../utilities";

// A snapcompact frame is held in memory as base64 until the line that names its blob is on disk in a journal gc
// reads; then it may go with the compaction's archive once a later compaction supersedes it, and the context reads
// it back from the blob store. Anywhere else (an append that failed, a journal gc does not read) it stays.

useOwnAgentDir("@pi-compaction-frames-agent-");

/** A frame's base64, distinct per `fill`. */
const frameOf = (fill: number) => Buffer.alloc(30_000, fill).toString("base64");
const FRAME = frameOf(7);

function archive(name: string, frame = FRAME): Record<string, unknown> {
	return {
		[snapcompact.PRESERVE_KEY]: {
			frames: [{ data: frame, mimeType: "image/png", cols: 10, rows: 10, chars: 100 }],
			totalChars: 100,
			truncatedChars: 0,
			text: `${name} ${"archived turn ".repeat(5_000)}`,
		},
	};
}

/** A session with two snapcompact compactions, each with the frame; the ids of the two. `after` runs after each turn. */
function twoCompactions(manager: SessionManager, after?: () => void): [string, string] {
	const users: string[] = [];
	const turns = (from: number, to: number) => {
		for (let turn = from; turn < to; turn++) {
			users.push(manager.appendMessage(userMsg(`turn ${turn}`)));
			manager.appendMessage(assistantMsg(`answer ${turn}`));
			after?.();
		}
	};
	turns(0, 6);
	const first = manager.appendCompaction("first", undefined, users[4]!, 1000, {
		method: "snapcompact",
		preserveData: archive("first"),
		userWords: "words up to the first",
	});
	turns(6, 12);
	const second = manager.appendCompaction("second", undefined, users[10]!, 1000, {
		method: "snapcompact",
		preserveData: archive("second"),
		userWords: "words up to the second",
	});
	manager.appendMessage(userMsg("after both"));
	return [first, second];
}

/** Whether `entry`, as memory holds it now, holds `frame`'s base64; reading a cold field would bring it back. */
const holdsFrame = (entry: SessionEntry, frame = FRAME) => !isColdEntry(entry) && JSON.stringify(entry).includes(frame);

/** Run `body` while no record of a journal outside the managed root can be written for gc: a file stands there. */
async function withoutGcRecords<T>(body: () => Promise<T>): Promise<T> {
	const records = getCustomSessionFilesDir();
	fs.rmSync(records, { recursive: true, force: true });
	fs.writeFileSync(records, "");
	try {
		return await body();
	} finally {
		fs.rmSync(records, { force: true });
	}
}

it("lets the frames of a superseded compaction go from memory in a journal gc reads, and sends them as a reload does", async () => {
	const manager = SessionManager.create(getAgentDir(), path.join(getSessionsDir(), "--frames--"));
	const [first, second] = twoCompactions(manager);
	await manager.flush();

	// The latest compaction is what the model reads, frames and all; the superseded one left its archive on disk.
	expect(holdsFrame(manager.getEntry(second)!)).toBe(true);
	expect(isColdEntry(manager.getEntry(first)!)).toBe(true);
	const reopened = await SessionManager.open(manager.getSessionFile()!);
	const context = JSON.stringify(manager.buildSessionContext());
	expect(context).toContain(FRAME);
	expect(context).toBe(JSON.stringify(reopened.buildSessionContext()));
	// Made the active one again, the superseded compaction sends its frame from the blob store.
	manager.branch(first);
	reopened.branch(first);
	expect(JSON.stringify(manager.buildSessionContext())).toBe(JSON.stringify(reopened.buildSessionContext()));
	expect(JSON.stringify(manager.buildSessionContext())).toContain(FRAME);
	await reopened.close();
	await manager.close();
});

/**
 * Storage on a full disk: the append of a compaction line fails, and while `full` holds, so does every publication of
 * the whole journal; other appends land.
 */
class FailingCompactionAppends extends FileSessionStorage {
	full = false;

	#refuseWhole(): void {
		if (this.full) throw new Error("No space left on device");
	}

	override writeTextSync(fpath: string, content: string, options?: SessionStorageWriteOptions): void {
		this.#refuseWhole();
		super.writeTextSync(fpath, content, options);
	}

	override writeLinesSync(fpath: string, lines: readonly string[], options?: SessionStorageWriteOptions): void {
		this.#refuseWhole();
		super.writeLinesSync(fpath, lines, options);
	}

	override async writeTextAtomic(fpath: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		this.#refuseWhole();
		await super.writeTextAtomic(fpath, content, options);
	}

	override async writeLinesAtomic(
		fpath: string,
		lines: readonly string[],
		options?: WriteTextAtomicOptions,
	): Promise<void> {
		this.#refuseWhole();
		await super.writeLinesAtomic(fpath, lines, options);
	}

	override openWriter(
		fpath: string,
		options?: { flags?: "a" | "w"; onError?: (err: Error) => void },
	): SessionStorageWriter {
		const writer = super.openWriter(fpath, options);
		const refuse = (line: string) => {
			if (line.includes('"type":"compaction"')) throw new Error("No space left on device");
		};
		return {
			append: async line => {
				refuse(line);
				await writer.append(line);
			},
			appendSync: line => {
				refuse(line);
				writer.appendSync?.(line);
			},
			flush: () => writer.flush(),
			flushSync: () => writer.flushSync?.(),
			isOpen: () => writer.isOpen(),
			close: () => writer.close(),
			getError: () => writer.getError(),
		};
	}
}

/** The files of the blob holding `frame`'s bytes, aged past gc's write grace. */
function ageBlobOf(frame: string): string {
	const hash = new Bun.SHA256().update(Buffer.from(frame, "base64")).digest("hex");
	const old = new Date(Date.now() - 86_400_000);
	for (const name of fs.readdirSync(getBlobsDir())) {
		if (name.startsWith(hash)) fs.utimesSync(path.join(getBlobsDir(), name), old, old);
	}
	return hash;
}

it("keeps the frames of a compaction superseded before its line lands, and its recovery writes them", async () => {
	const storage = new FailingCompactionAppends();
	const manager = SessionManager.create(getAgentDir(), path.join(getSessionsDir(), "--frames-failed--"), storage);
	const users: string[] = [];
	const turns = (from: number, to: number) => {
		for (let turn = from; turn < to; turn++) {
			users.push(manager.appendMessage(userMsg(`turn ${turn}`)));
			manager.appendMessage(assistantMsg(`answer ${turn}`));
		}
	};
	turns(0, 6);
	await manager.flush();
	const FIRST = frameOf(1);
	const SECOND = frameOf(2);
	// The disk is full: both compactions fail to land, and so does every recovery that would publish the journal.
	storage.full = true;
	const first = manager.appendCompaction("first", undefined, users[4]!, 1000, {
		method: "snapcompact",
		preserveData: archive("first", FIRST),
	});
	turns(6, 12);
	// The second supersedes the first while no line on disk names the first's frame: memory keeps it.
	const second = manager.appendCompaction("second", undefined, users[10]!, 1000, {
		method: "snapcompact",
		preserveData: archive("second", SECOND),
	});
	await manager.flush().catch(() => undefined);
	expect(holdsFrame(manager.getEntry(first)!, FIRST)).toBe(true);
	expect(holdsFrame(manager.getEntry(second)!, SECOND)).toBe(true);
	// No journal names the first frame's blob; gc, past its grace, takes it.
	const firstBlob = ageBlobOf(FIRST);
	expect(fs.readFileSync(manager.getSessionFile()!, "utf8")).not.toContain(firstBlob);
	const stdout = spyOn(process.stdout, "write").mockImplementation(() => true);
	try {
		await runGcCommand({ flags: { agentDir: getAgentDir(), blobs: true, apply: true } });
	} finally {
		stdout.mockRestore();
	}
	expect(fs.existsSync(path.join(getBlobsDir(), firstBlob))).toBe(false);
	// Space again: the next entry publishes the whole session, the frames from memory with it; the first then leaves memory.
	storage.full = false;
	manager.appendMessage(userMsg("after both"));
	await manager.flush();
	expect(isColdEntry(manager.getEntry(first)!)).toBe(true);
	const reopened = await SessionManager.open(manager.getSessionFile()!);
	// Made the active one again, the first compaction sends its frame, live and reopened alike.
	manager.branch(first);
	reopened.branch(first);
	const context = JSON.stringify(manager.buildSessionContext());
	expect(context).toContain(FIRST);
	expect(context).toBe(JSON.stringify(reopened.buildSessionContext()));
	await reopened.close();
	await manager.close();
});

it("keeps in memory what names a blob in a journal gc does not read", async () => {
	await using outside = await TempDir.create("@pi-compaction-frames-outside-");
	await withoutGcRecords(async () => {
		const manager = await SessionManager.open(
			path.join(outside.path(), "sessions", "own.jsonl"),
			path.join(outside.path(), "sessions"),
			undefined,
			{ suppressBreadcrumb: true },
		);
		const [first] = twoCompactions(manager);
		await manager.flush();
		// The superseded compaction names its frame's blob: gc would not keep it, so memory does.
		expect(holdsFrame(manager.getEntry(first)!)).toBe(true);
		// History that names no blob still leaves memory there.
		expect(manager.getEntries().some(isColdEntry)).toBe(true);
		await manager.close();
	});
});

it("holds a superseded compaction's frames as bytes in a journal gc does not read, reopened or moved there", async () => {
	await using outside = await TempDir.create("@pi-compaction-frames-outside-");
	const sessions = path.join(outside.path(), "sessions");
	await withoutGcRecords(async () => {
		// Written there from the start and reopened: the load reads the frames in.
		const manager = await SessionManager.open(path.join(sessions, "own.jsonl"), sessions, undefined, {
			suppressBreadcrumb: true,
		});
		const [first] = twoCompactions(manager);
		await manager.close();
		const reopened = await SessionManager.open(manager.getSessionFile()!);
		expect(holdsFrame(reopened.getEntry(first)!)).toBe(true);
		await reopened.close();
	});
	// Cooled in a journal gc reads, then moved where gc does not read: the frames come back into memory.
	const managed = SessionManager.create(getAgentDir(), path.join(getSessionsDir(), "--frames-moved--"));
	const [first] = twoCompactions(managed);
	await managed.flush();
	expect(isColdEntry(managed.getEntry(first)!)).toBe(true);
	await withoutGcRecords(async () => {
		await managed.moveTo(getAgentDir(), path.join(outside.path(), "moved"));
		expect(holdsFrame(managed.getEntry(first)!)).toBe(true);
	});
	await managed.close();
});

it("lets no blob be read while history cools: an unreadable blob store fails no compaction", async () => {
	const manager = SessionManager.create(getAgentDir(), path.join(getSessionsDir(), "--frames-unreadable--"));
	const image = Buffer.alloc(30_000, 3).toString("base64");
	manager.appendMessage(userMsg("look"));
	manager.appendMessage({
		...assistantMsg("reading"),
		content: [{ type: "toolCall", id: "shot", name: "read", arguments: { path: "shot.png" } }],
		stopReason: "toolUse",
	});
	const shown = manager.appendMessage({
		role: "toolResult",
		toolCallId: "shot",
		toolName: "read",
		content: [{ type: "image", data: image, mimeType: "image/png" }],
		isError: false,
		timestamp: Date.now(),
	});
	manager.appendMessage(assistantMsg("seen"));
	const kept = manager.appendMessage(userMsg("kept"));
	await manager.flush();
	fs.chmodSync(getBlobsDir(), 0o000);
	try {
		// The compaction supersedes the image's message, which goes to disk without its blob being read.
		manager.appendCompaction("summary", undefined, kept, 1000);
		expect(isColdEntry(manager.getEntry(shown)!)).toBe(true);
	} finally {
		fs.chmodSync(getBlobsDir(), 0o755);
	}
	expect(JSON.stringify(manager.getEntry(shown))).toContain(image);
	await manager.close();
});

it("hands a watcher a superseded compaction as the file holds it, so its copy lets the frames go too", async () => {
	const manager = SessionManager.create(getAgentDir(), path.join(getSessionsDir(), "--frames-watched--"));
	// A watcher holds each entry as it was published, and takes the memory-only changes after.
	const copy = (entry: SessionEntry) => JSON.parse(JSON.stringify(materializeEntry(entry))) as SessionEntry;
	const watched = new Map<string, SessionEntry>();
	let revision = manager.memoryOnlyRevision;
	const publish = () => {
		for (const entry of manager.getEntries()) if (!watched.has(entry.id)) watched.set(entry.id, copy(entry));
		for (const entry of manager.memoryOnlyChangesSince(revision)) watched.set(entry.id, copy(entry));
		revision = manager.memoryOnlyRevision;
	};
	const [first] = twoCompactions(manager, publish);
	await manager.flush();
	publish();
	expect(isColdEntry(manager.getEntry(first)!)).toBe(true);
	expect(JSON.stringify(watched.get(first))).not.toContain(FRAME);
	await manager.close();
});

it("puts back on disk what a visit to an older branch read, once the branch moves on", async () => {
	const manager = SessionManager.create(getAgentDir(), path.join(getSessionsDir(), "--frames-visited--"));
	const [first] = twoCompactions(manager);
	await manager.flush();
	const latest = manager.getLeafId()!;
	// The older branch's context reads the superseded compaction's archive back into memory.
	manager.branch(first);
	expect(JSON.stringify(manager.buildSessionContext())).toContain(FRAME);
	manager.branch(latest);
	manager.buildSessionContext();
	expect(isColdEntry(manager.getEntry(first)!)).toBe(true);
	await manager.close();
});

it("takes a compaction whose frames the blob store cannot keep, and reports the failed write as any other", async () => {
	const manager = SessionManager.create(getAgentDir(), path.join(getSessionsDir(), "--frames-blobs--"));
	manager.appendMessage(userMsg("start"));
	// A session is written once it has an answer.
	manager.appendMessage(assistantMsg("answer"));
	const kept = manager.appendMessage(userMsg("kept"));
	await manager.flush();
	fs.rmSync(getBlobsDir(), { recursive: true, force: true });
	// A file where the blob directory goes: no blob can be written.
	fs.writeFileSync(getBlobsDir(), "");
	try {
		const id = manager.appendCompaction("summary", undefined, kept, 1000, {
			method: "snapcompact",
			preserveData: archive("only"),
		});
		expect(holdsFrame(manager.getEntry(id)!)).toBe(true);
		await expect(manager.flush()).rejects.toThrow();
	} finally {
		fs.rmSync(getBlobsDir(), { force: true });
	}
	await manager.close().catch(() => undefined);
});

it("gives a client the frames of a superseded compaction as bytes, and leaves the session's copy on disk", async () => {
	const manager = SessionManager.create(getAgentDir(), path.join(getSessionsDir(), "--frames-rpc--"));
	const [first] = twoCompactions(manager);
	await manager.flush();
	expect(isColdEntry(manager.getEntry(first)!)).toBe(true);
	const session = new AgentSession({
		agent: new Agent({
			initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
		}),
		sessionManager: manager,
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(await AuthStorage.create(":memory:"), path.join(getAgentDir(), "models.yml")),
	});
	const commands = new RpcSessionCommands(session, {
		subagents: undefined,
		events: new RpcSessionEventForwarder(() => {}),
		maxIntactFrameBytes: () => Number.MAX_SAFE_INTEGER,
		goal: { settled: async () => {}, turnScheduled: () => false },
	});
	try {
		// Every full reply holds the frame's bytes where the file names its blob, as a session that kept them does.
		for (const command of [
			{ type: "get_entry", entryId: first },
			{ type: "get_entries" },
			{ type: "get_tree" },
			{ type: "get_history_page", limit: 256 },
		] as const) {
			const reply = JSON.stringify(await commands.handle(command));
			expect(reply, command.type).toContain(FRAME);
			expect(reply, command.type).not.toContain("blob:sha256:");
		}
		expect(isColdEntry(manager.getEntry(first)!)).toBe(true);
	} finally {
		await session.dispose();
		await manager.close();
	}
});

/** Make the blob holding `frame`'s bytes unreadable: a directory stands where its file was. */
function breakBlobOf(frame: string): () => void {
	const blob = path.join(getBlobsDir(), ageBlobOf(frame));
	fs.rmSync(blob);
	fs.mkdirSync(blob);
	return () => fs.rmSync(blob, { recursive: true, force: true });
}

/** The hashes of the blobs read from the store while `body` runs. */
async function blobsReadBy(body: () => Promise<void>): Promise<string[]> {
	const get = spyOn(BlobStore.prototype, "get");
	const getSync = spyOn(BlobStore.prototype, "getSync");
	try {
		await body();
		return [...get.mock.calls, ...getSync.mock.calls].map(([hash]) => hash);
	} finally {
		get.mockRestore();
		getSync.mockRestore();
	}
}

it("opens a journal whose older compaction's frame cannot be read, recorded for gc at the open or not", async () => {
	await using outside = await TempDir.create("@pi-compaction-frames-unreadable-");
	const sessions = path.join(outside.path(), "sessions");
	const file = path.join(sessions, "own.jsonl");
	const frame = frameOf(9);
	// A subagent's own journal from before such journals were recorded: gc does not read it yet.
	await withoutGcRecords(async () => {
		const manager = await SessionManager.open(file, sessions, undefined, { suppressBreadcrumb: true });
		manager.appendMessage(userMsg("turn"));
		manager.appendMessage(assistantMsg("answer"));
		const kept = manager.appendMessage(userMsg("kept"));
		manager.appendCompaction("first", undefined, kept, 1000, {
			method: "snapcompact",
			preserveData: archive("first", frame),
		});
		manager.appendMessage(assistantMsg("after the first"));
		const later = manager.appendMessage(userMsg("later"));
		// The compaction the context reads now is text only.
		manager.appendCompaction("second", undefined, later, 1000);
		manager.appendMessage(assistantMsg("after the second"));
		await manager.close();
	});
	const mend = breakBlobOf(frame);
	try {
		// Recorded by this open: gc reads the journal from here on, so the open reads no frame.
		const read = await blobsReadBy(async () => {
			const recorded = await SessionManager.open(file, sessions, undefined, { suppressBreadcrumb: true });
			expect(JSON.stringify(recorded.buildSessionContext())).toContain("second");
			await recorded.close();
		});
		expect(read).toEqual([]);
		// No record can be written: the open reads the frames in, and one it cannot read stays a reference.
		await withoutGcRecords(async () => {
			const unrecorded = await SessionManager.open(file, sessions, undefined, { suppressBreadcrumb: true });
			expect(JSON.stringify(unrecorded.buildSessionContext())).toContain("second");
			await unrecorded.close();
		});
	} finally {
		mend();
	}
});
