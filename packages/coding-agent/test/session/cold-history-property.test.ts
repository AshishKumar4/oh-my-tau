import { afterEach, expect, it, setSystemTime, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-history";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { BlobStore, parseBlobRef } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getBlobsDir, TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { useOwnAgentDir } from "../helpers/own-agent-dir";
import { assistantMsg, userMsg } from "../utilities";

// Cold history must change nothing anyone reads or writes. The same operations run on two copies of one session: one
// on disk, whose history loads as skeletons and goes cold, and one in memory, where nothing ever does. Random edits of
// any field, reads, held ranges, branches, compactions, rewrites and reopens, in any order, must leave both with the
// same model context after every step, the same file after every rewrite, and the same entries at the end.

/** Output of one tool call: long enough that the session is one that loads as skeletons. */
const OUTPUT_BYTES = 150_000;

function random(seed: number): () => number {
	let state = seed >>> 0 || 1;
	return () => {
		state ^= state << 13;
		state >>>= 0;
		state ^= state >>> 17;
		state ^= state << 5;
		state >>>= 0;
		return state / 0x100000000;
	};
}

/** The ids a manager mints in one step: the same for both copies, so both write the same entries. */
let mint = random(1);
spyOn(crypto, "randomUUID").mockImplementation(() => {
	const hex = () =>
		Math.floor(mint() * 0x100000000)
			.toString(16)
			.padStart(8, "0");
	return `${hex()}-${hex().slice(0, 4)}-4${hex().slice(0, 3)}-8${hex().slice(0, 3)}-${hex()}${hex().slice(0, 4)}`;
});

// The blobs the sessions write, and the records gc reads, in an agent directory of the test's own.
useOwnAgentDir("@pi-cold-property-agent-");

/**
 * `entries` as a reader gets them: a frame the blob store keeps reads as its base64, as the context reads it, whether
 * memory holds the base64 or the reference.
 */
function asRead(entries: readonly SessionEntry[]): string {
	const blobs = new BlobStore(getBlobsDir());
	return JSON.stringify(entries, (_key, value: unknown) => {
		const hash = typeof value === "string" ? parseBlobRef(value) : null;
		return hash ? (blobs.getSync(hash)?.toString("base64") ?? value) : value;
	});
}

afterEach(() => {
	setSystemTime();
});

function toolResult(id: string, text: string) {
	return {
		role: "toolResult" as const,
		toolCallId: id,
		toolName: "bash",
		content: [{ type: "text" as const, text }],
		details: { exitCode: 0, id },
		isError: false,
		timestamp: Date.now(),
	};
}

function reply(turn: number) {
	const message = assistantMsg(`answer ${turn}`);
	return {
		...message,
		content: [
			...message.content,
			{ type: "toolCall" as const, id: `call-${turn}`, name: "bash", arguments: { turn } },
		],
		stopReason: "toolUse" as const,
	};
}

interface Pair {
	disk: SessionManager;
	memory: SessionManager;
}

/** Run `step` on both copies, each minting the same ids. */
function both<T>(pair: Pair, seed: number, step: (manager: SessionManager) => T): [T, T] {
	mint = random(seed);
	const onDisk = step(pair.disk);
	mint = random(seed);
	return [onDisk, step(pair.memory)];
}

/** One field of `entry`, chosen by `field` among those its kind has, set from `value`. */
function edit(entry: SessionEntry, field: number, value: number): void {
	const text = `edited ${value}`;
	if (entry.type === "message") {
		const message = entry.message;
		if (message.role === "assistant") {
			if (field % 4 === 0) message.content = [{ type: "text", text }];
			else if (field % 4 === 1) message.model = text;
			else if (field % 4 === 2) message.usage = { ...message.usage, output: value };
			else message.providerPayload = { type: "cursorHistory", wireRoute: text, digest: text, records: [] };
		} else if (message.role === "toolResult") {
			if (field % 3 === 0) message.content = [{ type: "text", text }];
			else if (field % 3 === 1) message.details = { edited: value };
			else message.isError = !message.isError;
		} else if (message.role === "user") {
			message.content = text;
		}
	} else if (entry.type === "custom") {
		entry.data = { edited: value };
	} else if (entry.type === "custom_message") {
		if (field % 2 === 0) entry.content = text;
		else entry.details = { edited: value };
	} else if (entry.type === "compaction") {
		if (field % 3 === 0) entry.userWords = text;
		else if (field % 3 === 1) entry.preserveData = { edited: value };
		else entry.summary = text;
	} else {
		entry.timestamp = new Date(value).toISOString();
	}
}

/** A snapcompact archive as a compaction keeps it: its text, and a frame the blob store holds once it is appended. */
function archiveData(step: number): Record<string, unknown> {
	const frame = {
		data: Buffer.alloc(3000, step).toString("base64"),
		mimeType: "image/png",
		cols: 10,
		rows: 10,
		chars: 100,
	};
	return {
		[snapcompact.PRESERVE_KEY]: {
			frames: [frame],
			totalChars: 100,
			truncatedChars: 0,
			text: `archive ${step} ${"t".repeat(20_000)}`,
		},
	};
}

/**
 * A change of `entry` that assigns nothing: a payload field deleted or defined anew with another descriptor, or the
 * whole message replaced by a copy. What the caller put there is then the caller's.
 */
function reshape(entry: SessionEntry, how: number, value: number): void {
	const text = `reshaped ${value}`;
	if (entry.type === "message" && how % 3 === 2) {
		entry.message = { ...structuredClone(entry.message), timestamp: value };
		return;
	}
	const holder = entry.type === "message" ? entry.message : entry;
	const optional =
		entry.type === "message"
			? entry.message.role === "assistant"
				? "providerPayload"
				: entry.message.role === "toolResult"
					? "details"
					: undefined
			: entry.type === "custom"
				? "data"
				: entry.type === "custom_message"
					? "details"
					: entry.type === "compaction"
						? "userWords"
						: undefined;
	if (how % 3 === 0) {
		if (optional) Reflect.deleteProperty(holder, optional);
		return;
	}
	const content = entry.type === "message" && entry.message.role === "user" ? text : [{ type: "text", text }];
	const [key, fieldValue] =
		optional && value % 2 === 0
			? [optional, { defined: value }]
			: ["content" in holder ? "content" : "data", content];
	Object.defineProperty(holder, key, { value: fieldValue, writable: true, enumerable: true, configurable: true });
}

async function runSeed(root: string, seed: number): Promise<void> {
	const next = random(seed);
	const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
	setSystemTime(new Date("2026-06-01T00:00:00.000Z"));
	mint = random(seed * 7919);
	const writer = SessionManager.create(root, path.join(root, `sessions-${seed}`));
	const diskFile = writer.getSessionFile()!;
	const users: string[] = [];
	for (let turn = 0; turn < 70; turn++) {
		users.push(writer.appendMessage(userMsg(`turn ${turn}`)));
		writer.appendMessage(reply(turn));
		writer.appendMessage(toolResult(`call-${turn}`, `output ${turn} ${"o".repeat(OUTPUT_BYTES)}`));
		if (turn % 9 === 0) writer.appendCustomEntry("todo_hud_state", { turn });
		if (turn % 11 === 0) writer.appendCustomMessageEntry("job-notice", `notice ${turn}`, true, { turn });
		if (turn === 40) writer.appendCompaction("summary", undefined, users[35]!, 1000);
	}
	await writer.close();
	// Some copies end their lines in CRLF, as a journal carried through another system may.
	let bytes = fs.readFileSync(diskFile, "utf8");
	if (seed % 3 === 0) bytes = bytes.replaceAll("\n", "\r\n");
	fs.writeFileSync(diskFile, bytes);
	expect(bytes.length).toBeGreaterThan(8 * 1024 * 1024);

	const storage = new MemorySessionStorage();
	const memoryFile = `/memory/${path.basename(diskFile)}`;
	storage.writeTextSync(memoryFile, bytes);
	const open = async (): Promise<Pair> => ({
		disk: await SessionManager.open(diskFile),
		memory: await SessionManager.open(memoryFile, "/memory", storage),
	});
	let pair = await open();
	// The copy on disk holds its history as the cold load left it; the one in memory never does.
	expect(pair.disk.getEntriesView().filter(isColdEntry).length).toBeGreaterThan(100);
	expect(pair.memory.getEntriesView().filter(isColdEntry)).toEqual([]);
	const same = async (step: string): Promise<void> => {
		const [diskContext, memoryContext] = both(pair, 0, manager => JSON.stringify(manager.buildSessionContext()));
		expect({ seed, step, context: diskContext }).toEqual({ seed, step, context: memoryContext });
	};
	const sameFiles = async (step: string): Promise<void> => {
		const onDisk = fs.readFileSync(diskFile, "utf8");
		const inMemory = await storage.readText(memoryFile);
		expect({ seed, step, same: onDisk === inMemory }).toEqual({ seed, step, same: true });
	};

	for (let step = 0; step < 36; step++) {
		const entries = pair.disk.getEntriesView();
		const branch = pair.disk.getBranch().map(entry => entry.id);
		const op = Math.floor(next() * 10);
		const label = `${step}:${op}`;
		switch (op) {
			case 0: {
				// Another turn, with a big result.
				both(pair, seed * 100 + step, manager => {
					manager.appendMessage(userMsg(`more ${step}`));
					manager.appendMessage(reply(1000 + step));
					manager.appendMessage(toolResult(`call-${1000 + step}`, `more output ${"m".repeat(OUTPUT_BYTES)}`));
				});
				break;
			}
			case 1: {
				// A compaction that keeps the last few entries of the branch.
				const kept = branch[Math.max(0, branch.length - 1 - Math.floor(next() * 6))]!;
				both(pair, seed * 100 + step, manager =>
					manager.appendCompaction(`summary ${step}`, undefined, kept, 1000, {
						method: "snapcompact",
						preserveData: archiveData(step),
						userWords: `words of step ${step}`,
					}),
				);
				break;
			}
			case 2: {
				// A read of any entry, cold or not.
				const id = pick(entries).id;
				both(pair, 0, manager => JSON.stringify(manager.getEntry(id)));
				break;
			}
			case 3:
			case 4: {
				// An edit of any field of any entry, announced to nobody.
				const id = pick(entries).id;
				const field = Math.floor(next() * 12);
				const value = Math.floor(next() * 1_000_000);
				both(pair, 0, manager => edit(manager.getEntry(id)!, field, value));
				break;
			}
			case 9: {
				// A field of any entry deleted or defined anew, or its message replaced, announced to nobody.
				const id = pick(entries).id;
				const how = Math.floor(next() * 3);
				const value = Math.floor(next() * 1_000_000);
				both(pair, 0, manager => reshape(manager.getEntry(id)!, how, value));
				break;
			}
			case 5: {
				// A reader holds the branch through some entry, or nothing.
				const held = next() < 0.2 ? undefined : pick(branch);
				both(pair, 0, manager => manager.setReaderHeldThrough(held));
				break;
			}
			case 6: {
				const id = pick(branch);
				both(pair, 0, manager => manager.branch(id));
				break;
			}
			case 7: {
				await pair.disk.rewriteEntries();
				await pair.memory.rewriteEntries();
				await sameFiles(label);
				break;
			}
			default: {
				if (next() < 0.5) await pair.disk.writeHistoryIndex();
				await pair.disk.close();
				await pair.memory.close();
				pair = await open();
				break;
			}
		}
		await same(label);
	}
	await pair.disk.rewriteEntries();
	await pair.memory.rewriteEntries();
	await sameFiles("end");
	expect(asRead(pair.disk.getEntries())).toBe(asRead(pair.memory.getEntries()));
	await pair.disk.close();
	await pair.memory.close();
}

it("reads, writes and sends the same with its history cold as with none, whatever is edited when", async () => {
	await using root = await TempDir.create("@pi-cold-property-");
	for (let seed = 1; seed <= 12; seed++) await runSeed(root.path(), seed);
}, 600_000);
