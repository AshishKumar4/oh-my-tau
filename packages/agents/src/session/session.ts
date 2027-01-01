/**
 * The session of another agent: one conversation of the agent, kept in omp's transcript and served to omp's apps as
 * an omp session is. The user's messages wait in one line and go to the agent one at a time, each once: a message is
 * never lost and never sent twice, also across a crash of this process or of the program (see {@link Session.start}).
 * Every message is known by its number, never by its words: the client's, or one of the session's own.
 */
import { type AgentMessage, type CompactionResult, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import type { RpcModelPickerResult } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-model-picker";
import type { RpcFollowAgent, RpcFollowStatus } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { FollowedSession } from "@oh-my-pi/pi-coding-agent/remote/follower";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { queueChipText } from "@oh-my-pi/pi-coding-agent/session/queued-messages";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { messageLabel, TakenMessages } from "@oh-my-pi/pi-coding-agent/session/taken-messages";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type { AccountsInUse } from "../accounts/handover";
import type {
	Agent,
	AgentCapabilities,
	AgentCommand,
	AgentConversation,
	AgentEvent,
	AgentInput,
	AgentKind,
	AgentMode,
	AgentModel,
	AgentSettings,
	HeldInput,
	Question,
	TodoItem,
	TurnEndReason,
} from "../agent";
import { type Agreed, agreed, LINE_ENTRY, LINE_VERSION, type LineMessage, type LineRecord, outstanding } from "./line";
import { cutMessage, cutText } from "./secrets";
import { SubagentLog } from "./subagents";
import { type StepEnd, Steps, stepEnd, userContent } from "./steps";

/** The custom entry that names the agent and its conversation; the last one holds. */
export const AGENT_SESSION_ENTRY = "agent-session";

/** The line in the chat that tells the session moved the turn to another account, or stopped at the last one's limit. */
export const AGENT_ACCOUNT_ENTRY = "agent-account";

/** The first pause before a store that failed is asked again, and the longest. */
const STORE_PAUSE_MS = 1_000;
const STORE_PAUSE_MOST_MS = 5 * 60_000;

/** What the session says for the user when a turn goes on after its account's limit. */
const CONTINUE = "Continue.";

export interface AgentSessionRecord {
	agent: AgentKind;
	conversation: string;
	model?: string;
	effort?: string;
}

/** A permission the agent asks for, as the user is asked it. */
export interface PermissionAsk {
	readonly action: "command" | "edit" | "fetch" | "plan" | "other";
	readonly title: string;
	readonly reason?: string;
	readonly plan?: string;
}

/** How the session puts the agent's questions and permissions to the user: every client, the first answer holds. */
export interface Dialogs {
	/** The answers by question id; undefined when the user does not answer. */
	question(questions: readonly Question[], signal: AbortSignal): Promise<Record<string, string[]> | undefined>;
	permission(ask: PermissionAsk, signal: AbortSignal): Promise<"allow" | "always" | "deny" | undefined>;
	/**
	 * Whether the message `label` names arrived, which nothing else tells since the program stopped while it was on its
	 * way: `again` to send it again, `arrived` when the agent has it; undefined while nobody answers.
	 */
	doubt(label: string, signal: AbortSignal): Promise<"again" | "arrived" | undefined>;
}

export interface SessionOptions {
	readonly kind: AgentKind;
	readonly sessionManager: SessionManager;
	/** Starts the program; the session starts it again after it ended. */
	readonly start: (onEvent: (event: AgentEvent) => void) => Promise<Agent>;
	readonly settings: AgentSettings;
	readonly dialogs: Dialogs;
	/** The agent's conversation to go on with, when the transcript names none. */
	readonly conversation?: string;
	/**
	 * The accounts of Omoi Agent the program runs on, picked again at each start; undefined when it runs on its own
	 * sign-in. `start` takes the account from here.
	 */
	readonly accounts?: AccountsInUse;
	/**
	 * The transcript is a copy of another session's: the session asks the program for a copy of the conversation it
	 * names and goes on in that; the line of the other session stays there.
	 */
	readonly forks?: boolean;
}

/** A message that waits for the agent, or is on its way there; `input.id` is its number. */
interface Waiting {
	readonly input: AgentInput;
	readonly kind: "steering" | "followUp";
	/** The client's number, where it gave one. */
	readonly submission?: string;
	readonly sentBy?: string;
	message: UserMessage;
}

export interface Submission {
	readonly text: string;
	readonly images?: readonly ImageContent[];
	readonly submission?: string;
	readonly sentBy?: string;
	/** `steer`: into the running turn where the agent can; `followUp`: after it. */
	readonly behavior: "steer" | "followUp";
}

export class Session implements FollowedSession {
	readonly sessionManager: SessionManager;
	readonly taken: TakenMessages;
	readonly agent = { state: { streamMessage: null as AgentMessage | null } };
	readonly kind: AgentKind;
	readonly #options: SessionOptions;
	readonly #listeners = new Set<(event: AgentSessionEvent) => void>();
	readonly #steps: Steps;
	#program: Agent | undefined;
	#starting: Promise<Agent> | undefined;
	#conversation: string | undefined;
	#settings: AgentSettings;
	#models: readonly AgentModel[] = [];
	/** What the program can do, as it said when it last started. */
	#capabilities: AgentCapabilities | undefined;
	/** Why the program does not run now; undefined while it does, or before it was needed. */
	#problem: string | undefined;
	/** The line: what waits for the agent, in the order it goes. */
	#line: Waiting[] = [];
	/** What was sent and not yet taken, by input id; each keeps its place in `taken` until it is written or back in line. */
	readonly #sending = new Map<string, { waiting: Waiting; release: () => void }>();
	/** Messages a crash left on their way: whether they arrived is read from the conversation when it opens again. */
	#inDoubt: { waiting: Waiting; release: () => void }[] = [];
	/**
	 * Messages nothing tells of whether they arrived: the user is asked, and until they answer the line waits and each
	 * keeps its place in `taken`, so that no client sends it again by itself.
	 */
	readonly #doubts = new Map<string, { waiting: Waiting; release: () => void; asking?: AbortController }>();
	/** What was outstanding when the session started is settled: until then it serves nobody and sends nothing. */
	#recovered = false;
	/** Every taking, change, removal, stop and send, whole, one after another: see {@link #serial}. */
	#queue: Promise<unknown> = Promise.resolve();
	readonly #ready = Promise.withResolvers<void>();
	/** The running turn; `steers` false once it refused a steer, which then goes as the next turn's. */
	#turn: { id: string | undefined; steers?: false } | undefined;
	/** The accounts that met their limit in the running turn, by their rows: the session goes around them once. */
	readonly #limited = new Set<number>();
	/** The token ran out in the running turn and was renewed: once a turn. */
	#renewedInTurn = false;
	/** When the limit the program told of last ends, epoch ms. */
	#limitUntil: number | undefined;
	/** The conversation as it last opened. */
	#opened: AgentConversation | undefined;
	/** Inputs the session sends in its own name, until the agent took them: the words it goes on with, or one sent again. */
	readonly #own = new Map<string, AgentInput>();
	/** The input the agent took last in the running turn, as the record knows it. */
	#lastTaken: { id: string; position?: number; input: AgentInput } | undefined;
	/** The running turn's input went again after a move: it goes once. */
	#resent = false;
	/** How long the session waits before it asks a store that failed again; it grows with each failure. */
	#storePause = STORE_PAUSE_MS;
	#storeRetry: NodeJS.Timeout | undefined;
	/** Programs the session left for another start: what they say is not heard. */
	readonly #left = new WeakSet<Agent>();
	/** The turn moves to another start of the program: nothing else is sent meanwhile. */
	#moving = false;
	#renewal: NodeJS.Timeout | undefined;
	/** The token is to be renewed as soon as no turn runs. */
	#renewDue = false;
	/** The try the program is at after it failed to reach its model; undefined while it is not retrying. */
	#retrying: number | undefined;
	#pumping = false;
	/** The user stopped the agent: what waits goes with their next message. Noted on disk, so a restart keeps it. */
	#held = false;
	#compacting = false;
	#contextTokens: number | undefined;
	#contextWindow: number | undefined;
	#todos: TodoPhase[] = [];
	#cost = 0;
	readonly #subagents = new Map<string, RpcFollowAgent>();
	/** Who waits for the compaction the agent was asked for to end. */
	#compactions: PromiseWithResolvers<CompactionResult | undefined>[] = [];
	/** The transcripts of the subagents, by their ids. */
	readonly #subagentLogs = new Map<string, SubagentLog>();
	readonly #asking = new Map<string, AbortController>();
	#closed = false;
	readonly #statusListeners = new Set<() => void>();
	readonly #commandListeners = new Set<() => void>();

	constructor(options: SessionOptions) {
		this.#options = options;
		this.kind = options.kind;
		this.sessionManager = options.sessionManager;
		this.#settings = options.settings;
		this.taken = new TakenMessages({
			sessionId: () => this.sessionManager.getSessionId(),
			entries: () => this.sessionManager.getEntriesView(),
			queued: () => [
				...this.#line.map(waiting => waiting.message),
				...[...this.#sending.values()].map(({ waiting }) => waiting.message),
				...this.#inDoubt.map(({ waiting }) => waiting.message),
			],
			keepsFile: true,
		});
		this.sessionManager.onEntryAppended(entry => this.taken.written(entry));
		this.#steps = new Steps(
			{
				append: message => this.#append(message),
				emit: event => this.#emit(event),
				streaming: message => {
					this.agent.state.streamMessage = message;
				},
			},
			() => ({ provider: this.kind, model: this.#settings.model ?? this.kind }),
		);
		const record = lastRecord(this.sessionManager.getEntriesView());
		this.#conversation = record?.conversation ?? options.conversation;
		if (record) this.#settings = { ...this.#settings, model: record.model, effort: record.effort };
	}

	/**
	 * Takes up what the transcript's record left outstanding, starts the program and opens the conversation: a new
	 * one, or the one the transcript names. What waited is in the line again, as it was; what was on its way is settled
	 * by what the conversation holds: one it holds is written, one it lacks waits in line again, and where the program
	 * tells nothing the user decides. Only then the session serves (see {@link ready}) and sends. A program that does
	 * not start leaves the session readable, with the reason as its {@link problem} and what was on its way held until
	 * it starts; the next message starts it again.
	 */
	async start(): Promise<void> {
		if (this.#options.forks) await this.#fork();
		const { items, held } = outstanding(this.sessionManager.getBranch());
		this.#held = held;
		for (const { message, standing } of items) {
			const waiting = waitingOf(message);
			const release = message.submission === undefined ? () => {} : this.taken.take(message.submission, message.text);
			if (standing === "sent") this.#inDoubt.push({ waiting, release });
			else if (standing === "doubt") this.#doubts.set(waiting.input.id, { waiting, release });
			else {
				this.#line.push(waiting);
				release();
			}
		}
		this.#titleFromFirst();
		await this.#agent().catch(() => undefined);
		this.#recovered = true;
		this.#ready.resolve();
		this.#lineChanged();
		this.askDoubts();
		void this.#pump();
	}

	/**
	 * Asks the user of each message in doubt that nobody is asked of now: at the start, whenever a client comes, and
	 * again at once when the user put the question away unanswered, as the line waits for the answer.
	 */
	askDoubts(): void {
		for (const [id, doubt] of this.#doubts) {
			if (doubt.asking || this.#closed) continue;
			const asking = new AbortController();
			doubt.asking = asking;
			void this.#options.dialogs
				.doubt(queueChipText(doubt.waiting.message), asking.signal)
				.catch(() => undefined)
				.then(answer =>
					this.#serial(async () => {
						doubt.asking = undefined;
						if (answer === undefined || this.#closed || this.#doubts.get(id) !== doubt) return;
						this.#doubts.delete(id);
						if (answer === "arrived") {
							this.#write(doubt.waiting);
						} else {
							await this.#note({ op: "again", id });
							this.#line.unshift(doubt.waiting);
							this.#held = false;
						}
						doubt.release();
						this.#lineChanged();
					}),
				)
				.then(() => {
					this.askDoubts();
					void this.#pump();
				});
		}
	}

	/**
	 * The program does not start: what was on its way stays unsettled, and the user is asked of it rather than left
	 * waiting for a program that may not come.
	 */
	async #doubtWhatWasSent(): Promise<void> {
		const doubts = this.#inDoubt;
		this.#inDoubt = [];
		for (const doubt of doubts) {
			await this.#note({ op: "doubt", id: doubt.waiting.input.id });
			this.#doubts.set(doubt.waiting.input.id, doubt);
		}
		if (doubts.length > 0 && this.#recovered) this.askDoubts();
	}

	/**
	 * Goes on in a copy of the conversation the copied transcript names, of what its program finished: the other
	 * session may run a turn of it now, and is not disturbed; what its line held stays there.
	 */
	async #fork(): Promise<void> {
		const source = this.#conversation;
		if (source === undefined) throw new Error("The copied session names no conversation of the agent");
		const { items } = outstanding(this.sessionManager.getBranch());
		for (const { message } of items) await this.#note({ op: "remove", id: message.id });
		const program = await this.#options.start(() => {});
		try {
			if (!program.capabilities.fork) throw new Error(`${program.name} cannot copy a conversation`);
			this.#conversation = await program.fork(source);
		} finally {
			await program.close();
		}
		await this.#record();
	}

	/** Settles once what was outstanding at the start is settled: no client is served before. */
	get ready(): Promise<void> {
		return this.#ready.promise;
	}

	/** Why the program does not run now. */
	get problem(): string | undefined {
		return this.#problem;
	}

	get conversation(): string | undefined {
		return this.#conversation;
	}

	get isWorking(): boolean {
		return this.#turn !== undefined;
	}

	get models(): readonly AgentModel[] {
		return this.#models;
	}

	get settings(): AgentSettings {
		return this.#settings;
	}

	subscribe(listener: (event: AgentSessionEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Called when the agent's own commands changed. */
	onCommandsChanged(listener: () => void): () => void {
		this.#commandListeners.add(listener);
		return () => this.#commandListeners.delete(listener);
	}

	onStatusChanged(listener: () => void): () => void {
		this.#statusListeners.add(listener);
		return () => this.#statusListeners.delete(listener);
	}

	/** One conversation for the life of the process: it never changes. */
	registerSessionChangeCallback(_callback: () => void): () => void {
		return () => {};
	}

	/** What waits, in the order it goes: steering first, into the running turn or as the next one, then the rest. */
	getWaitingMessages(): { message: AgentMessage; kind: "steering" | "followUp" }[] {
		return this.#ordered().map(({ message, kind }) => ({ message, kind }));
	}

	#ordered(): Waiting[] {
		return [...this.#line.filter(item => item.kind === "steering"), ...this.#line.filter(item => item.kind === "followUp")];
	}

	getSessionStatsWithoutAiu(): { cost: number } {
		return { cost: this.#cost };
	}

	/** What a client shows of the session around its transcript. */
	status(): RpcFollowStatus {
		const model = this.#models.find(candidate => candidate.id === this.#settings.model);
		const steering = this.#line.filter(item => item.kind === "steering").map(item => queueChipText(item.message));
		const followUp = this.#line.filter(item => item.kind === "followUp").map(item => queueChipText(item.message));
		const window = this.#contextWindow;
		return {
			sessionId: this.sessionManager.getSessionId(),
			title: this.sessionManager.getSessionName(),
			cwd: this.sessionManager.getCwd(),
			model: this.#settings.model
				? { provider: this.kind, id: this.#settings.model, name: model?.name ?? this.#settings.model }
				: undefined,
			thinkingLevel: thinkingLevel(this.#settings.effort),
			thinkingLevels: model?.efforts.flatMap(effort => thinkingLevel(effort) ?? []),
			working: this.isWorking,
			compacting: this.#compacting,
			contextWindow: window,
			contextPercent:
				window && this.#contextTokens !== undefined
					? Math.round((this.#contextTokens / window) * 100)
					: undefined,
			steering: steering.length > 0 ? steering : undefined,
			followUp: followUp.length > 0 ? followUp : undefined,
			todos: this.#todos.length > 0 ? this.#todos : undefined,
			can: this.#controls(),
			mode: { ...this.#settings.mode },
		};
	}

	/** The controls this session answers beside prompting, from what the program can do: the apps offer only these. */
	#controls(): string[] {
		const can = this.#capabilities;
		if (!can) return [];
		// A copy of the conversation is a new session the service starts (`--fork`), not a control of this one.
		const controls: [string, boolean][] = [
			["compact", can.compact],
			["mode", can.plan || can.approvals],
		];
		return controls.flatMap(([control, offered]) => (offered ? [control] : []));
	}

	/** The agent's models as the apps' picker lists them: its default first, the one in use marked. */
	modelPicker(query: string, limit: number): RpcModelPickerResult {
		const words = query.trim().toLowerCase();
		const matching = this.#models.filter(
			model => !words || model.name.toLowerCase().includes(words) || model.id.toLowerCase().includes(words),
		);
		const ordered = [...matching.filter(model => model.isDefault), ...matching.filter(model => !model.isDefault)];
		const rows = ordered.slice(0, limit).map(model => {
			const thinking = model.efforts.flatMap(effort => thinkingLevel(effort) ?? []);
			const current = model.id === this.#settings.model;
			const effort = thinkingLevel(current ? this.#settings.effort : model.defaultEffort);
			return {
				provider: this.kind,
				id: model.id,
				name: model.name,
				...(thinking.length > 0 && { thinking, ...(effort && { thinkingLevel: effort }) }),
				...(current && { current: true }),
			};
		});
		return { rows, recent: 0, total: ordered.length };
	}

	/** Every running subagent and the ones that ended; undefined for none. */
	agentRows(): RpcFollowAgent[] | undefined {
		const rows = [...this.#subagents.values()];
		return rows.length > 0 ? rows : undefined;
	}

	/** Called after any change of {@link agentRows}. */
	onAgentsChange: (() => void) | undefined;

	/**
	 * Takes a message into the line; it goes to the agent as soon as the agent can take it. It is on disk when this
	 * settles, before the client hears it was taken. A numbered one is taken once: one the session has, in the line,
	 * on its way or in the transcript, is not taken again; one without a number gets one of the session's own.
	 */
	async submit(submission: Submission): Promise<void> {
		await this.#serial(async () => {
			if (submission.submission !== undefined && this.taken.knows(submission.submission)) return;
			const message: LineMessage = {
				id: submission.submission ?? crypto.randomUUID(),
				text: submission.text,
				kind: submission.behavior === "steer" ? "steering" : "followUp",
				...(submission.images && { images: submission.images }),
				...(submission.submission !== undefined && { submission: submission.submission }),
				...(submission.sentBy !== undefined && { sentBy: submission.sentBy }),
			};
			await this.#note({ op: "take", message });
			const waiting = waitingOf(message);
			const release = message.submission === undefined ? () => {} : this.taken.take(message.submission, message.text);
			this.#line.push(waiting);
			release();
			this.#held = false;
			this.#lineChanged();
		});
		void this.#pump();
	}

	/** Changes a waiting numbered message where it stands (CONTRACT 3e); false once the agent has it. */
	edit(submission: string, text: string, images: readonly ImageContent[] | undefined): Promise<boolean> {
		return this.#serial(async () => {
			const waiting = this.#line.find(item => item.submission === submission);
			if (!waiting) return false;
			const input: AgentInput = { id: waiting.input.id, text, images: images ?? waiting.input.images };
			await this.#note({ op: "edit", id: input.id, text, ...(input.images && { images: input.images }) });
			const replaced: Waiting = { ...waiting, input, message: userMessage(input, input.id, waiting.sentBy) };
			this.#line = this.#line.map(item => (item === waiting ? replaced : item));
			this.taken.relabel(submission, text);
			this.#lineChanged();
			return true;
		});
	}

	/** Takes a waiting numbered message out of the line (CONTRACT 3e): its words, or undefined once the agent has it. */
	remove(submission: string): Promise<{ text: string; images?: ImageContent[] } | undefined> {
		return this.#serial(async () => {
			const waiting = this.#line.find(item => item.submission === submission);
			if (!waiting) return undefined;
			await this.#note({ op: "remove", id: waiting.input.id });
			this.#line = this.#line.filter(item => item !== waiting);
			this.taken.check();
			this.#lineChanged();
			return { text: waiting.input.text, images: waiting.input.images ? [...waiting.input.images] : undefined };
		});
	}

	/**
	 * Stops the running turn. What waits stays in line and goes with the user's next message, across a restart too;
	 * nothing the session was about to send goes.
	 */
	async abort(): Promise<void> {
		const program = await this.#serial(async () => {
			await this.#note({ op: "hold" });
			this.#held = true;
			this.#statusChanged();
			return this.#turn ? this.#program : undefined;
		});
		await program?.stop();
	}

	/**
	 * Runs `operation` after every one queued before it, whole, its record on disk included: what clients ask of the
	 * line and what the session sends from it happen one after another, in the order they came.
	 */
	#serial<T>(operation: () => Promise<T>): Promise<T> {
		const run = this.#queue.then(operation);
		this.#queue = run.catch(() => undefined);
		return run;
	}

	/** Writes a step of a message's way in the transcript, on disk before the caller goes on. */
	async #note(record: LineRecord): Promise<void> {
		this.#noteNow(record);
		await this.#durable();
	}

	/** Writes a step of a message's way now; it reaches the disk with the next write that waits for it. */
	#noteNow(record: LineRecord): void {
		this.sessionManager.appendCustomEntry(LINE_ENTRY, { ...record, v: LINE_VERSION });
	}

	/** What the transcript holds is on disk: the file is made on the first need, and each write reaches it. */
	async #durable(): Promise<void> {
		await this.sessionManager.ensureOnDisk();
		this.sessionManager.flushSync();
	}

	async setModel(model: string, effort?: string): Promise<void> {
		await this.#configure({ ...this.#settings, model, effort: effort ?? this.#settings.effort });
	}

	async setEffort(effort: string): Promise<void> {
		await this.#configure({ ...this.#settings, effort });
	}

	async setMode(mode: Partial<AgentMode>): Promise<void> {
		await this.#configure({ ...this.#settings, mode: { ...this.#settings.mode, ...mode } });
	}

	/** The agent's own commands, as `/name`. */
	async commands(): Promise<readonly AgentCommand[]> {
		return (await this.#agent()).commands();
	}

	/**
	 * Asks the agent to compact its conversation now, and settles once it did, with what the chat shows of it as of
	 * Omoi Agent's own: undefined when there was nothing to compact.
	 */
	async compact(): Promise<CompactionResult | undefined> {
		const program = await this.#agent();
		if (!program.capabilities.compact) throw new Error(`${program.name} does not compact on request`);
		const done = Promise.withResolvers<CompactionResult | undefined>();
		this.#compactions.push(done);
		await program.compact().catch(error => {
			this.#compactions = this.#compactions.filter(waiting => waiting !== done);
			throw error;
		});
		return done.promise;
	}

	/**
	 * The agent compacted its conversation: the chat shows it as Omoi Agent's compactions, a mark of what came before
	 * with what the agent kept of it.
	 */
	#compacted(end: Extract<AgentEvent, { type: "compaction"; phase: "end" }>): void {
		this.#compacting = false;
		this.#statusChanged();
		const waiting = this.#compactions.splice(0);
		if (end.failed !== undefined) {
			const error = new Error(this.#redact(end.failed));
			for (const done of waiting) done.reject(error);
			this.#emit({ type: "notice", level: "warning", message: error.message });
			return;
		}
		this.#steps.close();
		const kept = this.sessionManager.getLeafId();
		if (kept === null) {
			for (const done of waiting) done.resolve(undefined);
			return;
		}
		const summary = this.#redact(end.summary ?? "");
		const tokensBefore = end.tokensBefore ?? this.#contextTokens ?? 0;
		this.sessionManager.appendCompaction(summary, undefined, kept, tokensBefore);
		for (const done of waiting) done.resolve({ summary, firstKeptEntryId: kept, tokensBefore });
	}

	/** The models the account offers now, asked of the agent again. */
	async refreshModels(): Promise<readonly AgentModel[]> {
		const program = await this.#agent();
		if (program.capabilities.models) this.#models = await program.models();
		return this.#models;
	}

	async close(): Promise<void> {
		this.#closed = true;
		clearTimeout(this.#renewal);
		clearTimeout(this.#storeRetry);
		for (const asking of this.#asking.values()) asking.abort();
		for (const doubt of this.#doubts.values()) doubt.asking?.abort();
		const program = this.#program;
		this.#program = undefined;
		await program?.close();
	}

	async #configure(settings: AgentSettings): Promise<void> {
		this.#settings = settings;
		await (await this.#agent()).configure(settings);
		await this.#record();
		this.#emit({ type: "model_changed" });
	}

	/** The program, started and on the conversation; started again after it ended. */
	#agent(): Promise<Agent> {
		if (this.#program) return Promise.resolve(this.#program);
		this.#starting ??= this.#open()
			.catch(error => {
				this.#fault(`${error instanceof Error ? error.message : String(error)}`);
				void this.#serial(() => this.#doubtWhatWasSent());
				throw error;
			})
			.finally(() => {
				this.#starting = undefined;
			});
		return this.#starting;
	}

	/** The program does not run: the session tells why, in its status and in the chat, until it runs again. */
	#fault(problem: string): void {
		this.#problem = this.#redact(problem);
		this.#emit({ type: "notice", level: "error", message: problem });
		this.#statusChanged();
	}

	async #open(): Promise<Agent> {
		const program = await this.#options.start(event => this.#onEvent(program, event));
		const opened = await program.open(this.#conversation, this.#settings);
		if (this.#closed) {
			await program.close();
			throw new Error("The session ended");
		}
		this.#program = program;
		this.#capabilities = program.capabilities;
		this.#problem = undefined;
		this.#opened = opened;
		this.#renewLater();
		const isNew = opened.id !== this.#conversation;
		if (isNew && this.#conversation !== undefined) {
			this.#emit({
				type: "notice",
				level: "warning",
				message: `${program.name} could not go on with its conversation and started a new one; it does not know what came before.`,
			});
		}
		this.#conversation = opened.id;
		this.#settings = { ...this.#settings, model: opened.model ?? this.#settings.model, effort: opened.effort ?? this.#settings.effort };
		if (program.capabilities.models) {
			this.#models = await program.models().catch(error => {
				logger.warn("The agent did not list its models", { error: this.#redact(String(error)) });
				return this.#models;
			});
		}
		if (isNew) await this.#record();
		await this.#serial(() => this.#reconcile(opened));
		this.#emit({ type: "model_changed" });
		return program;
	}

	/**
	 * What a crash left between the agent taking a message and the transcript noting it, settled by what the
	 * conversation holds. Its inputs after the last one the transcript has, known by number or by place, are written;
	 * among them, a message that was on its way is known by its number, and by its words only where it was the single
	 * one on its way and the program keeps no numbers. One the conversation lacks waits in line again; where nothing
	 * tells, the user is asked (see {@link askDoubts}).
	 */
	async #reconcile(opened: AgentConversation): Promise<void> {
		// What was on its way and what is in doubt from before are one question to the reopened conversation.
		const asked = [...this.#doubts.values()];
		for (const doubt of asked) doubt.asking?.abort();
		this.#doubts.clear();
		const doubts = [...this.#inDoubt, ...asked.map(({ waiting, release }) => ({ waiting, release }))];
		this.#inDoubt = [];
		const recorded = new Set(asked.map(doubt => doubt.waiting.input.id));
		const held = opened.inputs;
		const fresh = held && freshInputs(held, opened.inputsFrom, agreed(this.sessionManager.getBranch()));
		const keepsNumbers = held?.some(input => input.id !== undefined) === true;
		const onWay = new Map(doubts.map(doubt => [doubt.waiting.input.id, doubt]));
		let byWords = !keepsNumbers && doubts.length === 1 ? doubts[0] : undefined;
		for (const { input, position } of fresh ?? []) {
			let doubt = input.id === undefined ? undefined : onWay.get(input.id);
			if (!doubt && byWords && input.id === undefined && sameInput(input, byWords.waiting.input)) {
				doubt = byWords;
				byWords = undefined;
			}
			if (doubt) {
				onWay.delete(doubt.waiting.input.id);
				this.#write(doubt.waiting);
				this.#noteNow({ op: "took", id: doubt.waiting.input.id, ...(position !== undefined && { position }) });
				doubt.release();
				continue;
			}
			// Typed in the agent's own window while the session did not hear it.
			this.#steps.user({ role: "user", content: input.text, timestamp: Date.now() });
			this.#noteNow({ op: "took", ...(input.id !== undefined && { id: input.id }), ...(position !== undefined && { position }) });
		}
		const lacks = fresh !== undefined && (keepsNumbers || doubts.length === 1);
		for (const doubt of onWay.values()) {
			const { id } = doubt.waiting.input;
			if (lacks) {
				await this.#note({ op: "back", id });
				this.#line.unshift(doubt.waiting);
				doubt.release();
			} else {
				if (!recorded.has(id)) await this.#note({ op: "doubt", id });
				this.#doubts.set(id, doubt);
			}
		}
		if (doubts.length > 0) this.#lineChanged();
		if (this.#recovered) this.askDoubts();
	}

	/** Whether the line may go to the agent now. */
	#sends(): boolean {
		return this.#recovered && !this.#moving && !this.#held && this.#doubts.size === 0 && !this.#closed;
	}

	/**
	 * Sends what waits, one at a time, in the order the status tells it: a turn's first input when none runs, else
	 * steering where the agent takes it. After the user stopped the agent nothing goes until their next message, and
	 * nothing while a message is in doubt.
	 */
	async #pump(): Promise<void> {
		if (this.#pumping || !this.#sends()) return;
		this.#pumping = true;
		try {
			for (;;) {
				if (!this.#sends()) return;
				const needed = this.#line.length > 0 || this.#inDoubt.length > 0;
				let program = this.#program ?? (needed ? await this.#agent() : undefined);
				if (!program) return;
				if (!this.#turn && this.#line.length > 0) {
					// Each turn runs on the account the store serves for it now.
					const serves = await this.#accountFor(program);
					if (serves === undefined) return;
					program = serves;
				}
				const sent = await this.#serial(async () => this.#sendNext(program));
				if (!sent) return;
				await this.#sent(program, sent);
			}
		} catch {
			// The program did not start: #agent told why. The line waits for the next message.
		} finally {
			this.#pumping = false;
		}
	}

	/**
	 * Before a turn, the store is asked which account serves it now, with its model: the program goes on, starts again
	 * on the account that serves, or no turn begins and the session tells why.
	 */
	async #accountFor(program: Agent): Promise<Agent | undefined> {
		const accounts = this.#options.accounts;
		if (!accounts) return program;
		const model = this.#settings.model;
		let serves: "same" | "other" | "none";
		try {
			serves = await accounts.serves(model);
		} catch (error) {
			// The store failed or is busy: the message waits, and the store is asked again after a pause that grows.
			const pause = this.#storePause;
			this.#storePause = Math.min(pause * 2, STORE_PAUSE_MOST_MS);
			this.#problem = this.#redact(
				`Omoi Agent's accounts did not answer (${error instanceof Error ? error.message : String(error)}); asking again in ${Math.round(pause / 1000)} s.`,
			);
			this.#statusChanged();
			clearTimeout(this.#storeRetry);
			this.#storeRetry = setTimeout(() => void this.#pump(), pause);
			this.#storeRetry.unref();
			return undefined;
		}
		this.#storePause = STORE_PAUSE_MS;
		// What the store said for one model starts no turn with another.
		if (this.#settings.model !== model) return this.#accountFor(program);
		if (serves === "same") return program;
		if (serves === "none") {
			this.#problem = `No account of Omoi Agent serves ${program.name} now: the message waits.`;
			this.#statusChanged();
			return undefined;
		}
		this.#moving = true;
		try {
			return await this.#restart(program);
		} finally {
			this.#moving = false;
		}
	}

	/**
	 * In the queue: the next message goes, noted on disk first, once nothing holds the line. The call is begun here and
	 * settled in {@link #sent}.
	 */
	async #sendNext(program: Agent): Promise<{ waiting: Waiting; steers: boolean; call: Promise<boolean> } | undefined> {
		if (!this.#sends() || this.#program !== program) return undefined;
		const turn = this.#turn;
		if (turn && (!program.capabilities.steer || turn.steers === false)) return undefined;
		const waiting = turn ? this.#line.find(item => item.kind === "steering") : this.#ordered()[0];
		if (!waiting) return undefined;
		const steers = turn !== undefined;
		const { id } = waiting.input;
		await this.#note({ op: "send", id });
		const release = this.taken.hold(waiting.submission);
		this.#line = this.#line.filter(item => item !== waiting);
		this.#sending.set(id, { waiting, release });
		this.#lineChanged();
		if (!steers) {
			this.#turn = { id: undefined };
			this.#lastTaken = undefined;
			this.#resent = false;
			this.#limited.clear();
			this.#renewedInTurn = false;
		}
		const call = steers ? program.steer(waiting.input) : program.prompt(waiting.input).then(() => true);
		return { waiting, steers, call };
	}

	/**
	 * The agent took the message once it tells `input`: from then on a turn that fails keeps it. One it did not take
	 * waits again where it stood: refused, with the reason as the session's problem until the user's next message; a
	 * steer the turn ended before, as the next turn's. One the program had when it ended is settled when it opens again.
	 */
	async #sent(program: Agent, sent: { waiting: Waiting; steers: boolean; call: Promise<boolean> }): Promise<void> {
		const { waiting, steers } = sent;
		const { id } = waiting.input;
		let error: unknown;
		let taken = true;
		try {
			taken = await sent.call;
		} catch (failure) {
			error = failure;
		}
		await this.#serial(async () => {
			const unsent = this.#sending.get(id);
			if (!unsent) return;
			this.#sending.delete(id);
			if (this.#program !== program) {
				this.#inDoubt.push(unsent);
				return;
			}
			await this.#note({ op: "back", id });
			this.#line.unshift(waiting);
			unsent.release();
			if (!steers && this.#turn?.id === undefined) this.#turn = undefined;
			if (error !== undefined && !this.#held) {
				this.#problem = this.#redact(`${program.name} did not take the message: ${error instanceof Error ? error.message : String(error)}`);
				await this.#note({ op: "hold" });
				this.#held = true;
			} else if (error === undefined && !taken && this.#turn) {
				this.#turn.steers = false;
			}
			this.#lineChanged();
		});
	}

	/** The agent took `waiting`: its entry goes after what the agent wrote before it. */
	#write(waiting: Waiting): void {
		this.#steps.user(waiting.message);
		this.#titleFromFirst();
	}

	/**
	 * A session the agent gave no title and the user no name is called by the first line of its first message, as omp's
	 * lists call an untitled one; the agent's own title replaces it when it comes.
	 */
	#titleFromFirst(): void {
		if (this.sessionManager.getSessionName()) return;
		for (const entry of this.sessionManager.getBranch()) {
			if (entry.type !== "message" || entry.message.role !== "user") continue;
			const words = userWords(entry.message);
			if (!words.trim()) continue;
			void this.sessionManager.setSessionName(messageLabel(words), "auto");
			return;
		}
	}

	#onEvent(program: Agent, event: AgentEvent): void {
		// A program this session left says nothing more.
		if (this.#left.has(program) || (this.#program !== undefined && this.#program !== program)) return;
		try {
			this.#handle(program, event);
		} catch (error) {
			logger.warn("An agent event was not handled", { type: event.type, error: this.#redact(String(error)) });
		}
	}

	#handle(program: Agent, event: AgentEvent): void {
		if (this.#retrying !== undefined && event.type !== "retry" && event.type !== "usage" && event.type !== "limits") {
			// It reached its model again, or gave up: the turn goes on, or its end tells why.
			this.#emit({ type: "auto_retry_end", success: event.type !== "turn_end", attempt: this.#retrying });
			this.#retrying = undefined;
		}
		switch (event.type) {
			case "turn_start":
				if (!this.#turn) this.#turn = { id: event.turn };
				else this.#turn.id = event.turn;
				if (this.#problem !== undefined) {
					this.#problem = undefined;
					this.#statusChanged();
				}
				this.#emit({ type: "agent_start" });
				return;
			case "input": {
				const sent = this.#sending.get(event.id);
				const own = this.#own.get(event.id);
				const input = sent?.waiting.input ?? own;
				if (!input) return;
				if (sent) {
					this.#sending.delete(event.id);
					this.#write(sent.waiting);
					sent.release();
				}
				this.#own.delete(event.id);
				this.#noteNow({ op: "took", id: event.id, ...(event.position !== undefined && { position: event.position }) });
				this.#lastTaken = { id: event.id, input, ...(event.position !== undefined && { position: event.position }) };
				return;
			}
			case "user_message":
				this.#steps.write(event);
				if (event.position !== undefined) this.#noteNow({ op: "took", position: event.position });
				this.#titleFromFirst();
				return;
			// What is kept is cut of the handed tokens as it is written (see #append); what goes by live is not.
			case "text":
				this.#stepsOf(event.subagent)?.text(event.delta);
				return;
			case "thinking":
				this.#stepsOf(event.subagent)?.thinking(event.delta);
				return;
			case "tool_start":
				if (event.subagent !== undefined) this.#subagentTool(event.subagent, event.tool);
				this.#stepsOf(event.subagent)?.toolStart(event.call, event);
				return;
			case "tool_output":
				this.#stepsOf(event.subagent)?.toolOutput(event.call, event.delta);
				return;
			case "tool_end":
				this.#stepsOf(event.subagent)?.toolEnd(event.call, event);
				return;
			case "plan":
				this.#todos = todoPhases(event.todos);
				return this.#statusChanged();
			case "question":
				return this.#ask(program, event.request, signal => this.#options.dialogs.question(event.questions, signal), answers =>
					answers ? { type: "answers", answers } : { type: "cancel" },
				);
			case "permission":
				if (this.#settings.mode.approval === "yolo" && event.action !== "plan") {
					program.answer(event.request, { type: "allow", always: false });
					return;
				}
				return this.#ask(program, event.request, signal => this.#options.dialogs.permission(event, signal), answer =>
					answer === "allow" || answer === "always"
						? { type: "allow", always: answer === "always" }
						: answer === "deny"
							? { type: "deny" }
							: { type: "cancel" },
				);
			case "request_closed":
				this.#asking.get(event.request)?.abort();
				return;
			case "usage":
				if (event.contextTokens !== undefined) this.#contextTokens = event.contextTokens;
				if (event.contextWindow !== undefined) this.#contextWindow = event.contextWindow;
				if (event.spent) this.#steps.spent(event.spent, event.cost ?? 0);
				if (event.cost) this.#cost += event.cost;
				return this.#statusChanged();
			case "compaction":
				if (event.phase === "start") {
					this.#compacting = true;
					return this.#statusChanged();
				}
				return this.#compacted(event);
			case "subagent_start": {
				const root = this.sessionManager.getSessionFile();
				const log =
					root &&
					SubagentLog.open(root, event.id, {
						cwd: this.sessionManager.getCwd(),
						task: event.task && this.#redact(event.task),
						origin: () => ({ provider: this.kind, model: event.model ?? this.#settings.model ?? this.kind }),
						write: message => cutMessage(message, this.#secrets()),
					});
				if (log) this.#subagentLogs.set(event.id, log);
				this.#subagents.set(event.id, {
					id: event.id,
					name: event.name ?? "agent",
					task: event.task,
					status: "running",
					model: event.model,
					call: event.call,
					startedAt: Date.now(),
				});
				return this.onAgentsChange?.();
			}
			case "subagent_progress": {
				const row = this.#subagents.get(event.id);
				if (!row) return;
				this.#subagents.set(event.id, {
					...row,
					doing: event.summary ?? row.doing,
					tool: event.tool ?? row.tool,
					tools: event.toolUses ?? row.tools,
				});
				return this.onAgentsChange?.();
			}
			case "subagent_end": {
				this.#subagentLogs.get(event.id)?.end(subagentEnd(event.status));
				const row = this.#subagents.get(event.id);
				if (!row) return;
				const { doing: _doing, tool: _tool, ...ended } = row;
				this.#subagents.set(event.id, {
					...ended,
					status: event.status === "done" ? "completed" : event.status === "failed" ? "failed" : "aborted",
					seconds: Math.round((Date.now() - (row.startedAt ?? Date.now())) / 1000),
				});
				return this.onAgentsChange?.();
			}
			case "limits":
				return;
			case "rate_limited":
				this.#limitUntil = event.until;
				this.#emit({ type: "notice", level: "warning", message: event.message });
				return;
			case "signed_out":
				// A token the provider refused in a turn is renewed first; the turn's end tells if that fails.
				if (this.#turn && this.#renewsRefused()) return;
				return this.#fault(event.message);
			case "commands":
				for (const listener of this.#commandListeners) listener();
				return;
			case "title":
				if (event.title !== this.sessionManager.getSessionName())
					void this.sessionManager.setSessionName(this.#redact(event.title), "auto");
				return;
			case "retry":
				this.#retrying = event.attempt;
				this.#emit({
					type: "auto_retry_start",
					attempt: event.attempt,
					maxAttempts: event.of ?? event.attempt,
					delayMs: 0,
					errorMessage: event.message,
				});
				return;
			case "notice":
				this.#emit({ type: "notice", level: event.level, message: event.message });
				return;
			case "turn_end":
				return this.#turnEnded(event.reason, event.error);
			case "exit":
				return this.#exited(program, event.error);
		}
	}

	/** Where the work of `subagent` is written: the session's own steps, or the subagent's transcript. */
	#stepsOf(subagent: string | undefined): Pick<Steps, "text" | "thinking" | "toolStart" | "toolOutput" | "toolEnd"> | undefined {
		return subagent === undefined ? this.#steps : this.#subagentLogs.get(subagent);
	}

	/** The transcript of subagent `id` with all it did so far, while the session writes it or once it did. */
	async subagentFile(id: string): Promise<string | undefined> {
		const log = this.#subagentLogs.get(id);
		await log?.settled();
		return log?.file;
	}

	#subagentTool(id: string, tool: string): void {
		const row = this.#subagents.get(id);
		if (!row) return;
		this.#subagents.set(id, { ...row, tool, tools: (row.tools ?? 0) + 1 });
		this.onAgentsChange?.();
	}

	#ask<T>(
		program: Agent,
		request: string,
		ask: (signal: AbortSignal) => Promise<T>,
		reply: (answer: T | undefined) => Parameters<Agent["answer"]>[1],
	): void {
		const asking = new AbortController();
		this.#asking.set(request, asking);
		void ask(asking.signal)
			.then(
				answer => answer,
				() => undefined,
			)
			.then(answer => {
				this.#asking.delete(request);
				if (!asking.signal.aborted && this.#program === program) program.answer(request, reply(answer));
			});
	}

	#turnEnded(reason: TurnEndReason, error: string | undefined): void {
		this.#steps.end(stepEnd(reason, error));
		for (const asking of this.#asking.values()) asking.abort();
		const accounts = this.#options.accounts;
		const program = this.#program;
		if (accounts && program && !this.#held) {
			if (reason === "limit" && accounts.current !== undefined && program.capabilities.movesAccounts) {
				void this.#goOn(program, accounts, () => this.#nextAccount(accounts, error));
				return;
			}
			if (reason === "signed_out" && this.#renewsRefused()) {
				this.#renewedInTurn = true;
				void this.#goOn(program, accounts, async () => {
					accounts.renew(true);
					return true;
				});
				return;
			}
		}
		this.#turnOver();
	}

	/** The turn is over for good: the apps show the session idle, and what waits goes. */
	#turnOver(): void {
		this.#turn = undefined;
		this.#emit({ type: "agent_end", messages: [] });
		this.#statusChanged();
		if (this.#renewDue && this.#program) void this.#renewNow(this.#program);
		else void this.#pump();
	}

	/** The program runs on an account whose refused token the session can renew, and has not yet in this turn. */
	#renewsRefused(): boolean {
		return this.#options.accounts?.current !== undefined && !this.#renewedInTurn;
	}

	/**
	 * The account met its limit: it is set aside and the turn goes on with the next one; false when every account met
	 * its limit, and the turn stops with the time the first one serves again.
	 */
	async #nextAccount(accounts: AccountsInUse, message: string | undefined): Promise<boolean> {
		const met = accounts.current;
		if (met !== undefined) this.#limited.add(met.id);
		const move = await accounts.reached(this.#redact(message ?? ""), this.#limitUntil);
		if (move.moved) return true;
		this.#stopAtLimit(move.until ?? this.#limitUntil);
		return false;
	}

	/**
	 * Moves the turn to a new start of the program, on the account `prepare` makes ready, and goes on where it stopped:
	 * with "Continue." in the user's stead, which the chat shows as its own line, when the conversation as it opened
	 * again holds the input the agent took last; else with that input itself, once. Once around the accounts in a turn.
	 */
	async #goOn(program: Agent, accounts: AccountsInUse, prepare: () => Promise<boolean>): Promise<void> {
		this.#moving = true;
		try {
			if (!(await prepare())) return;
			const next = await this.#restart(program);
			const account = accounts.current;
			if (account !== undefined && this.#limited.has(account.id)) return this.#stopAtLimit(this.#limitUntil);
			const last = this.#lastTaken;
			const known = last && this.#opened ? holdsInput(this.#opened, last) : undefined;
			// Where the conversation cannot tell, the user does; only absence told sends the input again.
			const held = known ?? (last && (await this.#askHolds(last.input)));
			if (!last || held === undefined || (!held && this.#resent)) {
				this.#problem = `${next.name} went on with ${account?.label ?? "its own sign-in"} without your last message: send it again if its answer lacks it.`;
				return this.#turnOver();
			}
			const input: AgentInput = held ? { id: crypto.randomUUID(), text: CONTINUE } : last.input;
			const went = await this.#serial(async () => {
				// The user may have stopped the agent meanwhile: then nothing goes.
				if (this.#held || this.#program !== next) return false;
				this.#steps.close();
				this.sessionManager.appendCustomMessageEntry(
					AGENT_ACCOUNT_ENTRY,
					`Went on with ${account?.label ?? "its own sign-in"}`,
					true,
					{ account: account?.label, ...(held && { input: input.id }) },
					"agent",
					undefined,
					true,
				);
				await this.#durable();
				this.#resent = !held;
				this.#own.set(input.id, input);
				this.#turn = { id: undefined };
				return true;
			});
			if (!went) return this.#turnOver();
			await next.prompt(input);
		} catch (error) {
			this.#turnOver();
			if (this.#program && !this.#held) this.#emit({ type: "notice", level: "error", message: String(error) });
		} finally {
			this.#moving = false;
		}
		void this.#pump();
	}

	/**
	 * Whether the conversation on the next account holds `input`, as the user tells where nothing else does: true for
	 * "it arrived", false to send it again, undefined while nobody answers.
	 */
	async #askHolds(input: AgentInput): Promise<boolean | undefined> {
		const asking = new AbortController();
		const key = `holds-${input.id}`;
		this.#asking.set(key, asking);
		try {
			const answer = await this.#options.dialogs
				.doubt(queueChipText(userMessage(input, input.id, undefined)), asking.signal)
				.catch(() => undefined);
			return answer === undefined ? undefined : answer === "arrived";
		} finally {
			this.#asking.delete(key);
		}
	}

	/** Every account met its limit in this turn: the session stops, telling when the first one serves again. */
	#stopAtLimit(until: number | undefined): void {
		const when = until === undefined ? "" : `; the first serves again at ${new Date(until).toLocaleString()}`;
		const problem = `Every account met its limit${when}.`;
		this.#steps.close();
		this.sessionManager.appendCustomMessageEntry(AGENT_ACCOUNT_ENTRY, problem, true, { until }, "agent", undefined, true);
		this.#turnOver();
		this.#problem = problem;
		this.#statusChanged();
	}

	/** Starts the program again, on the conversation it had; the old one is heard no more. */
	async #restart(program: Agent): Promise<Agent> {
		this.#left.add(program);
		if (this.#program === program) this.#program = undefined;
		await program.close();
		return this.#agent();
	}

	/** Renews the token shortly before it runs out, between two turns. */
	#renewLater(): void {
		clearTimeout(this.#renewal);
		const at = this.#options.accounts?.renewAt;
		if (at === undefined) return;
		this.#renewal = setTimeout(() => {
			if (this.#turn || this.#moving || !this.#program) this.#renewDue = true;
			else void this.#renewNow(this.#program);
		}, Math.max(0, at - Date.now()));
		this.#renewal.unref();
	}

	async #renewNow(program: Agent): Promise<void> {
		const accounts = this.#options.accounts;
		if (!accounts) return;
		this.#renewDue = false;
		this.#moving = true;
		try {
			accounts.renew(false);
			await this.#restart(program);
		} catch {
			// The program did not start: #agent told why, and the next message starts it again.
		} finally {
			this.#moving = false;
		}
		void this.#pump();
	}

	#exited(program: Agent, error: string | undefined): void {
		if (this.#program !== program) return;
		this.#program = undefined;
		const problem = error ?? `${program.name} ended`;
		if (this.#turn) this.#turnEnded("failed", problem);
		this.#fault(`${problem}. It starts again with the next message.`);
	}

	/** Notes the agent's conversation, on disk before anything goes to it: a crash then finds it again. */
	async #record(): Promise<void> {
		const conversation = this.#conversation;
		if (conversation === undefined) return;
		const record: AgentSessionRecord = {
			agent: this.kind,
			conversation,
			model: this.#settings.model,
			effort: this.#settings.effort,
		};
		this.sessionManager.appendCustomEntry(AGENT_SESSION_ENTRY, record);
		await this.#durable();
	}

	#lineChanged(): void {
		this.taken.check();
		this.#statusChanged();
	}

	/** The status changed: every client reads it anew. */
	#statusChanged(): void {
		for (const listener of this.#statusListeners) listener();
	}

	#emit(event: AgentSessionEvent): void {
		const told = event.type === "notice" ? { ...event, message: this.#redact(event.message) } : event;
		for (const listener of this.#listeners) listener(told);
	}

	/** The tokens the session handed the program: nothing it writes or tells holds one. */
	#secrets(): readonly string[] {
		return this.#options.accounts?.secrets ?? [];
	}

	#redact(text: string): string {
		return cutText(text, this.#secrets());
	}

	/** Writes `message` in the transcript, without the handed tokens. */
	#append(message: UserMessage | AssistantMessage | ToolResultMessage): void {
		this.sessionManager.appendMessage(cutMessage(message, this.#secrets()));
	}
}

function userWords(message: UserMessage): string {
	if (typeof message.content === "string") return message.content;
	return message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
}

function userMessage(input: AgentInput, submission: string | undefined, sentBy: string | undefined): UserMessage {
	return {
		role: "user",
		content: userContent(input.text, input.images),
		...(submission !== undefined && { submission }),
		...(sentBy !== undefined && { sentBy }),
		timestamp: Date.now(),
	};
}

function subagentEnd(status: "done" | "failed" | "stopped"): StepEnd {
	if (status === "done") return { reason: "stop" };
	if (status === "stopped") return { reason: "aborted" };
	return { reason: "error", message: "The subagent failed" };
}

const EFFORT_LEVELS: readonly ConfiguredThinkingLevel[] = [
	ThinkingLevel.Minimal,
	ThinkingLevel.Low,
	ThinkingLevel.Medium,
	ThinkingLevel.High,
	ThinkingLevel.XHigh,
	ThinkingLevel.Max,
];

/** An effort as omp's status names it; one omp has no name for is not shown there. */
function thinkingLevel(effort: string | undefined): ConfiguredThinkingLevel | undefined {
	return EFFORT_LEVELS.find(level => level === effort);
}

function todoPhases(todos: readonly TodoItem[]): TodoPhase[] {
	if (todos.length === 0) return [];
	return [{ name: "Plan", tasks: todos.map(todo => ({ content: todo.text, status: todo.status })) }];
}

/** The last record of the agent and its conversation in the transcript. */
function lastRecord(entries: readonly SessionEntry[]): AgentSessionRecord | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type !== "custom" || entry.customType !== AGENT_SESSION_ENTRY) continue;
		const data = entry.data;
		if (!isRecord(data) || typeof data.agent !== "string" || typeof data.conversation !== "string") continue;
		return {
			agent: data.agent,
			conversation: data.conversation,
			model: typeof data.model === "string" ? data.model : undefined,
			effort: typeof data.effort === "string" ? data.effort : undefined,
		};
	}
	return undefined;
}

/** An input of the conversation as the transcript has it: a user message, or one the session sent itself. */
/**
 * The held inputs the record lacks, each with its place where the program counts: those after the last one both know,
 * by id where the program keeps ids, else by the program's own place. Undefined when nothing places them.
 */
function freshInputs(
	held: readonly HeldInput[],
	from: number | undefined,
	record: Agreed,
): { input: HeldInput; position?: number }[] | undefined {
	const placed = held.map((input, index) => ({ input, ...(from !== undefined && { position: from + index }) }));
	const last = held.findLastIndex(input => input.id !== undefined && record.ids.has(input.id));
	if (last >= 0) return placed.slice(last + 1);
	if (from !== undefined) return placed.filter(({ position }) => position !== undefined && position > (record.position ?? -1));
	return record.ids.size === 0 && record.position === undefined ? placed : undefined;
}

/**
 * Whether the conversation holds the input the record knows the program took last: by its id, else by its place;
 * undefined when nothing tells.
 */
function holdsInput(opened: AgentConversation, last: { id: string; position?: number }): boolean | undefined {
	const held = opened.inputs;
	if (!held) return undefined;
	if (held.some(input => input.id === last.id)) return true;
	if (last.position !== undefined && opened.inputsFrom !== undefined) return opened.inputsFrom + held.length > last.position;
	// A program that keeps ids, or a conversation told whole that holds no input at all, lacks it.
	if (held.some(input => input.id !== undefined) || (opened.inputsFrom === 0 && held.length === 0)) return false;
	return undefined;
}

/** Whether a held input without a number has the words and pictures of `input`. */
function sameInput(held: HeldInput, input: AgentInput): boolean {
	return held.text === input.text && (held.images ?? 0) === (input.images?.length ?? 0);
}

function waitingOf(message: LineMessage): Waiting {
	const input: AgentInput = { id: message.id, text: message.text, images: message.images };
	return {
		input,
		kind: message.kind,
		submission: message.submission,
		sentBy: message.sentBy,
		// Its entry carries its number, the client's or the session's own: the number settles its way (see line.ts).
		message: userMessage(input, message.id, message.sentBy),
	};
}
