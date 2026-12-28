/**
 * Keeps one phone current with a session, sending nothing twice and nothing while the session is idle.
 *
 * Saved entries are the truth; the text of a running reply is a preview that its saved entry replaces. So a phone
 * that was away names the last entry it has and receives what is newer.
 */
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { AgentSession, AgentSessionEvent } from "../session/agent-session";
import { isHistoryEntry, pageRpcHistory } from "../modes/rpc/rpc-messages";
import type { RpcFollowFrame, RpcFollowSnapshot, RpcFollowStatus, RpcSessionStatus } from "../modes/rpc/rpc-types";
import { compactEntry } from "./compact";

/** Text arrives this often and the phone types it out; smaller frames only cost packets, some 100 bytes each. */
const TEXT_DELAY_MS = 100;
const STATUS_DELAY_MS = 120;
const TOOL_OUTPUT_DELAY_MS = 500;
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

export class Follower {
	readonly #session: AgentSession;
	readonly #readStatus: () => RpcSessionStatus;
	readonly #output: (frame: RpcFollowFrame) => void;
	readonly #unsubscribe: (() => void)[];
	/** JSON of each status field as the phone has it. */
	#sent = new Map<string, string>();
	#limit = DEFAULT_LIMIT;
	#navigation: number;
	/** The reply being written, and how much of its text the phone has. Its deltas lag behind it, so they only wake us. */
	#reply: AssistantMessage | undefined;
	#sentChars = 0;
	#textTimer: NodeJS.Timeout | undefined;
	#statusTimer: NodeJS.Timeout | undefined;
	/** Latest unsent output of each running tool. */
	readonly #toolOutput = new Map<string, string>();
	#toolTimer: NodeJS.Timeout | undefined;

	constructor(session: AgentSession, readStatus: () => RpcSessionStatus, output: (frame: RpcFollowFrame) => void) {
		this.#session = session;
		this.#readStatus = readStatus;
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
		return {
			entries: entries.map(compactEntry),
			reset: metAfter !== true,
			hasMore,
			status: this.#changedStatus(),
			...(live ? { live } : {}),
		};
	}

	#restart(): void {
		this.#output({ type: "snapshot", snapshot: this.snapshot(undefined, this.#limit) });
	}

	#changedStatus(): Record<string, unknown> {
		const changed: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(phoneStatus(this.#readStatus()))) {
			const json = JSON.stringify(value) ?? "null";
			if ((this.#sent.get(key) ?? "null") === json) continue;
			this.#sent.set(key, json);
			changed[key] = value ?? null;
		}
		return changed;
	}

	#statusLater(): void {
		this.#statusTimer ??= setTimeout(() => {
			this.#statusTimer = undefined;
			// `/tree` and a rewind move to another branch without appending there.
			if (this.#session.sessionManager.branchNavigationRevision !== this.#navigation) return this.#restart();
			const status = this.#changedStatus();
			if (Object.keys(status).length > 0) this.#output({ type: "status", status });
		}, STATUS_DELAY_MS);
	}

	#flushText(): void {
		clearTimeout(this.#textTimer);
		this.#textTimer = undefined;
		const text = messageText(this.#reply).slice(this.#sentChars);
		if (!text) return;
		this.#sentChars += text.length;
		this.#output({ type: "live", text });
	}

	#live(frame: Omit<Extract<RpcFollowFrame, { type: "live" }>, "type">): void {
		this.#flushText();
		this.#output({ type: "live", ...frame });
	}

	/** A reply begins, or begins again: the loop guard drops what was written and restarts the same message. */
	#startReply(reply: AssistantMessage): void {
		this.#reply = reply;
		this.#sentChars = 0;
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
				if (update.type === "text_delta") {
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

/** The text a running tool shows so far. */
function toolText(result: { content?: readonly { type: string; text?: string }[] } | undefined): string {
	return result?.content?.map(part => (part.type === "text" ? (part.text ?? "") : "")).join("") ?? "";
}
