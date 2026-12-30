/**
 * A supervisor session (SUPERVISOR-BUILD.md): an ordinary session that owns others and keeps them on what the owner
 * asked. It sees their conversation layer only, the owner's words as they are sent and the sessions' main answers. It
 * holds a ledger against each: the owner's requests, what the session claims, the proof the supervisor saw. It wakes
 * for a question or a compaction of an owned session, for a claim without proof, a figure that does not move, a
 * promise whose time is over or another baseline, and on its beat; and it speaks into them as if the owner had typed
 * it, each of its messages marked `sentBy` in their journal so that nothing of it counts as the owner's words.
 */
import type { Model } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import { resolveRoleSelection } from "../config/model-resolver";
import type { MeshPeer } from "../irc/mesh-protocol";
import type { AgentSession } from "../session/agent-session";
import { type ConversationRecord, findConversation } from "../session/conversation";
import { localMinute, type TimeWindow } from "../session/time-window";
import { ToolError } from "../tools/tool-errors";
import { type Flag, plain, type ReadClaims, smallModelReader } from "./claim-reader";
import { byPriority, LEDGER_TYPE, type Ledger, type LedgerItem, ledgersOf, shownLedger } from "./ledger";
import { type OwnedSource, OwnedWatch } from "./owned-watch";
import { type Courier, socketCourier } from "./session-link";
import { SuperviseTool } from "./supervise-tool";
import { type OwnedSession, SUPERVISION_TYPE, type Supervision, supervisionOf } from "./supervision";

/** Custom message carrying what the supervisor sees of its sessions. */
export const SUPERVISED_TYPE = "supervised";

/** What a supervisor says into a session. */
export type SayKind = "status" | "reground" | "continue" | "proof" | "correct";

const MINUTE_MS = 60_000;
const LOOK_MS = 1_000;
const BEAT_MS = 30 * MINUTE_MS;
/** Nothing goes into a session this soon after the owner's last message to it. */
const OWNER_QUIET_MS = 5 * MINUTE_MS;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** A safety stop: at most this many messages a day into one session, whatever brought them. */
const SAYS_PER_DAY = 12;
/** Of those, what the beat brought (no finding of the ledger): at most this many a day. */
const BEAT_SAYS_PER_DAY = 3;
/** An item raised once is raised again only after the session answered it, or after this much silence. */
const RAISE_AGAIN_MS = 4 * 60 * MINUTE_MS;
/** Answers to notices go to the small model together: this many, or after this long, whichever comes first. */
const NOTICE_BATCH = 20;
const NOTICE_BATCH_MS = 10 * MINUTE_MS;
/** Characters of the first view, shared among the owned sessions. */
const VIEW_CHARS = 60_000;
/** Messages of one session the first view reads, at most. */
const VIEW_RECORDS = 40;
/** Characters a message keeps where the supervisor is shown it; the whole one is a `read` away. */
const RECORD_CHARS = 1_500;
/**
 * The share of its model's window a supervisor's context may fill before it compacts: what it needs is its ledger and
 * the newest of its sessions, which come anew after the compaction; the rest it rereads at every wake.
 */
const CONTEXT_SHARE = 0.15;
/** What `reground` sends: the owned session's own command. */
const REGROUND = "/reground";

export interface SupervisorOptions {
	/** Every session the room knows now. */
	room: () => readonly MeshPeer[];
	/** Told when what it owns changed: the room shows it. */
	changed?: () => void;
	/** The time; a replay runs on its own. */
	now?: () => number;
	/** Where an owned session is read: its file as it grows, unless a replay feeds it; none while no file is known. */
	source?: (owned: OwnedSession, file: string | undefined) => Promise<OwnedSource | undefined>;
	/** How its words reach an owned session; its socket, unless a replay keeps them. */
	courier?: Courier;
	/** The small model that reads answers against the ledger. */
	readClaims?: ReadClaims;
	/** Looks and beats run on timers; a replay drives them itself. */
	timers?: boolean;
	/**
	 * The model its turns run on: the `supervisor` role's, `slow` while that is unset, since the primary model may
	 * refuse what the sessions work on. None keeps the session's own.
	 */
	model?: () => Model | undefined;
	lookMs?: number;
	beatMs?: number;
	ownerQuietMs?: number;
}

/** An owned session as the supervisor follows it. */
interface Owned extends OwnedSession {
	source?: OwnedSource;
	ledger: LedgerItem[];
	/** Answers that came since the supervisor last woke, oldest first. */
	collected: ConversationRecord[];
	/** Answers to notices the small model has not read, and since when the oldest waits. */
	unread: ConversationRecord[];
	unreadSince?: number;
	/** The newest record seen. */
	last?: ConversationRecord;
	/** When the owner last wrote to it, as far as seen. */
	ownerAt?: number;
	/** When the owner's words the supervisor was last shown of it were put into its context. */
	toldAt?: number;
	/** When the supervisor's last message went in; until an answer came after it, nothing more goes. */
	sentAt?: number;
	/** Its messages of the last day: when each went in, and whether the beat brought it. */
	says: { at: number; fromBeat: boolean }[];
	/** The newest record when the beat last told it stands still: it is told once for each standstill. */
	stillAt?: ConversationRecord;
	/** Announced things whose passed time was told already. */
	dueTold: Set<LedgerItem["due"]>;
}

export class Supervisor {
	readonly #session: AgentSession;
	readonly #room: () => readonly MeshPeer[];
	readonly #changed: (() => void) | undefined;
	readonly #now: () => number;
	readonly #source: (owned: OwnedSession, file: string | undefined) => Promise<OwnedSource | undefined>;
	readonly #courier: Courier;
	readonly #readClaims: ReadClaims;
	readonly #hasTimers: boolean;
	readonly #model: () => Model | undefined;
	/** Its model refused what it was to read: the owner heard so, once, until a reply comes through again. */
	#isRefused = false;
	/** The turn under way was woken by the beat, with no finding of the ledger. */
	#isBeatTurn = false;
	readonly #lookMs: number;
	readonly #beatMs: number;
	readonly #ownerQuietMs: number;
	readonly #owned = new Map<string, Owned>();
	readonly #timers: NodeJS.Timeout[] = [];
	readonly #reading = new AbortController();
	/** Looks run one at a time. */
	#looking: Promise<void> = Promise.resolve();
	/** When the supervisor's model last began a reply: what came into its context after that, it has not read. */
	#readAt = 0;
	readonly #unsubscribe: () => void;

	constructor(session: AgentSession, options: SupervisorOptions) {
		this.#session = session;
		this.#room = options.room;
		this.#changed = options.changed;
		this.#now = options.now ?? Date.now;
		this.#source = options.source ?? (async (_owned, file) => (file ? OwnedWatch.from(file) : undefined));
		this.#courier = options.courier ?? socketCourier;
		this.#readClaims =
			options.readClaims ?? smallModelReader(session.settings, session.modelRegistry, () => this.sessionId);
		this.#hasTimers = options.timers ?? true;
		this.#model =
			options.model ??
			(() =>
				resolveRoleSelection(["supervisor", "slow"], session.settings, session.modelRegistry.getAvailable())
					?.model);
		this.#lookMs = options.lookMs ?? LOOK_MS;
		this.#beatMs = options.beatMs ?? BEAT_MS;
		this.#ownerQuietMs = options.ownerQuietMs ?? OWNER_QUIET_MS;
		this.#unsubscribe = session.subscribe(event => {
			if (event.type === "message_start" && event.message.role === "assistant") this.#readAt = this.#now();
			if (event.type === "message_end" && event.message.role === "assistant" && this.#owned.size > 0) {
				this.#refused(event.message.stopDetails?.type === "refusal");
			}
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
		const ledgers = ledgersOf(this.#session.sessionManager.getEntriesView());
		for (const session of sessions) {
			const owned: Owned = {
				...session,
				ledger: ledgers.get(session.sessionId) ?? [],
				collected: [],
				unread: [],
				says: [],
				dueTold: new Set(),
			};
			owned.file = this.#peerOf(owned)?.sessionFile ?? owned.file;
			owned.source = await this.#source(owned, owned.file);
			this.#owned.set(owned.sessionId, owned);
		}
		await this.#session.setFeatureTool("supervise", this.#owned.size > 0 ? new SuperviseTool(this) : undefined);
		this.#changed?.();
		if (this.#owned.size === 0) return;
		await this.#useModel();
		await this.#tell(await this.#view(), false);
		if (!this.#hasTimers) return;
		this.#timers.push(setInterval(() => void this.look(), this.#lookMs));
		this.#timers.push(setInterval(() => void this.beat(), this.#beatMs));
	}

	/** Its turns run on its own model from now on, for this session only. */
	async #useModel(): Promise<void> {
		const model = this.#model();
		const current = this.#session.model;
		if (!model || (current?.provider === model.provider && current.id === model.id)) return;
		await this.#session.setModelTemporary(model);
	}

	/** A refusal of its model never passes silently: the owner hears of it once, until a reply comes through. */
	#refused(isRefused: boolean): void {
		if (isRefused && !this.#isRefused) {
			const model = this.#session.model;
			this.#session.emitNotice(
				"warning",
				`I could not read what the sessions I supervise said: ${model ? `${model.provider}/${model.id}` : "my model"} refused it. Set another model for the supervisor role.`,
				"supervisor",
			);
		}
		this.#isRefused = isRefused;
	}

	/** The newest of each owned session and its ledger, within one budget shared among them. */
	async #view(): Promise<string> {
		const share = Math.floor(VIEW_CHARS / this.#owned.size);
		const parts: string[] = [
			"You supervise these sessions for the owner. What each shows now, its newest last, and your ledger of it; from now on their owner's words come as they are sent, and their answers when you wake.",
		];
		for (const owned of this.#owned.values()) {
			const records = owned.source ? await owned.source.read({ limit: VIEW_RECORDS }) : [];
			owned.last = records.at(-1);
			const shown: string[] = [];
			let chars = 0;
			for (const record of records.toReversed()) {
				const line = shownRecord(record);
				if (chars + line.length > share) break;
				chars += line.length;
				shown.unshift(line);
			}
			owned.ownerAt = records.findLast(record => record.kind === "user")?.at;
			owned.toldAt = this.#now();
			const ledger =
				owned.ledger.length > 0 ? `Ledger:\n${shownLedger(owned.ledger, localMinute)}` : "Ledger: empty.";
			parts.push(`${this.#heading(owned)}\n${shown.join("\n") || "(nothing said yet)"}\n${ledger}`);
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

	/**
	 * A look at every owned session: what is new comes in, and what should wake the supervisor wakes it; settles once
	 * the turn it woke ended. The turn runs after the look, so that a look of its own (a `say`) can run in it.
	 */
	async look(): Promise<void> {
		const wakes = await this.#inTurn(async () => {
			const wakes: Wake[] = [];
			for (const owned of this.#owned.values()) wakes.push(...(await this.#look(owned)));
			return wakes;
		}).catch((): Wake[] => []);
		if (wakes.length > 0) await this.#wake(wakes, false);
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
	 * What the owned session said since the last look: the owner's words go into the supervisor's context at once,
	 * answers are collected and read against the ledger. What should wake it comes back.
	 */
	async #look(owned: Owned): Promise<Wake[]> {
		const file = this.#peerOf(owned)?.sessionFile;
		if (file && file !== owned.file) {
			owned.file = file;
			owned.source = await this.#source(owned, file);
		}
		const seen = await owned.source?.look();
		const name = nameOf(owned, this.#peerOf(owned));
		const wakes: Wake[] = [];
		const words: ConversationRecord[] = [];
		let isUrgent = false;
		for (const record of seen?.records ?? []) {
			owned.last = record;
			// The owner's words too are read against the ledger: they may ask for an item again.
			owned.unread.push(record);
			owned.unreadSince ??= this.#now();
			if (record.kind === "user") {
				words.push(record);
				owned.ownerAt = record.at;
				isUrgent = true;
				continue;
			}
			if (owned.sentAt !== undefined && record.at >= owned.sentAt) owned.sentAt = undefined;
			owned.collected.push(record);
			isUrgent ||= record.to === "user";
			if (record.ending === "ask") wakes.push({ text: `${name} asks the owner something.`, at: record.at });
		}
		if (seen?.compacted) wakes.push({ text: `${name} has compacted.`, at: this.#now() });
		if (words.length > 0) {
			owned.toldAt = this.#now();
			await this.#tell(`The owner to ${name}:\n${words.map(record => shownRecord(record)).join("\n")}`, false);
		}
		// Only a session with a ledger is read against it: the owner's words and an answer to them at once, the
		// answers to notices together.
		const batchDue =
			owned.unread.length >= NOTICE_BATCH ||
			(owned.unreadSince !== undefined && this.#now() - owned.unreadSince >= NOTICE_BATCH_MS);
		if (owned.ledger.length === 0) owned.unread = [];
		else if (owned.unread.length > 0 && (isUrgent || batchDue))
			wakes.push(...(await this.#readAgainstLedger(owned, name)));
		wakes.push(...this.#overdue(owned, name));
		return wakes;
	}

	/** Reads what came unread against the ledger; the flags change it, and some wake the supervisor. */
	async #readAgainstLedger(owned: Owned, name: string): Promise<Wake[]> {
		const records = owned.unread.splice(0);
		owned.unreadSince = undefined;
		const flags = await this.#readClaims(owned.ledger, records, this.#now(), this.#reading.signal);
		const wakes: Wake[] = [];
		const hint = "(hint of a small model: look yourself before you say anything)";
		for (const flag of flags) {
			const at = records.find(record => plain(record.text).includes(plain(flag.quote)))?.at ?? this.#now();
			if (flag.kind === "risky") {
				const text = `${name} begins to delete, publish or spend what no request of the owner's covers: "${flag.quote}" ${hint}`;
				wakes.push({ text, at, isFinding: true });
				continue;
			}
			const item = owned.ledger.find(each => each.name === flag.item);
			if (!item) continue;
			const wake = applyFlag(item, flag, at);
			if (wake) wakes.push({ text: `${name}, ${item.name}: ${wake} ${hint}`, at, item, isFinding: true });
		}
		if (flags.length > 0) this.#record(owned);
		return wakes;
	}

	/** Announced things whose time passed with no claim after them: each is told once. */
	#overdue(owned: Owned, name: string): Wake[] {
		const now = this.#now();
		return owned.ledger.flatMap(item => {
			const due = item.due;
			if (!due || due.at > now || owned.dueTold.has(due) || (item.claim && item.claim.at > due.at)) return [];
			owned.dueTold.add(due);
			const text = `${name}, ${item.name}: announced "${due.text}" by ${localMinute(due.at)}; that time is over.`;
			return [{ text, at: due.at, item, isFinding: true }];
		});
	}

	/** Keeps the ledger of `owned` in the journal. */
	#record(owned: Owned): void {
		const ledger: Ledger = { sessionId: owned.sessionId, items: owned.ledger };
		this.#session.sessionManager.appendCustomEntry(LEDGER_TYPE, ledger);
	}

	/** The beat: what collected, or the sessions that stand still with work open; nothing new wakes nobody. */
	async beat(): Promise<void> {
		await this.#looking;
		const still = [...this.#owned.values()].flatMap((owned): Wake[] => {
			const peer = this.#peerOf(owned);
			if (!peer || peer.status === "running" || owned.collected.length > 0) return [];
			const last = owned.last;
			const open = owned.sentAt !== undefined || last?.kind === "user" || last?.ending === "ask";
			if (!open || owned.stillAt === last) return [];
			owned.stillAt = last;
			return [{ text: `${nameOf(owned, peer)} stands still with work open.`, at: this.#now() }];
		});
		const collected = [...this.#owned.values()].some(owned => owned.collected.length > 0);
		if (still.length > 0 || collected) await this.#wake(still, true);
	}

	/**
	 * Wakes the supervisor with `wakes` and every answer collected: findings of the ledger by what the owner asked for
	 * last and most often, a newer one first. It stays small after the turn. `fromBeat`: the beat woke it.
	 */
	async #wake(wakes: Wake[], fromBeat: boolean): Promise<void> {
		const parts = wakes.toSorted(byUrgency).map(wake => wake.text);
		for (const owned of this.#owned.values()) {
			if (owned.collected.length === 0) continue;
			const answers = owned.collected.map(record => shownRecord(record)).join("\n");
			parts.push(`${nameOf(owned, this.#peerOf(owned))} answered:\n${answers}`);
			owned.collected = [];
		}
		// A finding of the ledger opens a turn that is not the beat's, even when the beat brings it.
		this.#isBeatTurn = fromBeat && !wakes.some(wake => wake.isFinding);
		try {
			await this.#tell(parts.join("\n\n"), true);
		} finally {
			this.#isBeatTurn = false;
		}
		await this.#keepSmall();
	}

	/** Compacts once its context fills more than its share of the window: each wake rereads all of it. */
	async #keepSmall(): Promise<void> {
		const usage = this.#session.getContextUsage();
		if (this.#session.isStreaming || !usage || usage.tokens <= usage.contextWindow * CONTEXT_SHARE) return;
		// The next wake tries again: a supervisor that could not compact goes on as it is.
		await this.#session
			.compact()
			.catch(error => logger.warn("A supervisor could not compact", { error: String(error) }));
	}

	/**
	 * Puts `text` into the supervisor's context; `wake` starts a turn for it when none runs, and settles once that turn
	 * ended. Into a turn that runs it comes at its next step.
	 */
	async #tell(text: string, wake: boolean): Promise<void> {
		const message = { customType: SUPERVISED_TYPE, content: text, display: false };
		if (this.#session.isStreaming) await this.#session.sendCustomMessage(message, { deliverAs: "aside" });
		else await this.#session.sendCustomMessage(message, { deliverAs: "nextTurn", triggerTurn: wake });
	}

	/** The owned sessions: what each does, what waits, and their ledgers. */
	status(): string {
		if (this.#owned.size === 0) return "You own no session. The owner assigns them with /supervise.";
		return [...this.#owned.values()]
			.map(owned => {
				const facts = [
					owned.ownerAt !== undefined && `the owner wrote last ${localMinute(owned.ownerAt)}`,
					owned.sentAt !== undefined && `your message of ${localMinute(owned.sentAt)} waits for its answer`,
					owned.collected.length > 0 && `${owned.collected.length} answers collected`,
				].filter(Boolean);
				const ledger = owned.ledger.length > 0 ? `\nLedger:\n${shownLedger(owned.ledger, localMinute)}` : "";
				return `${this.#heading(owned)}${facts.length > 0 ? `\n${facts.join("; ")}` : ""}${ledger}`;
			})
			.join("\n\n");
	}

	/** The conversation of an owned session in `window`, or its newest `limit` messages, whole. */
	async read(target: string, window: TimeWindow & { limit?: number }): Promise<string> {
		const owned = this.#find(target);
		if (!owned.source) throw new ToolError(`No file of ${owned.title ?? owned.sessionId} is known yet.`);
		const limit = window.since === undefined && window.until === undefined ? (window.limit ?? 20) : window.limit;
		const records = await owned.source.read({ ...window, limit });
		if (records.length === 0) return "Nothing in that time.";
		return records.map(record => shownRecord(record, Number.POSITIVE_INFINITY)).join("\n");
	}

	/**
	 * Changes the ledger of an owned session: an item by `name`, with the owner's request (their own words, checked),
	 * what the session claims (its own words, checked), or the proof the supervisor saw itself; `drop` removes it.
	 */
	async note(
		target: string,
		name: string,
		change: { request?: string; claim?: string; proof?: string; drop?: boolean },
	): Promise<string> {
		const owned = this.#find(target);
		const index = owned.ledger.findIndex(item => item.name === name);
		if (change.drop) {
			if (index < 0) throw new ToolError(`No item "${name}" in the ledger of ${owned.title ?? owned.sessionId}.`);
			owned.ledger.splice(index, 1);
			this.#record(owned);
			return `Dropped "${name}".`;
		}
		const now = this.#now();
		let item = owned.ledger[index];
		if (change.request !== undefined) {
			const found = await this.#ownerSaid(change.request);
			if (!found)
				throw new ToolError("No message of the owner's holds this request word for word. Quote them exactly.");
			const request = { text: change.request.trim(), at: found.at };
			if (item) item.request = request;
			else {
				item = { name, request, moved: now };
				owned.ledger.push(item);
			}
		}
		if (!item) throw new ToolError(`A new item needs the owner's request: give \`request\`, their words exactly.`);
		if (change.claim !== undefined) {
			const quote = plain(change.claim);
			const found = await owned.source?.find("answer", text => plain(text).includes(quote));
			if (!found) throw new ToolError("No answer of the session holds this claim word for word. Quote it exactly.");
			item.claim = { text: change.claim.trim(), at: found.at };
		}
		if (change.proof !== undefined) item.proof = { text: change.proof.trim(), at: now };
		item.moved = now;
		this.#record(owned);
		return `Ledger of ${nameOf(owned, this.#peerOf(owned))}:\n${shownLedger(owned.ledger, localMinute)}`;
	}

	/**
	 * Writes into an owned session as if the owner had typed it, marked as the supervisor's. Refused while its last
	 * message waits for an answer, past the day's few, within the owner's quiet time, when the owner wrote there what
	 * the supervisor has not read, for a correction whose quote is not the owner's word for word, and for a session
	 * that cannot tell its messages from the owner's.
	 */
	async say(
		target: string,
		kind: SayKind,
		text: string | undefined,
		quote: string | undefined,
		about: string | undefined,
	): Promise<string> {
		const owned = this.#find(target);
		const peer = this.#peerOf(owned);
		const name = nameOf(owned, peer);
		const now = this.#now();
		if (!peer) throw new ToolError(`${name} does not run now: you can only read it.`);
		if (owned.sentAt !== undefined) {
			throw new ToolError(`${name} has not answered your message of ${localMinute(owned.sentAt)} yet.`);
		}
		const item = this.#raisable(owned, kind, about, now);
		owned.says = owned.says.filter(said => now - said.at < DAY_MS);
		if (owned.says.length >= SAYS_PER_DAY) {
			throw new ToolError(
				`You wrote to ${name} ${owned.says.length} times in a day: no more until ${localMinute(owned.says[0]!.at + DAY_MS)}. Bring what cannot wait to the owner.`,
			);
		}
		const fromBeat = this.#isBeatTurn;
		if (fromBeat && owned.says.filter(said => said.fromBeat).length >= BEAT_SAYS_PER_DAY) {
			throw new ToolError(
				`The beat opened ${BEAT_SAYS_PER_DAY} messages to ${name} today: more only for a finding of the ledger.`,
			);
		}
		await this.#lookNow(owned);
		if (owned.toldAt !== undefined && owned.toldAt > this.#readAt) {
			throw new ToolError(
				`The owner wrote to ${name} what you have not read yet; it is in your context now. Read it before you speak.`,
			);
		}
		if (owned.ownerAt !== undefined && now - owned.ownerAt < this.#ownerQuietMs) {
			const minutes = Math.ceil((this.#ownerQuietMs - (now - owned.ownerAt)) / MINUTE_MS);
			throw new ToolError(
				`The owner wrote to ${name} at ${localMinute(owned.ownerAt)}: wait ${minutes} more minutes.`,
			);
		}
		const quoted = kind === "correct" ? await this.#quoted(owned, quote) : undefined;
		const message = kind === "reground" ? REGROUND : text?.trim();
		if (!message) throw new ToolError(`Say what you want ${name} to hear.`);
		await this.#courier.send(peer.pid, name, message, this.sessionId);
		owned.sentAt = now;
		owned.says.push({ at: now, fromBeat });
		if (item) {
			item.raised = now;
			this.#record(owned);
		}
		return [`Sent to ${name}.`, quoted].filter(Boolean).join("\n");
	}

	/**
	 * The ledger item a proof or a correction is about. An item is raised once; again only once the session answered
	 * it since (a claim, a figure, an announcement after it), or after {@link RAISE_AGAIN_MS} of silence.
	 */
	#raisable(owned: Owned, kind: SayKind, about: string | undefined, now: number): LedgerItem | undefined {
		if (kind !== "proof" && kind !== "correct") return undefined;
		if (!about) throw new ToolError("Name the ledger `item` it is about; note it first if it is not there.");
		const item = owned.ledger.find(each => each.name === about);
		if (!item)
			throw new ToolError(`No item "${about}" in the ledger of ${owned.title ?? owned.sessionId}: note it first.`);
		const raised = item.raised;
		if (raised === undefined) return item;
		const answered = [item.claim?.at, item.figures?.at(-1)?.at, item.due?.at].some(
			at => at !== undefined && at > raised,
		);
		if (answered || now - raised >= RAISE_AGAIN_MS) return item;
		throw new ToolError(
			`You raised "${item.name}" at ${localMinute(raised)} and the session has not answered it since: again after its answer, or from ${localMinute(raised + RAISE_AGAIN_MS)}.`,
		);
	}

	/** The newest of the owner's own words that hold `words`: in an owned session, or to the supervisor itself. */
	async #ownerSaid(words: string): Promise<{ at: number; owned?: Owned } | undefined> {
		const wanted = plain(words);
		if (!wanted) return undefined;
		const matches = (text: string) => plain(text).includes(wanted);
		const own = this.#session.sessionManager.getSessionFile();
		let found: { at: number; owned?: Owned } | undefined = own
			? await findConversation(own, "user", matches)
			: undefined;
		for (const owned of this.#owned.values()) {
			const record = await owned.source?.find("user", matches);
			if (record && (!found || record.at > found.at)) found = { at: record.at, owned };
		}
		return found;
	}

	/** Where the owner said `quote`. Beside it, every later message of theirs to `owned`: a later one wins over it. */
	async #quoted(owned: Owned, quote: string | undefined): Promise<string> {
		if (!quote?.trim()) throw new ToolError("A correction quotes the owner's own words: give `quote`.");
		const found = await this.#ownerSaid(quote);
		if (!found) {
			throw new ToolError(
				"No message of the owner's holds this quote word for word. Quote them exactly, or ask them with the ask tool.",
			);
		}
		const later = (await owned.source?.read({ kinds: ["user"], since: found.at + 1 })) ?? [];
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
			if (wakes.length > 0) await this.#wake(wakes, false);
		});
	}

	/** An owned session by its id or title, or both as its heading shows them; refused for one not owned. */
	#find(target: string): Owned {
		const wanted = target.trim().toLowerCase();
		const owned = [...this.#owned.values()];
		const found =
			owned.find(each => wanted.includes(each.sessionId.toLowerCase())) ??
			owned.find(each => {
				const name = nameOf(each, this.#peerOf(each)).toLowerCase();
				return wanted === name || wanted.startsWith(`${name} (`);
			});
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
		this.#reading.abort();
		this.#unsubscribe();
	}
}

/**
 * What a flag of the small model changes in `item`, said at `at`; the reason to wake the supervisor, if it is one: a
 * claim of done with no proof seen after it, the same figure twice, another baseline.
 */
function applyFlag(item: LedgerItem, flag: Exclude<Flag, { kind: "risky" }>, at: number): string | undefined {
	item.moved = at;
	switch (flag.kind) {
		case "asked":
			// The owner asked for it again: it comes first now.
			item.asked = (item.asked ?? 1) + 1;
			item.request = { text: flag.quote, at };
			return undefined;
		case "done":
			item.claim = { text: flag.quote, at };
			return item.proof ? undefined : `claimed done ("${flag.quote}"), and you have seen no proof`;
		case "figure": {
			const last = item.figures?.at(-1);
			item.figures = [...(item.figures ?? []), { text: flag.value, at }];
			return last && (flag.same || plain(last.text) === plain(flag.value))
				? `the same figure again: ${flag.value} ("${flag.quote}"), as on ${localMinute(last.at)}`
				: undefined;
		}
		case "announce":
			item.due = { text: flag.quote, at: Date.parse(flag.value) };
			return undefined;
		case "baseline":
			return `compared with another baseline than asked ("${flag.quote}")`;
	}
}

/** What should wake the supervisor: its words, when it arose, and the ledger item and finding it is, if any. */
interface Wake {
	text: string;
	at: number;
	item?: LedgerItem;
	/** A finding of the ledger (a claim without proof, the same figure, …): it opens no beat turn. */
	isFinding?: boolean;
}

/**
 * Which wake comes first: what is no finding (a question to the owner, a compaction), then findings by their item,
 * what the owner asked for last and most often first, and between findings of one item, the newer.
 */
function byUrgency(a: Wake, b: Wake): number {
	if (!a.item || !b.item) return Number(Boolean(a.item)) - Number(Boolean(b.item));
	return byPriority(a.item, b.item) || b.at - a.at;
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
