/**
 * The supervised side (SUPERVISOR-BUILD.md 1, 5): who supervises this session, and whether a message of theirs may go
 * in now. It is the one place that knows; a supervisor's own list of what it owns follows it.
 *
 * The owner assigns a supervisor through this session's own socket (`/supervise` in the supervisor, Home later). The
 * record names this conversation, so a fork, which is another conversation, has none; the newest record in the file
 * holds, on whatever branch the session is, so going back to an older one does not bring back a revoked supervisor.
 * The supervisor gets a token here, and only a message with it is a supervisor's: this session sets `sentBy` itself,
 * from the record. A supervisor that this session supervises, however far up, is refused: no cycle.
 */
import * as crypto from "node:crypto";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { MeshPeer } from "../irc/mesh-protocol";
import type { AgentSession } from "../session/agent-session";
import { conversationEntryMessage, userWordsOf } from "../session/conversation";
import type { SessionEntry } from "../session/session-entries";

/** Custom entry: who supervises the conversation `supervised` from `since`; `supervisor: null` ends it. */
export const SUPERVISED_BY_TYPE = "supervised-by";
/** Custom entry: a supervisor's message let in here, by its number, and the ledger item it is about. */
export const SUPERVISOR_MESSAGE_TYPE = "supervisor-message";

/** Nothing of a supervisor's goes in this soon after the owner's last message here. */
export const OWNER_QUIET_MS = 5 * 60_000;

interface SupervisedBy {
	supervised: string;
	supervisor: string | null;
	since: number;
	/** SHA-256 of the token the supervisor was given. */
	token?: string;
}

interface SupervisorMessage {
	supervised: string;
	submission: string;
	item?: string;
}

function isSupervisedBy(value: unknown): value is SupervisedBy {
	return (
		isRecord(value) &&
		typeof value.supervised === "string" &&
		(value.supervisor === null || typeof value.supervisor === "string") &&
		typeof value.since === "number" &&
		(value.token === undefined || typeof value.token === "string")
	);
}

function isSupervisorMessage(value: unknown): value is SupervisorMessage {
	return (
		isRecord(value) &&
		typeof value.supervised === "string" &&
		typeof value.submission === "string" &&
		(value.item === undefined || typeof value.item === "string")
	);
}

const digest = (token: string) => crypto.createHash("sha256").update(token).digest("hex");

/** What a supervisor's message asks to be let in as. */
export interface Admission {
	/** The conversation the supervisor means. */
	conversation: string;
	/** The newest entry of the owner's words there that the supervisor has read; none when it read none. */
	read?: string;
	/** The ledger item it is about; one message about each waits for its answer at a time. */
	item?: string;
}

/** What the supervised session knows at the moment a supervisor's message would go in. */
export interface ReceiverFacts {
	conversation: string;
	/** The supervisor whose token the message carries, when it is this session's supervisor now. */
	supervisor: string | undefined;
	now: number;
	/** The owner is writing there. */
	typing: boolean;
	/** A message of the owner's waits to be taken there. */
	waiting: boolean;
	/** The newest of the owner's own words there. */
	owner?: { entry: string; at: number };
	/** Its agent waits for the owner's answer to a question: a message now would close it. */
	asking: boolean;
	/** The supervisor's last message about the same item has had no answer yet. */
	outstanding: boolean;
}

/** A supervisor's message let in, as the supervisor's; or why not. */
export type Decision = { supervisor: string } | { refused: string };

/**
 * Whether a supervisor's message may go in now. One rule, wherever the facts come from: the session itself, or a
 * replay of one.
 */
export function admission(request: Admission, facts: ReceiverFacts, quietMs = OWNER_QUIET_MS): Decision {
	const refused = (why: string): Decision => ({ refused: why });
	if (request.conversation !== facts.conversation) return refused("Another conversation is open there now.");
	if (facts.supervisor === undefined) return refused("You do not supervise this session (any more).");
	if (facts.typing) return refused("The owner is writing there now.");
	if (facts.waiting) return refused("A message waits there to be taken.");
	const { owner } = facts;
	if (owner && facts.now - owner.at < quietMs) {
		const ago = Math.floor((facts.now - owner.at) / 60_000);
		const wait = Math.ceil((quietMs - (facts.now - owner.at)) / 60_000);
		return refused(`The owner wrote there ${ago} minutes ago: wait ${wait} more minutes.`);
	}
	if (owner && owner.entry !== request.read) return refused("The owner wrote there what you have not read yet.");
	if (facts.asking) return refused("Its agent waits for the owner's answer to a question.");
	if (facts.outstanding) {
		return refused(
			request.item
				? `Your last message about "${request.item}" has had no answer yet.`
				: "Your last message has had no answer yet.",
		);
	}
	return { supervisor: facts.supervisor };
}

/** What the terminal of the supervised session tells of its owner. */
export interface Terminal {
	/** The owner is writing a message in it. */
	typing(): boolean;
	/** A message of theirs is accepted there and has not started its turn yet. */
	pending(): boolean;
}

export class Supervised {
	readonly #session: AgentSession;
	readonly #room: () => readonly MeshPeer[];
	/** How long nothing of a supervisor's goes in after the owner's last message. */
	readonly quietMs: number;
	/** The record found in the entries read so far: what is appended is read when asked, entries read anew anew. */
	#seen:
		| { entries: readonly SessionEntry[]; conversation: string; scanned: number; record?: SupervisedBy }
		| undefined;

	constructor(session: AgentSession, room: () => readonly MeshPeer[], quietMs = OWNER_QUIET_MS) {
		this.#session = session;
		this.#room = room;
		this.quietMs = quietMs;
	}

	get #conversation(): string {
		return this.#session.sessionManager.getSessionId();
	}

	/** The record that holds for this conversation now: the newest in its file. */
	#record(): SupervisedBy | undefined {
		const entries = this.#session.sessionManager.getEntriesView();
		const conversation = this.#conversation;
		let seen = this.#seen;
		if (!seen || seen.entries !== entries || seen.conversation !== conversation || seen.scanned > entries.length) {
			seen = { entries, conversation, scanned: 0 };
		}
		for (let index = seen.scanned; index < entries.length; index++) {
			const entry = entries[index]!;
			if (entry.type !== "custom" || entry.customType !== SUPERVISED_BY_TYPE || !isSupervisedBy(entry.data))
				continue;
			if (entry.data.supervised === conversation) seen.record = entry.data;
		}
		seen.scanned = entries.length;
		this.#seen = seen;
		return seen.record;
	}

	/** This session's supervisor and since when; none when nobody supervises it. */
	get held(): { supervisor: string; since: number } | undefined {
		const record = this.#record();
		return record?.supervisor ? { supervisor: record.supervisor, since: record.since } : undefined;
	}

	/**
	 * Makes `supervisor` this session's supervisor, in place of one before, and gives it its token and since when it
	 * holds. Refused for this session itself and for a supervisor this session supervises, however far up.
	 */
	async assign(supervisor: string): Promise<{ token: string; since: number }> {
		const conversation = this.#conversation;
		if (supervisor === conversation) throw new Error("A session cannot supervise itself.");
		const room = this.#room();
		const seen = new Set<string>();
		for (let above: string | undefined = supervisor; above !== undefined && !seen.has(above);) {
			seen.add(above);
			above = room.find(peer => peer.sessionId === above)?.supervisedBy?.supervisor;
			if (above === conversation) throw new Error("This session supervises that one: it cannot supervise this.");
		}
		const token = crypto.randomUUID();
		const since = Date.now();
		await this.#write({ supervised: conversation, supervisor, since, token: digest(token) });
		return { token, since };
	}

	/** Ends the supervision `token` belongs to; nothing when another supervisor holds this session now. */
	async release(token: string): Promise<void> {
		const record = this.#record();
		if (!record?.supervisor || record.token !== digest(token)) return;
		await this.#write({ supervised: this.#conversation, supervisor: null, since: Date.now() });
	}

	/** On disk before anyone is told: a session without a file gets one now. */
	async #write(record: SupervisedBy): Promise<void> {
		const manager = this.#session.sessionManager;
		await manager.ensureOnDisk();
		manager.appendCustomEntry(SUPERVISED_BY_TYPE, record);
		await manager.flush();
	}

	/**
	 * Lets a supervisor's message in, in one step with nothing between the check and its entry: the id of the
	 * supervisor the token belongs to, or why not. The message has to go in at once after this.
	 */
	admit(request: Admission & { token: string; submission: string }, terminal: Terminal): Decision {
		const record = this.#record();
		const branch = this.#session.sessionManager.getBranch();
		const decision = admission(
			request,
			{
				conversation: this.#conversation,
				supervisor: record?.token === digest(request.token) ? (record.supervisor ?? undefined) : undefined,
				now: Date.now(),
				typing: terminal.typing(),
				waiting: terminal.pending() || this.#isOnItsWay(),
				owner: newestOwnerWords(branch),
				asking: this.#isAsking(),
				outstanding: this.#isOutstanding(request.item, branch),
			},
			this.quietMs,
		);
		if ("refused" in decision) return decision;
		const message: SupervisorMessage = {
			supervised: this.#conversation,
			submission: request.submission,
			...(request.item !== undefined && { item: request.item }),
		};
		this.#session.sessionManager.appendCustomEntry(SUPERVISOR_MESSAGE_TYPE, message);
		return decision;
	}

	/**
	 * A message is on its way into the conversation: a steer being prepared or queued, the owner's words queued to follow,
	 * or a numbered message a client sent (`taken`).
	 */
	#isOnItsWay(): boolean {
		const session = this.#session;
		return (
			session.hasQueuedSteering() ||
			session.agent.peekFollowUpQueue().some(message => userWordsOf(message) !== undefined) ||
			session.taken.list().length > 0
		);
	}

	/** The agent's `ask` runs. */
	#isAsking(): boolean {
		const { state } = this.#session.agent;
		if (state.pendingToolCalls.size === 0) return false;
		return state.messages.some(
			message =>
				message.role === "assistant" &&
				message.content.some(
					block => block.type === "toolCall" && block.name === "ask" && state.pendingToolCalls.has(block.id),
				),
		);
	}

	/**
	 * Whether the supervisor's newest message about `item` has had no answer: it is on its way (`taken`), or it is in
	 * the conversation and no turn ended after it. One that went neither way (a session change dropped it) has none to
	 * wait for.
	 */
	#isOutstanding(item: string | undefined, branch: readonly SessionEntry[]): boolean {
		const entries = this.#session.sessionManager.getEntriesView();
		let submission: string | undefined;
		for (let index = entries.length - 1; index >= 0 && submission === undefined; index--) {
			const entry = entries[index]!;
			if (entry.type !== "custom" || entry.customType !== SUPERVISOR_MESSAGE_TYPE) continue;
			const data = entry.data;
			if (isSupervisorMessage(data) && data.supervised === this.#conversation && data.item === item)
				submission = data.submission;
		}
		if (submission === undefined) return false;
		if (this.#session.taken.list().some(taken => taken.submission === submission)) return true;
		for (let index = branch.length - 1; index >= 0; index--) {
			const entry = branch[index]!;
			if (entry.type !== "message") continue;
			const { message } = entry;
			if (message.role === "assistant" && message.stopReason === "stop") return false;
			if (message.role === "user" && message.submission === submission) return true;
		}
		return false;
	}
}

/** The newest of the owner's own words on `branch`. */
function newestOwnerWords(branch: readonly SessionEntry[]): { entry: string; at: number } | undefined {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index]!;
		const message = conversationEntryMessage(entry, false);
		if (message && userWordsOf(message)) return { entry: entry.id, at: message.timestamp };
	}
	return undefined;
}

const supervised = new WeakMap<AgentSession, Supervised>();

/** The supervised side of `session`; none for a session that serves no socket. */
export function supervisedOf(session: AgentSession): Supervised | undefined {
	return supervised.get(session);
}

/** Lets `session` be supervised through its socket; returns the undoing. */
export function bindSupervised(session: AgentSession, room: () => readonly MeshPeer[], quietMs?: number): Supervised {
	const bound = new Supervised(session, room, quietMs);
	supervised.set(session, bound);
	return bound;
}

/** Ends what {@link bindSupervised} began. */
export function unbindSupervised(session: AgentSession): void {
	supervised.delete(session);
}
