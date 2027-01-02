/**
 * A session one phone has open. Its conversation comes from its transcript; what it does this second, and every
 * command, goes over the hub's one link to it, in the order the session tells it there. A session of a build without
 * that socket can still be read.
 */
import { assertPromptSession } from "../modes/rpc/rpc-prompt-session";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { MESH_ENDED_AGENTS, type MeshPeer, subagentTranscriptPath } from "../irc/mesh-protocol";
import type { RpcFollowSnapshot, RpcFollowStatus } from "../modes/rpc/rpc-types";
import { withPlainMath } from "./compact";
import type { LinkListener, SessionLink, Told } from "./link";
import { Transcript, type TranscriptPage } from "./transcript";

type Json = Record<string, unknown>;

/** How long an entry the session told of may take to reach its file, or a session to name another file. */
const FILE_WAIT_MS = 1_500;
const FILE_RETRY_MS = 30;
const READ_ONLY = "This session was started with an older omp. Restart it on your PC to write to it from here.";
/** Each open session names its requests on the link apart from every other's. */
let opened = 0;

/** The running reply of a snapshot. A session started before it came as frames has its thoughts and its text apart. */
export function runningReply(snapshot: Partial<RpcFollowSnapshot>): RpcFollowSnapshot["reply"] {
	const { thinking, live } = snapshot as { thinking?: string; live?: string };
	if (!thinking && !live) return snapshot.reply;
	return [
		...(thinking ? [{ type: "live" as const, phase: "thinking" as const, thinking }] : []),
		...(live ? [{ type: "live" as const, phase: "text" as const, text: live }] : []),
	];
}

/** JSON of each agent of a status's `agents`, by its id. */
function agentRows(agents: unknown): Map<string, string> {
	const rows = new Map<string, string>();
	if (!Array.isArray(agents)) return rows;
	for (const agent of agents)
		if (isRecord(agent) && typeof agent.id === "string") rows.set(agent.id, JSON.stringify(agent));
	return rows;
}

/** The entry a snapshot of the session ends with: its branch, as far as anything on it shows; null for none. */
function leafOf(snapshot: { entries: readonly object[] }): string | null {
	const last = snapshot.entries.at(-1);
	return isRecord(last) && typeof last.id === "string" ? last.id : null;
}

/** Frames a phone answers the session with: they carry the session's own ids, as `dispatchRpcControlFrame` reads them. */
const ANSWERS = new Set(["extension_ui_response", "host_tool_result", "host_tool_update", "host_uri_result"]);
/**
 * What a client chooses of what its connection to the session carries. The PC's one connection carries the same for
 * every client: none chooses for the others.
 */
const CONNECTION_CHOICES = new Set([
	"negotiate_protocol",
	"set_form_dialog",
	"set_event_filter",
	"set_subagent_subscription",
]);
const SHARED =
	"The PC follows this session on one connection for all its clients, which carries what it carries for each";

const pageAnswer = ({ entries, hasMore, leaf }: TranscriptPage) => ({ entries, hasMore, leafId: leaf });

/** The ones of `entries` after entry `after`, or all of them, anew, when it is not among them. */
function entriesAfter(entries: Json[], after: string | undefined): { entries: Json[]; metAfter: boolean } {
	const at = after === undefined ? -1 : entries.findIndex(entry => entry.id === after);
	return at < 0 ? { entries, metAfter: false } : { entries: entries.slice(at + 1), metAfter: true };
}

/**
 * `frame` with the entries it carries as an app that draws no formulas gets them: an entry, a page, a snapshot or the
 * answer to a follow, a page or an entry. What is being written (`live`, a snapshot's `reply`) comes as it is.
 */
function plainFormulas(frame: object): object {
	if (!isRecord(frame)) return frame;
	const entries = (whole: unknown) =>
		isRecord(whole) && Array.isArray(whole.entries) ? { ...whole, entries: whole.entries.map(withPlainMath) } : whole;
	switch (frame.type) {
		case "entry":
			return { ...frame, entry: withPlainMath(frame.entry) };
		case "snapshot":
			return { ...frame, snapshot: entries(frame.snapshot) };
		case "response": {
			const { data } = frame;
			if (!isRecord(data)) return frame;
			return { ...frame, data: "entry" in data ? { ...data, entry: withPlainMath(data.entry) } : entries(data) };
		}
		default:
			return frame;
	}
}

/** Those that run, and the last that ended. */
function recentAgents(agents: MeshPeer["agents"]): MeshPeer["agents"] {
	const running = agents.filter(({ status }) => status === "running");
	return [...running, ...agents.filter(({ status }) => status !== "running").slice(-MESH_ENDED_AGENTS)];
}

export class OpenSession {
	readonly #peer: () => MeshPeer | undefined;
	/** The hub's link to the session, while it has one. */
	readonly #link: () => SessionLink | undefined;
	/** Sends a frame of the session. */
	readonly #send: (json: string) => boolean;
	readonly #closed: () => void;
	/** What this session's requests are named on the link: `<tag><the phone's id as JSON>`. */
	readonly #tag = `hub-${++opened}:`;
	/** Stops hearing the link it listens to. */
	#unlisten: (() => void) | undefined;
	#listened: SessionLink | undefined;
	/**
	 * The number of the last frame of the link the phone has, in the answer to its follow or since; none before that.
	 * What the link told up to it is in that answer: frames up to it that wait for their turn go nowhere.
	 */
	#heardTo: number | undefined;
	/** The phone was answered from the file and the room, `asking`, until the session answers on the link. */
	#isAsking = false;
	/** The requests of the phone the session has not answered yet, by their own ids on the link. */
	readonly #unanswered = new Map<string, Json>();
	#requests = 0;
	/** Who waits for the session to answer on the link: what it told then, or nothing when it will not. */
	readonly #whenLive: ((told: Told | undefined) => void)[] = [];
	/** What the session told when it last answered on the link, while the link is live, and how often it did. */
	#liveAt: Told | undefined;
	#lives = 0;
	/** The session greeted the phone, as it greets each client that comes. */
	#isGreeted = false;
	#transcript: Transcript | undefined;
	/** The conversation the phone shows, as the last status it got names it. */
	#conversation: string | undefined;
	/** The file of the transcript watched for a session without a socket. */
	#watched: string | undefined;
	/** The last line of the transcript that the phone has. */
	#leaf: string | null = null;
	#isFollowed = false;
	/**
	 * The link tells the conversation: the phone was answered from what the session told there. Until then the file
	 * tells it alone, as for a session without a socket: one source at a time.
	 */
	#isLive = false;
	/** JSON of the status a session without a socket has, as the phone has it. */
	#status = "";
	/** The transcript of each agent read, and the last line of it the phone has, once it read a page. */
	readonly #agents = new Map<string, { transcript: Transcript; leaf?: string | null }>();
	/**
	 * For a phone that followed with `early`: what it has of each agent, as JSON by id. Its status frames tell only
	 * the agents that changed and the ids that are gone.
	 */
	#agentsShown: ReadonlyMap<string, string> | undefined;
	/** The phone followed with `tallies`: long stretches of steps come as what they add up to. */
	#tallies = false;
	/** The phone followed with `math`: it draws formulas, and gets them as written. Else as the terminal writes them. */
	#math = false;
	/** Frames leave in the order their causes came. */
	#turn: Promise<void> = Promise.resolve();
	#isClosed = false;

	constructor(
		peer: () => MeshPeer | undefined,
		link: () => SessionLink | undefined,
		send: (json: string) => boolean,
		closed: () => void,
	) {
		this.#peer = peer;
		this.#link = link;
		this.#send = send;
		this.#closed = closed;
		this.#listen();
	}

	/**
	 * Hears the link the hub has to the session now, from now on: the frames that come before the phone's follow is
	 * answered are in that answer, or are of no follow at all.
	 */
	#listen(): SessionLink | undefined {
		const link = this.#link();
		if (link === this.#listened) return link;
		this.#unlisten?.();
		this.#listened = link;
		this.#unlisten = link?.listen(this.#listener);
		return link;
	}

	readonly #listener: LinkListener = {
		heard: (frame, seq) => this.#heard(frame, seq),
		// Taken now, before what the session tells after: it goes to the phone after what waits for its turn.
		live: told => {
			this.#liveAt = told;
			this.#lives++;
			for (const waits of this.#whenLive.splice(0)) waits(told);
			this.#later(() => this.#goLive(told));
		},
		down: wasLive => {
			this.#liveAt = undefined;
			if (wasLive) this.close();
			else this.#unanswer();
		},
	};

	/** A frame of the session on the link. */
	#heard(frame: Json, seq: number): void {
		if (frame.type === "response") {
			const asked = typeof frame.id === "string" ? this.#unanswered.get(frame.id) : undefined;
			// Another phone's.
			if (!asked) return;
			this.#unanswered.delete(frame.id as string);
			return this.#later(async () => this.#emit({ ...frame, id: asked.id }));
		}
		this.#later(async () => {
			if (this.#heardTo !== undefined && seq > this.#heardTo) await this.#onFrame(frame);
		});
	}

	/** A frame of the phone. */
	receive(frame: unknown): void {
		if (!isRecord(frame)) return;
		// A follow is answered with what the session told when it came: what the session tells after it, the answers to
		// the phone among it, waits behind it in order, however long what came before it takes.
		const told = frame.type === "follow" && this.#listen()?.isLive ? this.#listened!.told() : undefined;
		const lives = this.#lives;
		this.#later(async () => {
			const link = this.#listen();
			await link?.connected();
			try {
				// A session of an older version does not look at it itself.
				assertPromptSession(frame, this.#peer()?.sessionId);
				// A link that answered after the follow came tells it at that point.
				if (await this.#answer(frame, told ?? (this.#lives > lives ? this.#liveAt : undefined))) return;
				if (ANSWERS.has(String(frame.type))) {
					if (!link?.send(frame)) this.#respond(frame, undefined, READ_ONLY);
					return;
				}
				if (link && CONNECTION_CHOICES.has(String(frame.type))) return this.#respond(frame, undefined, SHARED);
				// Named apart from every other request on the link, this phone's too: its answer finds its way back.
				const id = `${this.#tag}${++this.#requests}`;
				if (!link?.send({ ...frame, id })) return this.#respond(frame, undefined, READ_ONLY);
				this.#unanswered.set(id, frame);
			} catch (error) {
				this.#respond(frame, undefined, error instanceof Error ? error.message : String(error));
			}
		});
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
			// While asking, what the room says waits for the session's own word: it may say more.
			if (!peer || !this.#isFollowed || this.#isLive || this.#isAsking || this.#isClosed) return;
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

	/** What the transcript told comes from the session from now on. */
	#unwatch(): void {
		if (this.#watched === undefined) return;
		this.#watched = undefined;
		this.#transcript?.close();
	}

	close(): void {
		if (this.#isClosed) return;
		this.#isClosed = true;
		this.#unlisten?.();
		for (const waits of this.#whenLive.splice(0)) waits(undefined);
		this.#transcript?.close();
		for (const { transcript } of this.#agents.values()) transcript.close();
		this.#closed();
	}

	#later(work: () => Promise<void>): void {
		this.#turn = this.#turn.then(work).catch(() => {});
	}

	#emit(frame: object): void {
		const lighter = this.#agentsShown ? this.#lighter(frame, this.#agentsShown) : frame;
		const sent = lighter && !this.#math ? plainFormulas(lighter) : lighter;
		if (sent && !this.#isClosed) this.#send(JSON.stringify(sent));
	}

	/**
	 * `frame` as a phone that followed with `early` gets it, given what it has of the agents (`shown`): a snapshot or
	 * the answer to a follow tells them whole; a status only the agents that changed, and in `agentsGone` the ids of
	 * those that are gone. A status with nothing left in it goes nowhere.
	 */
	#lighter(frame: object, shown: ReadonlyMap<string, string>): object | undefined {
		if (!isRecord(frame)) return frame;
		const whole =
			frame.type === "snapshot"
				? frame.snapshot
				: frame.type === "response" && frame.command === "follow"
					? frame.data
					: undefined;
		if (isRecord(whole)) {
			this.#agentsShown = agentRows(isRecord(whole.status) ? whole.status.agents : undefined);
			// Told in every whole one, the first answer too, socket or not: what the status frames after it mean.
			return frame.type === "snapshot"
				? { ...frame, snapshot: { ...whole, agentChanges: true } }
				: { ...frame, data: { ...whole, agentChanges: true } };
		}
		if (frame.type !== "status" || !isRecord(frame.status) || !("agents" in frame.status)) return frame;
		const { agents, ...status } = frame.status;
		const rows = agentRows(agents);
		this.#agentsShown = rows;
		const changed = Array.isArray(agents)
			? agents.filter(
					agent => isRecord(agent) && typeof agent.id === "string" && shown.get(agent.id) !== rows.get(agent.id),
				)
			: [];
		const gone = [...shown.keys()].filter(id => !rows.has(id));
		if (changed.length > 0) status.agents = changed;
		if (gone.length > 0) status.agentsGone = gone;
		return Object.keys(status).length > 0 ? { ...frame, status } : undefined;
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

	/** Answers what the transcript knows, and a follow with `told`; false for what only the session itself can do. */
	async #answer(frame: Json, told: Told | undefined): Promise<boolean> {
		switch (frame.type) {
			case "follow":
				await this.#follow(frame, typeof frame.after === "string" ? frame.after : undefined, told);
				return true;
			case "get_history_page": {
				const tallies = frame.tallies === true;
				if (typeof frame.from === "string" && typeof frame.to === "string") {
					const { from, to } = frame;
					const steps = await this.#read(this.#conversation, transcript => transcript.steps(from, to));
					if (steps?.found) this.#respond(frame, pageAnswer(steps.found));
					else this.#respond(frame, undefined, `No steps from ${from} to ${to} in this conversation`);
					return true;
				}
				const before = typeof frame.before === "string" ? frame.before : undefined;
				// Of the conversation the phone shows; else, or not written yet, the session answers itself.
				const read = await this.#read(this.#conversation, transcript =>
					before === undefined ? transcript.page({ tallies }) : transcript.older(before, { tallies }),
				);
				if (!read) return false;
				const page = read.found;
				if (!page) this.#respond(frame, undefined, `No entry ${before} in this conversation`);
				else this.#respond(frame, pageAnswer(page));
				return true;
			}
			case "get_entry": {
				const id = String(frame.entryId);
				const entry = await this.whole(id);
				if (entry === false) return false;
				if (entry) this.#respond(frame, { entry });
				else this.#respond(frame, undefined, `No entry ${id} in this conversation`);
				return true;
			}
			case "get_subagent_messages":
				return this.#readAgent(frame);
			default:
				return false;
		}
	}

	/** One whole entry of the conversation or of its agents; false where only the session itself can tell. */
	async whole(id: string): Promise<Json | undefined | false> {
		// What was read already first; then the agents' files the room names; the conversation's own last, the
		// longest of them. A session writes each entry before it tells of it: one in no file is in none.
		const agents = this.#agentTranscripts();
		for (const transcript of [this.#current(), ...agents])
			if (transcript && (await transcript.knows(id))) return transcript.whole(id);
		for (const transcript of agents) {
			const entry = await transcript.whole(id);
			if (entry) return entry;
		}
		const read = await this.#read(this.#conversation, transcript => transcript.whole(id));
		return read ? read.found : false;
	}

	/**
	 * `told`: what the session had told on a live link when the follow came, or at the point the link answered after
	 * that: what came after it waits behind the follow.
	 */
	async #follow(frame: Json, after: string | undefined, told: Told | undefined): Promise<void> {
		const isEarly = frame.early === true;
		this.#agentsShown = isEarly ? new Map() : undefined;
		this.#tallies = frame.tallies === true;
		this.#math = frame.math === true;
		const link = this.#listen();
		if (link?.isLive) return this.#followLink(frame, after, told ?? link.told());
		if (link?.isConnected) {
			if (isEarly) return this.#followEarly(frame, after, link);
			// Without `early`, the PC waits for the session to answer on the link, and answers with what it told then.
			const told = await this.#untilLive(link);
			if (told) return this.#followLink(frame, after, told);
		}
		// No socket, or the session would not answer on it: its file tells the conversation, and the room the rest.
		this.#isLive = false;
		this.#heardTo = undefined;
		const read = await this.#read(undefined, transcript => transcript.page({ after, tallies: this.#tallies }));
		const page = read?.found;
		const status = this.#peerStatus(read?.peer);
		this.#conversation = status.sessionId;
		// Nothing is written yet, or it is kept elsewhere.
		this.#respond(frame, page ? this.#shown(page, status) : { entries: [], reset: true, hasMore: false, status });
		this.#isFollowed = true;
		this.#watch();
	}

	/** What the session told when it answered on the link; nothing once it is known it will not. */
	#untilLive(link: SessionLink): Promise<Told | undefined> {
		const { promise, resolve } = Promise.withResolvers<Told | undefined>();
		this.#whenLive.push(resolve);
		// Answered, the link told it at that very point.
		void link.settled().then(() => {
			const at = this.#whenLive.indexOf(resolve);
			if (at >= 0) this.#whenLive.splice(at, 1)[0]!(undefined);
		});
		return promise;
	}

	/**
	 * The session's link went down before the session answered on it: what the phone asked through it goes nowhere,
	 * and the phone hears so.
	 */
	#unanswer(): void {
		for (const asked of this.#unanswered.values())
			this.#later(async () => this.#respond(asked, undefined, "The session went away before it answered"));
		this.#unanswered.clear();
		for (const waits of this.#whenLive.splice(0)) waits(undefined);
	}

	/**
	 * The phone is answered at once from what the session told on the link up to `told`, whatever its thread does now:
	 * as its own follow would answer, and then what it tells from there on. It greets the phone, and shows its
	 * dialogs, as it does each client that comes.
	 */
	async #followLink(frame: Json, after: string | undefined, told: Told): Promise<void> {
		this.#heardTo = told.seq;
		this.#isLive = true;
		this.#isAsking = false;
		this.#isFollowed = true;
		this.#unwatch();
		this.#respond(frame, await this.#toldShown(told, after));
		this.#greet(told);
	}

	/** The session greets a phone once, and shows it its dialogs, as each client that comes to it. */
	#greet(told: Told): void {
		if (this.#isGreeted) return;
		this.#isGreeted = true;
		if (told.greeting) this.#emit(told.greeting);
		for (const dialog of told.dialogs) this.#emit(dialog);
	}

	/**
	 * A follow that waits for nothing while the session has not answered on the link yet: the page from the file and
	 * what the room knows go out at once, `asking`, and what the session told follows once it answers there. Meanwhile
	 * the phone reads the conversation, older pages too, and what it sends goes on to the session.
	 */
	async #followEarly(frame: Json, after: string | undefined, link: SessionLink): Promise<void> {
		const read = await this.#read(undefined, transcript => transcript.page({ after, tallies: this.#tallies }));
		const page = read?.found;
		const status: RpcFollowStatus = { ...this.#peerStatus(read?.peer), asking: true };
		this.#conversation = status.sessionId;
		this.#leaf = null;
		this.#isLive = false;
		this.#heardTo = undefined;
		this.#respond(frame, page ? this.#shown(page, status) : { entries: [], reset: true, hasMore: false, status });
		this.#isFollowed = true;
		this.#isAsking = true;
		// Answered, the link tells it at that very point; else asking ends here.
		void link.settled().then(() => this.#later(() => this.#endAsking()));
	}

	/**
	 * The session answered on the link, and `told` is what it told up to then: from now on it tells the conversation,
	 * and the phone gets that, with what the file gained since the page the phone has, on the branch the session is
	 * on. Another branch, or more than a page, replaces the phone's. A session joins the room before its socket is up:
	 * one opened in between was read from its transcript, and goes on so.
	 */
	async #goLive(told: Told): Promise<void> {
		if (this.#isClosed || !this.#isFollowed || this.#isLive) return;
		this.#heardTo = told.seq;
		this.#isLive = true;
		this.#isAsking = false;
		this.#unwatch();
		this.#emit({ type: "snapshot", snapshot: await this.#toldShown(told, this.#leaf ?? undefined) });
		this.#greet(told);
	}

	/**
	 * The session will not answer on the link: asking ends with what the room knows, as of a session without a socket,
	 * in the conversation the room names now, and the file goes on telling it.
	 */
	async #endAsking(): Promise<void> {
		if (this.#isClosed || !this.#isAsking || this.#listen()?.isLive) return;
		this.#isAsking = false;
		const status = this.#peerStatus();
		const read = await this.#read(status.sessionId, transcript =>
			transcript.page({ after: this.#leaf ?? undefined, tallies: this.#tallies }),
		);
		const page = read?.found;
		const isOther = status.sessionId !== this.#conversation;
		this.#conversation = status.sessionId;
		this.#status = JSON.stringify(status);
		this.#emit({
			type: "snapshot",
			snapshot: page ? this.#shown(page, status) : { entries: [], reset: isOther, hasMore: false, status },
		});
		this.#watch();
	}

	/**
	 * What the phone draws of what the session told: its file's page on the branch the session is on, down to `after`,
	 * or, while its file does not tell that branch yet, the session's own newest entries; the next entry comes from the
	 * file again.
	 */
	async #toldShown(told: Told, after: string | undefined): Promise<RpcFollowSnapshot> {
		const page = await this.#pageOfTold(told, after);
		if (page) return this.#shown(page, told.status, told.reply);
		const { entries, metAfter } = entriesAfter(told.entries, after);
		this.#conversation = told.status.sessionId;
		this.#leaf = told.leaf;
		return {
			entries,
			reset: !metAfter,
			hasMore: told.hasMore,
			leaf: told.leaf ?? undefined,
			status: told.status,
			reply: told.reply,
		};
	}

	/**
	 * The page of the file of the conversation the session told that ends at the entry it told last, down to `after`.
	 * None when the room names no file of that conversation, or when the session told of an entry its file does not
	 * have at its end yet: that is looked for nowhere else.
	 */
	async #pageOfTold(told: Told, after: string | undefined): Promise<TranscriptPage | undefined> {
		const read = await this.#read(told.status.sessionId, async transcript => {
			const options = { after, tallies: this.#tallies };
			const newest = await transcript.page(options);
			if (newest.leaf === told.leaf) return newest;
			// Read with the newest page, or of the conversation it told whole, which its file had: on that branch.
			if (told.leaf === null || !told.isAppended || (await transcript.knows(told.leaf)))
				return transcript.pageOn(told.leaf, options);
			return undefined;
		}).catch(error => {
			logger.debug("Could not read the transcript of an open session", { error: String(error) });
			return undefined;
		});
		return read?.found;
	}

	/** What the phone draws of `page`, with `status` and the running `reply`: it has that page from now on. */
	#shown(page: TranscriptPage, status: RpcFollowStatus, reply?: RpcFollowSnapshot["reply"]): RpcFollowSnapshot {
		this.#conversation = status.sessionId;
		this.#leaf = page.leaf;
		return {
			entries: page.entries,
			reset: !page.metAfter,
			hasMore: page.hasMore,
			leaf: page.leaf ?? undefined,
			status,
			reply,
		};
	}

	/**
	 * What `transcript` gained; all of it again when the conversation went on from an earlier entry. As it is by its
	 * turn: nothing once the session's follow is live, or the room names another file or conversation; what changed
	 * tells then.
	 */
	async #sendAdded(transcript: Transcript): Promise<void> {
		const isWatched =
			!this.#isLive &&
			!this.#isClosed &&
			this.#current() === transcript &&
			this.#peer()?.sessionId === this.#conversation;
		if (!isWatched) return;
		const added = await transcript.since(this.#leaf);
		if (!added) return void (await this.#sendAll(this.#peerStatus()));
		this.#leaf = transcript.leaf;
		for (const entry of added) this.#emit({ type: "entry", entry });
	}

	/** Sends the conversation whole from the transcript, once it tells it; false while it does not. */
	async #sendAll(status: RpcFollowStatus): Promise<boolean> {
		const page = await this.#pageAll(status);
		if (page) this.#emit({ type: "snapshot", snapshot: this.#shown(page, status) });
		return page !== undefined;
	}

	/** The newest page of conversation `status.sessionId` from its transcript; on the branch `live` is on, if given. */
	async #pageAll(status: RpcFollowStatus, live?: RpcFollowSnapshot): Promise<TranscriptPage | undefined> {
		const tallies = this.#tallies;
		const read = await this.#read(status.sessionId, transcript =>
			live ? transcript.pageOn(leafOf(live), { tallies }) : transcript.page({ tallies }),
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
				// Its file tells the conversation while the session's follow is not live.
				if (!this.#isLive) return;
				const id = isRecord(frame.entry) ? String(frame.entry.id) : "";
				const added =
					(await this.#current()?.isWritten()) &&
					(await this.#waitFor(async () => {
						const transcript = this.#current();
						return (await transcript?.since(this.#leaf, id)) ?? (await transcript?.entry(id));
					}));
				this.#leaf = id;
				// Not in the file, or not yet: the session's own copy does.
				if (!added) break;
				for (const entry of added) this.#emit({ type: "entry", entry });
				return;
			}
			case "snapshot": {
				// Another conversation in this terminal, or a step back in this one, to an entry anywhere in its file.
				const { snapshot } = frame as unknown as { snapshot: RpcFollowSnapshot };
				// The session told its whole state: it tells the conversation from now on.
				this.#isLive = true;
				// From the transcript the room names for that very conversation: the one before may still be named a moment.
				const page =
					leafOf(snapshot) === null
						? undefined
						: await this.#waitFor(() => this.#pageAll(snapshot.status, snapshot));
				if (page)
					this.#emit({ type: "snapshot", snapshot: this.#shown(page, snapshot.status, runningReply(snapshot)) });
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
		const file = peer?.sessionFile ? subagentTranscriptPath(peer.sessionFile, id) : undefined;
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
