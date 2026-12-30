/**
 * A session one phone has open. Its conversation comes from its transcript; what it does this second, and every
 * command, goes over its own socket. A session of a build without that socket can still be read.
 */
import { assertPromptSession } from "../modes/rpc/rpc-prompt-session";
import { createConnection, type Socket } from "node:net";
import * as path from "node:path";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { lineReader, type MeshPeer } from "../irc/mesh-protocol";
import type { RpcFollowSnapshot, RpcFollowStatus } from "../modes/rpc/rpc-types";
import { sessionEndpoint } from "./session-endpoint";
import { lineOf, Transcript, type TranscriptPage } from "./transcript";

type Json = Record<string, unknown>;

/** How long an entry the session told of may take to reach its file, or a session to name another file. */
const FILE_WAIT_MS = 1_500;
const FILE_RETRY_MS = 30;
const ENDED_AGENTS = 10;
const FOLLOW = "hub-follow";
const READ_ONLY = "This session was started with an older omp. Restart it on your PC to write to it from here.";

/** The running reply of a snapshot. A session started before it came as frames has its thoughts and its text apart. */
export function runningReply(snapshot: Partial<RpcFollowSnapshot>): RpcFollowSnapshot["reply"] {
	const { thinking, live } = snapshot as { thinking?: string; live?: string };
	if (!thinking && !live) return snapshot.reply;
	return [
		...(thinking ? [{ type: "live" as const, phase: "thinking" as const, thinking }] : []),
		...(live ? [{ type: "live" as const, phase: "text" as const, text: live }] : []),
	];
}

/** The entry a snapshot of the session ends with: its branch, as far as anything on it shows; null for none. */
function leafOf(snapshot: RpcFollowSnapshot): string | null {
	const last = snapshot.entries.at(-1);
	return isRecord(last) && typeof last.id === "string" ? last.id : null;
}

/** The room keeps every agent there ever was: those that run, and the last that ended. */
function recentAgents(agents: MeshPeer["agents"]): MeshPeer["agents"] {
	const running = agents.filter(({ status }) => status === "running");
	return [...running, ...agents.filter(({ status }) => status !== "running").slice(-ENDED_AGENTS)];
}

export class OpenSession {
	readonly #pid: number;
	readonly #peer: () => MeshPeer | undefined;
	/** Sends a frame of the session; false while more than the network takes is waiting. */
	readonly #send: (json: string) => boolean;
	readonly #closed: () => void;
	/** The session's socket once it connected: what it does this second, and every command. */
	#socket: Socket | undefined;
	/** One on its way: closing destroys it too, or a connection made after would stay with the session. */
	#connecting: Socket | undefined;
	/** Settles once it is known whether the session serves its socket. */
	#connected: Promise<void>;
	#transcript: Transcript | undefined;
	/** The conversation the phone shows, as the last status it got names it. */
	#conversation: string | undefined;
	/** The file of the transcript watched for a session without a socket. */
	#watched: string | undefined;
	/** The last line of the transcript that the phone has. */
	#leaf: string | null = null;
	/**
	 * Every line of the conversation the phone got since its last reset, as it went out: a page read after the session
	 * wrote a line, and before the session told of it, has it already.
	 */
	readonly #lines = new Set<string>();
	/**
	 * Who waits for the session's answer to the follow on its way, oldest first: each gets the snapshot, or nothing
	 * once the socket closed. One question serves all of them.
	 */
	readonly #following: ((snapshot: RpcFollowSnapshot | undefined) => void)[] = [];
	#isFollowed = false;
	/** JSON of the status a session without a socket has, as the phone has it. */
	#status = "";
	/** The transcript of each agent read, and the last line of it the phone has, once it read a page. */
	readonly #agents = new Map<string, { transcript: Transcript; leaf?: string | null }>();
	/** Frames leave in the order their causes came. */
	#turn: Promise<void> = Promise.resolve();
	#isClosed = false;

	constructor(pid: number, peer: () => MeshPeer | undefined, send: (json: string) => boolean, closed: () => void) {
		this.#pid = pid;
		this.#peer = peer;
		this.#send = send;
		this.#closed = closed;
		this.#connected = this.#connect();
	}

	/** Connects to the session's socket; settles once it is known whether the session serves it now. */
	#connect(): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		const socket = createConnection(sessionEndpoint(this.#pid));
		this.#connecting = socket;
		socket.on("connect", () => {
			// Closed meanwhile: the session keeps no client that nobody reads.
			if (this.#isClosed || this.#connecting !== socket) return socket.destroy();
			this.#connecting = undefined;
			this.#socket = socket;
			resolve();
		});
		socket.on(
			"data",
			lineReader(frame => {
				if (!isRecord(frame)) return;
				// The answer to our own request: what waits for it holds up the frames after it.
				if (frame.type === "response" && frame.id === FOLLOW) this.#followed(frame.data as RpcFollowSnapshot);
				else this.#later(() => this.#onFrame(frame));
			}),
		);
		socket.on("error", () => {});
		socket.on("close", () => {
			if (this.#connecting === socket) this.#connecting = undefined;
			resolve();
			if (this.#socket !== socket) return;
			this.#followed(undefined);
			this.close();
		});
		return promise;
	}

	/**
	 * The session serves its socket now. A session joins the room before its socket is up: one opened in between was
	 * read from its transcript, and from now on it is live, as if it had been opened now.
	 */
	socketUp(): void {
		if (this.#isClosed) return;
		this.#later(async () => {
			// One attempt at a time: the one on its way may find the socket itself.
			await this.#connected;
			if (this.#socket || this.#isClosed) return;
			this.#connected = this.#connect();
			await this.#connected;
			if (!this.#socket || !this.#isFollowed) return;
			// What the transcript told comes from the session from now on.
			this.#transcript?.close();
			const live = await this.#followSocket();
			if (live) await this.#sendAll(live.status, live);
		});
	}

	/** A frame of the phone. */
	receive(frame: unknown): void {
		if (!isRecord(frame)) return;
		this.#later(async () => {
			await this.#connected;
			try {
				// A session of an older version does not look at it itself.
				assertPromptSession(frame, this.#peer()?.sessionId);
				if (await this.#answer(frame)) return;
				if (this.#socket) this.#socket.write(`${JSON.stringify(frame)}\n`);
				else this.#respond(frame, undefined, READ_ONLY);
			} catch (error) {
				this.#respond(frame, undefined, error instanceof Error ? error.message : String(error));
			}
		});
	}

	/** The network caught up. */
	resume(): void {
		this.#socket?.resume();
	}

	/**
	 * The room says something new of the session. Of one without a socket, the room alone tells what it does now: in
	 * another conversation, the phone gets that one whole, and its transcript is the one watched from now on.
	 */
	peerChanged(): void {
		if (!this.#peer()) return this.close();
		this.#later(async () => {
			// As it is by its turn: the socket may have come up meanwhile, and the room have changed again.
			const peer = this.#peer();
			if (!peer || !this.#isFollowed || this.#socket || this.#isClosed) return;
			if (peer.sessionId === this.#conversation && (peer.sessionFile ?? undefined) === this.#watched)
				return this.#sendPeerStatus();
			this.#leaf = null;
			this.#watch();
			const status = this.#peerStatus();
			if (!(await this.#sendAll(status)))
				this.#emit({ type: "snapshot", snapshot: { entries: [], reset: true, hasMore: false, status } });
			this.#conversation = status.sessionId;
			this.#status = JSON.stringify(status);
		});
	}

	/** Watches the transcript the room names now, for a session without a socket: what it gains goes to the phone. */
	#watch(): void {
		const transcript = this.#current();
		this.#watched = transcript?.file;
		if (!this.#isClosed) transcript?.watch(() => this.#later(() => this.#sendAdded(transcript)));
	}

	close(): void {
		if (this.#isClosed) return;
		this.#isClosed = true;
		this.#socket?.destroy();
		this.#connecting?.destroy();
		this.#transcript?.close();
		for (const { transcript } of this.#agents.values()) transcript.close();
		this.#closed();
	}

	#later(work: () => Promise<void>): void {
		this.#turn = this.#turn.then(work).catch(() => {});
	}

	#emit(frame: object): void {
		if (this.#isClosed) return;
		this.#note(frame);
		if (!this.#send(JSON.stringify(frame))) this.#socket?.pause();
	}

	/** Keeps which lines the phone has, from each frame that goes to it: the answer to a follow, a snapshot, an entry. */
	#note(frame: object): void {
		if (!isRecord(frame)) return;
		const shown =
			frame.type === "snapshot"
				? frame.snapshot
				: frame.type === "response" && frame.command === "follow"
					? frame.data
					: undefined;
		if (isRecord(shown) && Array.isArray(shown.entries)) {
			if (shown.reset === true) this.#lines.clear();
			for (const entry of shown.entries) this.#noteEntry(entry);
		} else if (frame.type === "entry") this.#noteEntry(frame.entry);
	}

	#noteEntry(entry: unknown): void {
		if (isRecord(entry) && typeof entry.id === "string") this.#lines.add(lineOf(entry.id));
	}

	/** What the phone does not have of `entries`. */
	#unseen(entries: readonly Json[]): Json[] {
		return entries.filter(entry => typeof entry.id !== "string" || !this.#lines.has(lineOf(entry.id)));
	}

	#respond({ id, type }: Json, data: object | undefined, error?: string): void {
		this.#emit({
			id,
			type: "response",
			command: type,
			...(error ? { success: false, error } : { success: true, data }),
		});
	}

	/** The transcript the session writes now; none while it names no file. */
	#current(): Transcript | undefined {
		return this.#transcriptOf(this.#peer()?.sessionFile ?? undefined);
	}

	/** The transcript of `file`, which the room names now; the one of another file before is closed. */
	#transcriptOf(file: string | undefined): Transcript | undefined {
		if (this.#transcript?.file !== file) {
			this.#transcript?.close();
			this.#transcript = file === undefined ? undefined : new Transcript(file);
		}
		return this.#transcript;
	}

	/**
	 * What `read` finds in the transcript the room names, while that tells `conversation` (any one when undefined):
	 * written, and named by the room for that very conversation, before the reading and after it. Else nothing, and
	 * the session's own entries tell it: or the first prompt of a new session would vanish, or one conversation would
	 * show with another's status.
	 */
	async #read<T>(
		conversation: string | undefined,
		read: (transcript: Transcript) => Promise<T>,
	): Promise<{ found: T; peer: MeshPeer } | undefined> {
		const peer = this.#peer();
		const file = peer?.sessionFile ?? undefined;
		const named = peer?.sessionId;
		if (file === undefined || (conversation !== undefined && conversation !== named)) return undefined;
		const transcript = this.#transcriptOf(file);
		const same = () => {
			const now = this.#peer();
			return !this.#isClosed && now?.sessionFile === file && now.sessionId === named;
		};
		if (!peer || !transcript || !(await transcript.isWritten()) || !same()) return undefined;
		const found = await read(transcript);
		return same() ? { found, peer } : undefined;
	}

	/** Answers what the transcript knows; false for what only the session itself can do. */
	async #answer(frame: Json): Promise<boolean> {
		switch (frame.type) {
			case "follow":
				await this.#follow(frame, typeof frame.after === "string" ? frame.after : undefined);
				return true;
			case "get_history_page": {
				const before = typeof frame.before === "string" ? frame.before : undefined;
				// Of the conversation the phone shows; else, or not written yet, the session answers itself.
				const read = await this.#read(this.#conversation, transcript =>
					before === undefined ? transcript.page() : transcript.older(before),
				);
				if (!read) return false;
				const page = read.found;
				if (!page) this.#respond(frame, undefined, `No entry ${before} in this conversation`);
				else this.#respond(frame, { entries: page.entries, hasMore: page.hasMore, leafId: page.leaf });
				return true;
			}
			case "get_entry": {
				// What was read already first; then the agents' files the room names; the conversation's own last, the
				// longest of them. A session writes each entry before it tells of it: one in no file is in none.
				const id = String(frame.entryId);
				const agents = this.#agentTranscripts();
				for (const transcript of [this.#current(), ...agents])
					if (transcript && (await transcript.knows(id)))
						return this.#respondWhole(frame, id, await transcript.whole(id));
				for (const transcript of agents) {
					const entry = await transcript.whole(id);
					if (entry) return this.#respondWhole(frame, id, entry);
				}
				const read = await this.#read(this.#conversation, transcript => transcript.whole(id));
				return read ? this.#respondWhole(frame, id, read.found) : false;
			}
			case "get_subagent_messages":
				return this.#readAgent(frame);
			default:
				return false;
		}
	}

	#respondWhole(frame: Json, id: string, entry: Json | undefined): true {
		if (entry) this.#respond(frame, { entry });
		else this.#respond(frame, undefined, `No entry ${id} in this conversation`);
		return true;
	}

	async #follow(frame: Json, after: string | undefined): Promise<void> {
		if (frame.early === true && this.#socket) return this.#followEarly(frame, after);
		const live = await this.#followSocket();
		// On the branch the session is on: a step back writes no line.
		const read = await this.#read(live?.status.sessionId, transcript =>
			live ? transcript.pageOn(leafOf(live), { after }) : transcript.page({ after }),
		);
		const page = read?.found;
		// Of the very room that named the transcript, or of the room now when none told.
		const status = live?.status ?? this.#peerStatus(read?.peer);
		this.#conversation = status.sessionId;
		// Nothing is written yet, or it is kept elsewhere.
		if (!page) this.#respond(frame, live ?? { entries: [], reset: true, hasMore: false, status });
		else this.#respond(frame, this.#shown(page, status, live));
		this.#isFollowed = true;
		if (!live) this.#watch();
	}

	/**
	 * A follow that waits for nothing: the page from the file and what the room knows go out at once, `asking`, and
	 * what the session does now follows once it answers. A busy session can take seconds; meanwhile the phone reads
	 * the conversation, older pages too, and what it sends goes on to the session.
	 */
	async #followEarly(frame: Json, after: string | undefined): Promise<void> {
		const read = await this.#read(undefined, transcript => transcript.page({ after }));
		const page = read?.found;
		const status: RpcFollowStatus = { ...this.#peerStatus(read?.peer), asking: true };
		this.#conversation = status.sessionId;
		this.#leaf = null;
		this.#respond(frame, page ? this.#shown(page, status) : { entries: [], reset: true, hasMore: false, status });
		this.#isFollowed = true;
		// At the answer itself, so that it goes before the frames the session tells after it.
		this.#ask(live => this.#later(() => this.#sendLive(live)));
	}

	/**
	 * The session answered a follow that went on without it: what it does now, and what its file gained since the
	 * page the phone has, on the branch the session is on. Another branch, or more than a page, replaces the phone's.
	 * `asking` ends here whatever comes: a session that answered with an error (a state too large for one frame) is
	 * told by the room, as one without a socket, and one whose file could not be read by its own snapshot.
	 */
	async #sendLive(live: RpcFollowSnapshot | undefined): Promise<void> {
		if (this.#isClosed) return;
		const status = live?.status ?? this.#peerStatus();
		const after = this.#leaf ?? undefined;
		let page: TranscriptPage | undefined;
		try {
			const read = await this.#read(status.sessionId, transcript =>
				live ? transcript.pageOn(leafOf(live), { after }) : transcript.page({ after }),
			);
			page = read?.found;
		} catch (error) {
			logger.debug("Could not read a transcript once its session answered", { error: String(error) });
		}
		if (page) this.#emit({ type: "snapshot", snapshot: this.#shown(page, status, live) });
		else if (live) this.#forward(live);
		else {
			this.#conversation = status.sessionId;
			this.#emit({ type: "snapshot", snapshot: { entries: [], reset: false, hasMore: false, status } });
		}
		if (!live) this.#watch();
	}

	/** What the phone draws of `page`, with `status` and the reply of `live`: it has that page from now on. */
	#shown(page: TranscriptPage, status: RpcFollowStatus, live?: RpcFollowSnapshot): RpcFollowSnapshot {
		this.#conversation = status.sessionId;
		this.#leaf = page.leaf;
		return {
			entries: page.entries,
			reset: !page.metAfter,
			hasMore: page.hasMore,
			leaf: page.leaf ?? undefined,
			status,
			reply: live && runningReply(live),
		};
	}

	/** Asks the session for what it does now; it goes on telling. */
	#followSocket(): Promise<RpcFollowSnapshot | undefined> {
		const { promise, resolve } = Promise.withResolvers<RpcFollowSnapshot | undefined>();
		this.#ask(resolve);
		return promise;
	}

	/** `answered` gets the session's answer as it arrives, or nothing without a socket; a question on its way serves. */
	#ask(answered: (snapshot: RpcFollowSnapshot | undefined) => void): void {
		if (!this.#socket) return answered(undefined);
		this.#following.push(answered);
		if (this.#following.length === 1)
			this.#socket.write(`${JSON.stringify({ id: FOLLOW, type: "follow", limit: 1 })}\n`);
	}

	#followed(snapshot: RpcFollowSnapshot | undefined): void {
		for (const answered of this.#following.splice(0)) answered(snapshot);
	}

	/**
	 * What `transcript` gained; all of it again when the conversation went on from an earlier entry. As it is by its
	 * turn: nothing once the socket came up, or the room names another file or conversation; what changed tells then.
	 */
	async #sendAdded(transcript: Transcript): Promise<void> {
		const isWatched =
			!this.#socket &&
			!this.#isClosed &&
			this.#current() === transcript &&
			this.#peer()?.sessionId === this.#conversation;
		if (!isWatched) return;
		const added = await transcript.since(this.#leaf);
		if (!added) return void (await this.#sendAll(this.#peerStatus()));
		this.#leaf = transcript.leaf;
		for (const entry of this.#unseen(added)) this.#emit({ type: "entry", entry });
	}

	/**
	 * Sends the conversation whole: from the transcript once it tells it, on the branch the session is on; else as the
	 * session itself has it. False when neither could tell it.
	 */
	async #sendAll(status: RpcFollowStatus, live?: RpcFollowSnapshot): Promise<boolean> {
		const page = await this.#pageAll(status, live);
		if (page) this.#emit({ type: "snapshot", snapshot: this.#shown(page, status, live) });
		else if (live) this.#forward(live);
		return page !== undefined || live !== undefined;
	}

	/** The newest page of conversation `status.sessionId` from its transcript; on the branch `live` is on, if given. */
	async #pageAll(status: RpcFollowStatus, live?: RpcFollowSnapshot): Promise<TranscriptPage | undefined> {
		const read = await this.#read(status.sessionId, transcript =>
			live ? transcript.pageOn(leafOf(live)) : transcript.page(),
		);
		return read?.found;
	}

	/** The session's own snapshot: its newest entries. */
	#forward(live: RpcFollowSnapshot): void {
		this.#conversation = live.status.sessionId;
		this.#leaf = leafOf(live);
		this.#emit({ type: "snapshot", snapshot: live });
	}

	async #onFrame(frame: Json): Promise<void> {
		switch (frame.type) {
			case "entry": {
				const id = isRecord(frame.entry) ? String(frame.entry.id) : "";
				// A page told it already: read after the session wrote it, and before this word of it came.
				if (this.#lines.has(id)) return;
				const added =
					(await this.#current()?.isWritten()) &&
					(await this.#waitFor(async () => {
						const transcript = this.#current();
						return (await transcript?.since(this.#leaf, id)) ?? (await transcript?.entry(id));
					}));
				this.#leaf = id;
				// Not in the file, or not yet: the session's own copy does.
				if (!added) break;
				for (const entry of this.#unseen(added)) this.#emit({ type: "entry", entry });
				return;
			}
			case "snapshot": {
				// Another conversation in this terminal, or a step back in this one, to an entry anywhere in its file.
				const { snapshot } = frame as unknown as { snapshot: RpcFollowSnapshot };
				// From the transcript the room names for that very conversation: the one before may still be named a moment.
				const page =
					leafOf(snapshot) === null
						? undefined
						: await this.#waitFor(() => this.#pageAll(snapshot.status, snapshot));
				if (page) this.#emit({ type: "snapshot", snapshot: this.#shown(page, snapshot.status, snapshot) });
				else this.#forward(snapshot);
				return;
			}
			case "status":
				if (isRecord(frame.status) && typeof frame.status.sessionId === "string")
					this.#conversation = frame.status.sessionId;
				break;
		}
		this.#emit(frame);
	}

	/** Runs `look` until it finds something: the session tells of an entry as it writes it. */
	async #waitFor<T>(look: () => Promise<T | undefined>): Promise<T | undefined> {
		const until = Date.now() + FILE_WAIT_MS;
		for (;;) {
			const found = await look().catch(() => undefined);
			if (found !== undefined || Date.now() > until || this.#isClosed) return found;
			await Bun.sleep(FILE_RETRY_MS);
		}
	}

	/** What the room tells of a session that serves no socket. */
	#peerStatus(peer = this.#peer()): RpcFollowStatus {
		if (!peer) return {};
		return {
			sessionId: peer.sessionId,
			title: peer.title,
			working: peer.status === "running",
			agents: recentAgents(peer.agents).map(({ id, status }) => ({
				id,
				name: "agent",
				status: status === "running" ? "running" : status === "aborted" ? "aborted" : "completed",
			})),
		};
	}

	#sendPeerStatus(): void {
		const status = this.#peerStatus();
		const json = JSON.stringify(status);
		if (json === this.#status) return;
		this.#status = json;
		this.#conversation = status.sessionId;
		this.#emit({ type: "status", status });
	}

	/** An agent's transcript: its newest page, and later what it gained. */
	async #readAgent(frame: Json): Promise<boolean> {
		const id = String(frame.subagentId);
		const peer = this.#peer();
		const root = peer?.sessionFile?.replace(/\.jsonl$/, "");
		const file =
			peer?.agents.find(agent => agent.id === id)?.sessionFile ??
			(root && /^[\w.-]+$/.test(id) ? path.join(root, `${id}.jsonl`) : undefined);
		if (!file) return false;
		const agent = this.#agent(id, file);
		const { transcript } = agent;
		const added = frame.fromByte && agent.leaf !== undefined ? await transcript.since(agent.leaf) : undefined;
		const entries = added ?? (await transcript.page()).entries;
		agent.leaf = transcript.leaf;
		this.#respond(frame, {
			sessionFile: file,
			fromByte: 0,
			nextByte: transcript.end,
			reset: !added,
			entries,
			messages: [],
		});
		return true;
	}

	/** Agent `id` as it writes to `file`. */
	#agent(id: string, file: string): { transcript: Transcript; leaf?: string | null } {
		let agent = this.#agents.get(id);
		if (agent?.transcript.file !== file) {
			agent?.transcript.close();
			agent = { transcript: new Transcript(file) };
			this.#agents.set(id, agent);
		}
		return agent;
	}

	/** The transcripts of every agent the room names, and of those read before. */
	#agentTranscripts(): Transcript[] {
		for (const { id, sessionFile } of this.#peer()?.agents ?? []) this.#agent(id, sessionFile);
		return [...this.#agents.values()].map(agent => agent.transcript);
	}
}
