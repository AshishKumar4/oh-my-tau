/**
 * A supervisor session (SUPERVISOR-BUILD.md): an ordinary session that owns others and orchestrates them for the
 * owner. It sees their conversation layer only, the owner's words as they are sent and the sessions' main answers;
 * it wakes for a question or a compaction of an owned session, or on its beat; and it speaks into them as if the
 * owner had typed it. Their journal marks each of its messages `sentBy`, which their model never sees and no reader
 * of the owner's words counts.
 */
import { logger } from "@oh-my-pi/pi-utils";
import type { MeshPeer } from "../irc/mesh-protocol";
import type { AgentSession } from "../session/agent-session";
import { type ConversationRecord, findUserWords, readConversation } from "../session/conversation";
import { localMinute, type TimeWindow } from "../session/time-window";
import { ToolError } from "../tools/tool-errors";
import { OwnedWatch } from "./owned-watch";
import { SuperviseTool } from "./supervise-tool";
import { SessionLink } from "./session-link";
import { type OwnedSession, SUPERVISION_TYPE, type Supervision, supervisionOf } from "./supervision";

/** Custom message carrying what the supervisor sees of its sessions. */
export const SUPERVISED_TYPE = "supervised";

/** What a supervisor says into a session. */
export type SayKind = "status" | "reground" | "continue" | "correct";

const LOOK_MS = 1_000;
const BEAT_MS = 30 * 60_000;
/** Nothing goes into a session this soon after the owner's last message to it. */
const OWNER_QUIET_MS = 5 * 60_000;
/** Characters of the first view, shared among the owned sessions. */
const VIEW_CHARS = 60_000;
/** Messages of one session the first view reads, at most. */
const VIEW_RECORDS = 40;
/** Characters a message keeps where the supervisor is shown it; the whole one is a `read` away. */
const RECORD_CHARS = 1_500;
/** What `reground` sends: the owned session's own command. */
const REGROUND = "/reground";

export interface SupervisorOptions {
	/** Every session the room knows now. */
	room: () => readonly MeshPeer[];
	/** Told when what it owns changed: the room shows it. */
	changed?: () => void;
	lookMs?: number;
	beatMs?: number;
	ownerQuietMs?: number;
}

/** An owned session as the supervisor follows it. */
interface Owned extends OwnedSession {
	watch?: OwnedWatch;
	/** Answers that came since the supervisor last woke, oldest first. */
	collected: ConversationRecord[];
	/** The newest record seen. */
	last?: ConversationRecord;
	/** When the owner last wrote to it, as far as seen. */
	ownerAt?: number;
	/** When the owner's words the supervisor was last shown of it were put into its context, local time. */
	toldAt?: number;
	/** When the supervisor's last message went in; until an answer came after it, nothing more goes. */
	sentAt?: number;
	/** The newest record when the beat last told it stands still: it is told once for each standstill. */
	stillAt?: ConversationRecord;
}

export class Supervisor {
	readonly #session: AgentSession;
	readonly #room: () => readonly MeshPeer[];
	readonly #changed: (() => void) | undefined;
	readonly #lookMs: number;
	readonly #beatMs: number;
	readonly #ownerQuietMs: number;
	readonly #owned = new Map<string, Owned>();
	readonly #timers: NodeJS.Timeout[] = [];
	/** Looks run one at a time. */
	#looking: Promise<void> = Promise.resolve();
	/** When the supervisor's model last began a reply: what came into its context after that, it has not read. */
	#readAt = 0;
	readonly #unsubscribe: () => void;

	constructor(session: AgentSession, options: SupervisorOptions) {
		this.#session = session;
		this.#room = options.room;
		this.#changed = options.changed;
		this.#lookMs = options.lookMs ?? LOOK_MS;
		this.#beatMs = options.beatMs ?? BEAT_MS;
		this.#ownerQuietMs = options.ownerQuietMs ?? OWNER_QUIET_MS;
		this.#unsubscribe = session.subscribe(event => {
			if (event.type === "message_start" && event.message.role === "assistant") this.#readAt = Date.now();
			// Its own compaction summarized what it saw: the view comes anew after it, as one hidden message.
			const compacted =
				(event.type === "auto_compaction_end" || event.type === "manual_compaction_end") &&
				event.result !== undefined;
			if (compacted && this.#owned.size > 0) void this.#inTurn(async () => this.#tell(await this.#view(), false));
		});
	}

	/** The sessions it owns now. */
	get owned(): OwnedSession[] {
		return [...this.#owned.values()].map(({ sessionId, title, file }) => ({ sessionId, title, file }));
	}

	/** The conversation id of the supervisor: what its messages carry as `sentBy`. */
	get sessionId(): string {
		return this.#session.sessionManager.getSessionId();
	}

	/** Takes up what its journal records: at the start, and in each conversation the session goes on in. */
	async start(): Promise<void> {
		const supervision = supervisionOf(this.#session.sessionManager.getEntriesView());
		if (supervision || this.#owned.size > 0) await this.#take(supervision?.owns ?? []);
	}

	/** Owns `sessions` from now on, in place of those before; an empty list ends the supervision. */
	async own(sessions: readonly OwnedSession[]): Promise<void> {
		const supervision: Supervision = { owns: [...sessions] };
		this.#session.sessionManager.appendCustomEntry(SUPERVISION_TYPE, supervision);
		await this.#take(sessions);
	}

	/** The running sessions it could own: every one in the room but itself. */
	candidates(): MeshPeer[] {
		return this.#room().filter(peer => peer.pid !== process.pid && peer.sessionId !== undefined);
	}

	async #take(sessions: readonly OwnedSession[]): Promise<void> {
		this.#stopTimers();
		await this.#looking;
		this.#owned.clear();
		for (const session of sessions) {
			const owned: Owned = { ...session, collected: [] };
			const file = this.#peerOf(owned)?.sessionFile ?? owned.file;
			if (file) {
				owned.file = file;
				owned.watch = await OwnedWatch.from(file);
			}
			this.#owned.set(owned.sessionId, owned);
		}
		await this.#session.setFeatureTool("supervise", this.#owned.size > 0 ? new SuperviseTool(this) : undefined);
		this.#changed?.();
		if (this.#owned.size === 0) return;
		await this.#tell(await this.#view(), false);
		this.#timers.push(setInterval(() => void this.#lookAll(), this.#lookMs));
		this.#timers.push(setInterval(() => void this.#beat(), this.#beatMs));
	}

	/** The newest of each owned session, within one budget shared among them. */
	async #view(): Promise<string> {
		const share = Math.floor(VIEW_CHARS / this.#owned.size);
		const parts: string[] = [
			"You supervise these sessions for the owner. What each shows now, its newest last; from now on their owner's words come as they are sent, and their answers when you wake.",
		];
		for (const owned of this.#owned.values()) {
			const records = owned.watch ? await owned.watch.newest(VIEW_RECORDS) : [];
			owned.last = records.at(-1);
			const shown: string[] = [];
			let chars = 0;
			for (const record of records.toReversed()) {
				const line = shownRecord(record);
				if (chars + line.length > share) break;
				chars += line.length;
				shown.unshift(line);
			}
			const owner = records.findLast(record => record.kind === "user");
			owned.ownerAt = owner?.at;
			owned.toldAt = Date.now();
			parts.push(`${this.#heading(owned)}\n${shown.join("\n") || "(nothing said yet)"}`);
		}
		return parts.join("\n\n");
	}

	#heading(owned: Owned): string {
		const peer = this.#peerOf(owned);
		const state = !peer ? "not running: read only" : peer.status === "running" ? "working" : "idle";
		return `## ${nameOf(owned, peer)} (${owned.sessionId}), ${state}`;
	}

	#peerOf(owned: OwnedSession): MeshPeer | undefined {
		return this.#room().find(peer => peer.sessionId === owned.sessionId);
	}

	#lookAll(): Promise<void> {
		return this.#inTurn(async () => {
			const wakes: string[] = [];
			for (const owned of this.#owned.values()) wakes.push(...(await this.#look(owned)));
			if (wakes.length > 0) await this.#wake(wakes);
		}).catch(() => {});
	}

	/** Runs `work` after the looks before it; a failed one is logged and holds up none after it. */
	#inTurn<T>(work: () => Promise<T>): Promise<T> {
		const result = this.#looking.then(work);
		this.#looking = result.then(
			() => {},
			error => logger.warn("A supervisor's look failed", { error: String(error) }),
		);
		return result;
	}

	/**
	 * What the owned session's file gained: the owner's words go into the supervisor's context at once, answers are
	 * collected. What should wake it: a question to the owner, a compaction.
	 */
	async #look(owned: Owned): Promise<string[]> {
		const file = this.#peerOf(owned)?.sessionFile ?? owned.file;
		if (file && file !== owned.watch?.file) {
			owned.file = file;
			owned.watch = await OwnedWatch.from(file);
		}
		const seen = await owned.watch?.look();
		if (!seen) return [];
		const name = nameOf(owned, this.#peerOf(owned));
		const wakes: string[] = [];
		const words: ConversationRecord[] = [];
		for (const record of seen.records) {
			owned.last = record;
			if (record.kind === "user") {
				words.push(record);
				owned.ownerAt = record.at;
				continue;
			}
			if (owned.sentAt !== undefined && record.at >= owned.sentAt) owned.sentAt = undefined;
			owned.collected.push(record);
			if (record.ending === "ask") wakes.push(`${name} asks the owner something.`);
		}
		if (seen.compacted) wakes.push(`${name} has compacted.`);
		if (words.length > 0) {
			owned.toldAt = Date.now();
			await this.#tell(`The owner to ${name}:\n${words.map(record => shownRecord(record)).join("\n")}`, false);
		}
		return wakes;
	}

	/** The beat: what collected, or the sessions that stand still with work open; nothing new wakes nobody. */
	async #beat(): Promise<void> {
		await this.#looking;
		const still = [...this.#owned.values()].flatMap(owned => {
			const peer = this.#peerOf(owned);
			if (!peer || peer.status === "running" || owned.collected.length > 0) return [];
			const last = owned.last;
			const open = owned.sentAt !== undefined || last?.kind === "user" || last?.ending === "ask";
			if (!open || owned.stillAt === last) return [];
			owned.stillAt = last;
			return [`${nameOf(owned, peer)} stands still with work open.`];
		});
		const collected = [...this.#owned.values()].some(owned => owned.collected.length > 0);
		if (still.length > 0 || collected) await this.#wake(still);
	}

	/** Wakes the supervisor with `reasons` and every answer collected. */
	async #wake(reasons: string[]): Promise<void> {
		const parts = [...reasons];
		for (const owned of this.#owned.values()) {
			if (owned.collected.length === 0) continue;
			parts.push(
				`${nameOf(owned, this.#peerOf(owned))} answered:\n${owned.collected.map(record => shownRecord(record)).join("\n")}`,
			);
			owned.collected = [];
		}
		await this.#tell(parts.join("\n\n"), true);
	}

	/** Puts `text` into the supervisor's context; `wake` starts a turn for it when none runs. */
	async #tell(text: string, wake: boolean): Promise<void> {
		const message = { customType: SUPERVISED_TYPE, content: text, display: false };
		if (this.#session.isStreaming) await this.#session.sendCustomMessage(message, { deliverAs: "aside" });
		else await this.#session.sendCustomMessage(message, { deliverAs: "nextTurn", triggerTurn: wake });
	}

	/** The owned sessions: what each does, and what waits. */
	status(): string {
		if (this.#owned.size === 0) return "You own no session. The owner assigns them with /supervise.";
		return [...this.#owned.values()]
			.map(owned => {
				const facts = [
					owned.ownerAt !== undefined && `the owner wrote last ${localMinute(owned.ownerAt)}`,
					owned.sentAt !== undefined && `your message of ${localMinute(owned.sentAt)} waits for its answer`,
					owned.collected.length > 0 && `${owned.collected.length} answers collected`,
				].filter(Boolean);
				return `${this.#heading(owned)}${facts.length > 0 ? `\n${facts.join("; ")}` : ""}`;
			})
			.join("\n");
	}

	/** The conversation of an owned session in `window`, or its newest `limit` messages, whole. */
	async read(target: string, window: TimeWindow & { limit?: number }): Promise<string> {
		const owned = this.#find(target);
		if (!owned.watch) throw new ToolError(`No file of ${owned.title ?? owned.sessionId} is known yet.`);
		const limit = window.since === undefined && window.until === undefined ? (window.limit ?? 20) : window.limit;
		const records = await readConversation(owned.watch.file, { ...window, limit });
		if (records.length === 0) return "Nothing in that time.";
		return records.map(record => shownRecord(record, Number.POSITIVE_INFINITY)).join("\n");
	}

	/**
	 * Writes into an owned session as if the owner had typed it, marked as the supervisor's. Refused while its last
	 * message waits for an answer, within the owner's quiet time, when the owner wrote there what the supervisor has
	 * not read, for a correction whose quote is not the owner's word for word, and for a session that cannot tell its
	 * messages from the owner's.
	 */
	async say(target: string, kind: SayKind, text: string | undefined, quote: string | undefined): Promise<string> {
		const owned = this.#find(target);
		const peer = this.#peerOf(owned);
		const name = nameOf(owned, peer);
		if (!peer) throw new ToolError(`${name} does not run now: you can only read it.`);
		if (owned.sentAt !== undefined) {
			throw new ToolError(`${name} has not answered your message of ${localMinute(owned.sentAt)} yet.`);
		}
		await this.#lookNow(owned);
		if (owned.toldAt !== undefined && owned.toldAt > this.#readAt) {
			throw new ToolError(
				`The owner wrote to ${name} what you have not read yet; it is in your context now. Read it before you speak.`,
			);
		}
		if (owned.ownerAt !== undefined && Date.now() - owned.ownerAt < this.#ownerQuietMs) {
			const minutes = Math.ceil((this.#ownerQuietMs - (Date.now() - owned.ownerAt)) / 60_000);
			throw new ToolError(
				`The owner wrote to ${name} at ${localMinute(owned.ownerAt)}: wait ${minutes} more minutes.`,
			);
		}
		const quoted = kind === "correct" ? await this.#quoted(owned, quote) : undefined;
		const message = kind === "reground" ? REGROUND : text?.trim();
		if (!message) throw new ToolError(`Say what you want ${name} to hear.`);
		using link = new SessionLink(peer.pid);
		const { supportsSentBy } = await link.ready();
		if (!supportsSentBy) {
			throw new ToolError(
				`${name} runs an omp that cannot tell your messages from the owner's: it is read only for you.`,
			);
		}
		const answer = await link.call({ type: "prompt", message, streamingBehavior: "steer", sentBy: this.sessionId });
		if (!answer.success) throw new ToolError(`${name} did not take it: ${answer.error}`);
		owned.sentAt = Date.now();
		return [`Sent to ${name}.`, quoted].filter(Boolean).join("\n");
	}

	/**
	 * Where the owner said `quote`, word for word: in an owned session or to the supervisor itself. Beside it, every
	 * later message of theirs to `owned`: a later one wins over it.
	 */
	async #quoted(owned: Owned, quote: string | undefined): Promise<string> {
		const wanted = quote && plain(quote);
		if (!wanted) throw new ToolError("A correction quotes the owner's own words: give `quote`.");
		const matches = (text: string) => plain(text).includes(wanted);
		const files = [
			this.#session.sessionManager.getSessionFile(),
			...[...this.#owned.values()].map(each => each.file),
		];
		let found: { text: string; at: number; file: string } | undefined;
		for (const file of files) {
			if (!file) continue;
			const words = await findUserWords(file, matches);
			if (words && (!found || words.at > found.at)) found = { ...words, file };
		}
		if (!found) {
			throw new ToolError(
				"No message of the owner's holds this quote word for word. Quote them exactly, or ask them with the ask tool.",
			);
		}
		const later = owned.file ? await readConversation(owned.file, { kinds: ["user"], since: found.at + 1 }) : [];
		return [
			`The quote is the owner's, ${localMinute(found.at)}.`,
			later.length > 0
				? `Their later words to ${owned.title ?? owned.sessionId}, which win over it:\n${later.map(record => shownRecord(record)).join("\n")}`
				: "",
		]
			.filter(Boolean)
			.join("\n");
	}

	/** A look at one owned session now, in turn with the others. */
	#lookNow(owned: Owned): Promise<void> {
		return this.#inTurn(async () => {
			const wakes = await this.#look(owned);
			if (wakes.length > 0) await this.#wake(wakes);
		});
	}

	/** An owned session by its id or title; refused for one not owned. */
	#find(target: string): Owned {
		const wanted = target.trim().toLowerCase();
		const owned = [...this.#owned.values()];
		const found =
			owned.find(each => each.sessionId === target.trim()) ??
			owned.find(each => nameOf(each, this.#peerOf(each)).toLowerCase() === wanted);
		if (!found) {
			const names = owned.map(each => nameOf(each, this.#peerOf(each))).join(", ");
			throw new ToolError(`You do not own "${target}". You own: ${names || "nothing"}.`);
		}
		return found;
	}

	#stopTimers(): void {
		for (const timer of this.#timers.splice(0)) clearInterval(timer);
	}

	close(): void {
		this.#stopTimers();
		this.#unsubscribe();
	}
}

function nameOf(owned: OwnedSession, peer: MeshPeer | undefined): string {
	return peer?.title ?? owned.title ?? owned.sessionId.slice(0, 8);
}

/** One message as the supervisor is shown it: when, who, and its text, cut to `chars`. */
function shownRecord(record: ConversationRecord, chars = RECORD_CHARS): string {
	const who = record.kind === "user" ? "owner" : record.ending === "ask" ? "asks the owner" : "answer";
	const text =
		record.text.length > chars ? `${record.text.slice(0, chars)}… [cut; \`read\` has it whole]` : record.text;
	const lines = [`[${localMinute(record.at)}] ${who}: ${text}`];
	if (record.question)
		lines.push(record.kind === "user" ? `(answering: ${record.question})` : `(asks: ${record.question})`);
	return lines.join("\n");
}

/** Text as a quote is compared: whitespace runs as one space. */
function plain(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}
