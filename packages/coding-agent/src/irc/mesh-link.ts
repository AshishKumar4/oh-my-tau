/**
 * Instance side of the agent mesh (see `mesh-protocol.ts`): joins the
 * daemon's global room, mirrors its roster, sends messages to agents of other
 * omp instances (any project) and hands theirs to the local {@link IrcBus}.
 *
 * Bound to the interactive or RPC main session's settings by {@link bindAgentMesh};
 * without a daemon (or one lacking the `agents` module) the mesh stays empty
 * and every remote send fails with a clear receipt.
 */
import type { IrcDeliveryReceipt } from "./irc-types";
import { isRecord, logger, toError } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "../session/agent-session";
import { canonicalProjectDir, daemonClient } from "../daemon/client";
import { type DaemonClient, type DaemonTunnel, GLOBAL_SCOPE } from "../daemon/protocol";
import type { AgentStatus } from "../registry/agent-hub-types";
import { type AgentRef, AgentRegistry, type AgentRegistryApi, MAIN_AGENT_ID } from "../registry/agent-registry";
import { sessionFileBelongsToRoot } from "../registry/persisted-agents";
import { supervisedOf } from "../supervisor/supervised";
import { RegistryProjection } from "../registry/registry-projection";
import { IrcBus } from "./bus";
import {
	AGENT_MESH_KIND,
	AGENT_MESH_ROOM_KEY,
	AGENT_MESH_VERSION,
	formatPeerAddress,
	lineReader,
	type MeshDown,
	type MeshPeer,
	MESH_ENDED_AGENTS,
	type MeshSubagent,
	type MeshUp,
	type PeerAddress,
	RejoinBackoff,
} from "./mesh-protocol";

/** Wakes one remote instance may cause here per {@link WAKE_WINDOW_MS}; beyond it, sends are refused. */
const WAKE_BUDGET = 20;
const WAKE_WINDOW_MS = 10 * 60_000;

/**
 * Per-peer wake budget. Bounds how long two instances can keep waking each
 * other unattended: ping-pong between models stops at the budget instead of
 * running forever. A person typing here attends the conversations this
 * instance took part in, so those peers' budgets start over.
 */
export class WakeBudget {
	readonly #wakes = new Map<number, number[]>();
	/** When this instance last messaged each peer. */
	readonly #sentTo = new Map<number, number>();

	/** Count one message from `pid`; false once its budget for the window is spent. */
	spend(pid: number, now = Date.now()): boolean {
		const recent = (this.#wakes.get(pid) ?? []).filter(at => now - at < WAKE_WINDOW_MS);
		if (recent.length >= WAKE_BUDGET) {
			this.#wakes.set(pid, recent);
			return false;
		}
		recent.push(now);
		this.#wakes.set(pid, recent);
		return true;
	}

	/** Record a message from this instance to `pid`. */
	sent(pid: number, now = Date.now()): void {
		this.#sentTo.set(pid, now);
	}

	/**
	 * User input arrived here: reset the budgets of peers this instance messaged
	 * within the window. A peer it never answered keeps its count.
	 */
	attended(now = Date.now()): void {
		for (const [pid, at] of this.#sentTo) {
			if (now - at < WAKE_WINDOW_MS) this.#wakes.delete(pid);
			else this.#sentTo.delete(pid);
		}
	}
}

/** What `ref` is to the mesh as a subagent of the root at `sessionFile`; undefined when it is none. */
function meshSubagent(ref: AgentRef, sessionFile: string): MeshSubagent | undefined {
	if (ref.kind !== "sub" || !ref.sessionFile || !sessionFileBelongsToRoot(ref.sessionFile, sessionFile))
		return undefined;
	return { id: ref.id, status: ref.status, sessionFile: ref.sessionFile };
}

/**
 * Of a root's subagents, in registry order, those this instance advertises: the live ones (running or idle) and the
 * last {@link MESH_ENDED_AGENTS} that ended. A long session ends thousands, and every peer receives the state at each
 * status change.
 */
function advertised(subagents: Iterable<MeshSubagent>): MeshSubagent[] {
	const agents: MeshSubagent[] = [];
	let ended = 0;
	for (const agent of [...subagents].reverse()) {
		const isLive = agent.status === "running" || agent.status === "idle";
		if (!isLive && ended === MESH_ENDED_AGENTS) continue;
		if (!isLive) ended++;
		agents.push(agent);
	}
	return agents.reverse();
}

/** What the room tells of this instance's own session: its root's run state, as its ref mirrors it. */
export function roomStatus(registry: AgentRegistryApi): AgentStatus | "unknown" {
	return registry.get(MAIN_AGENT_ID)?.status ?? "unknown";
}

/** The subagents of the root at `sessionFile` in `refs` this instance advertises; see {@link advertised}. */
export function advertisedSubagents(refs: readonly AgentRef[], sessionFile: string): MeshSubagent[] {
	return advertised(refs.flatMap(ref => meshSubagent(ref, sessionFile) ?? []));
}

const RECEIPT_TIMEOUT_MS = 40_000;

/** The mesh link of this process. */
export class AgentMesh {
	readonly #projectDir: string;
	/** Canonical {@link #projectDir}, resolved on the first join. */
	#project: string | undefined;
	readonly #session: AgentSession;
	readonly #unsubscribeSession: (() => void)[];
	readonly #lifetime = new AbortController();
	#unsubscribeReconnect?: () => void;
	#unsubscribeRegistry?: () => void;
	#client: DaemonClient | undefined;
	#tunnel: DaemonTunnel | undefined;
	#lease: string | undefined;
	#joining: Promise<void> | undefined;
	#peers = new Map<number, MeshPeer>();
	readonly #rejoinBackoff = new RejoinBackoff();
	readonly #pending = new Map<string, { resolve: (receipt: IrcDeliveryReceipt) => void; timer: NodeJS.Timeout }>();
	readonly #wakes = new WakeBudget();
	#publishQueued = false;
	/**
	 * The root's subagents, kept as the registry reports changes: a long session's registry holds every agent it ever
	 * had, and the state goes out at each status change.
	 */
	#subagents: { root: string; projection: RegistryProjection<MeshSubagent> } | undefined;

	constructor(projectDir: string, session: AgentSession) {
		this.#projectDir = projectDir;
		this.#session = session;
		// A rename, a switch to another session or a `/move` changes what peers see of this instance.
		this.#unsubscribeSession = [
			session.sessionManager.onSessionNameChanged(() => this.#schedulePublish()),
			session.sessionManager.onLocationChanged(() => this.#schedulePublish()),
			session.registerSessionChangeCallback(() => this.#schedulePublish()),
		];
		this.#rejoin();
	}

	/** Canonical project directory this instance advertises; undefined until it first joins. */
	get project(): string | undefined {
		return this.#project;
	}

	/** Live instances in this project, or in every project with `allProjects`; this one excluded. */
	peers(options?: { allProjects?: boolean }): MeshPeer[] {
		return [...this.#peers.values()].filter(
			peer => peer.pid !== process.pid && (options?.allProjects || peer.project === this.#project),
		);
	}

	/** A live instance by pid, whatever its project. */
	peer(pid: number): MeshPeer | undefined {
		return pid === process.pid ? undefined : this.#peers.get(pid);
	}

	/**
	 * Display name of a remote agent: its instance's session title in place of
	 * the pid (`<title>/<id>` for a subagent). Undefined while that instance has
	 * no title; messages still address {@link formatPeerAddress}.
	 */
	label(address: PeerAddress): string | undefined {
		const title = this.peer(address.pid)?.title;
		if (!title) return undefined;
		return address.id ? `${title}/${address.id}` : title;
	}

	/** Deliver `body` from local agent `from` to a remote agent; resolves with the recipient's receipt. */
	send(to: PeerAddress, from: string, body: string, progress?: boolean): Promise<IrcDeliveryReceipt> {
		const address = formatPeerAddress(to);
		const tunnel = this.#tunnel;
		if (!tunnel)
			return Promise.resolve({ to: address, outcome: "failed", error: "Not connected to the agent mesh." });
		if (!this.#peers.has(to.pid)) {
			return Promise.resolve({
				to: address,
				outcome: "failed",
				error: `No live omp instance with pid ${to.pid}.`,
			});
		}
		this.#wakes.sent(to.pid);
		const id = crypto.randomUUID();
		const { promise, resolve } = Promise.withResolvers<IrcDeliveryReceipt>();
		const timer = setTimeout(() => {
			if (this.#pending.delete(id))
				resolve({ to: address, outcome: "failed", error: "Delivery unconfirmed (timed out)." });
		}, RECEIPT_TIMEOUT_MS);
		timer.unref();
		this.#pending.set(id, {
			resolve: receipt => resolve({ ...receipt, to: address }),
			timer,
		});
		this.#emit({
			t: "send",
			id,
			toPid: to.pid,
			to: to.id ?? MAIN_AGENT_ID,
			from,
			body,
			...(progress ? { progress } : {}),
		});
		return promise;
	}

	/** Tells the room this instance's state anew: who supervises it changed. */
	republish(): void {
		this.#schedulePublish();
	}

	/** A person submitted input to this instance; see {@link WakeBudget.attended}. */
	noteUserInput(): void {
		this.#wakes.attended();
	}

	/** Leave the room and dispose subscriptions and pending deliveries. */
	stop(): void {
		this.#lifetime.abort();
		for (const unsubscribe of this.#unsubscribeSession) unsubscribe();
		this.#unsubscribeReconnect?.();
		this.#unsubscribeRegistry?.();
		this.#subagents?.projection.dispose();
		this.#subagents = undefined;
		this.#tunnel?.close();
		this.#clearConnection();
	}

	#clearConnection(): void {
		this.#tunnel = undefined;
		this.#peers.clear();
		const lease = this.#lease;
		this.#lease = undefined;
		if (lease) void this.#client?.release(lease).catch(() => {});
		for (const pending of this.#pending.values()) {
			clearTimeout(pending.timer);
			pending.resolve({ to: "", outcome: "failed", error: "Agent mesh connection closed." });
		}
		this.#pending.clear();
	}

	#rejoin(): void {
		if (this.#lifetime.signal.aborted || this.#joining || this.#tunnel) return;
		this.#joining = this.#connect()
			.catch(error => {
				logger.debug("agent mesh unavailable", { error: toError(error).message });
				this.#rejoinLater();
			})
			.finally(() => {
				this.#joining = undefined;
			});
	}

	async #connect(): Promise<void> {
		const signal = this.#lifetime.signal;
		this.#project ??= await canonicalProjectDir(this.#projectDir);
		if (signal.aborted) return;
		const client = await daemonClient();
		if (signal.aborted || client.welcome.caps[AGENT_MESH_KIND] !== AGENT_MESH_VERSION) return;
		if (!this.#client) {
			this.#client = client;
			// Leases and tunnels die with the daemon connection.
			this.#unsubscribeReconnect = client.onReconnect(() => {
				this.#tunnel?.close();
				this.#clearConnection();
				this.#rejoin();
			});
			this.#unsubscribeRegistry = AgentRegistry.global().onChange(event => {
				if (event.type !== "metadata_changed" && event.ref.kind !== "advisor") this.#schedulePublish();
			});
		}
		const opened = await client.open({
			kind: AGENT_MESH_KIND,
			scope: GLOBAL_SCOPE,
			key: AGENT_MESH_ROOM_KEY,
			label: "agent mesh",
		});
		this.#lease = opened.lease;
		if (signal.aborted) {
			this.#clearConnection();
			return;
		}
		let tunnel: DaemonTunnel;
		try {
			tunnel = await client.attach(opened.unit.id, undefined, signal);
		} catch (error) {
			this.#clearConnection();
			throw error;
		}
		if (signal.aborted) {
			tunnel.close();
			return;
		}
		this.#tunnel = tunnel;
		tunnel.start(
			lineReader(message => {
				if (this.#tunnel === tunnel && isRecord(message)) this.#onMessage(message as unknown as MeshDown);
			}),
			() => {
				if (this.#tunnel !== tunnel) return;
				this.#clearConnection();
				this.#rejoinLater();
			},
		);
		this.#publishState();
	}

	/** Publish state once per microtask, however many changes land in it. */
	#schedulePublish(): void {
		if (this.#publishQueued) return;
		this.#publishQueued = true;
		queueMicrotask(() => {
			this.#publishQueued = false;
			this.#publishState();
		});
	}

	#publishState(): void {
		const project = this.#project;
		if (!this.#tunnel || project === undefined) return;
		const registry = AgentRegistry.global();
		const main = registry.get(MAIN_AGENT_ID);
		const sessionManager = this.#session.sessionManager;
		// The live session, not the registry ref: `/resume`, `/new` and `/move` repoint it without re-registering.
		const sessionFile = sessionManager.getSessionFile() ?? null;
		this.#emit({
			t: "state",
			state: {
				project,
				sessionFile,
				sessionId: sessionManager.getSessionId(),
				cwd: sessionManager.getCwd(),
				status: roomStatus(registry),
				lastActivity: main?.lastActivity,
				agents: sessionFile ? this.#advertisedSubagents(sessionFile) : [],
				title: sessionManager.getSessionName(),
				supervisedBy: supervisedOf(this.#session)?.held,
			},
		});
	}

	/** The subagents of the root at `sessionFile` the state advertises; see {@link advertised}. */
	#advertisedSubagents(sessionFile: string): MeshSubagent[] {
		const registry = AgentRegistry.global();
		let subagents = this.#subagents;
		if (subagents?.root !== sessionFile || subagents.projection.registry !== registry) {
			subagents?.projection.dispose();
			subagents = {
				root: sessionFile,
				projection: new RegistryProjection(
					registry,
					ref => meshSubagent(ref, sessionFile),
					() => {},
				),
			};
			this.#subagents = subagents;
		}
		subagents.projection.refresh();
		return advertised(subagents.projection.values());
	}

	#emit(message: MeshUp): void {
		this.#tunnel?.send(`${JSON.stringify(message)}\n`);
	}

	#rejoinLater(): void {
		if (!this.#lifetime.signal.aborted) setTimeout(() => this.#rejoin(), this.#rejoinBackoff.next()).unref();
	}

	#onMessage(message: MeshDown): void {
		switch (message.t) {
			case "roster":
				this.#rejoinBackoff.reset();
				this.#peers = new Map(message.peers.map(peer => [peer.pid, peer]));
				return;
			case "peer":
				this.#peers.set(message.peer.pid, message.peer);
				return;
			case "receipt": {
				const pending = this.#pending.get(message.id);
				if (!pending) return;
				this.#pending.delete(message.id);
				clearTimeout(pending.timer);
				pending.resolve(message.receipt);
				return;
			}
			case "deliver":
				void this.#deliver(message);
				return;
		}
	}

	async #deliver(message: Extract<MeshDown, { t: "deliver" }>): Promise<void> {
		let receipt: IrcDeliveryReceipt;
		if (!message.progress && !this.#wakes.spend(message.fromPid)) {
			receipt = {
				to: message.to,
				outcome: "failed",
				error: `Refused: instance ${process.pid} accepts at most ${WAKE_BUDGET} messages per ${WAKE_WINDOW_MS / 60_000} minutes from one peer until its user types.`,
			};
		} else {
			const sender: PeerAddress = {
				pid: message.fromPid,
				...(message.from === MAIN_AGENT_ID ? {} : { id: message.from }),
			};
			const fromLabel = this.label(sender);
			try {
				receipt = await IrcBus.global().send({
					from: formatPeerAddress(sender),
					...(fromLabel ? { fromLabel } : {}),
					to: message.to,
					body: message.body,
					localOnly: true,
					...(message.progress ? { progress: true } : {}),
				});
			} catch (error) {
				receipt = { to: message.to, outcome: "failed", error: toError(error).message };
			}
		}
		this.#emit({ t: "receipt", id: message.id, receipt });
	}
}
