/**
 * What a phone reaches after the gateway let it in, all on one connection: every live session of this user with the
 * question it waits on, the sessions it opens, and the usage, settings and work of this PC.
 *
 *   hub    {t:"sessions", sessions}                  on connect, then {t:"sessions", changed?, gone?} with what differs
 *   phone  {id, op:"usage" | "recent" | "settings"}  {id, op:"stats", range?: "24h" | "7d" | "30d" | "all"}
 *          {id, op:"answer", pid, response}          {id, op:"start", cwd, sessionId?}     {id, op:"end", pid}
 *          {id, op:"set", setting, value | null}     {id, op:"hold", provider, credentialId, held}
 *   hub    {t:"result", id, data} | {t:"result", id, error}
 *
 *   phone  {op:"open", pid} | {op:"close", pid}      open and close a session's RPC stream
 *   both   {s: pid, f: frame}                        its frames
 *   hub    {t:"closed", pid}                         it ended, or could not be opened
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
import { changeSetting, holdAccount, listSettings, recentWork, startSession, statsSummary, usageSummary } from "./pc";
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

/** Sends to the phone; false while more than the network takes is waiting. */
type Send = (text: string) => boolean;

/** Sessions one phone may have open at a time. */
const MAX_OPEN = 8;

/** One connected phone. */
export class HubClient {
	readonly #hub: Hub;
	readonly #send: Send;
	readonly #open = new Map<number, Socket>();

	constructor(hub: Hub, send: Send) {
		this.#hub = hub;
		this.#send = send;
	}

	send(frame: object): void {
		this.#send(JSON.stringify(frame));
	}

	receive(text: string): void {
		let request: unknown;
		try {
			request = JSON.parse(text);
		} catch {
			return this.send({ t: "result", error: "Bad request" });
		}
		if (!isRecord(request)) return;
		const pid = Number(request.pid);
		if (typeof request.s === "number") this.#open.get(request.s)?.write(`${JSON.stringify(request.f)}\n`);
		else if (request.op === "open") this.#openSession(pid);
		else if (request.op === "close") this.#open.get(pid)?.destroy();
		else void this.#hub.answer(request, this);
	}

	/** The network caught up: read on from the sessions. */
	drained(): void {
		for (const session of this.#open.values()) session.resume();
	}

	close(): void {
		this.#hub.disconnect(this);
		for (const session of this.#open.values()) session.destroy();
	}

	/** Reading pauses while the phone lags; the session spools meanwhile. */
	#openSession(pid: number): void {
		this.#open.get(pid)?.destroy();
		if (!Number.isInteger(pid) || this.#open.size >= MAX_OPEN) return this.send({ t: "closed", pid });
		const session = createConnection(sessionEndpoint(pid));
		this.#open.set(pid, session);
		const decoder = new TextDecoder();
		let buffered = "";
		session.on("data", chunk => {
			buffered += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
			const lines = buffered.split("\n");
			buffered = lines.pop() ?? "";
			for (const line of lines) if (line && !this.#send(`{"s":${pid},"f":${line}}`)) session.pause();
		});
		session.on("error", () => {});
		session.on("close", () => {
			if (this.#open.get(pid) !== session) return;
			this.#open.delete(pid);
			this.send({ t: "closed", pid });
		});
	}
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
	readonly #clients = new Set<HubClient>();
	readonly #watches = new Map<number, SessionWatch>();
	readonly #joinedAt = new Map<number, number>();
	/** Status each session last had, and since when. */
	readonly #since = new Map<number, { status: HubSession["status"]; at: number }>();
	#peers = new Map<number, MeshPeer>();
	#timer: NodeJS.Timeout | undefined;
	/** JSON of each session as the phones have it. */
	#sent = new Map<number, string>();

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

	connect(send: Send): HubClient {
		// Bring the others up to date first: from here on all phones have the same list.
		this.#publish();
		const client = new HubClient(this, send);
		this.#clients.add(client);
		client.send({ t: "sessions", sessions: [...this.#sent.values()].map(json => JSON.parse(json)) });
		return client;
	}

	disconnect(client: HubClient): void {
		this.#clients.delete(client);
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

	/** Tell every phone what differs, at most once per {@link CHANGE_DELAY_MS}. */
	#changed(): void {
		this.#timer ??= setTimeout(() => this.#publish(), CHANGE_DELAY_MS);
	}

	#publish(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		const sessions = new Map(this.sessions().map(session => [session.pid, JSON.stringify(session)]));
		const changed = [...sessions].filter(([pid, json]) => this.#sent.get(pid) !== json);
		const gone = [...this.#sent.keys()].filter(pid => !sessions.has(pid));
		this.#sent = sessions;
		if (changed.length === 0 && gone.length === 0) return;
		const frame = {
			t: "sessions",
			...(changed.length > 0 ? { changed: changed.map(([, json]) => JSON.parse(json)) } : {}),
			...(gone.length > 0 ? { gone } : {}),
		};
		for (const client of this.#clients) client.send(frame);
	}

	async answer(request: Record<string, unknown>, client: HubClient): Promise<void> {
		const { id } = request;
		try {
			client.send({ t: "result", id, data: await this.#run(request) });
		} catch (error) {
			client.send({ t: "result", id, error: toError(error).message });
		}
	}

	async #run(request: Record<string, unknown>): Promise<unknown> {
		switch (request.op) {
			case "usage":
				return usageSummary();
			case "stats":
				return statsSummary(typeof request.range === "string" ? request.range : undefined);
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
