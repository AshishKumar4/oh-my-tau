/**
 * pi as an agent, over `pi --mode rpc`. pi asks no permissions and has no plan mode; its extensions' dialogs come as
 * questions. A turn is one run of pi, until it settles.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import type { Agent, AgentStart, AgentToolCall, StartAgent } from "../agent";
import { findPi, piAgentDir } from "../wire/pi/program";
import { decode, type RpcAccountRun, type RpcAgentSpec, rpcAgent } from "./rpc";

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
}

function piFolders(cwd: string): PiFolders {
	return {
		own: piAgentDir(cwd),
		homes: path.join(getAgentDir(), "agents", "pi"),
	};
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
	accounts: { providers: ["anthropic", "openai-codex"], prepare: tokens => piOnTokens(folders, tokens) },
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
