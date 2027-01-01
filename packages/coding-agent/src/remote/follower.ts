/**
 * Keeps one phone current with a session, sending nothing twice and nothing while the session is idle.
 *
 * Saved entries are the truth; the text of a running reply is a preview that its saved entry replaces. So a phone
 * that was away names the last entry it has and receives what is newer.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import type { AsyncJobManagerApi } from "../async/job-manager";
import type { AgentSessionEvent } from "../session/agent-session";
import { cacheHitPercent } from "../session/prompt-cache-stats";
import { sessionEntryLeafId } from "../session/session-entries";
import { isHistoryEntry, pageRpcHistory } from "../modes/rpc/rpc-messages";
import type { RpcSubagentRegistry } from "../modes/rpc/rpc-subagents";
import type {
	RpcFollowAgent,
	RpcFollowFrame,
	RpcFollowSnapshot,
	RpcFollowStatus,
	RpcSessionStatus,
	RpcSubagentSnapshot,
	RpcWaitingMessage,
} from "../modes/rpc/rpc-types";
import { queueChipText } from "../session/queued-messages";
import type { SessionManager } from "../session/session-manager";
import { messageLabel, submissionOf, type TakenMessages } from "../session/taken-messages";
import { compactEntry } from "./compact";

/** Text arrives this often and the phone types it out; smaller frames only cost packets, some 100 bytes each. */
const TEXT_DELAY_MS = 100;
const STATUS_DELAY_MS = 120;
const TOOL_OUTPUT_DELAY_MS = 500;
/** Agents change tools several times a second, all of them at once. */
const AGENTS_DELAY_MS = 1000;
const TOOL_OUTPUT_CHARS = 700;
/** Code is written faster than anyone reads it: its end is enough, at this pace. */
const CODE_DELAY_MS = 350;
const CODE_CHARS = 420;
/** Where a call keeps what it is for, and its code. */
const INTENT_KEYS = [INTENT_FIELD, "description", "title", "path", "file_path"];
const CODE_KEYS = ["command", "code", "content", "new_string", "input", "message", "prompt"];
/** Blocks of a running reply for a phone that comes to it. */
const REPLY_BLOCKS = 40;
/** Two or three screens of a phone, and most often under 15 KB on the wire. */
const DEFAULT_LIMIT = 16;

/** What a followed session gives: an omp session, or another agent's session process. */
export interface FollowedSession {
	readonly sessionManager: Pick<
		SessionManager,
		| "branchNavigationRevision"
		| "getEntry"
		| "getLeafId"
		| "getUsageStatistics"
		| "onBranchNavigation"
		| "onEntryAppended"
		| "onLocationChanged"
		| "onSessionNameChanged"
	>;
	readonly taken: Pick<TakenMessages, "isTold" | "list" | "onChange" | "published">;
	readonly agent: { readonly state: { readonly streamMessage: AgentMessage | null } };
	readonly asyncJobManager?: Pick<AsyncJobManagerApi, "getRunningJobs" | "onJobsChanged">;
	subscribe(listener: (event: AgentSessionEvent) => void): () => void;
	registerSessionChangeCallback(callback: () => void): () => void;
	getWaitingMessages(): { message: AgentMessage; kind: "steering" | "followUp" }[];
	getSessionStatsWithoutAiu(): { cost: number };
	/** A change of the status that no event of the session tells. */
	onStatusChanged?(listener: () => void): () => void;
}

/** The agents of a followed session, as the phone shows them. */
export interface FollowedAgents {
	/** Every running agent and the last ones that ended; undefined for none. */
	rows(): RpcFollowAgent[] | undefined;
	/** Called after any change of {@link rows}. */
	onChange: (() => void) | undefined;
}

/** What the phone shows of the session around its transcript. */
export function phoneStatus(status: RpcSessionStatus): RpcFollowStatus {
	const { model, contextUsage, goal, queuedMessages } = status;
	return {
		sessionId: status.sessionId,
		title: status.sessionName,
		cwd: status.cwd,
		model: model && { provider: model.provider, id: model.id, name: model.name },
		thinkingLevel: status.configuredThinkingLevel ?? status.thinkingLevel,
		thinkingLevels: status.thinkingLevels,
		fastMode: status.fastModeEnabled,
		working: status.isStreaming,
		compacting: status.isCompacting,
		contextWindow: contextUsage?.contextWindow,
		contextPercent: contextUsage?.percent == null ? undefined : Math.round(contextUsage.percent),
		steering: queuedMessages.steering.length ? queuedMessages.steering : undefined,
		followUp: queuedMessages.followUp.length ? queuedMessages.followUp : undefined,
		todos: status.todoPhases.length ? status.todoPhases : undefined,
		goal: goal ? { objective: goal.goal.objective, status: goal.goal.status } : undefined,
		usageLimit: status.usageLimit,
	};
}

const oneLine = (text: string | undefined): string | undefined =>
	text?.trim().split("\n", 1)[0]?.slice(0, 140).toWellFormed() || undefined;

type LiveFrame = Extract<RpcFollowFrame, { type: "live" }>;

/** The rows of an omp session's subagents. */
export class SubagentRows implements FollowedAgents {
	readonly #registry: RpcSubagentRegistry;
	/** When each agent started, fixed at first sight so that it is sent once. */
	readonly #starts = new Map<string, number>();

	constructor(registry: RpcSubagentRegistry) {
		this.#registry = registry;
	}

	get onChange(): (() => void) | undefined {
		return this.#registry.onChange;
	}

	set onChange(listener: (() => void) | undefined) {
		this.#registry.onChange = listener;
	}

	rows(): RpcFollowAgent[] | undefined {
		const isRunning = ({ status }: RpcSubagentSnapshot) => status === "running" || status === "pending";
		const registry = this.#registry;
		const rows = [...registry.getSubagents(), ...[...registry.getEnded()].reverse()].map(agent => {
			const { id, status, progress, lastUpdate } = agent;
			const startedAt = this.#starts.get(id) ?? lastUpdate - (progress?.durationMs ?? 0);
			this.#starts.set(id, startedAt);
			const tool = [progress?.currentTool, progress?.currentToolArgs].filter(Boolean).join(" ");
			return {
				id,
				name: agent.agent,
				task: oneLine(agent.description ?? agent.assignment ?? agent.task),
				status,
				model: progress?.resolvedModel,
				startedAt,
				call: agent.parentToolCallId,
				tools: progress?.toolCount || undefined,
				contextPercent:
					progress?.contextTokens && progress.contextWindow
						? Math.round((progress.contextTokens / progress.contextWindow) * 100)
						: undefined,
				...(isRunning(agent)
					? {
							doing: oneLine(progress?.currentToolIntent ?? (tool || progress?.lastIntent)),
							tool: progress?.currentTool,
						}
					: { seconds: Math.round((progress?.durationMs ?? 0) / 1000), cost: progress?.cost }),
			};
		});
		return rows.length > 0 ? rows : undefined;
	}
}

export class Follower {
	readonly #session: FollowedSession;
	readonly #readStatus: () => RpcFollowStatus;
	readonly #agents: FollowedAgents | undefined;
	readonly #output: (frame: RpcFollowFrame) => void;
	readonly #unsubscribe: (() => void)[];
	/** JSON of each status field as the phone has it. */
	#sent = new Map<string, string>();
	#limit = DEFAULT_LIMIT;
	#navigation: number;
	/** The reply being written, the block of it the phone is at, and how much of that it has: less than 0 for nothing. */
	#reply: AssistantMessage | undefined;
	#block = 0;
	#sentChars = -1;
	/** What the last block told of is. */
	#kind: "text" | "thinking" | "toolCall" | undefined;
	#textTimer: NodeJS.Timeout | undefined;
	#statusTimer: NodeJS.Timeout | undefined;
	/** Latest unsent output of each running tool. */
	readonly #toolOutput = new Map<string, string>();
	/**
	 * The output of each running tool as the phone has it: a tool that tells the same again, as an agent's "Running"
	 * does twice a second, sends nothing.
	 */
	readonly #toolShown = new Map<string, string>();
	#toolTimer: NodeJS.Timeout | undefined;
	#codeTimer: NodeJS.Timeout | undefined;
	#cost: number | undefined;
	#cacheHit: number | undefined;
	#retry: RpcFollowStatus["retry"];

	/** `readStatus`: what the phone shows of the session around its transcript, as {@link phoneStatus} makes it. */
	constructor(
		session: FollowedSession,
		readStatus: () => RpcFollowStatus,
		agents: FollowedAgents | undefined,
		output: (frame: RpcFollowFrame) => void,
	) {
		this.#session = session;
		this.#readStatus = readStatus;
		this.#agents = agents;
		if (agents) agents.onChange = () => this.#statusLater(AGENTS_DELAY_MS);
		this.#output = output;
		const { sessionManager } = session;
		this.#navigation = sessionManager.branchNavigationRevision;
		this.#unsubscribe = [
			session.subscribe(event => this.#onEvent(event)),
			sessionManager.onEntryAppended(entry => {
				this.#tellReply();
				clearTimeout(this.#codeTimer);
				this.#codeTimer = undefined;
				// One written to another branch, as the late result of a command started there, is no part of this
				// conversation: it keeps the leaf where it was, and the session shows it only on that branch.
				if (isHistoryEntry(entry) && sessionEntryLeafId(entry) === entry.id)
					this.#output({ type: "entry", entry: compactEntry(session.taken.published(entry)) });
				if (entry.type === "message" && entry.message.role === "assistant") this.#readSpend();
				this.#statusLater();
			}),
			session.registerSessionChangeCallback(() => this.#restart()),
			// At once: a client hears a message was taken before the answer to its prompt, and that it left after its entry.
			session.taken.onChange(() => this.#statusNow()),
			sessionManager.onSessionNameChanged(() => this.#statusLater()),
			// A `/move` while idle changes where it works and no event says so.
			sessionManager.onLocationChanged(() => this.#statusLater()),
			// `/tree` and a rewind move to another branch without appending there: told at once, so that what a client
			// is told of the session is never of a branch it left.
			sessionManager.onBranchNavigation(() => this.#statusNow()),
		];
		// What a job puts out moves it too, many times a second: told only when how many run changes.
		const jobs = session.asyncJobManager?.onJobsChanged(() => {
			if ((JSON.stringify(this.#jobs()) ?? "null") !== (this.#sent.get("jobs") ?? "null")) this.#statusLater();
		});
		if (jobs) this.#unsubscribe.push(jobs);
		const status = session.onStatusChanged?.(() => this.#statusLater());
		if (status) this.#unsubscribe.push(status);
	}

	stop(): void {
		for (const unsubscribe of this.#unsubscribe) unsubscribe();
		clearTimeout(this.#textTimer);
		clearTimeout(this.#statusTimer);
		clearTimeout(this.#toolTimer);
		clearTimeout(this.#codeTimer);
	}

	/** What the session spent, and how much of its prompts the cache served, as the status line shows them. */
	#readSpend(): void {
		const cost = Math.round(this.#session.getSessionStatsWithoutAiu().cost * 100) / 100;
		this.#cost = cost || undefined;
		const hit = cacheHitPercent(this.#session.sessionManager.getUsageStatistics());
		this.#cacheHit = hit === undefined ? undefined : Math.round(hit * 100) / 100;
	}

	/** Everything since entry `after`, or the newest `limit` entries when that one is not part of the conversation. */
	snapshot(after?: string, limit = DEFAULT_LIMIT): RpcFollowSnapshot {
		this.#limit = limit;
		const { sessionManager } = this.#session;
		this.#navigation = sessionManager.branchNavigationRevision;
		const { entries, hasMore, metAfter } = pageRpcHistory(sessionManager, { after, limit });
		this.#sent.clear();
		// A snapshot tells no output: the next of each tool is news again.
		this.#toolShown.clear();
		this.#readSpend();
		const { streamMessage } = this.#session.agent.state;
		const running = streamMessage?.role === "assistant" ? streamMessage : undefined;
		// Some providers write an hour of work as one reply; the phone shows its end.
		this.#goTo(running, Math.max(0, (running?.content.length ?? 0) - REPLY_BLOCKS));
		const reply: LiveFrame[] = [];
		this.#tellReply(frame => reply.push(frame));
		this.#tellCode(frame => reply.push(frame));
		return {
			entries: entries.map(entry => compactEntry(this.#session.taken.published(entry))),
			reset: metAfter !== true,
			hasMore,
			status: this.#changedStatus(),
			reply: running && reply,
		};
	}

	#restart(): void {
		this.#output({ type: "snapshot", snapshot: this.snapshot(undefined, this.#limit) });
	}

	/**
	 * Every message in line once, in the order the agent takes them, with its number where the client sees numbers. A
	 * label of each, as `taken` has: `steering` and `followUp` carry the whole texts, and a frame must still fit.
	 */
	#waiting(): RpcWaitingMessage[] | undefined {
		const { taken } = this.#session;
		const waiting = this.#session.getWaitingMessages().map(({ message, kind }) => {
			const submission = taken.isTold ? submissionOf(message) : undefined;
			return { text: messageLabel(queueChipText(message)), kind, ...(submission !== undefined && { submission }) };
		});
		return waiting.length > 0 ? waiting : undefined;
	}

	/** How many background commands run; a `task` job runs an agent, which `agents` tells. */
	#jobs(): number | undefined {
		return this.#session.asyncJobManager?.getRunningJobs().filter(job => job.type !== "task").length || undefined;
	}

	#changedStatus(): Record<string, unknown> {
		const changed: Record<string, unknown> = {};
		const own = {
			agents: this.#agents?.rows(),
			jobs: this.#jobs(),
			cost: this.#cost,
			cacheHitPercent: this.#cacheHit,
			retry: this.#retry,
			taken: this.#session.taken.isTold ? this.#session.taken.list() : undefined,
			waiting: this.#waiting(),
		};
		for (const [key, value] of Object.entries({ ...this.#readStatus(), ...own })) {
			const json = JSON.stringify(value) ?? "null";
			if ((this.#sent.get(key) ?? "null") === json) continue;
			this.#sent.set(key, json);
			changed[key] = value ?? null;
		}
		return changed;
	}

	#statusLater(delay = STATUS_DELAY_MS): void {
		this.#statusTimer ??= setTimeout(() => this.#statusNow(), delay);
	}

	/** What changed of the status, now. */
	#statusNow(): void {
		clearTimeout(this.#statusTimer);
		this.#statusTimer = undefined;
		// Another branch: the conversation anew.
		if (this.#session.sessionManager.branchNavigationRevision !== this.#navigation) return this.#restart();
		const status = this.#changedStatus();
		if (Object.keys(status).length > 0) this.#output({ type: "status", status });
	}

	/**
	 * Tells what the reply gained, block by block in its own order. The events of a reply lag behind it, so they only
	 * wake us: where one block ends and the next begins is read from the reply itself.
	 */
	#tellReply(output: (frame: LiveFrame) => void = this.#output): void {
		clearTimeout(this.#textTimer);
		this.#textTimer = undefined;
		const content = this.#reply?.content ?? [];
		for (; this.#block < content.length; this.#block++, this.#sentChars = -1) {
			const part = content[this.#block]!;
			const isLast = this.#block === content.length - 1;
			const isNew = this.#sentChars < 0;
			if (part.type === "toolCall") {
				if (isNew) output({ type: "live", phase: "tool", tool: part.name });
				if (isNew) [this.#kind, this.#sentChars] = [part.type, 0];
				// Its code comes at a pace of its own while it is being written.
				if (!isLast) this.#tellCode(output);
			} else if (part.type === "text" || part.type === "thinking") {
				const text = part.type === "text" ? part.text : part.thinking;
				const goesOn = isNew && this.#kind === part.type;
				if (isNew && !goesOn) output({ type: "live", phase: part.type });
				const more = (goesOn ? "\n\n" : "") + text.slice(Math.max(0, this.#sentChars));
				if (more) output({ type: "live", [part.type]: more });
				[this.#kind, this.#sentChars] = [part.type, text.length];
			}
			if (isLast) return;
		}
	}

	/** A reply begins, or begins again: the loop guard drops what was written and restarts the same message. */
	#startReply(reply: AssistantMessage): void {
		this.#retry = undefined;
		this.#goTo(reply, 0);
		this.#output({ type: "live", phase: "start" });
		this.#tellReply();
	}

	#goTo(reply: AssistantMessage | undefined, block: number): void {
		[this.#reply, this.#block, this.#sentChars, this.#kind] = [reply, block, -1, undefined];
	}

	#onEvent(event: AgentSessionEvent): void {
		switch (event.type) {
			case "message_start":
				if (event.message.role === "assistant") this.#startReply(event.message);
				return;
			case "message_update": {
				const update = event.assistantMessageEvent;
				if (event.message.role !== "assistant") return;
				if (update.type === "start") return this.#startReply(event.message);
				this.#reply = event.message;
				if (update.type === "text_delta" || update.type === "thinking_delta")
					this.#textTimer ??= setTimeout(() => this.#tellReply(), TEXT_DELAY_MS);
				else if (update.type === "toolcall_delta")
					this.#codeTimer ??= setTimeout(() => this.#tellCode(), CODE_DELAY_MS);
				else this.#tellReply();
				return;
			}
			case "notice":
				return this.#output(event);
			case "auto_retry_start":
				this.#retry = {
					attempt: event.attempt,
					of: event.maxAttempts,
					at: Date.now() + event.delayMs,
					error: oneLine(event.errorMessage) ?? "The provider failed",
				};
				break;
			case "auto_retry_end":
				this.#retry = undefined;
				break;
			case "tool_execution_update": {
				const text = toolText(event.partialResult);
				if (!text) return;
				// Half an emoji at the cut would make the whole frame invalid to a strict JSON reader.
				this.#toolOutput.set(event.toolCallId, text.slice(-TOOL_OUTPUT_CHARS).toWellFormed());
				this.#toolTimer ??= setTimeout(() => this.#flushTools(), TOOL_OUTPUT_DELAY_MS);
				return;
			}
			case "tool_execution_end":
				this.#toolOutput.delete(event.toolCallId);
				this.#toolShown.delete(event.toolCallId);
				this.#output({
					type: "tool",
					toolCallId: event.toolCallId,
					done: true,
					isError: event.isError || undefined,
				});
				return;
			case "agent_end":
				this.#tellReply();
				this.#output({ type: "live", phase: "end" });
				// A tool that never told its end, as one an abort left, keeps nothing here.
				this.#toolShown.clear();
				break;
		}
		this.#statusLater();
	}

	/** What the call being written is for, and the end of its code. */
	#tellCode(output: (frame: LiveFrame) => void = this.#output): void {
		clearTimeout(this.#codeTimer);
		this.#codeTimer = undefined;
		const call = this.#reply?.content[this.#block];
		if (call?.type !== "toolCall") return;
		const first = (keys: readonly string[]) =>
			keys.map(key => call.arguments[key]).find(value => typeof value === "string" && value);
		const intent = first(INTENT_KEYS);
		const code = first(CODE_KEYS);
		if (typeof code !== "string" || code.length === this.#sentChars) return;
		this.#sentChars = code.length;
		output({
			type: "live",
			tool: call.name,
			intent: typeof intent === "string" ? oneLine(intent) : undefined,
			code: code.slice(-CODE_CHARS).toWellFormed(),
			lines: code.split("\n").length,
		});
	}

	#flushTools(): void {
		this.#toolTimer = undefined;
		for (const [toolCallId, output] of this.#toolOutput) {
			if (this.#toolShown.get(toolCallId) === output) continue;
			this.#toolShown.set(toolCallId, output);
			this.#output({ type: "tool", toolCallId, output });
		}
		this.#toolOutput.clear();
	}
}

/** The text a running tool shows so far. */
function toolText(result: { content?: readonly { type: string; text?: string }[] } | undefined): string {
	return result?.content?.map(part => (part.type === "text" ? (part.text ?? "") : "")).join("") ?? "";
}
