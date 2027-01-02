/**
 * The agent's subagents: the rows the apps list, and what each does, written as a transcript of its own where omp
 * keeps its subagents' (beside the session's, named by the subagent's id), so that the apps open a subagent's
 * messages as they open omp's.
 */
import * as path from "node:path";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { subagentTranscriptPath } from "@oh-my-pi/pi-coding-agent/irc/mesh-protocol";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger } from "@oh-my-pi/pi-utils";
import type { RpcFollowAgent } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { AgentEvent, AgentToolCall } from "../agent";
import { type CallEnd, type StepEnd, type StepOrigin, Steps } from "./steps";

/** Where the subagents' transcripts go, and how what they write is made. */
export interface SubagentsHost {
	/** The session's transcript, beside which the subagents' lie; none before it has one. */
	root(): string | undefined;
	cwd(): string;
	origin(model: string | undefined): StepOrigin;
	/** Makes a message as the session writes its own. */
	write<M extends UserMessage | AssistantMessage | ToolResultMessage>(message: M): M;
	/** Makes a text as the session keeps it. */
	keep(text: string): string;
}

export class Subagents {
	readonly #host: SubagentsHost;
	readonly #rows = new Map<string, RpcFollowAgent>();
	readonly #logs = new Map<string, SubagentLog>();
	/** Called after any change of {@link rows}. */
	onChange: (() => void) | undefined;

	constructor(host: SubagentsHost) {
		this.#host = host;
	}

	/** Every running subagent and the ones that ended; undefined for none. */
	rows(): RpcFollowAgent[] | undefined {
		const rows = [...this.#rows.values()];
		return rows.length > 0 ? rows : undefined;
	}

	/** The transcript of subagent `id` with all it did so far, while it is written or once it was. */
	async file(id: string): Promise<string | undefined> {
		const log = this.#logs.get(id);
		await log?.settled();
		return log?.file;
	}

	/** Where the work of subagent `id` is written. */
	steps(id: string): SubagentLog | undefined {
		return this.#logs.get(id);
	}

	/** A subagent began, ran on, or ended. */
	tell(event: Extract<AgentEvent, { type: "subagent_start" | "subagent_progress" | "subagent_end" }>): void {
		switch (event.type) {
			case "subagent_start": {
				const root = this.#host.root();
				const host = this.#host;
				const log =
					root &&
					SubagentLog.open(root, event.id, {
						cwd: host.cwd(),
						task: event.task && host.keep(event.task),
						origin: () => host.origin(event.model),
						write: message => host.write(message),
					});
				if (log) this.#logs.set(event.id, log);
				this.#rows.set(event.id, {
					id: event.id,
					name: event.name ?? "agent",
					task: event.task,
					status: "running",
					model: event.model,
					call: event.call,
					startedAt: Date.now(),
				});
				break;
			}
			case "subagent_progress": {
				const row = this.#rows.get(event.id);
				if (!row) return;
				this.#rows.set(event.id, {
					...row,
					doing: event.summary ?? row.doing,
					tool: event.tool ?? row.tool,
					tools: event.toolUses ?? row.tools,
				});
				break;
			}
			case "subagent_end": {
				this.#logs.get(event.id)?.end(ended(event.status));
				const row = this.#rows.get(event.id);
				if (!row) return;
				const { doing: _doing, tool: _tool, ...rest } = row;
				this.#rows.set(event.id, {
					...rest,
					status: event.status === "done" ? "completed" : event.status === "failed" ? "failed" : "aborted",
					seconds: Math.round((Date.now() - (row.startedAt ?? Date.now())) / 1000),
				});
				break;
			}
		}
		this.onChange?.();
	}

	/** Subagent `id` began a call of `tool`. */
	tool(id: string, tool: string): void {
		const row = this.#rows.get(id);
		if (!row) return;
		this.#rows.set(id, { ...row, tool, tools: (row.tools ?? 0) + 1 });
		this.onChange?.();
	}
}

function ended(status: "done" | "failed" | "stopped"): StepEnd {
	if (status === "done") return { reason: "stop" };
	if (status === "stopped") return { reason: "aborted" };
	return { reason: "error", message: "The subagent failed" };
}

export class SubagentLog {
	readonly file: string;
	#written: Promise<{ manager: SessionManager; steps: Steps }>;

	/**
	 * The transcript of subagent `id` of the session whose transcript is `root`; undefined where the id cannot name
	 * one. `task` is its first message; `write` makes a message as the session writes its own.
	 */
	static open(
		root: string,
		id: string,
		options: {
			cwd: string;
			task: string | undefined;
			origin: () => StepOrigin;
			write: <M extends UserMessage | AssistantMessage | ToolResultMessage>(message: M) => M;
		},
	): SubagentLog | undefined {
		const file = subagentTranscriptPath(root, id);
		return file === undefined ? undefined : new SubagentLog(file, options);
	}

	private constructor(
		file: string,
		options: {
			cwd: string;
			task: string | undefined;
			origin: () => StepOrigin;
			write: <M extends UserMessage | AssistantMessage | ToolResultMessage>(message: M) => M;
		},
	) {
		this.file = file;
		this.#written = SessionManager.open(file, path.dirname(file), undefined, {
			suppressBreadcrumb: true,
			initialCwd: options.cwd,
		}).then(manager => {
			const steps = new Steps(
				{ append: message => manager.appendMessage(options.write(message)), emit: () => {}, streaming: () => {} },
				options.origin,
			);
			if (options.task) steps.user({ role: "user", content: options.task, timestamp: Date.now() });
			return { manager, steps };
		});
	}

	text(delta: string): void {
		this.#then(({ steps }) => steps.text(delta));
	}

	thinking(delta: string): void {
		this.#then(({ steps }) => steps.thinking(delta));
	}

	toolStart(call: string, tool: AgentToolCall): void {
		this.#then(({ steps }) => steps.toolStart(call, tool));
	}

	toolOutput(call: string, delta: string): void {
		this.#then(({ steps }) => steps.toolOutput(call, delta));
	}

	toolEnd(call: string, end: CallEnd): void {
		this.#then(({ steps }) => steps.toolEnd(call, end));
	}

	/** The subagent ended: its last step is written, and the transcript closed. */
	end(end: StepEnd): void {
		this.#then(async ({ manager, steps }) => {
			steps.end(end);
			await manager.close();
		});
	}

	/** Settles once what was written so far is in the transcript. */
	async settled(): Promise<void> {
		await this.#written.catch(() => undefined);
	}

	/** Each write after those before it, once the transcript is open. */
	#then(write: (log: { manager: SessionManager; steps: Steps }) => void | Promise<void>): void {
		const written = this.#written.then(async log => {
			await write(log);
			return log;
		});
		this.#written = written;
		written.catch(error => logger.warn("A subagent's transcript was not written", { error: String(error) }));
	}
}
