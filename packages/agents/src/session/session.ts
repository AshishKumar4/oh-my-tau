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
import { Delivery, type Submission, type Turn } from "./delivery";
import { cutMessage, cutText } from "./secrets";
import { modelPicker, sessionStatus, todoPhases } from "./status";
import { Subagents } from "./subagents";
import { Steps, stepEnd } from "./steps";

/** The custom entry that names the agent and its conversation; the last one holds. */
export const AGENT_SESSION_ENTRY = "agent-session";

/** The line in the chat that tells the session moved the turn to another account, or stopped at the last one's limit. */
export const AGENT_ACCOUNT_ENTRY = "agent-account";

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

	/**
	 * Goes on in a copy of the conversation the copied transcript names, of what its program finished: the other
	 * session may run a turn of it now, and is not disturbed; what its line held stays there.
	 */
	async #fork(): Promise<void> {
		const source = this.#conversation;
		if (source === undefined) throw new Error("The copied session names no conversation of the agent");
		await this.#delivery.dropLine();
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
			capabilities: this.#capabilities,
			working: this.isWorking,
			compacting: this.#compacting,
			contextTokens: this.#contextTokens,
			contextWindow: this.#contextWindow,
			steering: this.#delivery.labels("steering"),
			followUp: this.#delivery.labels("followUp"),
			todos: this.#todos,
		});
	}

	/** The agent's models as the apps' picker lists them: its default first, the one in use marked. */
	modelPicker(query: string, limit: number): RpcModelPickerResult {
		return modelPicker(this.kind, this.#models, this.#settings, query, limit);
	}

	/** Takes a message into the line (see {@link Delivery.submit}); it is on disk when this settles. */
	submit(submission: Submission): Promise<void> {
		return this.#delivery.submit(submission);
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
		this.#turns.close();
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
		const opened = await program.open(this.#conversation, this.#settings);
		if (this.#closed) {
			await program.close();
			throw new Error("The session ended");
		}
		this.#program = program;
		this.#capabilities = program.capabilities;
		this.#problem = undefined;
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
		if (isNew) await this.#record();
		await this.#delivery.serial(() => this.#delivery.reconcile(opened));
		this.#emit({ type: "model_changed" });
		return program;
	}

	/** Whether the line may go to the agent now. */
	#sends(): boolean {
		return this.#delivery.sends && !this.#turns.moving && !this.#closed;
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
					// Each turn runs on the account the store serves for it now.
					const serves = await this.#turns.admit(program);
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
			case "input":
				return this.#delivery.took(event.id, event.position);
			case "user_message":
				this.#steps.write(event);
				this.#delivery.typed(event.position);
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

	#turnEnded(reason: TurnEndReason, error: string | undefined): void {
		this.#steps.end(stepEnd(reason, error));
		for (const asking of this.#asking.values()) asking.abort();
		if (!this.#turns.goesOn(reason, error)) this.#turnOver();
	}

	/** The turn is over for good: the apps show the session idle, and what waits goes. */
	#turnOver(): void {
		this.#turn = undefined;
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
