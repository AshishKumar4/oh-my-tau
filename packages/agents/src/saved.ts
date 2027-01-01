/**
 * The conversations agents' programs keep on disk: Claude Code's, Codex's threads and pi's. Each is listed with its
 * title, folder and time, and resumes in the agent that made it. Listing is cheap however many a program keeps: the
 * newest files by time first, then only their start and end are read.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { agentTranscripts } from "@oh-my-pi/pi-coding-agent/remote/agent-sessions";
import { ConcatSink, isEnoent, isEnotdir, isRecord, logger } from "@oh-my-pi/pi-utils";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { computeDefaultSessionDirAsync } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { AgentEvent, AgentKind } from "./agent";
import { claudeHistory, claudeLink, claudeStep } from "./agents/claude-translate";
import { CodexAgent } from "./agents/codex";
import { piHistory, piLink, piSessionFile, piStep } from "./agents/pi";
import { ends, jsonRecords, records, standing, type TimedEvent, WentBack } from "./history";
import { Steps } from "./session/steps";
import { findCodex } from "./wire/codex/program";
import { ReadIn } from "./session/reading";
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
	 * The conversation of the program's id `id` as its agent tells its turns, a turn still running at its end without
	 * its `turn_end`; `after`: an earlier reading's cursor, or {@link cursor}'s. It throws {@link WentBack} when `after` is
	 * no longer on the conversation's branch.
	 */
	history(id: string, cwd: string, after?: string): AsyncIterable<TimedEvent>;
	/**
	 * Where the conversation of the program's id `id` stands now: the cursor a reading of all of it would end at. A
	 * conversation the program keeps no file of yet has nothing in it: no cursor, and its history is empty.
	 */
	cursor(id: string, cwd: string): Promise<string | undefined>;
}

function firstLine(text: string | undefined): string | undefined {
	const line = text
		?.split("\n")
		.find(candidate => candidate.trim())
		?.trim();
	return line || undefined;
}

/** The names in the folder `dir`: none when it is not there, or a file stands in its place. */
async function entries(dir: string): Promise<string[]> {
	try {
		return await fs.readdir(dir);
	} catch (error) {
		if (isEnoent(error) || isEnotdir(error)) return [];
		throw error;
	}
}

/** How many files a listing reads at once. */
const AT_ONCE = 16;

/** `work` of each of `items`, `AT_ONCE` at a time, in their order. */
async function each<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
	const done: R[] = [];
	for (let at = 0; at < items.length; at += AT_ONCE)
		done.push(...(await Promise.all(items.slice(at, at + AT_ONCE).map(work))));
	return done;
}

/** A program's file as a listing finds it: its time and size tell whether it changed since it was read. */
interface Listed {
	readonly file: string;
	readonly modified: number;
	readonly size: number;
}

async function listed(file: string): Promise<Listed | undefined> {
	try {
		const { mtimeMs, size } = await fs.stat(file);
		return { file, modified: mtimeMs, size };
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
): Promise<Listed[]> {
	const timed = await each(
		files.filter(file => !except.has(idOf(file))),
		listed,
	);
	return timed
		.flatMap(file => (file === undefined ? [] : [file]))
		.sort((left, right) => right.modified - left.modified || left.file.localeCompare(right.file));
}

/** What a program's file tells of its conversation, for its row. */
interface Found {
	readonly id: string;
	readonly cwd: string;
	readonly title: string | undefined;
	readonly first: string | undefined;
	readonly created?: number;
}

/**
 * What each file was found to be, as a listing read it: it stands while the file's time and size stay, so a listing
 * again reads only what changed. A listing of a folder forgets the files gone from it.
 */
class ByFile<T> {
	readonly #known = new Map<string, { modified: number; size: number; fact: T }>();

	async of(file: Listed, read: (file: string) => Promise<T>): Promise<T> {
		const known = this.#known.get(file.file);
		if (known?.modified === file.modified && known.size === file.size) return known.fact;
		const fact = await read(file.file);
		this.#known.set(file.file, { modified: file.modified, size: file.size, fact });
		return fact;
	}

	/** `files`: all a listing found in the folder `root`; what it no longer holds is forgotten. */
	forgetGone(root: string, files: readonly string[]): void {
		const held = new Set(files);
		const inside = root + path.sep;
		for (const file of this.#known.keys()) if (file.startsWith(inside) && !held.has(file)) this.#known.delete(file);
	}
}

/** A program's file's conversation, or undefined where no person began it. */
const foundByFile = new ByFile<Found | undefined>();

/**
 * The first `limit` rows of `files`, newest first: each file read as it comes (or known from a listing before while
 * it stayed the same), `AT_ONCE` at a time, until as many were rows (a file of a conversation no person began is none).
 */
async function rows(
	files: readonly Listed[],
	limit: number,
	read: (file: string) => Promise<Found | undefined>,
	rowOf: (found: Found, modified: number) => SavedConversation,
): Promise<SavedConversation[]> {
	const kept: SavedConversation[] = [];
	for (let at = 0; at < files.length && kept.length < limit; at += AT_ONCE) {
		const batch = files.slice(at, at + AT_ONCE);
		const found = await Promise.all(batch.map(file => foundByFile.of(file, read)));
		for (const [index, one] of found.entries()) {
			const file = batch[index];
			if (one && file && kept.length < limit) kept.push(rowOf(one, file.modified));
		}
	}
	return kept;
}

/** The turn a Codex rollout's record tells ended (it finished, or was stopped). */
function codexTurnEnded(record: Record<string, unknown>): string | undefined {
	const said = record.type === "event_msg" && isRecord(record.payload) ? record.payload : undefined;
	const ended = said?.type === "task_complete" || said?.type === "turn_aborted";
	return ended && typeof said.turn_id === "string" ? said.turn_id : undefined;
}

/**
 * Where a Codex rollout stands: its last turn that ended. Read from the file's end; all of it when that tells none:
 * the file's start never answers for its end.
 */
async function codexStanding(file: string): Promise<string | undefined> {
	const { head, tail, whole } = await ends(file);
	const near = (whole ? head : tail).findLast(record => codexTurnEnded(record) !== undefined);
	if (near) return codexTurnEnded(near);
	if (whole) return undefined;
	let last: string | undefined;
	for await (const record of jsonRecords(file)) last = codexTurnEnded(record) ?? last;
	return last;
}

function timeOf(value: unknown): number | undefined {
	const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
	return Number.isNaN(time) ? undefined : time;
}

function row(agent: AgentKind, found: Found, modified: number): SavedConversation {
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
async function claudeFound(file: string): Promise<Found | undefined> {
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
	return { id, cwd, title: given ?? own, first, ...(created !== undefined && { created }) };
}

const claudeRow = (found: Found, modified: number) => row("claude", found, modified);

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
			foundByFile.forgetGone(projects, files);
			const byId = (file: string) => path.basename(file, ".jsonl");
			return rows(await newest(files, except, byId), limit, claudeFound, claudeRow);
		},
		async find(id) {
			for (const folder of await entries(projects)) {
				const file = await listed(path.join(projects, folder, `${id}.jsonl`));
				if (file === undefined) continue;
				const found = await foundByFile.of(file, claudeFound);
				return found && claudeRow(found, file.modified);
			}
			return undefined;
		},
		async *history(id, cwd, after) {
			// Claude writes its transcript at the conversation's first message.
			const file = await transcriptFile(root, cwd, id);
			if (file) yield* claudeHistory(file, cwd, after);
		},
		async cursor(id, cwd) {
			const file = await transcriptFile(root, cwd, id);
			return file && standing(file, claudeLink, claudeStep);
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

/**
 * What a Codex rollout's start tells: its thread id, folder and time, and the first message the user typed. Its title
 * is Codex's name of the thread, kept apart (`codexNames`).
 */
async function codexFound(file: string): Promise<Found | undefined> {
	const records = jsonRecords(file);
	try {
		const { value: meta } = await records.next();
		const payload = meta?.type === "session_meta" && isRecord(meta.payload) ? meta.payload : undefined;
		if (typeof payload?.id !== "string" || typeof payload.cwd !== "string") return undefined;
		// A thread another program ran: `codex exec`, Codex as an MCP server, a subagent of another thread.
		if (payload.source === "exec" || payload.source === "mcp" || isRecord(payload.source)) return undefined;
		const created = timeOf(payload.timestamp);
		return {
			id: payload.id,
			cwd: payload.cwd,
			title: undefined,
			first: await codexFirst(records),
			...(created !== undefined && { created }),
		};
	} finally {
		await records.return(undefined);
	}
}

/** A Codex thread's row, under the name Codex gave it where it gave one. */
function codexRow(found: Found, modified: number, names: Map<string, string>): SavedConversation {
	return row("codex", { ...found, title: names.get(found.id) }, modified);
}

const codexText = type({ type: "'text'", text: "string" });

/**
 * The first message the user typed, of a Codex rollout's records: the CLI's `user_message` event, or the app server's
 * completed `UserMessage` item. Read up to the model's first answer: it comes before that, when at all.
 */
async function codexFirst(records: AsyncGenerator<Record<string, unknown>>): Promise<string | undefined> {
	for await (const record of records) {
		const said = isRecord(record.payload) ? record.payload : undefined;
		if (!said) continue;
		if (record.type === "event_msg" && said.type === "user_message" && typeof said.message === "string") {
			return said.message;
		}
		const item = said.type === "item_completed" && isRecord(said.item) ? said.item : undefined;
		if (record.type === "event_msg" && item?.type === "UserMessage" && Array.isArray(item.content)) {
			return item.content
				.flatMap(part => {
					const words = codexText(part);
					return words instanceof type.errors ? [] : [words.text];
				})
				.join("");
		}
		if (record.type === "response_item" && said.type === "message" && said.role === "assistant") return undefined;
	}
	return undefined;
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
			foundByFile.forgetGone(root, rollouts);
			return rows(await newest(rollouts, except, rolloutId), limit, codexFound, (found, modified) =>
				codexRow(found, modified, names),
			);
		},
		async find(id) {
			const rollout = (await codexRollouts(root)).find(candidate => rolloutId(candidate) === id);
			const file = rollout === undefined ? undefined : await listed(rollout);
			if (file === undefined) return undefined;
			const found = await foundByFile.of(file, codexFound);
			return found && codexRow(found, file.modified, await codexNames(root));
		},
		async *history(id, cwd, after) {
			// Codex writes its rollout at the thread's first message.
			if (!(await codexRollouts(root)).some(rollout => rolloutId(rollout) === id)) return;
			const told = await codexThread(root, id, cwd);
			const ended = new Set(told.flatMap(({ event }) => (event.type === "turn_end" ? [event.turn] : [])));
			if (after !== undefined && !ended.has(after)) throw new WentBack("Codex");
			// The cursor is a turn that ended: a later reading goes on after it. A turn still running has none.
			let turn = "";
			let reached = after === undefined;
			for (const { at, event } of told) {
				if (event.type === "turn_start") turn = event.turn;
				if (!reached) {
					reached = event.type === "turn_end" && event.turn === after;
					continue;
				}
				yield { at, event, ...(ended.has(turn) && { cursor: turn }) };
			}
		},
		async cursor(id) {
			const file = (await codexRollouts(root)).find(rollout => rolloutId(rollout) === id);
			return file && codexStanding(file);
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
async function piFound(file: string): Promise<Found | undefined> {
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
	return { id: header.id, cwd: header.cwd, title: name, first, ...(created !== undefined && { created }) };
}

const piRow = (found: Found, modified: number) => row("pi", found, modified);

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
			const all = await files(() => true);
			foundByFile.forgetGone(sessions, all);
			return rows(await newest(all, except, piId), limit, piFound, piRow);
		},
		async find(id) {
			const [file] = await newest(await files(name => piId(name) === id));
			const found = file && (await foundByFile.of(file, piFound));
			return file && found && piRow(found, file.modified);
		},
		async *history(id, cwd, after) {
			// pi writes its file once the first answer came.
			const file = await piSessionFile(sessions, id);
			if (file) yield* piHistory(file, cwd, after);
		},
		async cursor(id) {
			const file = await piSessionFile(sessions, id);
			return file && standing(file, piLink, piStep);
		},
	};
}

const SOURCES = (): SavedSource[] => [claudeSaved(), codexSaved(), piSaved()];

/** Where Omoi reads the saved conversations of the agent `kind` from, in the program's own folders. */
export function savedSource(kind: AgentKind): SavedSource | undefined {
	return SOURCES().find(source => source.agent === kind);
}

/** What a transcript of ours told of the conversations it went on with. */
const oursByFile = new ByFile<readonly string[]>();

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
	oursByFile.forgetGone(root, files);
	const found = new Set<string>();
	await each(files, async name => {
		const file = await listed(name);
		if (file === undefined) return;
		const conversations = await oursByFile.of(file, async () => {
			const { head, tail } = await ends(name);
			const named: string[] = [];
			for (const record of [...head, ...tail]) {
				if (record.type === "session" && typeof record.id === "string") named.push(record.id);
				const data =
					record.type === "custom" && record.customType === AGENT_SESSION_ENTRY ? record.data : undefined;
				if (isRecord(data) && data.agent === agent && typeof data.conversation === "string") {
					named.push(data.conversation);
				}
			}
			return named;
		});
		for (const conversation of conversations) found.add(conversation);
	});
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
			try {
				const taken = await ours(source.agent);
				const listed = await source.list(options.limit, taken);
				// A file named otherwise than by its conversation's id is left out by the id it holds.
				return listed.filter(saved => !taken.has(saved.id));
			} catch (error) {
				// One program's folder that cannot be read leaves the others' list whole.
				logger.warn("A program's saved conversations were not listed", {
					agent: source.agent,
					error: String(error),
				});
				return [];
			}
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

/** The transcript of ours of id `sessionId`, in whichever project folder of `root` it lies. */
async function transcriptOf(root: string, sessionId: string): Promise<string | undefined> {
	for (const folder of await entries(root)) {
		for (const name of await entries(path.join(root, folder))) {
			if (name.endsWith(`_${sessionId}.jsonl`)) return path.join(root, folder, name);
		}
	}
	return undefined;
}

/**
 * The transcript `file` written to `into` line by line, each message's entry at its message's time: the session
 * stamps an entry with the time it writes it, and an imported one was said long before. Only one line is in memory.
 */
async function stampAsSaid(file: string, into: string): Promise<void> {
	const writer = Bun.file(into).writer();
	const decoder = new TextDecoder();
	const lines = new ConcatSink();
	for await (const chunk of Bun.file(file).stream()) {
		for (const bytes of lines.appendAndFlushLines(chunk)) {
			const line = decoder.decode(bytes);
			const entry: unknown = JSON.parse(line);
			const message = isRecord(entry) && entry.type === "message" ? entry.message : undefined;
			const said = isRecord(message) && typeof message.timestamp === "number" ? message.timestamp : undefined;
			writer.write(
				`${isRecord(entry) && said !== undefined ? JSON.stringify({ ...entry, timestamp: new Date(said).toISOString() }) : line}\n`,
			);
		}
	}
	await writer.end();
}

/**
 * Makes a program's saved conversation a session of ours, to go on with in its agent: a transcript in the agent's
 * transcripts (`agentTranscripts`) holding its whole turns as the session writes an agent's turns, each at the time
 * it happened, the record that names the conversation, so the session opens that one, and the record of where it read
 * to, so the session reads on from there. Its id is the conversation's `sessionId`; a transcript of that id already
 * there is left as it is. The transcript is written beside and moved in whole: a cut in the middle leaves none.
 */
export async function importConversation(
	saved: SavedConversation,
	options: { root?: string; sources?: readonly SavedSource[] } = {},
): Promise<string> {
	const source = (options.sources ?? SOURCES()).find(candidate => candidate.agent === saved.agent);
	if (!source) throw new Error(`Omoi reads no conversations of ${saved.agent}`);
	const root = options.root ?? agentTranscripts(saved.agent);
	if (await transcriptOf(root, saved.sessionId)) return saved.sessionId;
	const storage = new FileSessionStorage();
	const dir = await computeDefaultSessionDirAsync(saved.cwd, storage, root);
	await fs.mkdir(dir, { recursive: true });
	const stage = await fs.mkdtemp(path.join(dir, ".import-"));
	try {
		const manager = SessionManager.create(saved.cwd, stage, storage, { sessionId: saved.sessionId });
		const record: AgentSessionRecord = { agent: saved.agent, conversation: saved.id };
		manager.appendCustomEntry(AGENT_SESSION_ENTRY, record);
		if (saved.title) await manager.setSessionName(saved.title);
		// On disk from the start, so that each entry is written as it is read: a conversation with no whole turn yet
		// is a session too.
		await manager.ensureOnDisk();
		// Through the session's one comparison, turn by turn as the history yields them: its whole turns, each input
		// with its record in the program's conversation, and how far it read. A turn still running there comes with
		// the session's next reading.
		const reader = new ReadIn(
			{
				manager,
				writer: now =>
					new Steps(
						{ append: message => manager.appendMessage(message), emit: () => {}, streaming: () => {} },
						() => ({ provider: saved.agent, model: saved.agent }),
						now,
					),
			},
			{ id: saved.id },
			true,
			[],
		);
		let turn: TimedEvent[] = [];
		// The program keeps the conversation itself: what is written may stay on disk, not in memory. Putting it there
		// walks every entry, so it is done once an eighth more came since: all the walks cost nine of the whole, and
		// memory holds at most a ninth.
		let cooled = manager.getEntriesView().length;
		for await (const told of source.history(saved.id, saved.cwd)) {
			turn.push(told);
			if (told.event.type !== "turn_end") continue;
			reader.turn(turn, true);
			turn = [];
			const written = manager.getEntriesView().length;
			if (8 * (written - cooled) < written) continue;
			cooled = written;
			manager.setReaderHeldThrough(manager.getLeafId() ?? undefined);
		}
		reader.turn(turn, false);
		reader.finish();
		await manager.flush();
		const file = manager.getSessionFile();
		await manager.close();
		if (!file) throw new Error("The imported conversation was not written");
		const stamped = path.join(stage, `stamped-${path.basename(file)}`);
		await stampAsSaid(file, stamped);
		await fs.rename(stamped, path.join(dir, path.basename(file)));
		return saved.sessionId;
	} finally {
		await fs.rm(stage, { recursive: true, force: true });
	}
}
