/**
 * The sessions of other agents (Codex, Claude Code, agy and the like) on this computer. Each is a process of its own
 * that serves the protocol of a terminal session on a socket here, with what the list shows of it in a file beside.
 * They stay out of the room in which the sessions of Omoi Agent see each other: only the hub knows both. Their
 * transcripts lie apart from those of Omoi Agent too, by agent, in the same form.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ipcEndpoint } from "@oh-my-pi/pi-natives";
import { getBaseConfigRoot, isEnoent, isRecord } from "@oh-my-pi/pi-utils";
import { isSameProcess, processStartTime } from "../daemon/children";
import type { MeshPeer } from "../irc/mesh-protocol";

export interface AgentSessionState extends MeshPeer {
	/** Which agent it is, such as `codex`; sessions of Omoi Agent name none. */
	agent: string;
	/** When its process started, epoch ms: tells it from another process that has its number later. */
	startedAt: number;
	/** Why its program does not run now: it could not start, it ended, or its account is signed out. */
	problem?: string;
}

/** What a session tells of itself; when its process started is looked up. */
export type ToldAgentSession = Omit<AgentSessionState, "startedAt">;

const transcriptsDir = (): string => path.join(getBaseConfigRoot(), "agents");

/** Root of the transcripts of `agent`, one directory per project, as Omoi Agent keeps its own. */
export function agentTranscripts(agent: string): string {
	return path.join(transcriptsDir(), agent, "sessions");
}

/** The agents that have kept a transcript here. */
export async function agentsWithTranscripts(): Promise<string[]> {
	try {
		const entries = await fs.readdir(transcriptsDir(), { withFileTypes: true });
		return entries.filter(entry => entry.isDirectory()).map(entry => entry.name);
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
}

/** The transcript of session `sessionId` of `agent`, in whichever project's directory it lies. */
export async function agentTranscript(agent: string, sessionId: string): Promise<string | undefined> {
	const root = agentTranscripts(agent);
	for await (const file of new Bun.Glob(`*/*_${sessionId}.jsonl`).scan(root)) return path.join(root, file);
	return undefined;
}

/** The agent whose saved session `sessionId` is; undefined for one of Omoi Agent. */
export async function agentOfSaved(sessionId: string): Promise<string | undefined> {
	for (const agent of await agentsWithTranscripts()) if (await agentTranscript(agent, sessionId)) return agent;
	return undefined;
}

export function agentSessionsDir(): string {
	return path.join(getBaseConfigRoot(), "run", "agents");
}

/** Local socket on which the agent session of process `pid` serves RPC. */
export function agentSessionEndpoint(pid: number): string {
	return ipcEndpoint(agentSessionsDir(), String(pid));
}

const stateFile = (pid: number): string => path.join(agentSessionsDir(), `${pid}.json`);

/** Tells what the list shows of the session of a running process, in place of what it told before. */
export async function tellAgentSession(told: ToldAgentSession): Promise<void> {
	const startedAt = processStartTime(told.pid);
	if (startedAt === undefined) throw new Error(`Process ${told.pid} does not run`);
	const state: AgentSessionState = { ...told, startedAt };
	await fs.mkdir(agentSessionsDir(), { recursive: true, mode: 0o700 });
	const next = `${stateFile(state.pid)}.next`;
	await fs.writeFile(next, JSON.stringify(state), { mode: 0o600 });
	await fs.rename(next, stateFile(state.pid));
}

/** The session ended: nothing of it stays listed. */
export async function forgetAgentSession(pid: number): Promise<void> {
	await fs.rm(stateFile(pid), { force: true });
}

function readState(json: string): AgentSessionState | undefined {
	const state: unknown = JSON.parse(json);
	return isRecord(state) &&
		typeof state.pid === "number" &&
		typeof state.startedAt === "number" &&
		typeof state.agent === "string" &&
		Array.isArray(state.agents)
		? (state as unknown as AgentSessionState)
		: undefined;
}

/** Whether the process that told `state` still runs: not another one that has its number now. */
export function isAgentSessionRunning({ pid, startedAt }: AgentSessionState): boolean {
	return isSameProcess(pid, startedAt);
}

/** What each running agent session told last, by process. */
export async function agentSessions(): Promise<AgentSessionState[]> {
	let names: string[];
	try {
		names = await fs.readdir(agentSessionsDir());
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
	const states = names
		.filter(name => name.endsWith(".json"))
		.map(async name => {
			try {
				return readState(await fs.readFile(path.join(agentSessionsDir(), name), "utf8"));
			} catch (error) {
				// It ended between the two readings.
				if (isEnoent(error)) return undefined;
				throw error;
			}
		});
	return (await Promise.all(states))
		.filter(state => state !== undefined)
		.filter(isAgentSessionRunning)
		.sort((a, b) => a.pid - b.pid);
}
