/**
 * Writes what an agent reports of its turn into omp's transcript, as omp's own agent would have written it: an
 * assistant message for each step (its text, thinking and calls), then each call's result, so every client shows it
 * with the same cards. What is still being written goes out as omp's session events, for the live view.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolCall, ToolResultMessage, Usage } from "@oh-my-pi/pi-ai";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentToolCall, FileChange, TokenUse } from "../agent";

/** Where the steps go: the transcript, and the session's listeners. */
export interface StepSink {
	append(message: AssistantMessage | ToolResultMessage): void;
	emit(event: AgentSessionEvent): void;
	/** The message being written, for a client that comes while it is. */
	streaming(message: AgentMessage | null): void;
}

/** How a step's message ends: as a reply, cut off, or failed. */
export type StepEnd =
	| { readonly reason: "stop" | "length" }
	| { readonly reason: "aborted" }
	| { readonly reason: "error"; readonly message: string };

/** The provider and model a step names, and the api it is written with. */
export interface StepOrigin {
	readonly provider: string;
	readonly model: string;
}

interface RunningCall {
	readonly step: AssistantMessage;
	readonly name: string;
	readonly args: Readonly<Record<string, unknown>>;
	output: string;
}

export interface CallEnd {
	readonly output: string;
	readonly isError: boolean;
	readonly exitCode?: number;
	readonly changes?: readonly FileChange[];
	readonly sources?: readonly { readonly title: string; readonly url: string }[];
}

/** The api every step of another agent is written with: no omp provider reads these messages. */
export const AGENT_API = "agent-session";

function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

export class Steps {
	readonly #sink: StepSink;
	readonly #origin: () => StepOrigin;
	#step: AssistantMessage | undefined;
	/** The calls that run, by the agent's id of each. */
	readonly #running = new Map<string, RunningCall>();
	/** Results of calls whose step is not written yet. */
	readonly #held = new Map<AssistantMessage, ToolResultMessage[]>();
	/** What was spent before the next step begins. */
	#spent: { use: TokenUse; cost: number } | undefined;
	/** A step of the running turn was written. */
	#wrote = false;

	constructor(sink: StepSink, origin: () => StepOrigin) {
		this.#sink = sink;
		this.#origin = origin;
	}

	/** Whether a call runs: its result is still to come. */
	get isRunningCalls(): boolean {
		return this.#running.size > 0;
	}

	text(delta: string): void {
		this.#append("text", delta);
	}

	thinking(delta: string): void {
		this.#append("thinking", delta);
	}

	toolStart(call: string, tool: AgentToolCall): void {
		const step = this.#open();
		const block: ToolCall = { type: "toolCall", id: call, name: tool.tool, arguments: { ...tool.args } };
		step.content.push(block);
		const contentIndex = step.content.length - 1;
		this.#update(step, { type: "toolcall_start", contentIndex, partial: step });
		this.#update(step, { type: "toolcall_end", contentIndex, toolCall: block, partial: step });
		this.#running.set(call, { step, name: tool.tool, args: tool.args, output: "" });
		this.#sink.emit({ type: "tool_execution_start", toolCallId: call, toolName: tool.tool, args: { ...tool.args } });
	}

	toolOutput(call: string, delta: string): void {
		const running = this.#running.get(call);
		if (!running) return;
		running.output += delta;
		this.#sink.emit({
			type: "tool_execution_update",
			toolCallId: call,
			toolName: running.name,
			args: { ...running.args },
			partialResult: { content: [{ type: "text", text: running.output }] },
		});
	}

	toolEnd(call: string, end: CallEnd): void {
		const running = this.#running.get(call);
		if (!running) return;
		this.#running.delete(call);
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: call,
			toolName: running.name,
			content: [{ type: "text", text: end.output }],
			details: details(end),
			isError: end.isError,
			timestamp: Date.now(),
		};
		this.#sink.emit({
			type: "tool_execution_end",
			toolCallId: call,
			toolName: running.name,
			result: { content: result.content, details: result.details },
			isError: end.isError,
		});
		const held = this.#held.get(running.step);
		if (held) held.push(result);
		else this.#sink.append(result);
	}

	spent(use: TokenUse, cost: number): void {
		const step = this.#step;
		if (!step) {
			const before = this.#spent;
			this.#spent = before ? { use: addUse(before.use, use), cost: before.cost + cost } : { use, cost };
			return;
		}
		addSpent(step.usage, use, cost);
	}

	/**
	 * Writes the step being written, and the results its calls have: input the agent takes goes after it. Its calls
	 * that still run keep running; their results follow when they end.
	 */
	close(end: StepEnd = { reason: "stop" }): void {
		const step = this.#step;
		if (!step) return;
		this.#step = undefined;
		const hasCalls = step.content.some(block => block.type === "toolCall");
		step.stopReason = end.reason === "stop" && hasCalls ? "toolUse" : end.reason;
		if (end.reason === "error") step.errorMessage = end.message;
		this.#sink.streaming(null);
		this.#sink.append(step);
		this.#wrote = true;
		const held = this.#held.get(step) ?? [];
		this.#held.delete(step);
		for (const result of held) this.#sink.append(result);
	}

	/**
	 * The turn ended: the step is written with how it ended, and a call that never told its end is written as cut off,
	 * so no call of the transcript stands without a result.
	 */
	end(end: StepEnd): void {
		// A turn that failed before it wrote anything still shows why.
		if (end.reason === "error" && !this.#step && !this.#wrote) this.#open();
		const unfinished = end.reason === "error" || end.reason === "aborted" ? "(interrupted before it finished)" : "";
		for (const [call, running] of this.#running) {
			const shown = running.output ? `${running.output}\n` : "";
			this.toolEnd(call, { output: `${shown}${unfinished || "(no result)"}`, isError: true });
		}
		this.close(end);
		this.#wrote = false;
	}

	#append(kind: "text" | "thinking", delta: string): void {
		if (!delta) return;
		const step = this.#open();
		const last = step.content.at(-1);
		if (kind === "text") {
			if (last?.type === "text") {
				last.text += delta;
			} else {
				step.content.push({ type: "text", text: delta });
				this.#update(step, { type: "text_start", contentIndex: step.content.length - 1, partial: step });
			}
			this.#update(step, { type: "text_delta", contentIndex: step.content.length - 1, delta, partial: step });
			return;
		}
		if (last?.type === "thinking") {
			last.thinking += delta;
		} else {
			step.content.push({ type: "thinking", thinking: delta });
			this.#update(step, { type: "thinking_start", contentIndex: step.content.length - 1, partial: step });
		}
		this.#update(step, { type: "thinking_delta", contentIndex: step.content.length - 1, delta, partial: step });
	}

	/**
	 * The step new output goes in. A step whose calls all ended is written first: the model answers their results in
	 * a new one, as omp's own steps go.
	 */
	#open(): AssistantMessage {
		const current = this.#step;
		if (current) {
			const hasCalls = current.content.some(block => block.type === "toolCall");
			const runs = [...this.#running.values()].some(running => running.step === current);
			if (!hasCalls || runs) return current;
			this.close();
		}
		const { provider, model } = this.#origin();
		const step: AssistantMessage = {
			role: "assistant",
			content: [],
			api: AGENT_API,
			provider,
			model,
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: Date.now(),
		};
		const spent = this.#spent;
		this.#spent = undefined;
		if (spent) addSpent(step.usage, spent.use, spent.cost);
		this.#step = step;
		this.#held.set(step, []);
		this.#sink.streaming(step);
		this.#sink.emit({ type: "message_start", message: step });
		return step;
	}

	#update(step: AssistantMessage, event: Extract<AgentSessionEvent, { type: "message_update" }>["assistantMessageEvent"]) {
		this.#sink.emit({ type: "message_update", message: step, assistantMessageEvent: event });
	}
}

function addUse(a: TokenUse, b: TokenUse): TokenUse {
	return {
		input: a.input + b.input,
		output: a.output + b.output,
		cacheRead: a.cacheRead + b.cacheRead,
		cacheWrite: a.cacheWrite + b.cacheWrite,
		reasoning: (a.reasoning ?? 0) + (b.reasoning ?? 0),
	};
}

function addSpent(usage: Usage, use: TokenUse, cost: number): void {
	usage.input += use.input;
	usage.output += use.output;
	usage.cacheRead += use.cacheRead;
	usage.cacheWrite += use.cacheWrite;
	if (use.reasoning !== undefined) usage.reasoningTokens = (usage.reasoningTokens ?? 0) + use.reasoning;
	usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
	usage.cost.total += cost;
}

/** The facts of a result that omp's cards show: a command's exit, the files a call changed, what a search found. */
function details(end: CallEnd): Record<string, unknown> | undefined {
	const facts: Record<string, unknown> = {};
	if (end.exitCode !== undefined) facts.exitCode = end.exitCode;
	if (end.changes?.length) {
		facts.perFileResults = end.changes.map(change => ({
			path: change.movedTo ?? change.path,
			diff: change.diff,
		}));
	}
	if (end.sources?.length) facts.response = { sources: end.sources };
	return Object.keys(facts).length > 0 ? facts : undefined;
}
