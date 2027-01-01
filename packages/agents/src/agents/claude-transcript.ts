/**
 * What an agent reads of Claude Code's saved conversation (`projects/<folder>/<id>.jsonl` in its config folder): the
 * inputs the conversation holds, and where a turn ends, to go back to it. Claude keeps the conversation as a tree;
 * the current one is the path from the last entry back to the first.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, isRecord, readLines } from "@oh-my-pi/pi-utils";

/** The texts Claude Code writes as a user entry when a turn is stopped; no one typed them. */
const INTERRUPT_MARKERS: Record<string, true> = {
	"[Request interrupted by user]": true,
	"[Request interrupted by user for tool use]": true,
};

interface Entry {
	uuid: string;
	parent: string | undefined;
	/** The text of a message the user typed; undefined for every other entry. */
	typed: string | undefined;
}

/** Claude Code's folder for a project: the working directory with every other character than a letter or digit as `-`. */
function projectFolder(cwd: string): string {
	return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

/** The conversation's file, in its project's folder or, when Claude named that folder otherwise, in another. */
async function transcriptFile(configDir: string, cwd: string, id: string): Promise<string | undefined> {
	const projects = path.join(configDir, "projects");
	const expected = path.join(projects, projectFolder(cwd), `${id}.jsonl`);
	if (await Bun.file(expected).exists()) return expected;
	let folders: string[];
	try {
		folders = await fs.readdir(projects);
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	for (const folder of folders) {
		const candidate = path.join(projects, folder, `${id}.jsonl`);
		if (await Bun.file(candidate).exists()) return candidate;
	}
	return undefined;
}

function typedText(record: Record<string, unknown>): string | undefined {
	if (record.type !== "user" || record.isMeta === true || !isRecord(record.message)) return undefined;
	const { content } = record.message;
	let text: string;
	if (typeof content === "string") {
		text = content;
	} else if (Array.isArray(content)) {
		if (content.some(block => isRecord(block) && block.type === "tool_result")) return undefined;
		text = content
			.map(block => (isRecord(block) && block.type === "text" && typeof block.text === "string" ? block.text : ""))
			.join("");
	} else {
		return undefined;
	}
	return text && !Object.hasOwn(INTERRUPT_MARKERS, text) ? text : undefined;
}

/** The entries of the current conversation, oldest first; empty when Claude has not saved it. */
export async function readConversation(configDir: string, cwd: string, id: string): Promise<Entry[]> {
	const file = await transcriptFile(configDir, cwd, id);
	if (!file) return [];
	const decoder = new TextDecoder();
	const entries = new Map<string, Entry>();
	let last: string | undefined;
	for await (const bytes of readLines(Bun.file(file).stream())) {
		let record: unknown;
		try {
			record = JSON.parse(decoder.decode(bytes));
		} catch {
			// Claude may be writing the last line now.
			continue;
		}
		if (!isRecord(record) || typeof record.uuid !== "string" || record.isSidechain === true) continue;
		const parent = typeof record.parentUuid === "string" ? record.parentUuid : undefined;
		entries.set(record.uuid, { uuid: record.uuid, parent, typed: typedText(record) });
		last = record.uuid;
	}
	const chain: Entry[] = [];
	const seen = new Set<string>();
	for (let cursor = last; cursor !== undefined && !seen.has(cursor);) {
		seen.add(cursor);
		const entry = entries.get(cursor);
		if (!entry) break;
		chain.push(entry);
		cursor = entry.parent;
	}
	return chain.reverse();
}

/** The messages the user typed, with the uuid each was sent with, oldest first. */
export function typedInputs(chain: readonly Entry[]): { uuid: string; text: string }[] {
	return chain.flatMap(entry => (entry.typed === undefined ? [] : [{ uuid: entry.uuid, text: entry.typed }]));
}

/**
 * The last entry of the turn the user's message `turn` began: Claude keeps the conversation up to it. Undefined when
 * no turn follows it, or the conversation does not hold it.
 */
export function endOfTurn(chain: readonly Entry[], turn: string): string | undefined {
	const start = chain.findIndex(entry => entry.uuid === turn);
	if (start < 0) return undefined;
	const next = chain.findIndex((entry, index) => index > start && entry.typed !== undefined);
	return next < 0 ? undefined : chain[next - 1]?.uuid;
}
