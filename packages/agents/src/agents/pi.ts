/**
 * pi as an agent, over `pi --mode rpc`. pi asks no permissions and has no plan mode; its extensions' dialogs come as
 * questions. A turn is one run of pi, until it settles.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { readModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models/cache-provider-id";
import { getAgentDir, getModelDbPath, isEnoent, isEnotdir, isRecord } from "@oh-my-pi/pi-utils";
import type { Agent, AgentEvent, AgentStart, AgentToolCall, StartAgent, TurnEndReason } from "../agent";
import {
	branchOf,
	jsonRecords,
	lastTyped,
	type Link,
	type Step,
	standing,
	type TimedEvent,
	TurnEnds,
	WentBack,
} from "../history";
import { findPi, piAgentDir, piSessionsDir } from "../wire/pi/program";
import { imageParts } from "../images";
import { textPart } from "../wire/pi/protocol";
import { callEnd, callStart, decode, errorSentence, type RpcAccountRun, type RpcAgentSpec, rpcAgent } from "./rpc";

const pathInput = type({ path: "string", "offset?": "number", "limit?": "number" });
const commandInput = type({ command: "string" });
const writeInput = type({ path: "string", content: "string" });
const searchInput = type({ pattern: "string", "path?": "string" });
const clearedQueue = type({ steering: "string[]" });

/** The omp tool a pi tool stands for. */
function ompTool(name: string, args: Record<string, unknown>): AgentToolCall {
	const read = pathInput(args);
	switch (name) {
		case "bash": {
			const bash = commandInput(args);
			if (!(bash instanceof type.errors)) return { tool: "bash", args: { command: bash.command } };
			break;
		}
		case "read":
			if (!(read instanceof type.errors)) {
				const start = read.offset ?? 1;
				const selector =
					read.offset === undefined && read.limit === undefined
						? ""
						: `:${start}-${read.limit === undefined ? "" : start + read.limit - 1}`;
				return { tool: "read", args: { path: `${read.path}${selector}` } };
			}
			break;
		case "ls":
			if (!(read instanceof type.errors)) return { tool: "read", args: { path: read.path } };
			break;
		case "edit":
			if (!(read instanceof type.errors)) return { tool: "edit", args: { path: read.path } };
			break;
		case "write": {
			const write = writeInput(args);
			if (!(write instanceof type.errors))
				return { tool: "write", args: { path: write.path, content: write.content } };
			break;
		}
		case "grep":
		case "find": {
			const search = searchInput(args);
			if (!(search instanceof type.errors)) {
				return { tool: name, args: { pattern: search.pattern, ...(search.path && { path: search.path }) } };
			}
			break;
		}
	}
	return { tool: name, args };
}

/** Where pi keeps its own things, and where its folders on Omoi Agent's tokens go. */
export interface PiFolders {
	/** pi's own folder: its sign-ins, settings and conversations. */
	readonly own: string;
	/** The folders pi runs in on Omoi Agent's accounts, one per process: `home-<pid>-…`. */
	readonly homes: string;
	/** Omoi Agent's models database: what its accounts serve, as it last asked the providers. */
	readonly models: string;
	/** pi's conversations: `<sessions>/--<folder>--/<time>_<id>.jsonl`. */
	readonly sessions: string;
}

function piFolders(cwd: string): PiFolders {
	return {
		own: piAgentDir(cwd),
		homes: path.join(getAgentDir(), "agents", "pi"),
		models: getModelDbPath(),
		sessions: piSessionsDir(cwd),
	};
}

/** The file pi keeps the conversation `id` in, in its conversations' folder `sessions`; none before its first answer. */
export async function piSessionFile(sessions: string, id: string): Promise<string | undefined> {
	for (const folder of await folderNames(sessions)) {
		for (const name of await folderNames(path.join(sessions, folder))) {
			if (name.endsWith(`_${id}.jsonl`)) return path.join(sessions, folder, name);
		}
	}
	return undefined;
}

async function folderNames(dir: string): Promise<string[]> {
	try {
		return await fs.readdir(dir);
	} catch (error) {
		// No folder, or a file in its place.
		if (isEnoent(error) || isEnotdir(error)) return [];
		throw error;
	}
}

/** The provider of the model the conversation in `file` runs on: its branch's last model change or answer names it. */
async function modelProvider(file: string): Promise<string | undefined> {
	const branch = await branchOf(file, piLink);
	let provider: string | undefined;
	for await (const record of jsonRecords(file)) {
		if (typeof record.id !== "string" || !branch.has(record.id)) continue;
		if (record.type === "model_change" && typeof record.provider === "string") provider = record.provider;
		const { message } = record;
		if (record.type === "message" && isRecord(message) && message.role === "assistant") {
			if (typeof message.provider === "string") provider = message.provider;
		}
	}
	return provider;
}

/**
 * The models Omoi Agent's accounts of `provider` serve, the provider's first choice first, as it last asked the
 * provider; undefined when it never asked (its list is then its own).
 */
function servedModels(db: string, provider: string): readonly string[] | undefined {
	const cache = readModelCache(resolveModelCacheProviderId(provider), Number.POSITIVE_INFINITY, Date.now, db);
	if (!cache?.payloadAuthoritative) return undefined;
	const rank = (priority: number | undefined) => priority ?? Number.MAX_SAFE_INTEGER;
	return cache.models.toSorted((left, right) => rank(left.priority) - rank(right.priority)).map(model => model.id);
}

/** The folders this process's programs run in now. */
const homesInUse = new Set<string>();

function isRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// It runs as another user.
		return error instanceof Error && "code" in error && error.code === "EPERM";
	}
}

/**
 * pi on access tokens of Omoi Agent: a folder of pi's own (`PI_CODING_AGENT_DIR`) that holds everything of the user's
 * through links, but its sign-ins, which are the tokens as pi keeps a sign-in: the access token, no refresh token, and
 * an expiry pi never reaches, so it never renews one itself: Omoi Agent does, between turns. (As a key, pi takes no
 * Codex model at all: its Codex models need a sign-in.)
 */
async function piOnTokens({ own, homes }: PiFolders, tokens: ReadonlyMap<string, string>): Promise<RpcAccountRun> {
	await fs.mkdir(path.join(own, "sessions"), { recursive: true });
	await fs.mkdir(homes, { recursive: true, mode: 0o700 });
	// Folders no program runs in hold tokens no one uses: of processes that are gone, or left here by a cleanup that
	// failed.
	for (const left of await fs.readdir(homes)) {
		const pid = Number(/^home-(\d+)-/.exec(left)?.[1]);
		const folder = path.join(homes, left);
		const unused = pid === process.pid ? !homesInUse.has(folder) : pid > 0 && !isRunning(pid);
		if (unused) await fs.rm(folder, { recursive: true, force: true });
	}
	const home = await fs.mkdtemp(path.join(homes, `home-${process.pid}-`));
	homesInUse.add(home);
	// Settings pi writes first land in the user's folder too.
	const entries = new Set([...(await fs.readdir(own)), "settings.json"]);
	for (const entry of entries) {
		if (!entry.startsWith("auth.json")) await fs.symlink(path.join(own, entry), path.join(home, entry));
	}
	const auth = Object.fromEntries(
		[...tokens].map(([provider, access]) => [
			provider,
			{ type: "oauth", access, refresh: "", expires: Number.MAX_SAFE_INTEGER },
		]),
	);
	await fs.writeFile(path.join(home, "auth.json"), JSON.stringify(auth), { mode: 0o600 });
	return {
		env: { PI_CODING_AGENT_DIR: home },
		close: async () => {
			// No program runs in it from now on: a cleanup that fails leaves it to the next sweep.
			homesInUse.delete(home);
			await fs.rm(home, { recursive: true, force: true });
		},
	};
}

/** pi's tools as omp's cards. */
const PI_TOOLS = { tool: ompTool };

const piSpec = (folders: PiFolders): RpcAgentSpec => ({
	kind: "pi",
	name: "pi",
	capabilities: {
		steer: true,
		resume: true,
		fork: true,
		rewind: false,
		images: true,
		models: true,
		efforts: true,
		// pi keeps one sign-in and one folder of conversations.
		movesAccounts: false,
		compact: true,
		plan: false,
		approvals: false,
	},
	// The exact conversation, made when it has no message yet.
	resume: conversation => ["--session-id", conversation],
	tool: ompTool,
	commands: "get_commands",
	endsAt: "agent_settled",
	forkCuts: "before",
	copyWhole: "clone",
	// pi's Esc: take the queued steers back, then stop.
	stop: async client => {
		const cleared = decode(clearedQueue, await client.request({ type: "clear_queue" }), "queue");
		await client.request({ type: "abort" });
		return cleared.steering.length;
	},
	dropQueue: async client => {
		await client.request({ type: "clear_queue" });
	},
	reasoningLevels: ["minimal", "low", "medium", "high"],
	subagents: false,
	saved: {
		// pi writes its file once the conversation's first answer came.
		cursor: async file => ((await Bun.file(file).exists()) ? standing(file, piLink, piStep) : undefined),
		inputs: async (file, count) => ((await Bun.file(file).exists()) ? lastTyped(file, piLink, piStep, count) : []),
	},
	accounts: {
		providers: ["anthropic", "openai-codex"],
		prepare: tokens => piOnTokens(folders, tokens),
		providerOf: async conversation => {
			const file = await piSessionFile(folders.sessions, conversation);
			return file && modelProvider(file);
		},
		served: provider => servedModels(folders.models, provider),
	},
});

export const startPi: StartAgent = async start => {
	const found = await findPi();
	if (!found.found) throw new Error(found.message);
	return piAgent(start, found.path);
};

/** pi at `program`, found beforehand; `folders` are pi's own and Omoi's for it. */
export function piAgent(start: AgentStart, program: string, folders: PiFolders = piFolders(start.cwd)): Agent {
	return rpcAgent(piSpec(folders), start, program);
}

const thinkingPart = type({ type: "'thinking'", thinking: "string" });
const callPart = type({ type: "'toolCall'", id: "string", name: "string", "arguments?": { "[string]": "unknown" } });

/** The words and pictures of a message of the user's, as pi keeps it. */
function userSaid(content: unknown): { text: string; images: ImageContent[] } {
	if (typeof content === "string") return { text: content, images: [] };
	const parts = Array.isArray(content) ? content : [];
	let text = "";
	for (const part of parts) {
		const words = textPart(part);
		if (!(words instanceof type.errors)) text += words.text;
	}
	return { text, images: imageParts(parts) };
}

/** An entry of a pi session file on its branches; its header is none. */
export const piLink: Link = record =>
	record.type !== "session" && typeof record.id === "string"
		? { id: record.id, parent: typeof record.parentId === "string" ? record.parentId : undefined }
		: undefined;

/** What an entry of a pi session file is to its turns. */
export function piStep(record: Record<string, unknown>): Step {
	const { message } = record;
	if (record.type !== "message" || !isRecord(message)) return undefined;
	if (message.role === "user") return "typed";
	if (message.role === "toolResult") return "work";
	if (message.role === "assistant") return message.stopReason === "toolUse" ? "work" : "end";
	return undefined;
}

/**
 * pi's saved conversation (its session file), as this agent tells its turns: its turns on the branch its last entry
 * ends, in the order pi wrote them, each event at its entry's time; a turn still running at the end comes without its
 * end. `after`: a cursor of a reading before; only what comes after it.
 */
export async function* piHistory(file: string, cwd: string, after?: string): AsyncGenerator<TimedEvent> {
	const branch = await branchOf(file, piLink);
	if (after !== undefined && !branch.has(after)) throw new WentBack("pi");
	const paths = new Map<string, string | undefined>();
	let time = 0;
	let number = 0;
	let turn: { id: string; reason: TurnEndReason; error?: string } | undefined;
	let told: { at: number; event: AgentEvent }[] = [];
	const at = (event: AgentEvent) => told.push({ at: time, event });
	const ends = new TurnEnds();
	const ended = function* (): Generator<TimedEvent> {
		const cursor = ends.cursor;
		if (!turn || cursor === undefined) return;
		at({ type: "turn_end", turn: turn.id, reason: turn.reason, ...(turn.error && { error: turn.error }) });
		for (const one of told) yield { ...one, cursor };
		told = [];
		turn = undefined;
	};
	let reached = after === undefined;
	for await (const record of jsonRecords(file)) {
		if (typeof record.id !== "string" || !branch.has(record.id)) continue;
		const step = piStep(record);
		if (step === "typed") number++;
		if (!reached) {
			reached = record.id === after;
			continue;
		}
		ends.take(record.id, step);
		// A message typed: the turn before it is whole.
		if (step === "typed") yield* ended();
		const recorded = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
		if (!Number.isNaN(recorded)) time = recorded;
		const { message } = record;
		if (step === undefined || !isRecord(message)) continue;
		if (!turn) {
			turn = { id: String(number), reason: "done" };
			at({ type: "turn_start", turn: turn.id });
		}
		if (step === "typed") {
			const { text, images } = userSaid(message.content);
			// Its entry, and its place among the conversation's inputs as `input` tells it live.
			at({
				type: "user_message",
				text,
				...(images.length > 0 && { images }),
				entry: record.id,
				position: number - 1,
			});
		} else if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const part of message.content) {
				const words = textPart(part);
				if (!(words instanceof type.errors) && words.text) at({ type: "text", delta: words.text });
				const thought = thinkingPart(part);
				if (!(thought instanceof type.errors) && thought.thinking)
					at({ type: "thinking", delta: thought.thinking });
				const call = callPart(part);
				if (call instanceof type.errors) continue;
				const { started, path } = callStart(PI_TOOLS, call.id, call.name, call.arguments ?? {});
				paths.set(call.id, path);
				at(started);
			}
			if (message.stopReason === "aborted") turn.reason = "stopped";
			if (message.stopReason === "error") {
				turn.reason = "failed";
				if (typeof message.errorMessage === "string") turn.error = errorSentence(message.errorMessage);
			}
		} else if (message.role === "toolResult" && typeof message.toolCallId === "string") {
			const content =
				typeof message.content === "string" || Array.isArray(message.content) ? message.content : undefined;
			at(
				callEnd(
					cwd,
					message.toolCallId,
					paths.get(message.toolCallId),
					{ content, details: message.details },
					message.isError === true,
				),
			);
			paths.delete(message.toolCallId);
		}
	}
	if (ends.whole) yield* ended();
	// A turn still running: what it did so far, with no end and no cursor.
	else for (const { at, event } of told) yield { at, event };
}
