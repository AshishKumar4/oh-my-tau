/**
 * Messages a remote client sent to this session, known by the client's id for each, its `submission` (CONTRACT 3c):
 * what the session took and is not in its conversation yet, in the order it took them, whatever each waits for: the
 * terminal's input, a compaction or a hook before the agent starts, the line of queued messages, the writing of its
 * entry. Only messages have numbers: a command, a skill or a template goes without one.
 *
 * A message is held by whatever has it at the moment: the request that took it until its answer went out, the
 * terminal's pending input, a prompt on its way to the agent, the writing of its entry. Each of those lets go when it
 * is done; the agent's queues and what the session parked from them, which hand a message on in many ways, are looked
 * into. Once nothing has it, the message is in the conversation, which its entry told, or the user took it back at the
 * terminal: either way it leaves.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { SessionEntry } from "./session-entries";

/** How much of a message `taken` tells: a label for the app, which knows the message by its number. */
const LABEL_CHARS = 200;

/** A message the session took, by the client's id of it, and the first line of its text as a label. */
export interface TakenMessage {
	readonly submission: string;
	readonly text: string;
}

interface Item {
	text: string;
	/** The conversation it is on its way into: what holds it holds it there. */
	sessionId: string;
	holds: number;
}

/** The client's id of the message a user message came of; none for one no client numbered. */
export function submissionOf(message: AgentMessage): string | undefined {
	return message.role === "user" ? message.submission : undefined;
}

function submissionOfEntry(entry: SessionEntry): string | undefined {
	return entry.type === "message" ? submissionOf(entry.message) : undefined;
}

/** A label for a message, as a client shows it: its first line, of {@link LABEL_CHARS} characters at most. */
export function messageLabel(text: string): string {
	const line = text.trimStart().split("\n", 1)[0]!;
	const chars = Array.from(line);
	return chars.length > LABEL_CHARS ? chars.slice(0, LABEL_CHARS).join("") : line;
}

export class TakenMessages {
	readonly #items = new Map<string, Item>();
	/**
	 * The submissions of the entries the session has, read from `entries` up to `scanned`: what is appended there is read
	 * when asked, also what another writer added; entries read anew (a switch, a reload) are read anew.
	 */
	#written: { entries: readonly SessionEntry[]; scanned: number; submissions: Set<string> } | undefined;
	readonly #listeners = new Set<() => void>();
	#isChecking = false;
	readonly #sessionId: () => string;
	readonly #entries: () => readonly SessionEntry[];
	readonly #queued: () => Iterable<AgentMessage>;
	readonly #keepsFile: boolean;

	/**
	 * Of the conversation `sessionId` names, with its `entries`; `queued` are the messages in the agent's queues, on
	 * their way from there into the conversation, and parked by the session to be put back; `keepsFile`, whether the
	 * session keeps a file, decided once for its life (`--no-session` keeps none).
	 */
	constructor(deps: {
		sessionId: () => string;
		entries: () => readonly SessionEntry[];
		queued: () => Iterable<AgentMessage>;
		keepsFile: boolean;
	}) {
		this.#sessionId = deps.sessionId;
		this.#entries = deps.entries;
		this.#queued = deps.queued;
		this.#keepsFile = deps.keepsFile;
	}

	/**
	 * Whether a reader outside the session hears of numbers: `taken`, and the numbers of messages in what it reads.
	 * Only from a session that keeps a file, as a client lets go of its own copy of a message once it hears its number
	 * on an entry. One without is an older session to the client, for all its life.
	 */
	get isTold(): boolean {
		return this.#keepsFile;
	}

	/** `entry` as a reader outside the session gets it: its message without its number while numbers are not told. */
	published(entry: SessionEntry): SessionEntry {
		if (this.isTold || entry.type !== "message" || entry.message.role !== "user") return entry;
		if (entry.message.submission === undefined) return entry;
		const { submission: _submission, ...message } = entry.message;
		return { ...entry, message };
	}

	/** `message` as a reader outside the session gets it: without its number while numbers are not told. */
	publishedMessage(message: AgentMessage): AgentMessage {
		if (this.isTold || message.role !== "user" || message.submission === undefined) return message;
		const { submission: _submission, ...user } = message;
		return user;
	}

	/** In the order taken. */
	list(): TakenMessage[] {
		return Array.from(this.#items, ([submission, { text }]) => ({ submission, text }));
	}

	/**
	 * Whether the session has `submission` already: taken, or in the conversation. One taken back at the terminal is
	 * not: it can be sent again.
	 */
	knows(submission: string): boolean {
		return this.#items.has(submission) || this.#writtenNow().has(submission);
	}

	/** Takes a message: it is in the list from now on, and the listeners hear so at once. The caller holds it. */
	take(submission: string, text: string): () => void {
		this.#items.set(submission, { text: messageLabel(text), sessionId: this.#sessionId(), holds: 0 });
		const release = this.hold(submission);
		this.#changed();
		return release;
	}

	/** The client changed a message while it waits (CONTRACT 3e): the listeners hear its new text at once. */
	relabel(submission: string, text: string): void {
		const item = this.#items.get(submission);
		if (!item) return;
		item.text = messageLabel(text);
		this.#changed();
	}

	/** Holds a taken message while a step of its way has it, until it lets go, once. Nothing for one not taken. */
	hold(submission: string | undefined): () => void {
		const item = submission === undefined ? undefined : this.#items.get(submission);
		if (!item) return () => {};
		item.holds++;
		let isHeld = true;
		return () => {
			if (!isHeld) return;
			isHeld = false;
			item.holds--;
			this.check();
		};
	}

	/**
	 * The session wrote `entry`. Its message leaves the list, and the listeners hear so after every listener of the
	 * entry itself: a client gets the entry before the list without it.
	 */
	written(entry: SessionEntry): void {
		const submission = submissionOfEntry(entry);
		if (submission === undefined) return;
		if (this.#items.delete(submission)) queueMicrotask(() => this.#changed());
	}

	/**
	 * Something may have let go of a message. Looked at once what runs now is done: a message the agent records leaves
	 * its queue a moment before the writing of its entry holds it.
	 */
	check(): void {
		if (this.#isChecking || this.#items.size === 0) return;
		this.#isChecking = true;
		queueMicrotask(() => {
			this.#isChecking = false;
			if (this.#letGo()) this.#changed();
		});
	}

	/**
	 * The session goes on in another conversation: what the one before took leaves now, held or not, unless the queues
	 * carried it over (a fork keeps them): that is the new one's now. What nothing holds leaves too; all without a word,
	 * as the snapshot of the new one tells the list whole. A hold of the one before that ends later lets go of nothing.
	 */
	settle(): void {
		const sessionId = this.#sessionId();
		const queued = this.#queuedSubmissions();
		for (const [submission, item] of this.#items) {
			if (item.sessionId === sessionId) continue;
			if (queued.has(submission)) item.sessionId = sessionId;
			else this.#items.delete(submission);
		}
		this.#letGo();
	}

	#queuedSubmissions(): Set<string> {
		const queued = new Set<string>();
		for (const message of this.#queued()) {
			const submission = submissionOf(message);
			if (submission !== undefined) queued.add(submission);
		}
		return queued;
	}

	/** Drops what nothing holds; whether anything left. */
	#letGo(): boolean {
		const queued = this.#queuedSubmissions();
		let isChanged = false;
		for (const [submission, item] of this.#items) {
			if (item.holds > 0 || queued.has(submission)) continue;
			this.#items.delete(submission);
			isChanged = true;
		}
		return isChanged;
	}

	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	#changed(): void {
		for (const listener of this.#listeners) listener();
	}

	#writtenNow(): Set<string> {
		const entries = this.#entries();
		if (this.#written?.entries !== entries) this.#written = { entries, scanned: 0, submissions: new Set() };
		const written = this.#written;
		for (; written.scanned < entries.length; written.scanned++) {
			const submission = submissionOfEntry(entries[written.scanned]!);
			if (submission !== undefined) written.submissions.add(submission);
		}
		return written.submissions;
	}
}
