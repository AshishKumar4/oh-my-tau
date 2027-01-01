/**
 * What a subagent of the agent does, written as a transcript of its own where omp keeps its subagents' (beside the
 * session's, named by the subagent's id), so that the apps open a subagent's messages as they open omp's.
 */
import * as path from "node:path";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { subagentTranscriptPath } from "@oh-my-pi/pi-coding-agent/irc/mesh-protocol";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger } from "@oh-my-pi/pi-utils";
import type { AgentToolCall } from "../agent";
import { type CallEnd, type StepEnd, type StepOrigin, Steps } from "./steps";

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
