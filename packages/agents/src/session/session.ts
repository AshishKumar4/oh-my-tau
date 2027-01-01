/**
 * The session of another agent: one conversation of the agent, kept in omp's transcript and served to omp's apps as
 * an omp session is. The user's messages wait in one line and go to the agent one at a time, each once: a message is
 * never lost and never sent twice, also across a crash of this process or of the program (see {@link Session.start}).
 */
import { type AgentMessage, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, UserMessage } from "@oh-my-pi/pi-ai";
import type { RpcModelPickerResult } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-model-picker";
import type { RpcFollowAgent, RpcFollowStatus } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { FollowedSession } from "@oh-my-pi/pi-coding-agent/remote/follower";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { queueChipText } from "@oh-my-pi/pi-coding-agent/session/queued-messages";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { submissionOf, TakenMessages } from "@oh-my-pi/pi-coding-agent/session/taken-messages";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type { AccountsInUse } from "../accounts/handover";
import type {
	Agent,
	AgentCapabilities,
	AgentCommand,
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
import { type StepEnd, Steps } from "./steps";

/** The custom entry that names the agent and its conversation; the last one holds. */
export const AGENT_SESSION_ENTRY = "agent-session";

/** The line in the chat that tells the session moved the turn to another account, or stopped at the last one's limit. */
export const AGENT_ACCOUNT_ENTRY = "agent-account";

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
}

/** A message that waits for the agent, or is on its way there. */
interface Waiting {
	readonly input: AgentInput;
	readonly kind: "steering" | "followUp";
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
	 * Words the conversation holds that a crash kept from the transcript, where the program tells no ids: a numbered
	 * message sent again with the same words is in the conversation already.
	 */
	#arrived: string[] = [];
	#turn: { id: string | undefined } | undefined;
	/** What the running turn was given: the input it began with and those that steered it. */
	#turnInputs: AgentInput[] = [];
	/** The accounts that met their limit in the running turn: the session goes around them once. */
	readonly #limited = new Set<string>();
	/** The token ran out in the running turn and was renewed: once a turn. */
	#renewedInTurn = false;
	/** When the limit the program told of last ends, epoch ms. */
	#limitUntil: number | undefined;
	/** The inputs the conversation held when it last opened. */
	#heldInputs: readonly HeldInput[] | undefined;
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
	/** The user stopped the agent: what waits goes with their next message. */
	#held = false;
	#compacting = false;
	#contextTokens: number | undefined;
	#contextWindow: number | undefined;
	#todos: TodoPhase[] = [];
	#cost = 0;
	readonly #subagents = new Map<string, RpcFollowAgent>();
	readonly #asking = new Map<string, AbortController>();
	#closed = false;
	readonly #statusListeners = new Set<() => void>();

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
			],
			keepsFile: true,
		});
		this.sessionManager.onEntryAppended(entry => this.taken.written(entry));
		this.#steps = new Steps(
			{
				append: message => this.sessionManager.appendMessage(message),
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
	 * Starts the program and opens the conversation: a new one, or the one the transcript names. Messages a crash left
	 * on their way are settled by what the conversation holds: one it holds is written, one it lacks waits in line
	 * again, and where the program tells nothing the user decides. A program that does not start leaves the session as
	 * it is, readable, with the reason as its {@link problem}; the next message starts it again.
	 */
	async start(): Promise<void> {
		await this.#agent().catch(() => undefined);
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

	onStatusChanged(listener: () => void): () => void {
		this.#statusListeners.add(listener);
		return () => this.#statusListeners.delete(listener);
	}

	/** One conversation for the life of the process: it never changes. */
	registerSessionChangeCallback(_callback: () => void): () => void {
		return () => {};
	}

	getWaitingMessages(): { message: AgentMessage; kind: "steering" | "followUp" }[] {
		return this.#line.map(({ message, kind }) => ({ message, kind }));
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
		const controls: [string, boolean][] = [
			["compact", can.compact],
			["fork", can.fork],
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
	 * Takes a message into the line; it goes to the agent as soon as the agent can take it. A numbered one is taken
	 * once: one the session has, in the line, on its way or in the transcript, is not taken again.
	 */
	submit(submission: Submission): void {
		if (submission.submission !== undefined) {
			if (this.taken.knows(submission.submission)) return;
			const arrived = this.#arrived.indexOf(submission.text);
			if (arrived >= 0) {
				this.#arrived.splice(arrived, 1);
				return;
			}
		}
		const id = submission.submission ?? crypto.randomUUID();
		const input: AgentInput = { id, text: submission.text, images: submission.images };
		const waiting: Waiting = {
			input,
			kind: submission.behavior === "steer" ? "steering" : "followUp",
			submission: submission.submission,
			sentBy: submission.sentBy,
			message: userMessage(input, submission.submission, submission.sentBy),
		};
		if (submission.submission !== undefined) {
			const release = this.taken.take(submission.submission, submission.text);
			this.#line.push(waiting);
			release();
		} else {
			this.#line.push(waiting);
		}
		this.#held = false;
		this.#lineChanged();
		void this.#pump();
	}

	/** Changes a waiting numbered message where it stands (CONTRACT 3e); false once the agent has it. */
	edit(submission: string, text: string, images: readonly ImageContent[] | undefined): boolean {
		const waiting = this.#line.find(item => item.submission === submission);
		if (!waiting) return false;
		const input: AgentInput = { id: waiting.input.id, text, images: images ?? waiting.input.images };
		const replaced: Waiting = { ...waiting, input, message: userMessage(input, submission, waiting.sentBy) };
		this.#line = this.#line.map(item => (item === waiting ? replaced : item));
		this.taken.relabel(submission, text);
		this.#lineChanged();
		return true;
	}

	/** Takes a waiting numbered message out of the line (CONTRACT 3e): its words, or undefined once the agent has it. */
	remove(submission: string): { text: string; images?: ImageContent[] } | undefined {
		const waiting = this.#line.find(item => item.submission === submission);
		if (!waiting) return undefined;
		this.#line = this.#line.filter(item => item !== waiting);
		this.taken.check();
		this.#lineChanged();
		return { text: waiting.input.text, images: waiting.input.images ? [...waiting.input.images] : undefined };
	}

	/** Stops the running turn. What waits stays in line and goes with the user's next message. */
	async abort(): Promise<void> {
		this.#held = true;
		const program = this.#program;
		if (program && this.#turn) await program.stop();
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

	/** Asks the agent to compact its conversation now. */
	async compact(): Promise<void> {
		const program = await this.#agent();
		if (!program.capabilities.compact) throw new Error(`${program.name} does not compact on request`);
		await program.compact();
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
		for (const asking of this.#asking.values()) asking.abort();
		const program = this.#program;
		this.#program = undefined;
		await program?.close();
	}

	async #configure(settings: AgentSettings): Promise<void> {
		this.#settings = settings;
		await (await this.#agent()).configure(settings);
		this.#record();
		this.#emit({ type: "model_changed" });
	}

	/** The program, started and on the conversation; started again after it ended. */
	#agent(): Promise<Agent> {
		if (this.#program) return Promise.resolve(this.#program);
		this.#starting ??= this.#open()
			.catch(error => {
				this.#fault(`${error instanceof Error ? error.message : String(error)}`);
				throw error;
			})
			.finally(() => {
				this.#starting = undefined;
			});
		return this.#starting;
	}

	/** The program does not run: the session tells why, in its status and in the chat, until it runs again. */
	#fault(problem: string): void {
		this.#problem = problem;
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
		this.#heldInputs = opened.inputs;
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
				logger.warn("The agent did not list its models", { error: String(error) });
				return this.#models;
			});
		}
		if (isNew) this.#record();
		this.#reconcile(opened.inputs);
		this.#emit({ type: "model_changed" });
		return program;
	}

	/**
	 * What a crash left between the agent taking a message and the transcript noting it. The conversation's last inputs
	 * that the transcript's last user messages lack are written now; a message on its way when the program ended is
	 * written when the conversation holds it, and waits in line again when it does not. Where the program tells
	 * nothing, it leaves `taken` without an entry and the user decides.
	 */
	#reconcile(held: readonly HeldInput[] | undefined): void {
		const written = new Set<string>();
		const branch = this.sessionManager.getBranch();
		const own = ownInputs(branch);
		const theirs = held?.filter(input => input.id === undefined || !own.has(input.id));
		for (const input of theirs ? unnoted(theirs, branch) : []) {
			const doubt = this.#inDoubt.find(({ waiting }) => waiting.input.id === input.id);
			if (doubt) {
				this.#write(doubt.waiting);
			} else {
				this.#steps.close();
				this.sessionManager.appendMessage({
					role: "user",
					content: input.text,
					...(input.id !== undefined && { submission: input.id }),
					timestamp: Date.now(),
				});
				if (input.id === undefined) this.#arrived.push(input.text);
			}
			if (input.id !== undefined) written.add(input.id);
		}
		const doubts = this.#inDoubt;
		this.#inDoubt = [];
		for (const doubt of doubts) {
			const { input } = doubt.waiting;
			const arrived = written.has(input.id) || held?.some(item => item.id === undefined && item.text === input.text);
			if (!arrived && held) this.#line.unshift(doubt.waiting);
			doubt.release();
		}
		if (doubts.length > 0) this.#lineChanged();
	}

	/** Sends what waits, one at a time: a turn's first input when none runs, else steering where the agent takes it. */
	async #pump(): Promise<void> {
		if (this.#pumping || this.#closed) return;
		this.#pumping = true;
		try {
			for (;;) {
				if (this.#moving || (this.#held && !this.#turn)) return;
				const needed = this.#line.length > 0 || this.#inDoubt.length > 0;
				const program = this.#program ?? (needed ? await this.#agent() : undefined);
				if (!program) return;
				const steers = this.#turn !== undefined;
				if (steers && !program.capabilities.steer) return;
				const waiting = steers ? this.#line.find(item => item.kind === "steering") : this.#line[0];
				if (!waiting) return;
				await this.#send(program, waiting, steers);
			}
		} catch {
			// The program did not start: #agent told why. The line waits for the next message.
		} finally {
			this.#pumping = false;
		}
	}

	async #send(program: Agent, waiting: Waiting, steers: boolean): Promise<void> {
		const release = this.taken.hold(waiting.submission);
		this.#line = this.#line.filter(item => item !== waiting);
		this.#sending.set(waiting.input.id, { waiting, release });
		this.#lineChanged();
		if (!steers) {
			this.#turn = { id: undefined };
			this.#turnInputs = [];
			this.#limited.clear();
			this.#renewedInTurn = false;
		}
		let error: unknown;
		try {
			if (steers) await program.steer(waiting.input);
			else await program.prompt(waiting.input);
		} catch (failure) {
			error = failure;
		}
		const unsent = this.#sending.get(waiting.input.id);
		if (!unsent) return;
		this.#sending.delete(waiting.input.id);
		if (this.#program !== program) {
			// The program ended while it had the message: whether it arrived is read when the conversation opens again.
			this.#inDoubt.push(unsent);
			return;
		}
		// Not taken: it waits again where it stood.
		this.#line.unshift(waiting);
		unsent.release();
		if (!steers && this.#turn?.id === undefined) this.#turn = undefined;
		this.#lineChanged();
		if (error !== undefined) {
			this.#emit({ type: "notice", level: "error", message: `The agent did not take the message: ${String(error)}` });
			this.#held = true;
		}
	}

	/** The agent took `waiting`: its entry goes after what the agent wrote before it. */
	#write(waiting: Waiting): void {
		this.#steps.close();
		this.sessionManager.appendMessage({ ...waiting.message, timestamp: Date.now() });
	}

	#onEvent(program: Agent, event: AgentEvent): void {
		// A program this session left says nothing more.
		if (this.#left.has(program) || (this.#program !== undefined && this.#program !== program)) return;
		try {
			this.#handle(program, event);
		} catch (error) {
			logger.warn("An agent event was not handled", { type: event.type, error: String(error) });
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
				if (!sent) return;
				this.#sending.delete(event.id);
				this.#turnInputs.push(sent.waiting.input);
				this.#write(sent.waiting);
				sent.release();
				return;
			}
			case "user_message":
				this.#steps.close();
				this.sessionManager.appendMessage({
					role: "user",
					content: userContent(event.text, event.images),
					timestamp: Date.now(),
				});
				return;
			case "text":
				if (event.subagent === undefined) this.#steps.text(event.delta);
				return;
			case "thinking":
				if (event.subagent === undefined) this.#steps.thinking(event.delta);
				return;
			case "tool_start":
				if (event.subagent !== undefined) return this.#subagentTool(event.subagent, event.tool);
				this.#steps.toolStart(event.call, event);
				return;
			case "tool_output":
				if (event.subagent === undefined) this.#steps.toolOutput(event.call, event.delta);
				return;
			case "tool_end":
				if (event.subagent === undefined) this.#steps.toolEnd(event.call, event);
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
				this.#compacting = event.phase === "start";
				return this.#statusChanged();
			case "subagent_start":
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
			case "title":
				if (event.title !== this.sessionManager.getSessionName()) void this.sessionManager.setSessionName(event.title, "auto");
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
		if (met !== undefined) this.#limited.add(met);
		const move = await accounts.reached(message ?? "", this.#limitUntil);
		if (move.moved) return true;
		this.#stopAtLimit(move.until ?? this.#limitUntil);
		return false;
	}

	/**
	 * Moves the turn to a new start of the program, on the account `prepare` makes ready, and goes on where it stopped:
	 * with "Continue." when the conversation holds what the turn was given, else with what it lacks. Where the program
	 * does not tell what it holds, the turn ends there and the user decides.
	 */
	async #goOn(program: Agent, accounts: AccountsInUse, prepare: () => Promise<boolean>): Promise<void> {
		this.#moving = true;
		try {
			if (!(await prepare())) return;
			const next = await this.#restart(program);
			const account = accounts.current;
			if (account !== undefined && this.#limited.has(account)) return this.#stopAtLimit(this.#limitUntil);
			const held = this.#heldInputs;
			if (held === undefined) {
				this.#turnOver();
				this.#emit({
					type: "notice",
					level: "warning",
					message: `${next.name} went on with ${account ?? "its own sign-in"} and does not tell whether it holds your last message: send it again if its answer lacks it.`,
				});
				return;
			}
			const lacking = this.#turnInputs.filter(input => !holds(held, input));
			const own: AgentInput = { id: crypto.randomUUID(), text: CONTINUE };
			const [first = own, ...rest] = lacking;
			this.#steps.close();
			this.sessionManager.appendCustomMessageEntry(
				AGENT_ACCOUNT_ENTRY,
				`Went on with ${account ?? "its own sign-in"}`,
				true,
				{ account, ...(first === own && { input: own.id }) },
				"agent",
				undefined,
				true,
			);
			if (first === own) this.#turnInputs.push(own);
			await next.prompt(first);
			for (const input of rest) await next.steer(input);
		} catch (error) {
			this.#turnOver();
			if (this.#program) this.#emit({ type: "notice", level: "error", message: String(error) });
		} finally {
			this.#moving = false;
		}
	}

	/** Every account met its limit in this turn: the session stops, telling when the first one serves again. */
	#stopAtLimit(until: number | undefined): void {
		const when = until === undefined ? "" : `; the first serves again at ${new Date(until).toLocaleString()}`;
		const problem = `Every account met its limit${when}.`;
		this.#steps.close();
		this.sessionManager.appendCustomMessageEntry(AGENT_ACCOUNT_ENTRY, problem, true, { until }, "agent", undefined, true);
		this.#held = true;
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

	#record(): void {
		const conversation = this.#conversation;
		if (conversation === undefined) return;
		const record: AgentSessionRecord = {
			agent: this.kind,
			conversation,
			model: this.#settings.model,
			effort: this.#settings.effort,
		};
		this.sessionManager.appendCustomEntry(AGENT_SESSION_ENTRY, record);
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
		for (const listener of this.#listeners) listener(event);
	}
}

function userContent(text: string, images: readonly ImageContent[] | undefined): UserMessage["content"] {
	return images?.length ? [{ type: "text", text }, ...images] : text;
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

function stepEnd(reason: TurnEndReason, error: string | undefined): StepEnd {
	switch (reason) {
		case "done":
			return { reason: "stop" };
		case "length":
			return { reason: "length" };
		case "stopped":
			return { reason: "aborted" };
		default:
			return { reason: "error", message: error ?? reason };
	}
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

/** Whether the conversation holds `input`: by its number where the program keeps one, else by its words. */
function holds(held: readonly HeldInput[], input: AgentInput): boolean {
	return held.some(item => (item.id !== undefined ? item.id === input.id : item.text === input.text));
}

/** The inputs the session sent in the user's stead, as the chat's account lines name them. */
function ownInputs(branch: readonly SessionEntry[]): Set<string> {
	const own = new Set<string>();
	for (const entry of branch) {
		if (entry.type !== "custom_message" || entry.customType !== AGENT_ACCOUNT_ENTRY) continue;
		if (isRecord(entry.details) && typeof entry.details.input === "string") own.add(entry.details.input);
	}
	return own;
}

/**
 * The conversation's last inputs that the transcript's last user messages lack. What a crash kept from the transcript
 * is its newest: each held input, newest first, is matched against the newest user message not matched yet, by number
 * where the program keeps one, else by its words.
 */
function unnoted(held: readonly HeldInput[], branch: readonly SessionEntry[]): HeldInput[] {
	const users = branch.flatMap(entry =>
		entry.type === "message" && entry.message.role === "user" ? [entry.message] : [],
	);
	const missing: HeldInput[] = [];
	let at = users.length - 1;
	for (let index = held.length - 1; index >= 0; index--) {
		const input = held[index]!;
		const user = users[at];
		const matches =
			user !== undefined &&
			(input.id !== undefined ? submissionOf(user) === input.id : userText(user) === input.text);
		if (matches) at--;
		else missing.unshift(input);
	}
	return missing;
}

function userText(message: UserMessage): string {
	if (typeof message.content === "string") return message.content;
	return message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
}
