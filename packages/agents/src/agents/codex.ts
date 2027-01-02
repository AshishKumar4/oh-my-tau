/**
 * Codex as an agent of Omoi: one `codex app-server` for the session, on one thread. Codex's items become omp's steps
 * and cards, its approvals and questions the user's forms, its plan omp's todos; its own agents run as subagents.
 */
import { type } from "@oh-my-pi/omptype";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import type {
	Agent,
	AgentCapabilities,
	AgentCommand,
	AgentConversation,
	AgentEvent,
	AgentInput,
	AgentLimit,
	AgentModel,
	AgentReply,
	AgentSettings,
	AgentStart,
	FileChange,
	HeldInput,
	Question,
	TodoItem,
	TurnEndReason,
} from "../agent";
import { Refused } from "../agent";
import { codexLaunch } from "../accounts/codex";
import { type Hunk, sessionPath, unifiedDiff } from "../diff";
import { imageFile, imageParts } from "../images";
import { mcpToolName } from "../mcp";
import { CodexClient, CodexError } from "../wire/codex/client";
import { frameProblem } from "../wire/process";
import { findCodex } from "../wire/codex/program";
import {
	type CodexFileChange,
	type CodexItem,
	type CodexSkill,
	type CodexPolicy,
	type CodexRateLimits,
	type CodexTokens,
	type CodexTurnCompleted,
	type CodexTurns,
	type CodexUserInput,
	commandApproval,
	errorEvent,
	fileChangeApproval,
	isLimitError,
	isSignedOutError,
	itemDelta,
	itemEvent,
	mcpProgress,
	messageEvent,
	modelListResult,
	permissionsApproval,
	planUpdated,
	rateLimitsUpdated,
	skillsListResult,
	requestResolved,
	summaryPartAdded,
	threadListResult,
	threadNameUpdated,
	threadResult,
	tokenUsageUpdated,
	turnsHistoryResult,
	turnCompleted,
	turnStarted,
	turnStartResult,
	turnSteerResult,
	turnsListResult,
	userInputRequest,
} from "../wire/codex/protocol";

/** Turns read back for the inputs a conversation holds: the last one, and the one before for a turn just begun. */
const HELD_TURNS = 2;
/** Every kind of program a Codex thread may come of. */
const THREAD_SOURCES = [
	"cli",
	"vscode",
	"exec",
	"appServer",
	"subAgent",
	"subAgentReview",
	"subAgentCompact",
	"subAgentThreadSpawn",
	"subAgentOther",
	"unknown",
];
/** Turns read at a time while looking for one to rewind to. */
const TURNS_PAGE = 50;

/** Starts Codex on the account at `start.home` (its `CODEX_HOME`), or its own sign-in. */
export async function startCodex(start: AgentStart): Promise<Agent> {
	const program = await findCodex();
	if (!program.found) throw new Error(program.message);
	return CodexAgent.start(program.path, start);
}

function policyOf(settings: AgentSettings): CodexPolicy {
	return settings.mode.approval === "yolo"
		? { approvalPolicy: "never", sandbox: "danger-full-access" }
		: { approvalPolicy: "on-request", sandbox: "workspace-write" };
}

/** `SandboxPolicy` of a turn that changes the thread's sandbox. */
function sandboxPolicy(policy: CodexPolicy): object {
	return policy.sandbox === "danger-full-access"
		? { type: "dangerFullAccess" }
		: {
				type: "workspaceWrite",
				writableRoots: [],
				networkAccess: false,
				excludeTmpdirEnvVar: false,
				excludeSlashTmp: false,
			};
}

/** What a request Codex sends waits for: the user's reply, turned into Codex's answer. */
interface Asked {
	settle(reply: AgentReply): void;
}

/** An input sent and not yet seen in the thread. */
interface Sent {
	readonly kind: "prompt" | "steer";
	readonly taken: PromiseWithResolvers<boolean>;
}

export class CodexAgent implements Agent {
	readonly kind = "codex";
	readonly name = "Codex";
	readonly capabilities: AgentCapabilities = {
		steer: true,
		resume: true,
		fork: true,
		rewind: true,
		images: true,
		models: true,
		efforts: true,
		movesAccounts: true,
		compact: true,
		plan: true,
		approvals: true,
	};
	readonly #client: CodexClient;
	readonly #emit: (event: AgentEvent) => void;
	readonly #cwd: string;
	#thread: string | undefined;
	#settings: AgentSettings = { mode: { approval: "ask", plan: false } };
	/** The policy the thread runs with now; a turn carries a changed one. */
	#policy: CodexPolicy | undefined;
	#plan = false;
	#turn: string | undefined;
	/** The last turn that ended: an answer to its start that comes after its end begins nothing. */
	#ended: string | undefined;
	/** Inputs sent and not yet seen in the thread, by id. */
	readonly #sent = new Map<string, Sent>();
	/** Ids of inputs this client sent whose record in the thread is yet to come: that record is no one else's input. */
	readonly #ours = new Set<string>();
	/** Inputs of ours whose item the session was told. */
	readonly #named = new Set<string>();
	/** The try Codex is at while it cannot reach its model. */
	#retry = 0;
	/** Items whose text or thinking came in parts: their completion tells nothing more. */
	readonly #streamed = new Set<string>();
	/** What each running call put out so far. */
	readonly #output = new Map<string, string>();
	/** The files of each file change, for its approval. */
	readonly #changes = new Map<string, string[]>();
	/** Threads of Codex's own agents, with the call that started each. */
	readonly #subagents = new Map<string, string>();
	readonly #asked = new Map<string, Asked>();
	/** The skills Codex offers in the folder, which the user calls as `/name`. */
	#skills: readonly CodexSkill[] = [];
	#total: CodexTokens | undefined;
	#limits: CodexRateLimits | undefined;

	private constructor(binary: string, start: AgentStart) {
		this.#emit = start.onEvent;
		this.#cwd = start.cwd;
		const launch = codexLaunch(start.home);
		this.#client = new CodexClient({
			binary,
			cwd: start.cwd,
			home: start.home,
			env: launch.env,
			args: launch.args,
			onAccount: launch.onAccount,
			onNotification: (method, params) => this.#notified(method, params),
			onRequest: (method, params, id) => this.#requested(method, params, String(id)),
			onExit: code => this.#exited(code),
		});
	}

	static async start(binary: string, start: AgentStart): Promise<CodexAgent> {
		const agent = new CodexAgent(binary, start);
		await agent.#client.initialize();
		return agent;
	}

	async open(conversation: string | undefined, settings: AgentSettings): Promise<AgentConversation> {
		this.#settings = settings;
		const policy = policyOf(settings);
		const common = { cwd: this.#cwd, ...policy, ...(settings.model !== undefined && { model: settings.model }) };
		if (conversation !== undefined) {
			const resumed = await this.#client
				.request("thread/resume", { threadId: conversation, excludeTurns: true, ...common }, threadResult)
				.catch(async error => {
					// Only a thread Codex says it does not have starts over; any other failure is the session's to tell.
					if (error instanceof CodexError && !(await this.#has(conversation))) return undefined;
					throw error;
				});
			if (resumed) {
				this.#thread = resumed.thread.id;
				if (resumed.thread.name) this.#emit({ type: "title", title: resumed.thread.name });
				this.#policy = policy;
				return {
					id: resumed.thread.id,
					model: resumed.model,
					effort: resumed.reasoningEffort ?? undefined,
					...(await this.#heldInputs(resumed.thread.id)),
				};
			}
		}
		const started = await this.#client.request("thread/start", common, threadResult);
		this.#thread = started.thread.id;
		this.#policy = policy;
		return {
			id: started.thread.id,
			model: started.model,
			effort: started.reasoningEffort ?? undefined,
			inputs: [],
			inputsFrom: 0,
		};
	}

	/** Whether Codex has `thread`, archived or not, whichever program made it. */
	async #has(thread: string): Promise<boolean> {
		for (const archived of [false, true]) {
			const listed = await this.#client.request(
				"thread/list",
				{ includedThreadIds: [thread], archived, sourceKinds: THREAD_SOURCES, modelProviders: [] },
				threadListResult,
			);
			if (listed.data.some(item => item.id === thread)) return true;
		}
		return false;
	}

	/**
	 * The thread as Codex saved it, as the events this agent tells of a turn while it runs, each at the time Codex
	 * gave it, oldest first: so a conversation made outside Omoi is written as the session writes one. Whole turns
	 * only: one still running comes with a later reading.
	 */
	async history(thread: string): Promise<{ at: number; event: AgentEvent }[]> {
		const told: { at: number; event: AgentEvent }[] = [];
		let cursor: string | undefined;
		do {
			const page = await this.#client.request(
				"thread/turns/list",
				{ threadId: thread, limit: TURNS_PAGE, sortDirection: "asc", itemsView: "full", ...(cursor && { cursor }) },
				turnsHistoryResult,
			);
			for (const turn of page.data) {
				if (turn.status === "inProgress") continue;
				const began = (turn.startedAt ?? 0) * 1000;
				let at = began;
				const tell = (event: AgentEvent, when?: number | null) => {
					at = Math.max(at, when ?? at);
					told.push({ at, event });
				};
				tell({ type: "turn_start", turn: turn.id });
				for (const item of turn.items ?? []) {
					for (const event of historyEvents(item, this.#cwd)) tell(event, item.completedAtMs ?? item.startedAtMs);
				}
				const reason: TurnEndReason =
					turn.status === "interrupted" ? "stopped" : turn.status === "failed" ? "failed" : "done";
				tell(
					{ type: "turn_end", turn: turn.id, reason, ...(turn.error && { error: turn.error.message }) },
					(turn.completedAt ?? 0) * 1000,
				);
			}
			cursor = page.nextCursor ?? undefined;
		} while (cursor);
		return told;
	}

	/** The inputs of the thread's last turns, oldest first, with the ids they were sent with; all of them for a short thread. */
	async #heldInputs(thread: string): Promise<Pick<AgentConversation, "inputs" | "inputsFrom">> {
		const turns = await this.#client.request(
			"thread/turns/list",
			{ threadId: thread, limit: HELD_TURNS, sortDirection: "desc", itemsView: "full" },
			turnsListResult,
		);
		const inputs = [...turns.data].reverse().flatMap((turn): HeldInput[] =>
			(turn.items ?? []).flatMap(item => {
				if (item.type !== "userMessage") return [];
				const content = item.content ?? [];
				const images = content.filter(part => part.type === "image" || part.type === "localImage").length;
				return [
					{
						...(item.clientId ? { id: item.clientId } : {}),
						...(item.id !== undefined && { entry: item.id }),
						text: inputText(content),
						...(images > 0 && { images }),
					},
				];
			}),
		);
		return { inputs, ...(!turns.nextCursor && { inputsFrom: 0 }) };
	}

	async prompt(input: AgentInput): Promise<void> {
		const thread = this.#requireThread();
		const sent = this.#send(input, "prompt");
		const policy = policyOf(this.#settings);
		const changed =
			this.#policy &&
			(this.#policy.approvalPolicy !== policy.approvalPolicy || this.#policy.sandbox !== policy.sandbox);
		const plan = this.#settings.mode.plan;
		const started = await this.#client
			.request(
				"turn/start",
				{
					threadId: thread,
					input: this.#input(input),
					clientUserMessageId: input.id,
					...(this.#settings.model !== undefined && { model: this.#settings.model }),
					...(this.#settings.effort !== undefined && { effort: this.#settings.effort }),
					...(changed && { approvalPolicy: policy.approvalPolicy, sandboxPolicy: sandboxPolicy(policy) }),
					...((plan || this.#plan) &&
						this.#settings.model !== undefined && {
							collaborationMode: {
								mode: plan ? "plan" : "default",
								settings: {
									model: this.#settings.model,
									reasoning_effort: this.#settings.effort ?? null,
									developer_instructions: null,
								},
							},
						}),
				},
				turnStartResult,
			)
			.catch(error => {
				this.#sent.delete(input.id);
				// Codex answered that it starts no turn with it: its thread holds nothing of it.
				throw error instanceof CodexError ? new Refused(error.said) : error;
			});
		if (changed) this.#policy = policy;
		this.#plan = plan;
		// Codex took it: the turn holds it, whether or not it told the item yet.
		this.#began(started.turn.id);
		this.#took(input.id);
		await sent.taken.promise;
	}

	async steer(input: AgentInput): Promise<boolean> {
		const thread = this.#requireThread();
		const turn = this.#turn;
		if (turn === undefined) return false;
		const sent = this.#send(input, "steer");
		try {
			await this.#client.request(
				"turn/steer",
				{ threadId: thread, input: this.#input(input), expectedTurnId: turn, clientUserMessageId: input.id },
				turnSteerResult,
			);
		} catch (error) {
			if (!(error instanceof CodexError)) throw error;
			// No turn runs any more, or another one: the input was not taken.
			this.#sent.delete(input.id);
			return false;
		}
		// Only the thread's record of the message proves it arrived: a stop can drop a steer Codex answered.
		return sent.taken.promise;
	}

	async stop(): Promise<void> {
		const turn = this.#turn;
		if (turn === undefined) return;
		await this.#client.request("turn/interrupt", { threadId: this.#requireThread(), turnId: turn }, type("object"));
	}

	answer(request: string, reply: AgentReply): void {
		const asked = this.#asked.get(request);
		if (!asked) return;
		this.#asked.delete(request);
		asked.settle(reply);
	}

	async configure(settings: AgentSettings): Promise<void> {
		this.#settings = settings;
	}

	async models(): Promise<readonly AgentModel[]> {
		const models: AgentModel[] = [];
		let cursor: string | null | undefined;
		do {
			const page = await this.#client.request(
				"model/list",
				{ cursor: cursor ?? null, includeHidden: false },
				modelListResult,
			);
			for (const model of page.data) {
				if (model.hidden) continue;
				models.push({
					id: model.model,
					name: model.displayName,
					efforts: (model.supportedReasoningEfforts ?? []).map(option => option.reasoningEffort),
					defaultEffort: model.defaultReasoningEffort ?? undefined,
					images: model.inputModalities?.includes("image") ?? true,
					isDefault: model.isDefault === true,
				});
			}
			cursor = page.nextCursor;
		} while (cursor);
		return models;
	}

	async commands(): Promise<readonly AgentCommand[]> {
		const listed = await this.#client.request("skills/list", { cwds: [this.#cwd] }, skillsListResult);
		this.#skills = listed.data.flatMap(entry => entry.skills.filter(skill => skill.enabled !== false));
		return this.#skills.map(skill => ({ name: skill.name, description: skill.description, kind: "skill" }));
	}

	async compact(): Promise<void> {
		await this.#client.request("thread/compact/start", { threadId: this.#requireThread() }, type("object"));
	}

	/** The input as Codex takes it: `/name` of one of its skills calls that skill, with the rest as the words. */
	#input(input: AgentInput): CodexUserInput[] {
		const called = /^\/(\S+)\s*/.exec(input.text);
		const skill = called ? this.#skills.find(candidate => candidate.name === called[1]) : undefined;
		const text = skill && called ? input.text.slice(called[0].length) : input.text;
		const images: CodexUserInput[] = (input.images ?? []).map(image => ({
			type: "image",
			url: `data:${image.mimeType};base64,${image.data}`,
		}));
		return [
			...(skill ? [{ type: "skill" as const, name: skill.name, path: skill.path }] : []),
			{ type: "text", text, text_elements: [] },
			...images,
		];
	}

	async fork(conversation: string, turn?: string): Promise<string> {
		// Read from what Codex saved, not resumed here: another app-server may run a turn of it now.
		const through = turn ?? (await this.#lastFinished(conversation));
		const forked = await this.#client.request(
			"thread/fork",
			{ threadId: conversation, excludeTurns: true, ...(through !== undefined && { lastTurnId: through }) },
			threadResult,
		);
		// The fork is another session's: this app-server lets go of it.
		await this.#client.request("thread/unsubscribe", { threadId: forked.thread.id }, type("object"));
		return forked.thread.id;
	}

	/** The thread's newest turn that ended, as Codex saved it; undefined for a thread with none. */
	async #lastFinished(thread: string): Promise<string | undefined> {
		let cursor: string | null | undefined;
		do {
			const page: CodexTurns = await this.#client.request(
				"thread/turns/list",
				{
					threadId: thread,
					cursor: cursor ?? null,
					limit: TURNS_PAGE,
					sortDirection: "desc",
					itemsView: "notLoaded",
				},
				turnsListResult,
			);
			const ended = page.data.find(listed => listed.status !== undefined && listed.status !== "inProgress");
			if (ended) return ended.id;
			cursor = page.nextCursor;
		} while (cursor);
		return undefined;
	}

	async rewind(turn: string): Promise<void> {
		const thread = this.#requireThread();
		let newer: string | undefined;
		let cursor: string | null | undefined;
		do {
			const page: CodexTurns = await this.#client.request(
				"thread/turns/list",
				{
					threadId: thread,
					cursor: cursor ?? null,
					limit: TURNS_PAGE,
					sortDirection: "desc",
					itemsView: "notLoaded",
				},
				turnsListResult,
			);
			for (const listed of page.data) {
				if (listed.id === turn) {
					if (newer !== undefined)
						await this.#client.request(
							"thread/revert",
							{ threadId: thread, beforeTurnId: newer },
							type("object"),
						);
					return;
				}
				newer = listed.id;
			}
			cursor = page.nextCursor;
		} while (cursor);
		throw new Error(`Codex's conversation has no turn ${turn}`);
	}

	async close(): Promise<void> {
		for (const asked of this.#asked.values()) asked.settle({ type: "cancel" });
		this.#asked.clear();
		await this.#client.close();
	}

	#requireThread(): string {
		if (this.#thread === undefined) throw new Error("Codex has no conversation open");
		return this.#thread;
	}

	#send(input: AgentInput, kind: Sent["kind"]): Sent {
		const sent: Sent = { kind, taken: Promise.withResolvers<boolean>() };
		sent.taken.promise.catch(() => {});
		this.#sent.set(input.id, sent);
		this.#ours.add(input.id);
		return sent;
	}

	/**
	 * The thread holds input `id`, as its item `entry` where that came: the session places it here among the events.
	 * Its entry, where it comes after, is told then.
	 */
	#took(id: string, entry?: string): void {
		const sent = this.#sent.get(id);
		if (!sent) {
			if (entry !== undefined && this.#ours.has(id) && !this.#named.has(id)) {
				this.#named.add(id);
				this.#emit({ type: "input_entry", id, entry });
			}
			return;
		}
		this.#sent.delete(id);
		if (entry !== undefined) this.#named.add(id);
		this.#emit({ type: "input", id, ...(entry !== undefined && { entry }) });
		sent.taken.resolve(true);
	}

	#began(turn: string): void {
		if (this.#turn === turn || this.#ended === turn) return;
		this.#turn = turn;
		this.#emit({ type: "turn_start", turn });
	}

	#notified(method: string, params: unknown): void {
		const thread = isRecord(params) && typeof params.threadId === "string" ? params.threadId : undefined;
		if (thread !== undefined && thread !== this.#thread) {
			const subagent = this.#subagents.has(thread) ? thread : undefined;
			if (subagent !== undefined) this.#subagentNotified(subagent, method, params);
			return;
		}
		switch (method) {
			case "turn/started": {
				const decoded = turnStarted(params);
				if (!(decoded instanceof type.errors)) this.#began(decoded.turn.id);
				return;
			}
			case "turn/completed": {
				const decoded = turnCompleted(params);
				if (!(decoded instanceof type.errors)) this.#completed(decoded);
				return;
			}
			case "item/started":
			case "item/completed": {
				const decoded = itemEvent(params);
				if (!(decoded instanceof type.errors)) this.#item(decoded.item, method === "item/completed", undefined);
				return;
			}
			case "item/agentMessage/delta":
			case "item/reasoning/summaryTextDelta":
			case "item/reasoning/textDelta":
			case "item/commandExecution/outputDelta":
			case "item/fileChange/outputDelta": {
				const decoded = itemDelta(params);
				if (!(decoded instanceof type.errors)) this.#delta(method, decoded.itemId, decoded.delta, undefined);
				return;
			}
			case "item/reasoning/summaryPartAdded": {
				const decoded = summaryPartAdded(params);
				if (!(decoded instanceof type.errors) && this.#streamed.has(decoded.itemId))
					this.#emit({ type: "thinking", delta: "\n\n" });
				return;
			}
			case "item/mcpToolCall/progress": {
				const decoded = mcpProgress(params);
				if (!(decoded instanceof type.errors)) this.#callOutput(decoded.itemId, `${decoded.message}\n`, undefined);
				return;
			}
			case "turn/plan/updated": {
				const decoded = planUpdated(params);
				if (decoded instanceof type.errors) return;
				this.#emit({
					type: "plan",
					todos: decoded.plan.map(({ step, status }): TodoItem => ({ text: step, status: todoStatus(status) })),
				});
				return;
			}
			case "thread/tokenUsage/updated": {
				const decoded = tokenUsageUpdated(params);
				if (!(decoded instanceof type.errors)) this.#usage(decoded.tokenUsage);
				return;
			}
			case "skills/changed":
				this.#emit({ type: "commands" });
				return;
			case "thread/name/updated": {
				const decoded = threadNameUpdated(params);
				if (!(decoded instanceof type.errors) && decoded.threadName)
					this.#emit({ type: "title", title: decoded.threadName });
				return;
			}
			case "account/rateLimits/updated": {
				const decoded = rateLimitsUpdated(params);
				if (decoded instanceof type.errors) return;
				this.#limits = decoded.rateLimits;
				this.#emit({ type: "limits", limits: limitsOf(decoded.rateLimits) });
				return;
			}
			case "error": {
				const decoded = errorEvent(params);
				if (decoded instanceof type.errors || !decoded.willRetry) return;
				// Codex names its try only in its words: "Reconnecting... 3/5".
				const counted = /\b(\d+)\s*\/\s*(\d+)\b/.exec(decoded.error.message);
				this.#retry = counted ? Number(counted[1]) : this.#retry + 1;
				this.#emit({
					type: "retry",
					attempt: this.#retry,
					...(counted && { of: Number(counted[2]) }),
					message: decoded.error.message,
				});
				return;
			}
			case "serverRequest/resolved": {
				const decoded = requestResolved(params);
				if (decoded instanceof type.errors) return;
				const request = String(decoded.requestId);
				if (this.#asked.delete(request)) this.#emit({ type: "request_closed", request });
				return;
			}
			case "warning":
			case "configWarning":
			case "deprecationNotice":
			case "model/rerouted": {
				const decoded = messageEvent(params);
				const message = decoded instanceof type.errors ? undefined : (decoded.message ?? decoded.summary);
				if (message)
					this.#emit({ type: "notice", level: method === "model/rerouted" ? "info" : "warning", message });
				return;
			}
		}
	}

	/** What Codex's own agents do, told as theirs. */
	#subagentNotified(subagent: string, method: string, params: unknown): void {
		switch (method) {
			case "item/started":
			case "item/completed": {
				const decoded = itemEvent(params);
				if (!(decoded instanceof type.errors)) this.#item(decoded.item, method === "item/completed", subagent);
				return;
			}
			case "item/agentMessage/delta":
			case "item/reasoning/summaryTextDelta":
			case "item/commandExecution/outputDelta": {
				const decoded = itemDelta(params);
				if (!(decoded instanceof type.errors)) this.#delta(method, decoded.itemId, decoded.delta, subagent);
				return;
			}
		}
	}

	#delta(method: string, item: string, delta: string, subagent: string | undefined): void {
		switch (method) {
			case "item/agentMessage/delta":
				this.#streamed.add(item);
				this.#emit({ type: "text", delta, subagent });
				return;
			case "item/reasoning/summaryTextDelta":
			case "item/reasoning/textDelta":
				this.#streamed.add(item);
				this.#emit({ type: "thinking", delta, subagent });
				return;
			default:
				this.#callOutput(item, delta, subagent);
		}
	}

	#callOutput(call: string, delta: string, subagent: string | undefined): void {
		this.#output.set(call, (this.#output.get(call) ?? "") + delta);
		this.#emit({ type: "tool_output", call, delta, subagent });
	}

	#item(item: CodexItem, completed: boolean, subagent: string | undefined): void {
		switch (item.type) {
			case "userMessage": {
				if (subagent !== undefined) return;
				const id = item.clientId ?? undefined;
				if (id !== undefined && this.#ours.has(id)) {
					this.#took(id, item.id);
					if (completed) {
						this.#ours.delete(id);
						this.#named.delete(id);
					}
				} else if (!completed) {
					// Typed in Codex's own window, on the same app-server.
					this.#emit({ type: "user_message", text: inputText(item.content ?? []), entry: item.id });
				}
				return;
			}
			case "agentMessage":
				if (completed && !this.#streamed.delete(item.id) && item.text)
					this.#emit({ type: "text", delta: item.text, subagent });
				return;
			case "reasoning":
				if (completed && !this.#streamed.delete(item.id) && item.summary?.length)
					this.#emit({ type: "thinking", delta: item.summary.join("\n\n"), subagent });
				return;
			case "contextCompaction":
				if (subagent === undefined) this.#emit({ type: "compaction", phase: completed ? "end" : "start" });
				return;
			case "collabAgentToolCall":
				return this.#collab(item, completed);
		}
		const call = callOf(item, this.#cwd);
		if (!call) return;
		if (!completed) {
			if (item.type === "fileChange")
				this.#changes.set(
					item.id,
					(item.changes ?? []).map(change => change.path),
				);
			this.#emit({ type: "tool_start", call: item.id, ...call, subagent });
			return;
		}
		const streamed = this.#output.get(item.id) ?? "";
		this.#output.delete(item.id);
		this.#changes.delete(item.id);
		this.#emit({ type: "tool_end", call: item.id, ...callEnd(item, streamed, this.#cwd), subagent });
	}

	/** Codex starts, messages or waits for its own agents: a call, and each agent it names a subagent. */
	#collab(item: CodexItem, completed: boolean): void {
		const threads = item.receiverThreadIds ?? [];
		if (!completed) {
			this.#emit({
				type: "tool_start",
				call: item.id,
				tool: "task",
				args: { description: item.prompt ?? item.tool ?? "" },
			});
			for (const thread of threads) {
				if (this.#subagents.has(thread)) continue;
				this.#subagents.set(thread, item.id);
				this.#emit({
					type: "subagent_start",
					id: thread,
					name: "Codex",
					task: item.prompt ?? undefined,
					model: item.model ?? undefined,
					call: item.id,
				});
			}
			return;
		}
		const states = Object.entries(item.agentsStates ?? {});
		for (const [thread, state] of states) {
			const ended = subagentEnd(state.status);
			if (!ended || !this.#subagents.delete(thread)) continue;
			this.#emit({ type: "subagent_end", id: thread, status: ended, output: state.message ?? undefined });
		}
		const report = states.map(
			([thread, state]) => `${thread}: ${state.status}${state.message ? `\n${state.message}` : ""}`,
		);
		this.#emit({
			type: "tool_end",
			call: item.id,
			output: report.join("\n\n") || (item.tool ?? ""),
			isError: item.status === "failed",
		});
	}

	#usage(usage: { total: CodexTokens; last: CodexTokens; modelContextWindow?: number | null }): void {
		const before = this.#total;
		this.#total = usage.total;
		const spent = (key: keyof CodexTokens): number => (usage.total[key] ?? 0) - (before?.[key] ?? 0);
		const cached = spent("cachedInputTokens");
		this.#emit({
			type: "usage",
			contextTokens: usage.last.inputTokens + usage.last.outputTokens,
			contextWindow: usage.modelContextWindow ?? undefined,
			spent: {
				input: spent("inputTokens") - cached,
				output: spent("outputTokens"),
				cacheRead: cached,
				cacheWrite: spent("cacheWriteInputTokens"),
				reasoning: spent("reasoningOutputTokens"),
			},
		});
	}

	#completed(completed: CodexTurnCompleted): void {
		const { turn } = completed;
		const error = turn.error ?? undefined;
		let reason: TurnEndReason;
		if (turn.status === "completed") reason = "done";
		else if (turn.status === "interrupted") reason = "stopped";
		else if (isLimitError(error?.codexErrorInfo)) reason = "limit";
		else if (isSignedOutError(error?.codexErrorInfo)) reason = "signed_out";
		else reason = "failed";
		if (reason === "limit") {
			this.#emit({
				type: "rate_limited",
				message: error?.message ?? "Codex's limit is reached",
				until: resetAt(this.#limits),
			});
		} else if (reason === "signed_out") {
			this.#emit({ type: "signed_out", message: error?.message ?? "Codex is signed out" });
		}
		// A steer the thread never recorded was not taken.
		for (const [id, sent] of this.#sent) {
			if (sent.kind !== "steer") continue;
			this.#sent.delete(id);
			sent.taken.resolve(false);
		}
		for (const request of this.#asked.keys()) this.#emit({ type: "request_closed", request });
		this.#asked.clear();
		this.#turn = undefined;
		this.#ended = turn.id;
		this.#retry = 0;
		// Codex's history reads whole turns: the turn's id is where it stands once the turn ended.
		this.#emit({ type: "turn_end", turn: turn.id, reason, error: error?.message, cursor: turn.id });
	}

	#exited(code: number): void {
		const sent = [...this.#sent.values()];
		this.#sent.clear();
		this.#asked.clear();
		this.#turn = undefined;
		// Its end is told first: an input on its way is then in doubt, not refused.
		this.#emit({ type: "exit", ...(code !== 0 && { error: `Codex ended with exit code ${code}` }) });
		for (const input of sent) input.taken.reject(new Error(`Codex ended (exit code ${code})`));
	}

	/** A request of Codex's for the user, answered once the user replies. */
	#requested(method: string, params: unknown, request: string): Promise<object> {
		switch (method) {
			case "item/commandExecution/requestApproval": {
				const decoded = commandApproval(params);
				if (decoded instanceof type.errors) return Promise.reject(new Error(frameProblem(decoded)));
				return this.#ask(
					request,
					{
						type: "permission",
						request,
						call: decoded.itemId,
						action: "command",
						title: decoded.command ?? "a command",
						reason: decoded.reason ?? undefined,
					},
					decision,
				);
			}
			case "item/fileChange/requestApproval": {
				const decoded = fileChangeApproval(params);
				if (decoded instanceof type.errors) return Promise.reject(new Error(frameProblem(decoded)));
				const files = this.#changes.get(decoded.itemId) ?? [];
				const title = files.length > 0 ? files.join(", ") : (decoded.grantRoot ?? "files");
				return this.#ask(
					request,
					{
						type: "permission",
						request,
						call: decoded.itemId,
						action: "edit",
						title,
						reason: decoded.reason ?? undefined,
					},
					decision,
				);
			}
			case "item/permissions/requestApproval": {
				const decoded = permissionsApproval(params);
				if (decoded instanceof type.errors) return Promise.reject(new Error(frameProblem(decoded)));
				const asked = [
					decoded.permissions.network ? "the network" : "",
					decoded.permissions.fileSystem ? "more of the file system" : "",
				].filter(Boolean);
				return this.#ask(
					request,
					{
						type: "permission",
						request,
						action: "other",
						title: `use ${asked.join(" and ") || "more permissions"}`,
						reason: decoded.reason ?? undefined,
					},
					reply =>
						reply.type === "allow"
							? { permissions: granted(decoded.permissions), scope: reply.always ? "session" : "turn" }
							: { permissions: {}, scope: "turn" },
				);
			}
			case "item/tool/requestUserInput": {
				const decoded = userInputRequest(params);
				if (decoded instanceof type.errors) return Promise.reject(new Error(frameProblem(decoded)));
				const questions = decoded.questions.map((question): Question => ({
					id: question.id,
					header: question.header,
					question: question.question,
					options: (question.options ?? []).map(option => ({
						label: option.label,
						description: option.description,
					})),
					multiple: false,
					other: question.isOther,
					secret: question.isSecret,
				}));
				return this.#ask(request, { type: "question", request, questions }, reply => ({
					answers:
						reply.type === "answers"
							? Object.fromEntries(
									Object.entries(reply.answers).map(([id, answers]) => [id, { answers: [...answers] }]),
								)
							: {},
				}));
			}
			case "mcpServer/elicitation/request":
				// An MCP server's own form: Omoi shows the questions Codex asks, not its servers'.
				return Promise.resolve({ action: "decline", content: null, _meta: null });
			default:
				return Promise.reject(new Error(`Omoi does not answer ${method}`));
		}
	}

	#ask(request: string, event: AgentEvent, answer: (reply: AgentReply) => object): Promise<object> {
		const { promise, resolve } = Promise.withResolvers<object>();
		this.#asked.set(request, { settle: reply => resolve(answer(reply)) });
		this.#emit(event);
		return promise;
	}
}

/** Codex's answer to an approval. */
function decision(reply: AgentReply): object {
	switch (reply.type) {
		case "allow":
			return { decision: reply.always ? "acceptForSession" : "accept" };
		case "deny":
			return { decision: "decline" };
		default:
			return { decision: "cancel" };
	}
}

/** Everything a permissions request asked for, granted. */
function granted(permissions: { network?: unknown; fileSystem?: unknown }): object {
	return {
		...(permissions.network != null && { network: permissions.network }),
		...(permissions.fileSystem != null && { fileSystem: permissions.fileSystem }),
	};
}

function inputText(content: readonly { type: string; text?: string }[]): string {
	return content.flatMap(part => (part.type === "text" && part.text !== undefined ? [part.text] : [])).join("\n");
}

function todoStatus(status: string): TodoItem["status"] {
	return status === "completed" ? "completed" : status === "inProgress" ? "in_progress" : "pending";
}

function subagentEnd(status: string): "done" | "failed" | "stopped" | undefined {
	switch (status) {
		case "completed":
		case "shutdown":
			return "done";
		case "errored":
		case "notFound":
			return "failed";
		case "interrupted":
			return "stopped";
		default:
			return undefined;
	}
}

/**
 * A change of Codex's as a unified diff from the session's folder. Codex tells a new or deleted file by its whole text,
 * and an update by its hunks, followed by where it moved the file.
 */
function changeDiff(cwd: string, change: CodexFileChange): string {
	const file = sessionPath(cwd, change.path);
	switch (change.kind.type) {
		case "add":
			return unifiedDiff(file, [wholeText(change.diff, "+")]);
		case "delete":
			return unifiedDiff(file, [wholeText(change.diff, "-")]);
		default: {
			const moved = change.kind.move_path ?? undefined;
			const suffix = moved === undefined ? "" : `\n\nMoved to: ${moved}`;
			const hunks = suffix && change.diff.endsWith(suffix) ? change.diff.slice(0, -suffix.length) : change.diff;
			const to = moved === undefined ? file : sessionPath(cwd, moved);
			return [`--- a/${file}`, `+++ b/${to}`, hunks.replace(/\n$/, "")].join("\n");
		}
	}
}

/** A file's whole text as one hunk: every line added, or every line removed. */
function wholeText(text: string, sign: "+" | "-"): Hunk {
	const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
	const count = text ? lines.length : 0;
	const marked = text ? lines.map(line => `${sign}${line}`) : [];
	return sign === "+"
		? { oldStart: 0, oldLines: 0, newStart: count ? 1 : 0, newLines: count, lines: marked }
		: { oldStart: count ? 1 : 0, oldLines: count, newStart: 0, newLines: 0, lines: marked };
}

/** What a saved item of Codex's tells, as the live agent tells it when the item ends. */
function historyEvents(item: CodexItem, cwd: string): AgentEvent[] {
	switch (item.type) {
		case "userMessage":
			return [
				{
					type: "user_message",
					text: inputText(item.content ?? []),
					entry: item.id,
					...(item.clientId && { id: item.clientId }),
				},
			];
		case "agentMessage":
			return item.text ? [{ type: "text", delta: item.text }] : [];
		case "reasoning":
			return item.summary?.length ? [{ type: "thinking", delta: item.summary.join("\n\n") }] : [];
	}
	const call = callOf(item, cwd);
	if (!call) return [];
	return [
		{ type: "tool_start", call: item.id, ...call },
		{ type: "tool_end", call: item.id, ...callEnd(item, "", cwd) },
	];
}

/** The omp tool a Codex item stands for, so that it gets that tool's card. */
function callOf(item: CodexItem, cwd: string): { tool: string; args: Record<string, unknown> } | undefined {
	switch (item.type) {
		case "commandExecution":
			return {
				tool: "bash",
				args: { command: item.command ?? "", ...(item.cwd !== undefined && { cwd: item.cwd }) },
			};
		case "fileChange": {
			const paths = (item.changes ?? []).map(change => sessionPath(cwd, change.path));
			return { tool: "edit", args: { path: paths.join(", ") } };
		}
		case "mcpToolCall":
			return {
				tool: mcpToolName(item.server ?? "mcp", item.tool ?? "tool"),
				args: isRecord(item.arguments) ? item.arguments : {},
			};
		case "dynamicToolCall":
			return { tool: item.tool ?? "tool", args: isRecord(item.arguments) ? item.arguments : {} };
		case "webSearch":
			return { tool: "web_search", args: { query: item.query ?? "" } };
		case "imageView":
			return { tool: "read", args: { path: item.path ?? "" } };
		case "imageGeneration":
			return { tool: "generate_image", args: { subject: item.revisedPrompt ?? "" } };
		default:
			return undefined;
	}
}

/** How a Codex item's call ended, with what it put out. */
function callEnd(
	item: CodexItem,
	streamed: string,
	cwd: string,
): { output: string; isError: boolean; exitCode?: number; changes?: FileChange[]; images?: ImageContent[] } {
	const failed = item.status === "failed" || item.status === "declined";
	switch (item.type) {
		case "commandExecution": {
			const exitCode = item.exitCode ?? undefined;
			const output = item.aggregatedOutput ?? streamed;
			const declined = item.status === "declined" ? "The command was not allowed to run." : "";
			return { output: output || declined, isError: failed || (exitCode !== undefined && exitCode !== 0), exitCode };
		}
		case "fileChange": {
			const changes = (item.changes ?? []).map((change): FileChange => {
				const movedTo =
					change.kind.type === "update" && change.kind.move_path
						? sessionPath(cwd, change.kind.move_path)
						: undefined;
				return {
					path: sessionPath(cwd, change.path),
					kind: change.kind.type,
					diff: changeDiff(cwd, change),
					...(movedTo !== undefined && { movedTo }),
				};
			});
			const output = failed
				? `The change was not made${item.status === "declined" ? ": it was not allowed" : ""}.`
				: changes
						.map(
							change =>
								`${change.kind === "add" ? "Added" : change.kind === "delete" ? "Deleted" : "Changed"} ${change.movedTo ?? change.path}`,
						)
						.join("\n");
			return { output, isError: failed, changes: failed ? undefined : changes };
		}
		case "mcpToolCall": {
			const content = typeof item.result === "object" && item.result !== null ? item.result.content : [];
			const text = content
				.flatMap(part => (isRecord(part) && typeof part.text === "string" ? [part.text] : []))
				.join("\n");
			const images = imageParts(content);
			return {
				output: item.error?.message ?? (text || streamed),
				isError: failed || item.error != null,
				...(images.length > 0 && { images }),
			};
		}
		case "imageView": {
			const image = item.path === undefined ? undefined : imageFile(item.path);
			return image
				? { output: "", isError: failed, images: [image] }
				: { output: `The picture is no longer at ${item.path ?? "its path"}.`, isError: failed };
		}
		case "imageGeneration": {
			// Codex tells the picture it made in base64, of the kind of the file it saved it to (PNG unless it says);
			// a thread read back may keep only the file.
			const made = typeof item.result === "string" && item.result ? item.result : undefined;
			const mimeType = item.savedPath ? Bun.file(item.savedPath).type : "image/png";
			const image = made
				? { type: "image" as const, data: made, mimeType }
				: item.savedPath
					? imageFile(item.savedPath)
					: undefined;
			return image
				? { output: item.savedPath ?? "", isError: failed, images: [image] }
				: { output: "The picture was not made.", isError: failed };
		}
		case "webSearch":
			return { output: item.query ?? "", isError: failed };
		default:
			return { output: streamed || item.text || "", isError: failed };
	}
}

function limitsOf(limits: CodexRateLimits): AgentLimit[] {
	const windows = [
		["Primary", limits.primary],
		["Secondary", limits.secondary],
	] as const;
	return windows.flatMap(([label, window]) =>
		window
			? [
					{
						label: window.windowDurationMins ? windowLabel(window.windowDurationMins) : label,
						usedPercent: window.usedPercent,
						resetsAt: window.resetsAt ? window.resetsAt * 1000 : undefined,
						windowMinutes: window.windowDurationMins ?? undefined,
					},
				]
			: [],
	);
}

/** "5 hours", "7 days": a window as people name it. */
function windowLabel(minutes: number): string {
	if (minutes % (60 * 24) === 0) return `${minutes / (60 * 24)} days`;
	if (minutes % 60 === 0) return `${minutes / 60} hours`;
	return `${minutes} minutes`;
}

/** When the limit that was reached starts anew: the latest reset of a full window. */
function resetAt(limits: CodexRateLimits | undefined): number | undefined {
	const full = [limits?.primary, limits?.secondary].filter(window => window && window.usedPercent >= 100);
	const resets = full.flatMap(window => (window?.resetsAt ? [window.resetsAt * 1000] : []));
	return resets.length > 0 ? Math.max(...resets) : undefined;
}
