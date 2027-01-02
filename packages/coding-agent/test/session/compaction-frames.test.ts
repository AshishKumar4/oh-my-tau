import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-history";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorageWriter } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getAgentDir, getBlobsDir, getCustomSessionFilesDir, getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { useOwnAgentDir } from "../helpers/own-agent-dir";
import { assistantMsg, userMsg } from "../utilities";

// A snapcompact frame is held in memory as base64 until the line that names its blob is on disk in a journal gc
// reads; then it may go with the compaction's archive once a later compaction supersedes it, and the context reads
// it back from the blob store. Anywhere else (an append that failed, a journal gc does not read) it stays.

useOwnAgentDir("@pi-compaction-frames-agent-");

const FRAME = Buffer.alloc(30_000, 7).toString("base64");

function archive(name: string): Record<string, unknown> {
	return {
		[snapcompact.PRESERVE_KEY]: {
			frames: [{ data: FRAME, mimeType: "image/png", cols: 10, rows: 10, chars: 100 }],
			totalChars: 100,
			truncatedChars: 0,
			text: `${name} ${"archived turn ".repeat(5_000)}`,
		},
	};
}

/** A session with two snapcompact compactions, each with the frame; the ids of the two. */
function twoCompactions(manager: SessionManager): [string, string] {
	const users: string[] = [];
	const turns = (from: number, to: number) => {
		for (let turn = from; turn < to; turn++) {
			users.push(manager.appendMessage(userMsg(`turn ${turn}`)));
			manager.appendMessage(assistantMsg(`answer ${turn}`));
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

/** Whether `entry`, as memory holds it now, holds the frame's base64; reading a cold field would bring it back. */
const holdsFrame = (entry: SessionEntry) => !isColdEntry(entry) && JSON.stringify(entry).includes(FRAME);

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

/** Storage whose writer fails the append of a compaction line, as a full disk would; a full rewrite still lands. */
class FailingCompactionAppends extends FileSessionStorage {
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

it("keeps a compaction's frames while no line on disk names them, and its recovery writes them", async () => {
	const manager = SessionManager.create(
		getAgentDir(),
		path.join(getSessionsDir(), "--frames-failed--"),
		new FailingCompactionAppends(),
	);
	manager.appendMessage(userMsg("start"));
	// A session is written once it has an answer.
	manager.appendMessage(assistantMsg("answer"));
	const kept = manager.appendMessage(userMsg("kept"));
	await manager.flush();
	const id = manager.appendCompaction("summary", undefined, kept, 1000, {
		method: "snapcompact",
		preserveData: archive("only"),
	});
	// The append failed: no line names the frame, so memory keeps it.
	expect(holdsFrame(manager.getEntry(id)!)).toBe(true);
	// gc, past its grace, takes every blob no journal names.
	fs.rmSync(getBlobsDir(), { recursive: true, force: true });
	// The next entry publishes the whole session, the frame from memory with it.
	manager.appendMessage(userMsg("after the compaction"));
	await manager.close().catch(error => console.log("close:", String(error)));
	console.log(
		"DEBUG file",
		manager.getSessionFile(),
		fs.existsSync(manager.getSessionFile()!) &&
			fs
				.readFileSync(manager.getSessionFile()!, "utf8")
				.slice(0, 3000)
				.replace(/"data":"[^"]{100,}"/g, '"data":"…"'),
	);
	const reopened = await SessionManager.open(manager.getSessionFile()!);
	expect(JSON.stringify(reopened.buildSessionContext())).toContain(FRAME);
	await reopened.close();
});

it("keeps in memory what names a blob in a journal gc does not read", async () => {
	await using outside = await TempDir.create("@pi-compaction-frames-outside-");
	// Outside the managed root, and no record of it can be written for gc: a file stands where the records go.
	const records = getCustomSessionFilesDir();
	fs.rmSync(records, { recursive: true, force: true });
	fs.writeFileSync(records, "");
	try {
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
	} finally {
		fs.rmSync(records, { force: true });
	}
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
