/**
 * Wire protocol of the agent mesh: omp instances on one machine messaging
 * each other's agents through the daemon's `agents` room unit.
 *
 * Each instance attaches one tunnel (LF-delimited JSON) to the daemon's single
 * global room and advertises its project directory; listings default to the
 * instance's own project, while addressing by pid works across projects.
 * An instance is addressed by its pid: `agent://<pid>` is its main agent,
 * `agent://<pid>/<id>` one of its subagents. The room only forwards; delivery
 * semantics (inject, wake, revive) stay with the recipient's local IrcBus.
 *
 * Implementations: `daemon/modules/agents.ts` (room), `irc/mesh.ts` (instance).
 */
import * as path from "node:path";
import type { AgentStatus } from "../registry/agent-hub-types";
import type { IrcDeliveryReceipt } from "./irc-types";

/** Daemon module kind and `caps` key. */
export const AGENT_MESH_KIND = "agents";
/** Bumped on incompatible changes to the messages below. */
export const AGENT_MESH_VERSION = 3;
/** Key of the one room unit, in the global scope. */
export const AGENT_MESH_ROOM_KEY = "room";
/** How many of its ended subagents an instance advertises besides the live ones: the last to end. */
export const MESH_ENDED_AGENTS = 10;

/** An agent id: a name, and `<parent id>.<name>` for an agent's own child (`task/output-manager.ts`). */
const AGENT_ID = /^[\w-]+(?:\.[\w-]+)*$/;

/**
 * Where agent `id` of the session whose root transcript is `rootSessionFile` writes its transcript, whether the
 * session still names it or not; undefined for what is no agent id. An agent's children are written in its own
 * transcript's path without `.jsonl`, so `A.B.C` is `<root>/A/A.B/A.B.C.jsonl`.
 */
export function subagentTranscriptPath(rootSessionFile: string, id: string): string | undefined {
	if (!AGENT_ID.test(id) || !rootSessionFile.endsWith(".jsonl")) return undefined;
	const names = id.split(".");
	const folders = names.slice(1).map((_, index) => names.slice(0, index + 1).join("."));
	return path.join(rootSessionFile.slice(0, -".jsonl".length), ...folders, `${id}.jsonl`);
}

/** Status and transcript location published by a subagent's owning process. */
export interface MeshSubagent {
	id: string;
	status: AgentStatus;
	sessionFile: string;
}

/** Current registry state advertised by an instance. */
export interface MeshState {
	/** Canonical project directory (`canonicalProjectDir`) the instance runs in. */
	project: string;
	/** Root transcript; its artifact directory holds the published outputs. */
	sessionFile: string | null;
	/** Id of the root session (`--resume <id>`). Optional: older builds omit it. */
	sessionId?: string;
	/** Runtime cwd of the root session; differs from {@link project} after `/move`. Optional: older builds omit it. */
	cwd?: string;
	status: AgentStatus | "unknown";
	/**
	 * Epoch ms of the main agent's last activity the registry recorded, as of this
	 * publish. Republished on status transitions, not per event. Optional: older builds omit it.
	 */
	lastActivity?: number;
	/** Its live subagents and the last {@link MESH_ENDED_AGENTS} that ended, in the order they came. */
	agents: MeshSubagent[];
	/** Title of the root session; peers show it in place of the pid. */
	title?: string;
	/**
	 * The conversation (`sessionId`) that supervises this instance's, and since when, as its own record says; absent
	 * for none.
	 */
	supervisedBy?: { supervisor: string; since: number };
}

/** One instance in the room, as the roster shows it. */
export interface MeshPeer extends MeshState {
	pid: number;
}

/** Instance → room. */
export type MeshUp =
	| { t: "state"; state: MeshState }
	| { t: "send"; id: string; toPid: number; to: string; from: string; body: string; progress?: boolean }
	| { t: "receipt"; id: string; receipt: IrcDeliveryReceipt };

/** Room → instance. */
export type MeshDown =
	| { t: "roster"; peers: MeshPeer[] }
	| { t: "peer"; peer: MeshPeer }
	| { t: "deliver"; id: string; fromPid: number; from: string; to: string; body: string; progress?: boolean }
	| { t: "receipt"; id: string; receipt: IrcDeliveryReceipt };

/**
 * How long a member waits before it joins the room again: a second, doubling while attempts fail, at most a minute.
 * A daemon too busy to answer is not asked again every second by every member.
 */
export class RejoinBackoff {
	static readonly FIRST_MS = 1_000;
	static readonly LAST_MS = 60_000;
	#delay = RejoinBackoff.FIRST_MS;

	/** The wait before the next attempt; each one waits twice as long as the one before. */
	next(): number {
		const delay = this.#delay;
		this.#delay = Math.min(delay * 2, RejoinBackoff.LAST_MS);
		return delay;
	}

	/** The room answered. */
	reset(): void {
		this.#delay = RejoinBackoff.FIRST_MS;
	}
}

/** Split LF-delimited JSON from a tunnel's byte stream. */
export function lineReader(onMessage: (message: unknown) => void): (chunk: Uint8Array) => void {
	const decoder = new TextDecoder();
	let buffered = "";
	return chunk => {
		buffered += decoder.decode(chunk, { stream: true });
		for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
			const line = buffered.slice(0, newline).trim();
			buffered = buffered.slice(newline + 1);
			if (!line) continue;
			try {
				onMessage(JSON.parse(line));
			} catch {
				// Malformed line from a mismatched build: skip it.
			}
		}
	};
}

/** A remote mesh address: `<pid>` (its main agent) or `<pid>/<id>`. */
export interface PeerAddress {
	pid: number;
	/** Agent id inside that instance; undefined means its main agent. */
	id?: string;
}

/** Parse `<pid>` / `<pid>/<id>`; undefined for a local id. */
export function parsePeerAddress(address: string): PeerAddress | undefined {
	const match = /^(\d+)(?:\/([A-Za-z0-9_.-]+))?$/.exec(address);
	if (!match) return undefined;
	return { pid: Number(match[1]), ...(match[2] ? { id: match[2] } : {}) };
}

/** Text form of a {@link PeerAddress}, as used for `IrcMessage.from`/`to`. */
export function formatPeerAddress(address: PeerAddress): string {
	return address.id ? `${address.pid}/${address.id}` : String(address.pid);
}
