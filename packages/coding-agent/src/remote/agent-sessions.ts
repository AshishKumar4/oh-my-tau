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
import type { MeshPeer } from "../irc/mesh-protocol";

export interface AgentSessionState extends MeshPeer {
	/** Which agent it is, such as `codex`; sessions of Omoi Agent name none. */
	agent: string;
	/** Epoch ms. */
	startedAt: number;
	/** Why its program does not run now: it could not start, it ended, or its account is signed out. */
	problem?: string;
}

/** The controls an agent's session answers beside prompting; the apps offer only these. */
export type AgentSessionControl = "compact" | "fork" | "steer_subagent" | "cancel_subagent" | "plan" | "approval";

/** How an agent's session lets its agent work: `yolo` allows all, `ask` puts each permission to the user. */
export interface AgentSessionMode {
	approval: "yolo" | "ask";
	plan: boolean;
}

/** What the status of an agent's session tells beside an omp session's. */
export interface AgentSessionStatus {
	can: AgentSessionControl[];
	mode: AgentSessionMode;
	/** As {@link AgentSessionState.problem}. */
	problem?: string;
}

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

/** The agent whose saved conversation `sessionId` is; undefined for one of Omoi Agent. */
export async function agentOfSaved(sessionId: string): Promise<string | undefined> {
	for (const agent of await agentsWithTranscripts()) {
		const files = new Bun.Glob(`*/*_${sessionId}.jsonl`).scan(agentTranscripts(agent));
		if (!(await files.next()).done) return agent;
	}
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

/** Tells what the list shows of the session, in place of what it told before. */
export async function tellAgentSession(state: AgentSessionState): Promise<void> {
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
		typeof state.agent === "string" &&
		Array.isArray(state.agents)
		? (state as unknown as AgentSessionState)
		: undefined;
}

/** What each agent session told last, by process; of one that ended too. */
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
	return (await Promise.all(states)).filter(state => state !== undefined).sort((a, b) => a.pid - b.pid);
}
