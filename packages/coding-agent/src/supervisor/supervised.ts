/**
 * The supervised side (SUPERVISOR-BUILD.md 1, 5): who supervises this session, and whether a message of theirs may go
 * in now. It is the one place that knows; a supervisor's own list of what it owns follows it.
 *
 * The owner assigns a supervisor through this session's own socket (`/supervise` in the supervisor, Home later). The
 * record names this conversation, so a fork, which is another conversation, has none; the newest record in the file
 * holds, on whatever branch the session is, so going back to an older one does not bring back a revoked supervisor.
 * The supervisor gets a token here, and only a message with it and the supervisor's own conversation id is a
 * supervisor's: this session sets `sentBy` itself, from the record; a fork of the supervisor, another conversation, has
 * none. A supervisor is a session like any other, and may have its own: only nobody supervises itself, also not
 * through the supervisors above its own.
 */
import * as crypto from "node:crypto";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "../session/agent-session";
import { conversationEntryMessage, userWordsOf } from "../session/conversation";
import type { SupervisorSayPasses } from "../modes/rpc/wire/rpc-wire.generated";
import type { SessionEntry } from "../session/session-entries";
import { supervisionOf } from "./supervision";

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

/** Who supervises the conversation `conversation` by the journal `entries`: the newest record; none for nobody. */
export function supervisorOfEntries(entries: readonly SessionEntry[], conversation: string): string | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type !== "custom" || entry.customType !== SUPERVISED_BY_TYPE || !isSupervisedBy(entry.data)) continue;
		if (entry.data.supervised === conversation) return entry.data.supervisor ?? undefined;
	}
	return undefined;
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
	/** The owner is writing there: until when their draft counts as writing, left alone. */
	writingUntil?: number;
	/** A message of the owner's waits to be taken there. */
	waiting: boolean;
	/** The newest of the owner's own words there. */
	owner?: { entry: string; at: number };
	/** Its agent waits for the owner's answer to a question: a message now would close it. */
	asking: boolean;
	/** The supervisor's last message about the same item has had no answer yet. */
	outstanding: boolean;
}

/** A supervisor's message let in, as the supervisor's; or why not, and how that passes when it passes by itself. */
export type Decision = { supervisor: string } | { refused: string; passes?: SupervisorSayPasses };

/**
 * Whether a supervisor's message may go in now. One rule, wherever the facts come from: the session itself, or a
 * replay of one.
 */
export function admission(request: Admission, facts: ReceiverFacts, quietMs = OWNER_QUIET_MS): Decision {
	// What lasts; what passes with the session's next answer; what passes at a time.
	const refused = (why: string, passes?: SupervisorSayPasses): Decision => ({
		refused: why,
		...(passes && { passes }),
	});
	if (request.conversation !== facts.conversation) return refused("Another conversation is open there now.");
	if (facts.supervisor === undefined) return refused("You do not supervise this session (any more).");
	if (facts.writingUntil !== undefined) return refused("The owner is writing there now.", { at: facts.writingUntil });
	if (facts.waiting) return refused("A message waits there to be taken.", {});
	const { owner } = facts;
	if (owner && facts.now - owner.at < quietMs) {
		const ago = Math.floor((facts.now - owner.at) / 60_000);
		return refused(`The owner wrote there ${ago} minutes ago.`, { at: owner.at + quietMs });
	}
	// Its own read ends this one: nothing of the session's does.
	if (owner && owner.entry !== request.read) {
		return refused("The owner wrote there what you have not read yet: read their words now, then decide.");
	}
	if (facts.asking) return refused("Its agent waits for the owner's answer to a question.", {});
	if (facts.outstanding) {
		return refused(
			request.item
				? `Your last message about "${request.item}" has had no answer yet.`
				: "Your last message has had no answer yet.",
			{},
		);
	}
	return { supervisor: facts.supervisor };
}

/** What the terminal of the supervised session tells of its owner. */
export interface Terminal {
	/** Until when the owner counts as writing a message in it: their draft, left alone that long, is no longer writing. */
	writingUntil(): number | undefined;
	/** A message of theirs is accepted there and has not started its turn yet. */
	pending(): boolean;
}

export class Supervised {
	readonly #session: AgentSession;
	/** How long nothing of a supervisor's goes in after the owner's last message. */
	readonly quietMs: number;
	/** The record found in the entries read so far: what is appended is read when asked, entries read anew anew. */
	#seen:
		| { entries: readonly SessionEntry[]; conversation: string; scanned: number; record?: SupervisedBy }
		| undefined;

	constructor(session: AgentSession, quietMs = OWNER_QUIET_MS) {
		this.#session = session;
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
	 * Makes `supervisor` the supervisor of `conversation`, this session's, in place of `prior` (null: none), and gives
	 * it its token and since when it holds. Refused when another conversation is open, when another holds it than
	 * `prior`, and when this session is `supervisor` or stands above it: `supervisorOf` tells who supervises a running
	 * conversation, as the room shows it. Checked again once the file is there, right before the record is written.
	 */
	async assign(
		request: { supervisor: string; conversation: string; prior: string | null },
		supervisorOf: (conversation: string) => string | undefined = () => undefined,
	): Promise<{ token: string; since: number }> {
		const check = () => {
			const { supervisor, conversation, prior } = request;
			if (conversation !== this.#conversation) throw new Error("Another conversation is open there now.");
			// Nobody supervises itself, also not through the supervisors above its supervisor: whom this session owns it
			// knows from its own journal, the rest the room tells.
			const owns = supervisionOf(this.#session.sessionManager.getEntriesView(), conversation)?.owns ?? [];
			const above = (id: string) => (owns.some(each => each.sessionId === id) ? conversation : supervisorOf(id));
			const seen = new Set<string>();
			for (let at: string | undefined = supervisor; at && !seen.has(at); at = above(at)) {
				if (at === conversation)
					throw new Error(
						"It already supervises this session, itself or through another, so this session cannot supervise it.",
					);
				seen.add(at);
			}
			const holder = this.#record()?.supervisor ?? null;
			if (holder !== prior) {
				throw new Error(
					holder === null ? "Nobody supervises it now: ask again." : "Another supervisor holds it now: ask again.",
				);
			}
		};
		check();
		await this.#session.sessionManager.ensureOnDisk();
		check();
		const token = crypto.randomUUID();
		const since = Date.now();
		await this.#write({
			supervised: request.conversation,
			supervisor: request.supervisor,
			since,
			token: digest(token),
		});
		return { token, since };
	}

	/**
	 * Ends the supervision of `conversation` by `supervisor`, whose `token` it is; nothing when another holds it now,
	 * or another conversation is open. Checked again once the file is there. True when it ended it.
	 */
	async release(request: { supervisor: string; conversation: string; token: string }): Promise<boolean> {
		const holds = () => {
			const record = this.#record();
			return (
				request.conversation === this.#conversation &&
				record?.supervisor === request.supervisor &&
				record.token === digest(request.token)
			);
		};
		if (!holds()) return false;
		await this.#session.sessionManager.ensureOnDisk();
		if (!holds()) return false;
		await this.#write({ supervised: request.conversation, supervisor: null, since: Date.now() });
		return true;
	}

	/** Appended and on disk before anyone is told. */
	async #write(record: SupervisedBy): Promise<void> {
		const manager = this.#session.sessionManager;
		manager.appendCustomEntry(SUPERVISED_BY_TYPE, record);
		await manager.flush();
	}

	/**
	 * Lets a supervisor's message in, in one step with nothing between the check and its entry: the id of the
	 * supervisor the token belongs to, or why not. The message has to go in at once after this.
	 */
	admit(request: Admission & { supervisor: string; token: string; submission: string }, terminal: Terminal): Decision {
		const record = this.#record();
		const branch = this.#session.sessionManager.getBranch();
		const decision = admission(
			request,
			{
				conversation: this.#conversation,
				supervisor:
					record?.supervisor === request.supervisor && record.token === digest(request.token)
						? request.supervisor
						: undefined,
				now: Date.now(),
				writingUntil: terminal.writingUntil(),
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
	 * A message waits for the agent: in its line as the session tells it (`status.waiting`: taken for the running
	 * response, delivering, held aside, queued), a steer still being prepared, or a numbered one on its way (`taken`).
	 */
	#isOnItsWay(): boolean {
		const session = this.#session;
		return session.getWaitingMessages().length > 0 || session.hasQueuedSteering() || session.taken.list().length > 0;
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
export function bindSupervised(session: AgentSession, quietMs?: number): Supervised {
	const bound = new Supervised(session, quietMs);
	supervised.set(session, bound);
	return bound;
}

/** Ends what {@link bindSupervised} began. */
export function unbindSupervised(session: AgentSession): void {
	supervised.delete(session);
}
