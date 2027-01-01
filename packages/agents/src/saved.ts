/**
 * The conversations agents' programs keep on disk: Claude Code's, Codex's threads and pi's. Each is listed with its
 * title, folder and time, and resumes in the agent that made it. Listing is cheap however many a program keeps: the
 * newest files by time first, then only their start and end are read.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { agentTranscripts } from "@oh-my-pi/pi-coding-agent/remote/agent-sessions";
import { isEnoent, isRecord } from "@oh-my-pi/pi-utils";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { computeDefaultSessionDirAsync } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { AgentEvent, AgentKind } from "./agent";
import { claudeHistory, claudeLink } from "./agents/claude-translate";
import { CodexAgent } from "./agents/codex";
import { piHistory, piLink } from "./agents/pi";
import { jsonRecords, type Link, type TimedEvent } from "./history";
import { Steps } from "./session/steps";
import { findCodex } from "./wire/codex/program";
import { AGENT_SESSION_ENTRY, type AgentSessionRecord } from "./session/session";
import { transcriptFile, typedMessage } from "./agents/claude-transcript";
import { piSessionsDir } from "./wire/pi/program";

/** A conversation a program keeps, to resume in its agent. */
export interface SavedConversation {
	readonly agent: AgentKind;
	/** What the agent's `open` takes: the program's id of it. */
	readonly id: string;
	/**
	 * The id of the session of ours that goes on with it: the program's id itself, a UUID no session of ours has
	 * otherwise.
	 */
	readonly sessionId: string;
	/** The program's title of it, else the first line of its first message; undefined when it has neither. */
	readonly title?: string;
	/** The folder it runs in. */
	readonly cwd: string;
	/** Epoch ms. */
	readonly created: number;
	readonly modified: number;
}

/** Where a program keeps its conversations. */
export interface SavedSource {
	readonly agent: AgentKind;
	/** Its newest `limit` conversations but those of the ids in `except`, newest first. */
	list(limit: number, except?: ReadonlySet<string>): Promise<SavedConversation[]>;
	/** The conversation of the program's id `id`, when it keeps one. */
	find(id: string): Promise<SavedConversation | undefined>;
	/**
	 * The conversation of the program's id `id` as its agent tells its turns; `after`: an earlier reading's cursor, or
	 * {@link cursor}'s. It throws when `after` is no longer on the conversation's branch: the program went back.
	 */
	history(id: string, cwd: string, after?: string): AsyncIterable<TimedEvent>;
	/** Where the conversation of the program's id `id` stands now: the cursor a reading of all of it would end at. */
	cursor(id: string, cwd: string): Promise<string | undefined>;
}

/** How much of a conversation file's start and of its end is read to list it. */
const WINDOW = 64 * 1024;

function firstLine(text: string | undefined): string | undefined {
	const line = text
		?.split("\n")
		.find(candidate => candidate.trim())
		?.trim();
	return line || undefined;
}

async function entries(dir: string): Promise<string[]> {
	try {
		return await fs.readdir(dir);
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
}

async function modifiedAt(file: string): Promise<number | undefined> {
	try {
		return (await fs.stat(file)).mtimeMs;
	} catch (error) {
		// It went while it was listed.
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

/** `files` by their time, newest first; `except`: the ids, by `idOf` a file, left out. */
async function newest(
	files: readonly string[],
	except: ReadonlySet<string> = new Set(),
	idOf: (file: string) => string = file => file,
): Promise<{ file: string; modified: number }[]> {
	const kept = files.filter(file => !except.has(idOf(file)));
	const timed = await Promise.all(kept.map(async file => ({ file, modified: await modifiedAt(file) })));
	return timed
		.flatMap(({ file, modified }) => (modified === undefined ? [] : [{ file, modified }]))
		.sort((left, right) => right.modified - left.modified || left.file.localeCompare(right.file));
}

/**
 * The first `limit` rows of `files`, newest first: each file read as it comes, `limit` at a time, until as many were
 * rows (a file of a conversation no person began is none).
 */
async function rows(
	files: readonly { file: string; modified: number }[],
	limit: number,
	row: (file: string, modified: number) => Promise<SavedConversation | undefined>,
): Promise<SavedConversation[]> {
	const found: SavedConversation[] = [];
	for (let at = 0; at < files.length && found.length < limit; at += limit) {
		const read = await Promise.all(files.slice(at, at + limit).map(({ file, modified }) => row(file, modified)));
		for (const one of read) if (one && found.length < limit) found.push(one);
	}
	return found;
}

/** The records of a JSONL file's start and of its end, whole lines only; the same record is not read twice. */
/** The id of the last record `link` links: from the file's ends, or all of it when they hold none. */
async function lastLinked(file: string, link: Link): Promise<string | undefined> {
	const { head, tail } = await ends(file);
	const near = [...head, ...tail].findLast(record => link(record) !== undefined);
	if (near) return link(near)?.id;
	let last: string | undefined;
	for await (const record of jsonRecords(file)) last = link(record)?.id ?? last;
	return last;
}

async function ends(file: string): Promise<{ head: Record<string, unknown>[]; tail: Record<string, unknown>[] }> {
	const handle = await fs.open(file);
	try {
		const { size } = await handle.stat();
		const head = Buffer.alloc(Math.min(size, WINDOW));
		await handle.read(head, 0, head.length, 0);
		const tailStart = Math.max(head.length, size - WINDOW);
		const tail = Buffer.alloc(size - tailStart);
		await handle.read(tail, 0, tail.length, tailStart);
		const headLines = head.toString("utf8").split("\n");
		// A window's cut line is no record: the head's last when the file goes on, the tail's first when it starts within.
		if (head.length < size) headLines.pop();
		const tailLines = tail.toString("utf8").split("\n");
		if (tailStart > head.length) tailLines.shift();
		return { head: records(headLines), tail: records(tailLines) };
	} finally {
		await handle.close();
	}
}

function records(lines: readonly string[]): Record<string, unknown>[] {
	return lines.flatMap(line => {
		if (!line.trim()) return [];
		try {
			const value: unknown = JSON.parse(line);
			return isRecord(value) ? [value] : [];
		} catch {
			// The program is writing that line now.
			return [];
		}
	});
}

function timeOf(value: unknown): number | undefined {
	const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
	return Number.isNaN(time) ? undefined : time;
}

function row(
	agent: AgentKind,
	found: { id: string; cwd: string; title: string | undefined; first: string | undefined; created?: number },
	modified: number,
): SavedConversation {
	const title = found.title ?? firstLine(found.first);
	return {
		agent,
		id: found.id,
		sessionId: found.id,
		...(title && { title }),
		cwd: found.cwd,
		created: found.created ?? modified,
		modified,
	};
}

const UUID_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/i;

/** Claude Code's ways in that no person types in: its SDK and `-p`. */
const CLAUDE_PROGRAMMATIC: Record<string, true> = { "sdk-cli": true, "sdk-ts": true, "sdk-py": true };

/**
 * Whether a person began a Claude conversation, as Claude's own list tells it: not by `-p` or the SDK (its
 * `entrypoint`), not a daemon's (`sessionKind`), not a session another one's tool started (its first and last
 * messages `nestedSession`).
 */
function claudeByPerson(head: readonly Record<string, unknown>[], tail: readonly Record<string, unknown>[]): boolean {
	const entrypoint = [...head, ...tail].find(record => typeof record.entrypoint === "string")?.entrypoint;
	if (typeof entrypoint === "string" && Object.hasOwn(CLAUDE_PROGRAMMATIC, entrypoint)) return false;
	const messages = [...head, ...tail].filter(record => "parentUuid" in record);
	const first = messages[0];
	if (first?.sessionKind === "daemon" || first?.sessionKind === "daemon-worker") return false;
	return !(first?.nestedSession === true && messages.at(-1)?.nestedSession === true);
}

/** What a Claude transcript's ends tell: its id and folder, its first message, the title the user or Claude gave. */
async function claudeRow(file: string, modified: number): Promise<SavedConversation | undefined> {
	const { head, tail } = await ends(file);
	if (!claudeByPerson(head, tail)) return undefined;
	let cwd: string | undefined;
	let created: number | undefined;
	let first: string | undefined;
	let given: string | undefined;
	let own: string | undefined;
	for (const record of [...head, ...tail]) {
		if (record.isSidechain === true) continue;
		if (cwd === undefined && typeof record.cwd === "string") cwd = record.cwd;
		created ??= timeOf(record.timestamp);
		if (first === undefined) first = typedMessage(record)?.text;
		if (record.type === "custom-title" && typeof record.customTitle === "string") given = record.customTitle;
		if (record.type === "ai-title" && typeof record.aiTitle === "string") own = record.aiTitle;
	}
	if (cwd === undefined) return undefined;
	const id = path.basename(file, ".jsonl");
	return row("claude", { id, cwd, title: given ?? own, first, ...(created !== undefined && { created }) }, modified);
}

/** Claude Code's conversations, in its config folder (`CLAUDE_CONFIG_DIR`, else `~/.claude`): `projects/<folder>/<id>.jsonl`. */
export function claudeSaved(root = Bun.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude")): SavedSource {
	const projects = path.join(root, "projects");
	return {
		agent: "claude",
		async list(limit, except) {
			const files: string[] = [];
			for (const folder of await entries(projects)) {
				for (const name of await entries(path.join(projects, folder))) {
					if (UUID_FILE.test(name)) files.push(path.join(projects, folder, name));
				}
			}
			return rows(await newest(files, except, file => path.basename(file, ".jsonl")), limit, claudeRow);
		},
		async find(id) {
			for (const folder of await entries(projects)) {
				const file = path.join(projects, folder, `${id}.jsonl`);
				const modified = await modifiedAt(file);
				if (modified !== undefined) return claudeRow(file, modified);
			}
			return undefined;
		},
		async *history(id, cwd, after) {
			const file = await transcriptFile(root, cwd, id);
			if (!file) throw new Error(`Claude Code keeps no conversation ${id}`);
			yield* claudeHistory(file, cwd, after);
		},
		async cursor(id, cwd) {
			const file = await transcriptFile(root, cwd, id);
			if (!file) throw new Error(`Claude Code keeps no conversation ${id}`);
			return lastLinked(file, claudeLink);
		},
	};
}

/** Codex's names of its threads (`session_index.jsonl`), by thread id. */
async function codexNames(root: string): Promise<Map<string, string>> {
	const names = new Map<string, string>();
	let text: string;
	try {
		text = await Bun.file(path.join(root, "session_index.jsonl")).text();
	} catch (error) {
		if (isEnoent(error)) return names;
		throw error;
	}
	for (const record of records(text.split("\n"))) {
		if (typeof record.id === "string" && typeof record.thread_name === "string")
			names.set(record.id, record.thread_name);
	}
	return names;
}

/** A Codex thread's turns, as Codex itself reads them back, through the mapping its agent tells a running turn with. */
async function codexThread(
	root: string,
	id: string,
	cwd: string,
): Promise<readonly { at: number; event: AgentEvent }[]> {
	const found = await findCodex();
	if (!found.found) throw new Error(found.message);
	const codex = await CodexAgent.start(found.path, { cwd, home: root, onEvent: () => {} });
	try {
		return await codex.history(id);
	} finally {
		await codex.close();
	}
}

/** What a Codex rollout's start tells: its thread id, folder and time, and the first message the user typed. */
async function codexRow(
	file: string,
	modified: number,
	names: Map<string, string>,
): Promise<SavedConversation | undefined> {
	const { head } = await ends(file);
	const meta = head[0];
	const payload = meta?.type === "session_meta" && isRecord(meta.payload) ? meta.payload : undefined;
	if (typeof payload?.id !== "string" || typeof payload.cwd !== "string") return undefined;
	// A thread another program ran: `codex exec`, Codex as an MCP server, a subagent of another thread.
	if (payload.source === "exec" || payload.source === "mcp" || isRecord(payload.source)) return undefined;
	let first: string | undefined;
	for (const record of head) {
		const said = isRecord(record.payload) ? record.payload : undefined;
		if (record.type === "event_msg" && said?.type === "user_message" && typeof said.message === "string") {
			first = said.message;
			break;
		}
	}
	const created = timeOf(payload.timestamp);
	return row(
		"codex",
		{
			id: payload.id,
			cwd: payload.cwd,
			title: names.get(payload.id),
			first,
			...(created !== undefined && { created }),
		},
		modified,
	);
}

/** Codex's rollouts: `sessions/<year>/<month>/<day>/rollout-<time>-<id>.jsonl`, and the archived ones. */
async function codexRollouts(root: string): Promise<string[]> {
	const found: string[] = [];
	const walk = async (dir: string, depth: number): Promise<void> => {
		for (const name of await entries(dir)) {
			const child = path.join(dir, name);
			if (name.startsWith("rollout-") && name.endsWith(".jsonl")) found.push(child);
			else if (depth > 0) await walk(child, depth - 1);
		}
	};
	await walk(path.join(root, "sessions"), 3);
	await walk(path.join(root, "archived_sessions"), 0);
	return found;
}

/** The thread id a rollout's name ends with. */
function rolloutId(file: string): string {
	return path.basename(file, ".jsonl").slice(-36);
}

/** Codex's threads, in its home (`CODEX_HOME`, else `~/.codex`). */
export function codexSaved(root = Bun.env.CODEX_HOME || path.join(os.homedir(), ".codex")): SavedSource {
	return {
		agent: "codex",
		async list(limit, except) {
			const [rollouts, names] = await Promise.all([codexRollouts(root), codexNames(root)]);
			return rows(await newest(rollouts, except, rolloutId), limit, (file, modified) =>
				codexRow(file, modified, names),
			);
		},
		async find(id) {
			const file = (await codexRollouts(root)).find(rollout => rolloutId(rollout) === id);
			const modified = file === undefined ? undefined : await modifiedAt(file);
			return file === undefined || modified === undefined
				? undefined
				: codexRow(file, modified, await codexNames(root));
		},
		async *history(id, cwd, after) {
			const told = await codexThread(root, id, cwd);
			if (after !== undefined && !told.some(({ event }) => event.type === "turn_end" && event.turn === after)) {
				throw new Error("Codex's thread went back before what Omoi took of it");
			}
			// A turn is read whole: the cursor is the last turn read, and a later reading goes on after it.
			let turn = "";
			let reached = after === undefined;
			for (const { at, event } of told) {
				if (event.type === "turn_start") turn = event.turn;
				if (!reached) {
					reached = event.type === "turn_end" && event.turn === after;
					continue;
				}
				yield { at, event, cursor: turn };
			}
		},
		async cursor(id, cwd) {
			let turn: string | undefined;
			for (const { event } of await codexThread(root, id, cwd)) if (event.type === "turn_start") turn = event.turn;
			return turn;
		},
	};
}

function piText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(part => (isRecord(part) && part.type === "text" && typeof part.text === "string" ? part.text : ""))
		.join("");
}

/** What a pi conversation file's ends tell: its header, its name, its first message of the user. */
async function piRow(file: string, modified: number): Promise<SavedConversation | undefined> {
	const { head, tail } = await ends(file);
	const header = head[0];
	if (header?.type !== "session" || typeof header.id !== "string" || typeof header.cwd !== "string") return undefined;
	let name: string | undefined;
	let first: string | undefined;
	for (const record of [...head, ...tail]) {
		if (record.type === "session_info")
			name = typeof record.name === "string" && record.name ? record.name : undefined;
		if (
			first === undefined &&
			record.type === "message" &&
			isRecord(record.message) &&
			record.message.role === "user"
		) {
			first = piText(record.message.content);
		}
	}
	const created = timeOf(header.timestamp);
	return row(
		"pi",
		{ id: header.id, cwd: header.cwd, title: name, first, ...(created !== undefined && { created }) },
		modified,
	);
}

/** The id a pi conversation file's name ends with. */
function piId(file: string): string {
	const name = path.basename(file, ".jsonl");
	return name.slice(name.lastIndexOf("_") + 1);
}

/** pi's conversations: `<sessions>/--<folder>--/<time>_<id>.jsonl`. */
export function piSaved(sessions = piSessionsDir()): SavedSource {
	const files = async (named: (name: string) => boolean) => {
		const found: string[] = [];
		for (const folder of await entries(sessions)) {
			for (const name of await entries(path.join(sessions, folder))) {
				if (name.endsWith(".jsonl") && named(name)) found.push(path.join(sessions, folder, name));
			}
		}
		return found;
	};
	return {
		agent: "pi",
		async list(limit, except) {
			return rows(await newest(await files(() => true), except, piId), limit, piRow);
		},
		async find(id) {
			const [file] = await newest(await files(name => piId(name) === id));
			return file && piRow(file.file, file.modified);
		},
		async *history(id, cwd, after) {
			const [file] = await files(name => piId(name) === id);
			if (!file) throw new Error(`pi keeps no conversation ${id}`);
			yield* piHistory(file, cwd, after);
		},
		async cursor(id) {
			const [file] = await files(name => piId(name) === id);
			if (!file) throw new Error(`pi keeps no conversation ${id}`);
			return lastLinked(file, piLink);
		},
	};
}

const SOURCES = (): SavedSource[] => [claudeSaved(), codexSaved(), piSaved()];

/** What a transcript of ours told of the conversations it went on with, while the file stays the same. */
const oursByFile = new Map<string, { modified: number; conversations: readonly string[] }>();

/**
 * The conversations of `agent`'s program that sessions of ours went on with: the ones their records name, and the
 * ones imported (named by their session id). A record is written as a session opens its conversation, or goes on with
 * another one after an account's limit: at a transcript's start or end.
 */
export async function conversationsOfOurs(agent: AgentKind, root = agentTranscripts(agent)): Promise<Set<string>> {
	const files: string[] = [];
	for (const folder of await entries(root)) {
		for (const name of await entries(path.join(root, folder))) {
			if (name.endsWith(".jsonl")) files.push(path.join(root, folder, name));
		}
	}
	const found = new Set<string>();
	await Promise.all(
		files.map(async file => {
			const modified = await modifiedAt(file);
			if (modified === undefined) return;
			let known = oursByFile.get(file);
			if (known?.modified !== modified) {
				const { head, tail } = await ends(file);
				const conversations: string[] = [];
				for (const record of [...head, ...tail]) {
					if (record.type === "session" && typeof record.id === "string") conversations.push(record.id);
					const data =
						record.type === "custom" && record.customType === AGENT_SESSION_ENTRY ? record.data : undefined;
					if (isRecord(data) && data.agent === agent && typeof data.conversation === "string") {
						conversations.push(data.conversation);
					}
				}
				known = { modified, conversations };
				oursByFile.set(file, known);
			}
			for (const conversation of known.conversations) found.add(conversation);
		}),
	);
	return found;
}

/** The newest `limit` conversations of every source that no session of ours went on with yet, newest first. */
export async function savedConversations(options: {
	limit: number;
	sources?: readonly SavedSource[];
	/** The conversations of an agent that sessions of ours went on with; {@link conversationsOfOurs}. */
	ours?: (agent: AgentKind) => Promise<Set<string>>;
}): Promise<SavedConversation[]> {
	const ours = options.ours ?? (agent => conversationsOfOurs(agent));
	const lists = await Promise.all(
		(options.sources ?? SOURCES()).map(async source => {
			const taken = await ours(source.agent);
			const listed = await source.list(options.limit, taken);
			// A file named otherwise than by its conversation's id is left out by the id it holds.
			return listed.filter(saved => !taken.has(saved.id));
		}),
	);
	return lists
		.flat()
		.sort((left, right) => right.modified - left.modified || left.id.localeCompare(right.id))
		.slice(0, options.limit);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The conversation a session of ours of id `sessionId` goes on with, when a program keeps it. */
export async function savedConversation(
	sessionId: string,
	sources: readonly SavedSource[] = SOURCES(),
): Promise<SavedConversation | undefined> {
	// Only an id of the programs' own form names a file.
	if (!UUID.test(sessionId)) return undefined;
	for (const source of sources) {
		const found = await source.find(sessionId);
		if (found) return found;
	}
	return undefined;
}

/** The entry that tells what of a program's conversation a transcript of ours holds: where a next import goes on. */
export const AGENT_IMPORT_ENTRY = "agent-import";

/** The transcript of ours of id `sessionId`, in whichever project folder of `root` it lies. */
async function transcriptOf(root: string, sessionId: string): Promise<string | undefined> {
	for (const folder of await entries(root)) {
		for (const name of await entries(path.join(root, folder))) {
			if (name.endsWith(`_${sessionId}.jsonl`)) return path.join(root, folder, name);
		}
	}
	return undefined;
}

/** What the last import into a transcript read to; undefined when no import made it. */
function lastImport(manager: SessionManager): { through?: string } | undefined {
	const entries = manager.getEntriesView();
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry?.type !== "custom" || entry.customType !== AGENT_IMPORT_ENTRY || !isRecord(entry.data)) continue;
		return typeof entry.data.through === "string" ? { through: entry.data.through } : {};
	}
	return undefined;
}

/**
 * Makes a program's saved conversation a session of ours, to go on with in its agent: a transcript in the agent's
 * transcripts (`agentTranscripts`) holding its past turns as the session writes an agent's turns, each at the time it
 * happened, and the record that names the conversation, so the session opens that one. Its id is the conversation's
 * `sessionId`. Asked again, it adds what the program kept since. The transcript is written beside and moved in
 * whole: a cut in the middle leaves none or the one before.
 */
export async function importConversation(
	saved: SavedConversation,
	options: { root?: string; sources?: readonly SavedSource[] } = {},
): Promise<string> {
	const source = (options.sources ?? SOURCES()).find(candidate => candidate.agent === saved.agent);
	if (!source) throw new Error(`Omoi reads no conversations of ${saved.agent}`);
	const root = options.root ?? agentTranscripts(saved.agent);
	const storage = new FileSessionStorage();
	const existing = await transcriptOf(root, saved.sessionId);
	const dir = existing ? path.dirname(existing) : await computeDefaultSessionDirAsync(saved.cwd, storage, root);
	await fs.mkdir(dir, { recursive: true });
	const stage = await fs.mkdtemp(path.join(dir, ".import-"));
	try {
		let manager: SessionManager;
		let after: string | undefined;
		if (existing) {
			const staged = path.join(stage, path.basename(existing));
			await fs.copyFile(existing, staged);
			manager = await SessionManager.open(staged, stage, storage, { throwIfMissing: true });
			const imported = lastImport(manager);
			// A session of ours that was no import has nothing to take from the program.
			if (!imported) {
				await manager.close();
				return saved.sessionId;
			}
			after = imported.through;
		} else {
			manager = SessionManager.create(saved.cwd, stage, storage, { sessionId: saved.sessionId });
			const record: AgentSessionRecord = { agent: saved.agent, conversation: saved.id };
			manager.appendCustomEntry(AGENT_SESSION_ENTRY, record);
			if (saved.title) await manager.setSessionName(saved.title);
		}
		let time = saved.created;
		let through = after;
		const steps = new Steps(
			{ append: message => manager.appendMessage(message), emit: () => {}, streaming: () => {} },
			() => ({ provider: saved.agent, model: saved.agent }),
			() => time,
		);
		for await (const { at, event, cursor } of source.history(saved.id, saved.cwd, after)) {
			time = at;
			steps.write(event);
			through = cursor;
		}
		if (existing && through === after) {
			await manager.close();
			return saved.sessionId;
		}
		manager.appendCustomEntry(AGENT_IMPORT_ENTRY, {
			conversation: saved.id,
			...(through !== undefined && { through }),
		});
		await manager.flush();
		const file = manager.getSessionFile();
		await manager.close();
		if (!file) throw new Error("The imported conversation was not written");
		await fs.rename(file, existing ?? path.join(dir, path.basename(file)));
		return saved.sessionId;
	} finally {
		await fs.rm(stage, { recursive: true, force: true });
	}
}
