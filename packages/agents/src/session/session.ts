/**
 * The session of another agent: one conversation of the agent, kept in omp's transcript and served to omp's apps as
 * an omp session is. The user's messages wait in one line and go to the agent one at a time, each once: a message is
 * never lost and never sent twice, also across a crash of this process or of the program (see {@link Session.start}).
 * Every message is known by its number, never by its words: the client's, or one of the session's own.
 */
import type { AgentMessage, CompactionResult } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import type { RpcModelPickerResult } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-model-picker";
import type { RpcFollowStatus } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { FollowedSession } from "@oh-my-pi/pi-coding-agent/remote/follower";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { messageLabel, TakenMessages } from "@oh-my-pi/pi-coding-agent/session/taken-messages";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type { AccountsInUse } from "../accounts/handover";
import { AccountTurns } from "../accounts/turns";
import type {
	Agent,
	AgentCapabilities,
	AgentCommand,
	AgentConversation,
	AgentEvent,
	AgentKind,
	AgentMode,
	AgentModel,
	AgentSettings,
	Question,
	TurnEndReason,
} from "../agent";
import { type TimedEvent, WentBack } from "../history";
import type { SavedSource } from "../saved";
import { Delivery, type Submission, type Turn } from "./delivery";
import { lastRead } from "./line";
import { Pauses } from "./pauses";
import type { Reading } from "./reading";
import { cutMessage, cutText } from "./secrets";
import { modelPicker, sessionStatus, todoPhases } from "./status";
import { Subagents } from "./subagents";
import { Steps, stepEnd } from "./steps";

/** The custom entry that names the agent and its conversation; the last one holds. */
export const AGENT_SESSION_ENTRY = "agent-session";

/** The line in the chat that tells the session moved the turn to another account, or stopped at the last one's limit. */
export const AGENT_ACCOUNT_ENTRY = "agent-account";

/** The line in the chat under a message the agent's program did not take: its words of why. */
export const AGENT_REFUSED_ENTRY = "agent-refused";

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
	 * Where the program keeps its conversations, to read back what happened in one outside the session: in the
	 * program's own window, or while a crash left it. Undefined where the program keeps none the session reads: then
	 * what the conversation holds is told by the inputs it opens with.
	 */
	readonly saved?: Pick<SavedSource, "history" | "cursor">;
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
	/** The way of the user's messages to the agent, and its record. */
	readonly #delivery: Delivery;
	/** The running turn; `steers` false once it refused a steer, which then goes as the next turn's. */
	#turn: Turn | undefined;
	/** The accounts of Omoi Agent in the turns. */
	readonly #turns: AccountTurns;
	/** The conversation as it last opened. */
	#opened: AgentConversation | undefined;
	/** Programs the session left for another start: what they say is not heard. */
	readonly #left = new WeakSet<Agent>();
	/** The try the program is at after it failed to reach its model; undefined while it is not retrying. */
	#retrying: number | undefined;
	#pumping = false;
	/**
	 * No turn ran since the session sat idle: before the next one, the session looks whether the user went on with the
	 * conversation in the program's own window.
	 */
	#idle = true;
	/** Why the session can only be read: its program cannot go on with the conversation. */
	#readOnly: string | undefined;
	/** The program's conversation could not be read: nothing goes to it until it can (see {@link #unreadable}). */
	#unread = false;
	readonly #readPauses = new Pauses();
	#readRetry: NodeJS.Timeout | undefined;
	#compacting = false;
	#contextTokens: number | undefined;
	#contextWindow: number | undefined;
	#todos: TodoPhase[] = [];
	#cost = 0;
	/** The agent's subagents, their rows and transcripts. */
	readonly subagents: Subagents;
	/** Who waits for the compaction the agent was asked for to end. */
	#compactions: PromiseWithResolvers<CompactionResult | undefined>[] = [];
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
			queued: () => this.#delivery.queued(),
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
		this.#delivery = new Delivery({
			sessionManager: this.sessionManager,
			taken: this.taken,
			steps: this.#steps,
			readBack: now =>
				new Steps(
					{ append: message => this.#append(message), emit: () => {}, streaming: () => {} },
					() => ({ provider: this.kind, model: this.#settings.model ?? this.kind }),
					now,
				),
			doubt: (label, signal) => options.dialogs.doubt(label, signal),
			program: () => this.#program,
			turn: () => this.#turn,
			setTurn: turn => {
				this.#turn = turn;
			},
			turnBegins: () => this.#turns.turnBegins(),
			changed: () => this.#lineChanged(),
			refused: problem => {
				this.#problem = this.#redact(problem);
			},
			refusedWith: words => {
				this.#steps.close();
				this.sessionManager.appendCustomMessageEntry(
					AGENT_REFUSED_ENTRY,
					this.#redact(words),
					true,
					undefined,
					"agent",
					undefined,
					true,
				);
			},
			written: () => this.#titleFromFirst(),
			closed: () => this.#closed,
			pump: () => void this.#pump(),
		});
		this.#turns = new AccountTurns({
			accounts: options.accounts,
			delivery: this.#delivery,
			doubt: (label, signal) => options.dialogs.doubt(label, signal),
			model: () => this.#settings.model,
			program: () => this.#program,
			working: () => this.#turn !== undefined,
			opened: () => this.#opened,
			restart: program => this.#restart(program),
			problem: problem => {
				this.#problem = this.#redact(problem);
				this.#statusChanged();
			},
			redact: text => this.#redact(text),
			mark: (text, details) => {
				this.#steps.close();
				this.sessionManager.appendCustomMessageEntry(
					AGENT_ACCOUNT_ENTRY,
					text,
					true,
					details,
					"agent",
					undefined,
					true,
				);
			},
			begin: () => {
				this.#turn = { id: undefined };
			},
			turnOver: () => this.#turnOver(),
			notice: message => this.#emit({ type: "notice", level: "error", message }),
			pump: () => void this.#pump(),
		});
		this.subagents = new Subagents({
			root: () => this.sessionManager.getSessionFile(),
			cwd: () => this.sessionManager.getCwd(),
			origin: model => ({ provider: this.kind, model: model ?? this.#settings.model ?? this.kind }),
			write: message => cutMessage(message, this.#secrets()),
			keep: text => this.#redact(text),
		});
		const record = sessionRecord(this.sessionManager.getEntriesView());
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
		this.#delivery.restore();
		this.#titleFromFirst();
		await this.#agent().catch(() => undefined);
		this.#delivery.recover();
		void this.#pump();
	}

	/** Asks the user of each message in doubt that nobody is asked of now: as a client comes, too. */
	askDoubts(): void {
		this.#delivery.askDoubts();
	}

	/** Settles once what was outstanding at the start is settled: no client is served before. */
	get ready(): Promise<void> {
		return this.#delivery.ready;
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
		return this.#delivery.waitingMessages();
	}

	getSessionStatsWithoutAiu(): { cost: number } {
		return { cost: this.#cost };
	}

	/** What a client shows of the session around its transcript. */
	status(): RpcFollowStatus {
		return sessionStatus({
			kind: this.kind,
			sessionId: this.sessionManager.getSessionId(),
			title: this.sessionManager.getSessionName(),
			cwd: this.sessionManager.getCwd(),
			settings: this.#settings,
			models: this.#models,
			// A session that can only be read offers nothing that writes.
			capabilities: this.#readOnly === undefined ? this.#capabilities : undefined,
			working: this.isWorking,
			compacting: this.#compacting,
			contextTokens: this.#contextTokens,
			contextWindow: this.#contextWindow,
			steering: this.#delivery.labels("steering"),
			followUp: this.#delivery.labels("followUp"),
			todos: this.#todos,
			problem: this.#problem,
		});
	}

	/** The agent's models as the apps' picker lists them: its default first, the one in use marked. */
	modelPicker(query: string, limit: number): RpcModelPickerResult {
		return modelPicker(this.kind, this.#models, this.#settings, query, limit);
	}

	/** Takes a message into the line (see {@link Delivery.submit}); it is on disk when this settles. */
	async submit(submission: Submission): Promise<void> {
		if (this.#readOnly !== undefined) throw new Error(this.#readOnly);
		await this.#delivery.submit(submission);
	}

	/** Changes a waiting numbered message where it stands; false once the agent has it. */
	edit(submission: string, text: string, images: readonly ImageContent[] | undefined): Promise<boolean> {
		return this.#delivery.edit(submission, text, images);
	}

	/** Takes a waiting numbered message out of the line: its words, or undefined once the agent has it. */
	remove(submission: string): Promise<{ text: string; images?: ImageContent[] } | undefined> {
		return this.#delivery.remove(submission);
	}

	/**
	 * Stops the running turn. What waits stays in line and goes with the user's next message, across a restart too;
	 * nothing the session was about to send goes.
	 */
	async abort(): Promise<void> {
		const program = await this.#delivery.serial(async () => {
			await this.#delivery.hold();
			this.#statusChanged();
			return this.#turn ? this.#program : undefined;
		});
		await program?.stop();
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
		let program = await this.#agent();
		if (!program.capabilities.compact) throw new Error(`${program.name} does not compact on request`);
		// It is work on the account, as a turn is: outside a turn it passes what a turn passes before it begins.
		if (!this.#turn) {
			const ready = await this.#prepared(program);
			if (!ready) throw new Error(this.#problem ?? `${program.name} cannot compact now`);
			program = ready;
		}
		const done = Promise.withResolvers<CompactionResult | undefined>();
		// It may end before the program answered the request; the caller hears it then.
		done.promise.catch(() => {});
		this.#compactions.push(done);
		await program.compact().catch(error => {
			this.#compactions = this.#compactions.filter(waiting => waiting !== done);
			throw error;
		});
		return done.promise;
	}

	/** Whoever waits for a compaction that will not end hears why. */
	#compactionsEnd(why: string): void {
		this.#compacting = false;
		for (const waiting of this.#compactions.splice(0)) waiting.reject(new Error(why));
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
		this.#turns.close();
		clearTimeout(this.#readRetry);
		this.#compactionsEnd("The session ended before the agent finished compacting");
		for (const asking of this.#asking.values()) asking.abort();
		this.#delivery.stopAsking();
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
		if (this.#readOnly !== undefined) return Promise.reject(new Error(this.#readOnly));
		this.#starting ??= this.#open()
			.catch(error => {
				this.#fault(`${error instanceof Error ? error.message : String(error)}`);
				void this.#delivery.serial(() => this.#delivery.doubtWhatWasSent());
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
		if (this.#conversation !== undefined && !program.capabilities.resume) {
			// It cannot go on with the conversation it had: the session is there to be read, and takes no message.
			this.#left.add(program);
			await program.close();
			throw new Error(this.#onlyRead(program));
		}
		let opened: AgentConversation;
		try {
			opened = await program.open(this.#conversation, this.#settings);
			if (this.#closed) throw new Error("The session ended");
		} catch (error) {
			// A program that did not open the conversation runs on for nobody: it ends, and is heard no more.
			this.#left.add(program);
			await program.close().catch(closing => {
				logger.warn("The agent did not close", { error: this.#redact(String(closing)) });
			});
			throw error;
		}
		this.#program = program;
		this.#capabilities = program.capabilities;
		this.#problem = undefined;
		this.#statusChanged();
		this.#opened = opened;
		this.#turns.renewLater();
		const isNew = opened.id !== this.#conversation;
		if (isNew && this.#conversation !== undefined) {
			this.#emit({
				type: "notice",
				level: "warning",
				message: `${program.name} could not go on with its conversation and started a new one; it does not know what came before.`,
			});
		}
		this.#conversation = opened.id;
		this.#settings = {
			...this.#settings,
			model: opened.model ?? this.#settings.model,
			effort: opened.effort ?? this.#settings.effort,
		};
		if (program.capabilities.models) {
			this.#models = await program.models().catch(error => {
				logger.warn("The agent did not list its models", { error: this.#redact(String(error)) });
				return this.#models;
			});
		}
		if (isNew) {
			await this.#record();
			this.#delivery.readTo(opened.id);
		} else if (!sessionRecord(this.sessionManager.getEntriesView())) {
			// A conversation begun outside that the transcript does not name yet: it does from now on.
			await this.#record();
		}
		clearTimeout(this.#readRetry);
		this.#unread = false;
		let reading: Reading | undefined;
		try {
			reading = isNew
				? this.#options.saved && { events: [], all: false }
				: await this.#reading(program.name, opened.id);
		} catch (error) {
			this.#unreadable(program.name, error);
			this.#emit({ type: "model_changed" });
			return program;
		}
		await this.#delivery.serial(() => this.#delivery.reconcile(opened, reading));
		this.#readPauses.reset();
		this.#emit({ type: "model_changed" });
		return program;
	}

	/**
	 * The program's saved conversation after what the transcript last read of it, as its history tells it: read where
	 * something was on its way, or where it stands elsewhere than the transcript last read it to; else nothing new.
	 * Where the user went back in the program's own window, all of it. Undefined where the program keeps none the
	 * session reads. It throws where it could not be read, or where it ends could not be told for sure.
	 */
	async #reading(name: string, conversation: string): Promise<Reading | undefined> {
		const saved = this.#options.saved;
		if (!saved) return undefined;
		const cwd = this.sessionManager.getCwd();
		const after = lastRead(this.sessionManager.getBranch(), conversation)?.cursor;
		if (!this.#delivery.unsettled && (await saved.cursor(conversation, cwd)) === after)
			return { events: [], all: false };
		const read = async (from: string | undefined) => {
			const told: TimedEvent[] = [];
			for await (const event of saved.history(conversation, cwd, from)) told.push(event);
			return told;
		};
		try {
			return { events: await read(after), all: false };
		} catch (error) {
			if (!(error instanceof WentBack)) throw error;
			// The user went back in the program's own window: all of it is compared with what the transcript holds.
			this.#emit({
				type: "notice",
				level: "warning",
				message: `${name}'s conversation went back before what this session holds of it: what it holds now comes in after it.`,
			});
			return { events: await read(undefined), all: true };
		}
	}

	/**
	 * The program's conversation could not be read, or where it ends not told for sure: nothing goes to the program,
	 * which may hold it otherwise than its file, and no cursor moves, until a reading succeeds. The session tells why,
	 * and reads again after a pause that grows.
	 */
	#unreadable(name: string, error: unknown): void {
		this.#unread = true;
		const pause = this.#readPauses.next();
		this.#problem = this.#redact(
			`What happened in ${name}'s own window could not be read (${error instanceof Error ? error.message : String(error)}): nothing goes to it until it can; reading again in ${Math.round(pause / 1000)} s.`,
		);
		this.#statusChanged();
		clearTimeout(this.#readRetry);
		this.#readRetry = setTimeout(() => void this.#readAgain(), pause);
		this.#readRetry.unref();
	}

	async #readAgain(): Promise<void> {
		const program = this.#program;
		// A program that ended reads its conversation as it starts again.
		if (!program || this.#closed) return;
		if (await this.#caughtUp(program).catch(() => undefined)) void this.#pump();
	}

	/**
	 * Before work on the account, a turn or a compaction: what happened in the program's own window since the session
	 * sat idle comes in first, and the store is asked which account serves it. Undefined where it cannot go now: the
	 * session's problem tells why.
	 */
	async #prepared(program: Agent): Promise<Agent | undefined> {
		const ready = this.#idle || this.#unread ? await this.#caughtUp(program) : program;
		return ready && this.#turns.admit(ready);
	}

	/**
	 * Where the user went on with the conversation in the program's own window, what happened there comes in, and the
	 * program starts again on the conversation as it is now, so that it goes on from there. Never in the middle of a
	 * turn. Undefined where it could not be read: nothing goes to the program then.
	 */
	async #caughtUp(program: Agent): Promise<Agent | undefined> {
		const conversation = this.#conversation;
		const opened = this.#opened;
		if (conversation === undefined || !opened) return program;
		let reading: Reading | undefined;
		try {
			reading = await this.#reading(program.name, conversation);
		} catch (error) {
			this.#unreadable(program.name, error);
			return undefined;
		}
		this.#idle = false;
		if (this.#unread) {
			this.#unread = false;
			this.#readPauses.reset();
			this.#problem = undefined;
			this.#statusChanged();
		}
		if (!reading) return program;
		// A reading that holds nothing new settles what was on its way all the same.
		await this.#delivery.serial(() => this.#delivery.reconcile(opened, reading));
		// The program holds the conversation as it opened it: a turn that came in is news to it.
		return reading.events.some(({ event }) => event.type === "turn_end") ? this.#restart(program) : program;
	}

	/** Whether the line may go to the agent now. */
	#sends(): boolean {
		return this.#delivery.sends && !this.#turns.moving && !this.#unread && !this.#closed;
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
				let program = this.#program ?? (this.#delivery.needed ? await this.#agent() : undefined);
				if (!program) return;
				if (!this.#turn && this.#delivery.waiting) {
					// Each turn runs on the conversation as it is now, and on the account the store serves for it.
					const serves = await this.#prepared(program);
					if (serves === undefined) return;
					program = serves;
				}
				const going = program;
				const sent = await this.#delivery.serial(() => this.#delivery.next(going, this.#sends()));
				if (!sent) return;
				await this.#delivery.sent(going, sent);
			}
		} catch {
			// The program did not start: #agent told why. The line waits for the next message.
		} finally {
			this.#pumping = false;
		}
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
			void this.name(messageLabel(words), "auto");
			return;
		}
	}

	/**
	 * Names the session. The name's entry reaches the file on a path of its own, after whatever is written meanwhile:
	 * where something was, the file is written anew in order, or a reload would leave that out of the conversation.
	 */
	async name(title: string, source: "auto" | "user"): Promise<boolean> {
		const naming = this.sessionManager.setSessionName(title, source);
		const entry = this.sessionManager.getLeafId();
		const named = await naming;
		if (named && this.sessionManager.getLeafId() !== entry) await this.sessionManager.rewriteEntries();
		return named;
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
			case "input":
				return this.#delivery.took(event.id, event.position, event.entry);
			case "input_entry":
				return this.#delivery.named(event.id, event.entry);
			case "user_message":
				this.#steps.write(event);
				this.#delivery.typed(event.position, event.entry);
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
				if (event.subagent !== undefined) this.subagents.tool(event.subagent, event.tool);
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
				return this.#ask(
					program,
					event.request,
					signal => this.#options.dialogs.question(event.questions, signal),
					answers => (answers ? { type: "answers", answers } : { type: "cancel" }),
				);
			case "permission":
				if (this.#settings.mode.approval === "yolo" && event.action !== "plan") {
					program.answer(event.request, { type: "allow", always: false });
					return;
				}
				return this.#ask(
					program,
					event.request,
					signal => this.#options.dialogs.permission(event, signal),
					answer =>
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
			case "subagent_start":
			case "subagent_progress":
			case "subagent_end":
				return this.subagents.tell(event);
			case "limits":
				return;
			case "rate_limited":
				this.#turns.rateLimited(event.until);
				this.#emit({ type: "notice", level: "warning", message: event.message });
				return;
			case "signed_out":
				// A token the provider refused in a turn is renewed first; the turn's end tells if that fails.
				if (this.#turn && this.#turns.renewsRefused()) return;
				return this.#fault(event.message);
			case "commands":
				for (const listener of this.#commandListeners) listener();
				return;
			case "title":
				if (event.title !== this.sessionManager.getSessionName()) void this.name(this.#redact(event.title), "auto");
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
				return this.#turnEnded(event.reason, event.error, event.cursor);
			case "exit":
				return this.#exited(program, event.error);
		}
	}

	/** Where the work of `subagent` is written: the session's own steps, or the subagent's transcript. */
	#stepsOf(
		subagent: string | undefined,
	): Pick<Steps, "text" | "thinking" | "toolStart" | "toolOutput" | "toolEnd"> | undefined {
		return subagent === undefined ? this.#steps : this.subagents.steps(subagent);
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

	/** `cursor`: where the program's saved conversation stands now, which the transcript holds through. */
	#turnEnded(reason: TurnEndReason, error: string | undefined, cursor?: string): void {
		this.#steps.end(stepEnd(reason, error));
		if (cursor !== undefined && this.#conversation !== undefined) this.#delivery.readTo(this.#conversation, cursor);
		for (const asking of this.#asking.values()) asking.abort();
		if (!this.#turns.goesOn(reason, error)) this.#turnOver();
	}

	/** The turn is over for good: the apps show the session idle, and what waits goes. */
	#turnOver(): void {
		this.#turn = undefined;
		// What waits goes on at once; a message that comes later may find the conversation gone on outside.
		this.#idle = !this.#delivery.waiting;
		this.#emit({ type: "agent_end", messages: [] });
		this.#statusChanged();
		if (!this.#turns.renewIfDue()) void this.#pump();
	}

	/** Starts the program again, on the conversation it had; the old one is heard no more. */
	async #restart(program: Agent): Promise<Agent> {
		this.#left.add(program);
		if (this.#program === program) this.#program = undefined;
		await program.close();
		return this.#agent();
	}

	#exited(program: Agent, error: string | undefined): void {
		if (this.#program !== program) return;
		this.#program = undefined;
		const problem = error ?? `${program.name} ended`;
		this.#compactionsEnd(`${program.name} ended before it finished compacting`);
		// Its next start reads the conversation anew.
		clearTimeout(this.#readRetry);
		this.#unread = false;
		if (this.#turn) this.#turnEnded("failed", problem);
		// One that cannot go on with its conversation ends the session's messages with it, before any more is taken.
		if (this.#conversation !== undefined && !program.capabilities.resume) {
			this.#fault(`${problem}. ${this.#onlyRead(program)}`);
			return;
		}
		this.#fault(`${problem}. It starts again with the next message.`);
	}

	/** The session can only be read from now on: `program` cannot go on with the conversation. Tells why. */
	#onlyRead(program: Agent): string {
		this.#readOnly = `${program.name} cannot go on with a conversation it had before, so this session can be read but takes no more messages.`;
		return this.#readOnly;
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
		await this.#delivery.durable();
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

/** The last record of the agent and its conversation in the transcript. */
export function sessionRecord(entries: readonly SessionEntry[]): AgentSessionRecord | undefined {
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
