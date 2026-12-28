/**
 * Keeps one phone current with a session, sending nothing twice and nothing while the session is idle.
 *
 * Saved entries are the truth; the text of a running reply is a preview that its saved entry replaces. So a phone
 * that was away names the last entry it has and receives what is newer.
 */
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { AgentSession, AgentSessionEvent } from "../session/agent-session";
import { isHistoryEntry, pageRpcHistory } from "../modes/rpc/rpc-messages";
import type { RpcSubagentRegistry } from "../modes/rpc/rpc-subagents";
import type {
	RpcFollowAgent,
	RpcFollowFrame,
	RpcFollowSnapshot,
	RpcFollowStatus,
	RpcSessionStatus,
	RpcSubagentSnapshot,
} from "../modes/rpc/rpc-types";
import { compactEntry } from "./compact";

/** Text arrives this often and the phone types it out; smaller frames only cost packets, some 100 bytes each. */
const TEXT_DELAY_MS = 100;
const STATUS_DELAY_MS = 120;
const TOOL_OUTPUT_DELAY_MS = 500;
/** Agents change tools several times a second, all of them at once. */
const AGENTS_DELAY_MS = 1000;
const ENDED_AGENTS = 10;
const TOOL_OUTPUT_CHARS = 400;
const DEFAULT_LIMIT = 30;

/** What the phone shows of the session around its transcript. */
function phoneStatus(status: RpcSessionStatus): RpcFollowStatus {
	const { model, contextUsage, goal, queuedMessages } = status;
	return {
		sessionId: status.sessionId,
		title: status.sessionName,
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

export class Follower {
	readonly #session: AgentSession;
	readonly #readStatus: () => RpcSessionStatus;
	readonly #agents: RpcSubagentRegistry | undefined;
	/** When each agent started, fixed at first sight so that it is sent once. */
	readonly #agentStarts = new Map<string, number>();
	readonly #output: (frame: RpcFollowFrame) => void;
	readonly #unsubscribe: (() => void)[];
	/** JSON of each status field as the phone has it. */
	#sent = new Map<string, string>();
	#limit = DEFAULT_LIMIT;
	#navigation: number;
	/** The reply being written, and how much of its text the phone has. Its deltas lag behind it, so they only wake us. */
	#reply: AssistantMessage | undefined;
	#sentChars = 0;
	#sentThought = 0;
	#textTimer: NodeJS.Timeout | undefined;
	#statusTimer: NodeJS.Timeout | undefined;
	/** Latest unsent output of each running tool. */
	readonly #toolOutput = new Map<string, string>();
	#toolTimer: NodeJS.Timeout | undefined;

	constructor(
		session: AgentSession,
		readStatus: () => RpcSessionStatus,
		agents: RpcSubagentRegistry | undefined,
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
				this.#flushText();
				if (isHistoryEntry(entry)) this.#output({ type: "entry", entry: compactEntry(entry) });
				this.#statusLater();
			}),
			session.registerSessionChangeCallback(() => this.#restart()),
			sessionManager.onSessionNameChanged(() => this.#statusLater()),
		];
	}

	stop(): void {
		for (const unsubscribe of this.#unsubscribe) unsubscribe();
		clearTimeout(this.#textTimer);
		clearTimeout(this.#statusTimer);
		clearTimeout(this.#toolTimer);
	}

	/** Everything since entry `after`, or the newest `limit` entries when that one is not part of the conversation. */
	snapshot(after?: string, limit = DEFAULT_LIMIT): RpcFollowSnapshot {
		this.#limit = limit;
		const { sessionManager } = this.#session;
		this.#navigation = sessionManager.branchNavigationRevision;
		const { entries, hasMore, metAfter } = pageRpcHistory(sessionManager, { after, limit });
		this.#sent.clear();
		const { streamMessage } = this.#session.agent.state;
		this.#reply = streamMessage?.role === "assistant" ? streamMessage : undefined;
		const live = messageText(this.#reply);
		this.#sentChars = live.length;
		const thinking = messageThought(this.#reply);
		this.#sentThought = thinking.length;
		return {
			entries: entries.map(compactEntry),
			reset: metAfter !== true,
			hasMore,
			status: this.#changedStatus(),
			...(live ? { live } : {}),
			...(thinking ? { thinking } : {}),
		};
	}

	#restart(): void {
		this.#output({ type: "snapshot", snapshot: this.snapshot(undefined, this.#limit) });
	}

	#agentRows(): RpcFollowAgent[] | undefined {
		const all = this.#agents?.getSubagents() ?? [];
		const isRunning = ({ status }: RpcSubagentSnapshot) => status === "running" || status === "pending";
		const ended = all.filter(agent => !isRunning(agent)).sort((a, b) => b.lastUpdate - a.lastUpdate);
		const rows = [...all.filter(isRunning), ...ended.slice(0, ENDED_AGENTS)].map(agent => {
			const { id, status, progress, lastUpdate } = agent;
			const startedAt = this.#agentStarts.get(id) ?? lastUpdate - (progress?.durationMs ?? 0);
			this.#agentStarts.set(id, startedAt);
			const tool = [progress?.currentTool, progress?.currentToolArgs].filter(Boolean).join(" ");
			return {
				id,
				name: agent.agent,
				task: oneLine(agent.description ?? agent.assignment ?? agent.task),
				status,
				model: progress?.resolvedModel,
				startedAt,
				...(isRunning(agent)
					? { doing: oneLine(progress?.currentToolIntent ?? tool) }
					: { seconds: Math.round((progress?.durationMs ?? 0) / 1000), cost: progress?.cost }),
			};
		});
		return rows.length > 0 ? rows : undefined;
	}

	#changedStatus(): Record<string, unknown> {
		const changed: Record<string, unknown> = {};
		for (const [key, value] of Object.entries({ ...phoneStatus(this.#readStatus()), agents: this.#agentRows() })) {
			const json = JSON.stringify(value) ?? "null";
			if ((this.#sent.get(key) ?? "null") === json) continue;
			this.#sent.set(key, json);
			changed[key] = value ?? null;
		}
		return changed;
	}

	#statusLater(delay = STATUS_DELAY_MS): void {
		this.#statusTimer ??= setTimeout(() => {
			this.#statusTimer = undefined;
			// `/tree` and a rewind move to another branch without appending there.
			if (this.#session.sessionManager.branchNavigationRevision !== this.#navigation) return this.#restart();
			const status = this.#changedStatus();
			if (Object.keys(status).length > 0) this.#output({ type: "status", status });
		}, delay);
	}

	#flushText(): void {
		clearTimeout(this.#textTimer);
		this.#textTimer = undefined;
		const thinking = messageThought(this.#reply).slice(this.#sentThought);
		const text = messageText(this.#reply).slice(this.#sentChars);
		this.#sentThought += thinking.length;
		this.#sentChars += text.length;
		if (thinking) this.#output({ type: "live", thinking });
		if (text) this.#output({ type: "live", text });
	}

	#live(frame: Omit<Extract<RpcFollowFrame, { type: "live" }>, "type">): void {
		this.#flushText();
		this.#output({ type: "live", ...frame });
	}

	/** A reply begins, or begins again: the loop guard drops what was written and restarts the same message. */
	#startReply(reply: AssistantMessage): void {
		this.#reply = reply;
		this.#sentChars = 0;
		this.#sentThought = 0;
		this.#output({ type: "live", phase: "start" });
		this.#flushText();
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
				if (update.type === "text_delta" || update.type === "thinking_delta") {
					this.#textTimer ??= setTimeout(() => this.#flushText(), TEXT_DELAY_MS);
				} else if (update.type === "text_start") this.#live({ phase: "text" });
				else if (update.type === "thinking_start") this.#live({ phase: "thinking" });
				else if (update.type === "toolcall_start") {
					const call = update.partial.content[update.contentIndex];
					this.#live({ phase: "tool", tool: call?.type === "toolCall" ? call.name : undefined });
				}
				return;
			}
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
				this.#output({
					type: "tool",
					toolCallId: event.toolCallId,
					done: true,
					isError: event.isError || undefined,
				});
				return;
			case "agent_end":
				this.#live({ phase: "end" });
				break;
		}
		this.#statusLater();
	}

	#flushTools(): void {
		this.#toolTimer = undefined;
		for (const [toolCallId, output] of this.#toolOutput) this.#output({ type: "tool", toolCallId, output });
		this.#toolOutput.clear();
	}
}

function messageText(message: AssistantMessage | undefined): string {
	return message?.content.map(part => (part.type === "text" ? part.text : "")).join("") ?? "";
}

/** Blocks apart by an empty line: a new one is a new thought. */
function messageThought(message: AssistantMessage | undefined): string {
	return message?.content.flatMap(part => (part.type === "thinking" ? [part.thinking] : [])).join("\n\n") ?? "";
}

/** The text a running tool shows so far. */
function toolText(result: { content?: readonly { type: string; text?: string }[] } | undefined): string {
	return result?.content?.map(part => (part.type === "text" ? (part.text ?? "") : "")).join("") ?? "";
}
