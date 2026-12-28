/**
 * What a phone sees before it opens a session: every live session of this user, kept current, with the question it
 * waits on; and the usage and statistics of `omp usage` and `omp stats`.
 *
 *   hub    {t:"sessions", sessions}                  on connect and on every change
 *   phone  {id, op:"usage" | "stats" | "recent" | "settings"}
 *          {id, op:"answer", pid, response}          {id, op:"start", cwd, sessionId?}     {id, op:"end", pid}
 *          {id, op:"set", setting, value | null}     {id, op:"hold", provider, credentialId, held}
 *   hub    {t:"result", id, data} | {t:"result", id, error}
 */
import { createConnection, type Socket } from "node:net";
import { isRecord, logger, toError } from "@oh-my-pi/pi-utils";
import { daemonClient, openTunnel } from "../daemon/client";
import { GLOBAL_SCOPE } from "../daemon/protocol";
import {
	AGENT_MESH_KIND,
	AGENT_MESH_ROOM_KEY,
	AGENT_MESH_VERSION,
	lineReader,
	type MeshDown,
	type MeshPeer,
} from "../irc/mesh-protocol";
import type { RpcExtensionUIRequest } from "../modes/rpc/rpc-types";
import { RpcFrameDecoder } from "../modes/rpc/rpc-frame";
import { changeSetting, holdAccount, listSettings, omp, recentWork, startSession } from "./pc";
import { sessionEndpoint } from "./session-endpoint";

const CHANGE_DELAY_MS = 150;
const REJOIN_DELAY_MS = 1_000;
/** A session joins the room before its socket is up; one that never opens it is of an older build. */
const SOCKET_WAIT_MS = 30_000;
const SOCKET_RETRY_MS = 500;

type Dialog = Extract<RpcExtensionUIRequest, { method: "select" | "editor" | "form_fields" }>;

export interface HubSession {
	pid: number;
	sessionId?: string;
	title?: string;
	project: string;
	cwd?: string;
	status: "asking" | "working" | "idle";
	/** The request the session waits on, as the session's own connection would carry it. */
	dialog?: Dialog;
	/** Tool the session runs now. */
	tool?: string;
	/** Epoch ms of the last change of `status`. */
	since: number;
	runningAgents: number;
	/** False for a session of an older build, which can be seen but not opened. */
	controllable: boolean;
}

export interface HubClient {
	receive(text: string): void;
	close(): void;
}

/** Follows one session over its own socket, as a client that never answers by itself. */
class SessionWatch {
	readonly #socket: Socket;
	readonly #changed: () => void;
	/** Open requests, oldest first. */
	readonly #dialogs = new Map<string, Dialog>();
	#streaming = false;
	#tool: string | undefined;
	#ready = false;

	constructor(pid: number, changed: () => void, closed: () => void) {
		this.#changed = changed;
		this.#socket = createConnection(sessionEndpoint(pid));
		const decoder = new RpcFrameDecoder();
		const read = lineReader(line => {
			const frame = decoder.push(line);
			if (isRecord(frame)) this.#onFrame(frame);
		});
		this.#socket.on("data", read);
		this.#socket.on("error", () => {});
		this.#socket.on("close", () => {
			this.#ready = false;
			this.#dialogs.clear();
			changed();
			closed();
		});
		this.#send({ type: "negotiate_protocol", protocolVersion: 2 });
		this.#send({ type: "set_form_dialog", format: "fields" });
		const events = ["agent_start", "agent_end", "tool_execution_start", "tool_execution_end"];
		this.#send({ type: "set_event_filter", events });
		this.#send({ type: "get_status" });
	}

	get ready(): boolean {
		return this.#ready;
	}

	get dialog(): Dialog | undefined {
		return this.#dialogs.values().next().value;
	}

	get streaming(): boolean {
		return this.#streaming;
	}

	get tool(): string | undefined {
		return this.#tool;
	}

	answer(response: Record<string, unknown>): boolean {
		if (typeof response.id !== "string" || !this.#dialogs.has(response.id)) return false;
		this.#send({ ...response, type: "extension_ui_response" });
		this.#dialogs.delete(response.id);
		this.#changed();
		return true;
	}

	close(): void {
		this.#socket.destroy();
	}

	#send(frame: object): void {
		this.#socket.write(`${JSON.stringify(frame)}\n`);
	}

	#onFrame(frame: Record<string, unknown>): void {
		switch (frame.type) {
			case "response":
				if (frame.command !== "get_status" || !isRecord(frame.data)) return;
				this.#ready = true;
				this.#streaming = frame.data.isStreaming === true;
				break;
			case "agent_start":
				this.#streaming = true;
				break;
			case "agent_end":
				this.#streaming = false;
				this.#tool = undefined;
				break;
			case "tool_execution_start":
				this.#tool = typeof frame.toolName === "string" ? frame.toolName : undefined;
				break;
			case "tool_execution_end":
				this.#tool = undefined;
				break;
			case "extension_ui_request": {
				const request = frame as RpcExtensionUIRequest;
				if (request.method === "cancel") this.#dialogs.delete(request.targetId);
				else if (request.method === "select" || request.method === "editor" || request.method === "form_fields")
					this.#dialogs.set(request.id, request);
				else return;
				break;
			}
			default:
				return;
		}
		this.#changed();
	}
}

export class Hub {
	readonly #lifetime = new AbortController();
	readonly #clients = new Set<(frame: object) => void>();
	readonly #watches = new Map<number, SessionWatch>();
	readonly #joinedAt = new Map<number, number>();
	/** Status each session last had, and since when. */
	readonly #since = new Map<number, { status: HubSession["status"]; at: number }>();
	#peers = new Map<number, MeshPeer>();
	#timer: NodeJS.Timeout | undefined;
	#sent = "";

	start(): void {
		this.#join().catch(error => {
			logger.warn("Remote hub could not join the session room", { error: String(error) });
			this.#rejoinLater();
		});
	}

	stop(): void {
		this.#lifetime.abort();
		clearTimeout(this.#timer);
		for (const watch of this.#watches.values()) watch.close();
	}

	sessions(): HubSession[] {
		return [...this.#peers.values()].map(peer => {
			const watch = this.#watches.get(peer.pid);
			const live = watch?.ready ? watch : undefined;
			const working = live ? live.streaming : peer.status === "running";
			const dialog = live?.dialog;
			const status = dialog ? "asking" : working ? "working" : "idle";
			let since = this.#since.get(peer.pid);
			if (since?.status !== status) {
				since = { status, at: (!since && peer.lastActivity) || Date.now() };
				this.#since.set(peer.pid, since);
			}
			return {
				pid: peer.pid,
				sessionId: peer.sessionId,
				title: peer.title,
				project: peer.project,
				cwd: peer.cwd,
				status,
				dialog,
				tool: live?.tool,
				since: since.at,
				runningAgents: peer.agents.filter(agent => agent.status === "running").length,
				controllable: live !== undefined,
			};
		});
	}

	connect(send: (frame: object) => void): HubClient {
		this.#clients.add(send);
		send({ t: "sessions", sessions: this.sessions() });
		return {
			receive: text => void this.#onRequest(text, send),
			close: () => this.#clients.delete(send),
		};
	}

	async #join(): Promise<void> {
		const { signal } = this.#lifetime;
		const daemon = await daemonClient();
		if (daemon.welcome.caps[AGENT_MESH_KIND] !== AGENT_MESH_VERSION)
			throw new Error("the OMP daemon runs another version; it updates when its sessions restart");
		// A member that never advertises itself: it receives the roster and stays out of it.
		const { tunnel } = await openTunnel(
			daemon,
			{ kind: AGENT_MESH_KIND, scope: GLOBAL_SCOPE, key: AGENT_MESH_ROOM_KEY, label: "agent mesh" },
			signal,
		);
		signal.addEventListener("abort", () => tunnel.close(), { once: true });
		tunnel.start(
			lineReader(message => {
				if (isRecord(message)) this.#onRoom(message as unknown as MeshDown);
			}),
			() => this.#rejoinLater(),
		);
	}

	#rejoinLater(): void {
		if (!this.#lifetime.signal.aborted) setTimeout(() => this.start(), REJOIN_DELAY_MS).unref();
	}

	#onRoom(message: MeshDown): void {
		if (message.t === "roster") this.#peers = new Map(message.peers.map(peer => [peer.pid, peer]));
		else if (message.t === "peer") this.#peers.set(message.peer.pid, message.peer);
		else return;
		for (const [pid, watch] of this.#watches) {
			if (this.#peers.has(pid)) continue;
			watch.close();
			this.#watches.delete(pid);
			this.#since.delete(pid);
			this.#joinedAt.delete(pid);
		}
		for (const pid of this.#peers.keys()) if (!this.#watches.has(pid)) this.#watch(pid);
		this.#changed();
	}

	#watch(pid: number): void {
		const joinedAt = this.#joinedAt.get(pid) ?? Date.now();
		this.#joinedAt.set(pid, joinedAt);
		const watch = new SessionWatch(
			pid,
			() => this.#changed(),
			() => {
				if (this.#watches.get(pid) !== watch || Date.now() - joinedAt > SOCKET_WAIT_MS) return;
				setTimeout(() => {
					if (this.#watches.get(pid) === watch && !this.#lifetime.signal.aborted) this.#watch(pid);
				}, SOCKET_RETRY_MS).unref();
			},
		);
		this.#watches.set(pid, watch);
	}

	/** Tell every phone, at most once per {@link CHANGE_DELAY_MS} and only when something differs. */
	#changed(): void {
		this.#timer ??= setTimeout(() => {
			this.#timer = undefined;
			const frame = { t: "sessions", sessions: this.sessions() };
			const text = JSON.stringify(frame);
			if (text === this.#sent) return;
			this.#sent = text;
			for (const send of this.#clients) send(frame);
		}, CHANGE_DELAY_MS);
	}

	async #onRequest(text: string, send: (frame: object) => void): Promise<void> {
		let id: unknown;
		try {
			const request: unknown = JSON.parse(text);
			if (!isRecord(request)) throw new Error("Bad request");
			id = request.id;
			send({ t: "result", id, data: await this.#run(request) });
		} catch (error) {
			send({ t: "result", id, error: toError(error).message });
		}
	}

	async #run(request: Record<string, unknown>): Promise<unknown> {
		switch (request.op) {
			case "usage":
				return JSON.parse(await omp("usage", "--json"));
			case "stats":
				return JSON.parse(await omp("stats", "--json"));
			case "recent":
				return recentWork();
			case "start":
				if (typeof request.cwd !== "string") throw new Error("Choose a folder");
				return {
					pid: await startSession(
						request.cwd,
						typeof request.sessionId === "string" ? request.sessionId : undefined,
					),
				};
			case "end": {
				const pid = Number(request.pid);
				if (!this.#peers.has(pid)) throw new Error("This session is not running any more");
				// As closing its terminal does: the session saves and can be resumed.
				process.kill(pid, "SIGTERM");
				return {};
			}
			case "settings":
				return listSettings();
			case "set":
				if (typeof request.setting !== "string") throw new Error("Name a setting");
				await changeSetting(request.setting, request.value);
				return {};
			case "hold":
				if (typeof request.provider !== "string") throw new Error("Name an account");
				await holdAccount(request.provider, Number(request.credentialId), request.held === true);
				return {};
			case "answer": {
				const watch = this.#watches.get(Number(request.pid));
				if (!isRecord(request.response) || !watch?.answer(request.response))
					throw new Error("This question is already answered");
				return {};
			}
			default:
				throw new Error(`Unknown request: ${String(request.op)}`);
		}
	}
}
