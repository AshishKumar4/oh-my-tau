/**
 * The conversations agents' programs keep on disk: Claude Code's, Codex's threads and pi's. Each is listed with its
 * title, folder and time, and resumes in the agent that made it: `open(id)` of that agent, in its folder.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ClaudeSessionStore } from "@oh-my-pi/pi-coding-agent/session/claude-session-store";
import { CodexSessionStore } from "@oh-my-pi/pi-coding-agent/session/codex-session-store";
import type { ForeignSessionInfo } from "@oh-my-pi/pi-coding-agent/session/foreign-session-store";
import { isEnoent, isRecord, readLines } from "@oh-my-pi/pi-utils";
import type { AgentKind } from "./agent";
import { piSessionsDir } from "./wire/pi/program";

/** A conversation a program keeps, to resume in its agent. */
export interface SavedConversation {
	readonly agent: AgentKind;
	/** What the agent's `open` takes. */
	readonly id: string;
	/** The program's title of it, else the first line of its first message; undefined when it has neither. */
	readonly title?: string;
	/** The folder it runs in. */
	readonly cwd: string;
	/** Epoch ms. */
	readonly created: number;
	readonly modified: number;
}

/** Where a program keeps its conversations, and how they are listed. */
export interface SavedSource {
	readonly agent: AgentKind;
	list(): Promise<SavedConversation[]>;
}

function firstLine(text: string | undefined): string | undefined {
	const line = text
		?.split("\n")
		.find(candidate => candidate.trim())
		?.trim();
	return line || undefined;
}

function fromForeign(agent: AgentKind, info: ForeignSessionInfo, title: string | undefined): SavedConversation {
	const named = title ?? firstLine(info.firstMessage);
	return {
		agent,
		id: info.id,
		...(named && { title: named }),
		cwd: info.cwd,
		created: info.created.getTime(),
		modified: info.modified.getTime(),
	};
}

/** How much of a Claude transcript's start and end is read for its title. */
const TITLE_WINDOW = 64 * 1024;

/**
 * Claude Code's title of a conversation, as its own list shows it: the one the user gave, else its own, from the
 * start and the end of the transcript, where Claude writes them.
 */
async function claudeTitle(file: string): Promise<string | undefined> {
	const handle = await fs.open(file);
	try {
		const { size } = await handle.stat();
		const head = Buffer.alloc(Math.min(size, TITLE_WINDOW));
		await handle.read(head, 0, head.length, 0);
		const tailStart = Math.max(head.length, size - TITLE_WINDOW);
		const tail = Buffer.alloc(size - tailStart);
		await handle.read(tail, 0, tail.length, tailStart);
		let given: string | undefined;
		let own: string | undefined;
		for (const line of `${head.toString("utf8")}\n${tail.toString("utf8")}`.split("\n")) {
			if (!line.includes('-title"')) continue;
			let record: unknown;
			try {
				record = JSON.parse(line);
			} catch {
				// A line the window cut.
				continue;
			}
			if (!isRecord(record)) continue;
			if (record.type === "custom-title" && typeof record.customTitle === "string") given = record.customTitle;
			if (record.type === "ai-title" && typeof record.aiTitle === "string") own = record.aiTitle;
		}
		return given ?? own;
	} finally {
		await handle.close();
	}
}

/** Claude Code's conversations, in its config folder (`CLAUDE_CONFIG_DIR`, else `~/.claude`). */
export function claudeSaved(root = Bun.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude")): SavedSource {
	const store = new ClaudeSessionStore(root);
	return {
		agent: "claude",
		async list() {
			const listed = await store.list();
			return Promise.all(
				listed.map(async info => fromForeign("claude", info, info.title ?? (await claudeTitle(info.path)))),
			);
		},
	};
}

/** Codex's threads, in its home (`CODEX_HOME`, else `~/.codex`). */
export function codexSaved(root = Bun.env.CODEX_HOME || path.join(os.homedir(), ".codex")): SavedSource {
	const store = new CodexSessionStore(root);
	return {
		agent: "codex",
		async list() {
			return (await store.list()).map(info => fromForeign("codex", info, info.title));
		},
	};
}

/** What a pi conversation file tells of itself: its header, its name, and its first message of the user. */
async function piConversation(file: string): Promise<SavedConversation | undefined> {
	const decoder = new TextDecoder();
	let header: { id: string; cwd: string; created: number } | undefined;
	let name: string | undefined;
	let first: string | undefined;
	for await (const bytes of readLines(Bun.file(file).stream())) {
		let record: unknown;
		try {
			record = JSON.parse(decoder.decode(bytes));
		} catch {
			// pi may be writing the last line now.
			continue;
		}
		if (!isRecord(record)) continue;
		if (!header) {
			if (record.type !== "session" || typeof record.id !== "string" || typeof record.cwd !== "string") return;
			const created = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
			header = { id: record.id, cwd: record.cwd, created };
			continue;
		}
		if (record.type === "session_info")
			name = typeof record.name === "string" && record.name ? record.name : undefined;
		if (first === undefined && record.type === "message" && isRecord(record.message)) {
			const { message } = record;
			if (message.role === "user") first = piText(message.content);
		}
	}
	if (!header) return undefined;
	const { mtimeMs } = await fs.stat(file);
	const title = name ?? firstLine(first);
	return {
		agent: "pi",
		id: header.id,
		...(title && { title }),
		cwd: header.cwd,
		created: Number.isNaN(header.created) ? mtimeMs : header.created,
		modified: mtimeMs,
	};
}

function piText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(part => (isRecord(part) && part.type === "text" && typeof part.text === "string" ? part.text : ""))
		.join("");
}

async function entries(dir: string): Promise<string[]> {
	try {
		return await fs.readdir(dir);
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
}

/** pi's conversations: `<sessions>/--<folder>--/<time>_<id>.jsonl`. */
export function piSaved(sessions = piSessionsDir()): SavedSource {
	return {
		agent: "pi",
		async list() {
			const found: SavedConversation[] = [];
			for (const folder of await entries(sessions)) {
				for (const name of await entries(path.join(sessions, folder))) {
					if (!name.endsWith(".jsonl")) continue;
					const conversation = await piConversation(path.join(sessions, folder, name));
					if (conversation) found.push(conversation);
				}
			}
			return found;
		},
	};
}

/** The conversations of every source, newest first. */
export async function savedConversations(
	sources: readonly SavedSource[] = [claudeSaved(), codexSaved(), piSaved()],
): Promise<SavedConversation[]> {
	const lists = await Promise.all(sources.map(source => source.list()));
	return lists.flat().sort((left, right) => right.modified - left.modified || left.id.localeCompare(right.id));
}
