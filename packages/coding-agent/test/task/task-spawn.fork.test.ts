/**
 * Contracts: task tool spawn routing (rework-contracts.md §3).
 *
 * 1. With an AsyncJobManager wired, `execute` returns immediately (agent id +
 *    job id) while the job body is still gated; job completion delivers a
 *    result carrying the irc follow-up / `history://<id>` hint.
 * 2. The session-scoped spawn semaphore (task.maxConcurrency) serializes job
 *    bodies: with concurrency 1 the second body does not start until the
 *    first releases.
 *
 * Param validation (missing agent / missing task) is covered by
 * test/task/task-schema.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type AgentMessage, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { type AsyncJob, AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { ForkRequestSnapshot } from "@oh-my-pi/pi-coding-agent/session/fork-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { ExecutorOptions } from "@oh-my-pi/pi-coding-agent/task/executor";
import * as isolationRunner from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { AgentProgress, SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { TaskParams } from "@oh-my-pi/pi-coding-agent/task";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { snapshotJobs } from "@oh-my-pi/pi-coding-agent/async/job-control";

const taskAgent: AgentDefinition = {
	name: "task",
	description: "General-purpose task agent",
	systemPrompt: "You are a task agent.",
	source: "bundled",
};

function createSession(options: { manager?: AsyncJobManager; settings?: Record<string, unknown> }): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		settings: Settings.isolated(options.settings ?? {}),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		asyncJobManager: options.manager,
	} as unknown as ToolSession;
}

function getFirstText(result: { content: Array<{ type: string; text?: string }> }): string {
	const content = result.content.find(part => part.type === "text");
	return content?.type === "text" ? (content.text ?? "") : "";
}

function makeResult(id: string, overrides: Partial<SingleResult> = {}): SingleResult {
	return {
		index: 0,
		id,
		agent: "task",
		agentSource: "bundled",
		task: "task prompt",
		assignment: "Do the thing.",
		exitCode: 0,
		output: "All done.",
		stderr: "",
		truncated: false,
		durationMs: 5,
		tokens: 0,
		requests: 1,
		...overrides,
	};
}

function getJobProgress(job: AsyncJob): AgentProgress | undefined {
	const progress = job.latestDetails?.progress;
	return Array.isArray(progress) ? progress[0] : undefined;
}

interface Deferred {
	promise: Promise<void>;
	resolve: () => void;
}

function deferred(): Deferred {
	const { promise, resolve } = Promise.withResolvers<void>();
	return { promise, resolve };
}

async function pollUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) throw new Error("pollUntil timed out");
		await Bun.sleep(5);
	}
}

describe("task spawn routing", () => {
	const managers: AsyncJobManager[] = [];

	function createManager(): AsyncJobManager {
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		managers.push(manager);
		return manager;
	}

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const manager of managers.splice(0)) {
			await manager.dispose({ timeoutMs: 1000 });
		}
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});

	for (const { label, runnerOverrides, expectRetained } of [
		{
			label: "tells the parent an isolated agent cannot be messaged instead of calling it idle",
			runnerOverrides: {},
			expectRetained: false,
		},
		{
			// The runner keeps the workspace when captured changes could not be
			// written; the follow-up hint must not contradict that recovery path,
			// and a run that needs manual recovery must not be reported as a
			// completed job.
			label: "does not claim the worktree is gone when the runner retained it",
			runnerOverrides: {
				patchPath: undefined,
				error: "Patch capture failed: EACCES. Isolation workspace retained at /wt/sandboxed/m — recover the changes from it; `omp worktree clear` reclaims it once this session has exited.",
			},
			expectRetained: true,
		},
	]) {
		it(label, async () => {
			vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
				agents: [{ ...taskAgent, model: ["anthropic/claude-sonnet-4"] }],
				projectAgentsDir: null,
			});
			const repoRoot = "/repo-root";
			vi.spyOn(isolationRunner, "prepareIsolationContext").mockResolvedValue({ repoRoot });
			vi.spyOn(isolationRunner, "runIsolatedSubprocess").mockImplementation(async opts => ({
				...makeResult(opts.agentId),
				isolated: true,
				patchPath: `${opts.artifactsDir}/${opts.agentId}.patch`,
				...runnerOverrides,
			}));

			const manager = createManager();
			const tool = await TaskTool.create(
				createSession({ manager, settings: { "task.isolation.enabled": true, "task.isolation.apply": false } }),
			);

			const result = await tool.execute("tc-isolated", {
				agent: "task",
				name: "Sandboxed",
				task: "Do the thing.",
				isolated: true,
			} as TaskParams);
			const job = manager.getJob(result.details?.async?.jobId ?? "");
			await job!.promise;

			const delivered = `${job!.resultText ?? ""}${job!.errorText ?? ""}`;
			expect(delivered).toContain("Sandboxed ran isolated and cannot be resumed or messaged");
			expect(delivered).toContain("history://Sandboxed");
			expect(delivered).not.toContain("is now idle");
			expect(delivered).not.toContain("message it via");
			expect(delivered).not.toContain("removed");
			if (expectRetained) {
				expect(job!.status).toBe("failed");
				expect(delivered).toContain("Isolation workspace retained at /wt/sandboxed/m");
			} else {
				expect(job!.status).toBe("completed");
			}
		});
	}

	for (const { label, liveAdvisor, settledAdvisor, expectedAdvisor } of [
		{
			label: "retains an attached advisor through teardown",
			liveAdvisor: true,
			settledAdvisor: undefined,
			expectedAdvisor: true,
		},
		{
			label: "publishes an advisor attached at completion",
			liveAdvisor: undefined,
			settledAdvisor: true,
			expectedAdvisor: true,
		},
		{
			label: "omits an explicitly inactive advisor",
			liveAdvisor: false,
			settledAdvisor: false,
			expectedAdvisor: undefined,
		},
	]) {
		it(`${label} in detached job snapshots`, async () => {
			vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
				// Configuration alone must not claim an attached runtime.
				agents: [{ ...taskAgent, advisor: true }],
				projectAgentsDir: null,
			});
			const gate = deferred();
			let publishAdvisor: (() => void) | undefined;
			vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
				const progress = {
					index: 0,
					id: options.id ?? "?",
					agent: "task",
					agentSource: "bundled" as const,
					status: "pending" as const,
					task: "Do the thing.",
					recentTools: [],
					recentOutput: [],
					toolCount: 0,
					requests: 1,
					tokens: 1,
					cost: 0,
					durationMs: 1,
					resolvedModel: "custom/coding-router:max:high",
					resolvedModelIdentity: "custom/coding-router:max",
					resolvedThinkingLevel: ThinkingLevel.High,
				};
				options.onProgress?.(progress);
				publishAdvisor = () => options.onProgress?.({ ...progress, tokens: 2, advisor: liveAdvisor });
				await gate.promise;
				return makeResult(options.id ?? "?", {
					resolvedModel: progress.resolvedModel,
					resolvedModelIdentity: progress.resolvedModelIdentity,
					resolvedThinkingLevel: progress.resolvedThinkingLevel,
					advisor: settledAdvisor,
				});
			});

			const manager = createManager();
			const session = createSession({ manager });
			const tool = await TaskTool.create(session);
			const result = await tool.execute("tc-advisor", {
				agent: "task",
				name: "Advised",
				task: "Do the thing.",
			} as TaskParams);
			const job = manager.getJob(result.details!.async!.jobId)!;
			try {
				await pollUntil(() => publishAdvisor !== undefined);
				await pollUntil(() => snapshotJobs(session, [job])[0]?.resolvedModel === "custom/coding-router:max:high");
				expect(snapshotJobs(session, [job])[0]).toMatchObject({
					id: job.id,
					status: "running",
					resolvedModel: "custom/coding-router:max:high",
					resolvedModelIdentity: "custom/coding-router:max",
					resolvedThinkingLevel: ThinkingLevel.High,
				});
				expect(snapshotJobs(session, [job])[0]?.advisor).toBeUndefined();

				publishAdvisor!();
				await pollUntil(() => {
					const progress = job.latestDetails?.progress;
					return Array.isArray(progress) && progress[0]?.tokens === 2;
				});
				expect(snapshotJobs(session, [job])[0]?.advisor).toBe(liveAdvisor === true ? true : undefined);
				expect(snapshotJobs(session, [job])[0]?.status).toBe("running");
			} finally {
				gate.resolve();
				await job.promise;
			}

			expect(snapshotJobs(session, [job])[0]?.status).toBe("completed");
			expect(snapshotJobs(session, [job])[0]).toMatchObject({
				resolvedModelIdentity: "custom/coding-router:max",
				resolvedThinkingLevel: ThinkingLevel.High,
			});
			expect(snapshotJobs(session, [job])[0]?.advisor).toBe(expectedAdvisor);
		});
	}

	it.each([undefined, false, true])(
		"uses the settled model's authoritative fallback state (%s), not the previous model's",
		async settledFallback => {
			vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [taskAgent], projectAgentsDir: null });
			const gate = deferred();
			vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
				options.onProgress?.({
					...makeResult(options.id ?? "?"),
					status: "running",
					recentTools: [],
					recentOutput: [],
					toolCount: 0,
					cost: 0,
					resolvedModel: "custom/previous",
					resolvedModelIdentity: "custom/previous",
					resolvedModelIsFallback: settledFallback !== true,
				});
				await gate.promise;
				return makeResult(options.id ?? "?", {
					resolvedModel: "custom/settled",
					resolvedModelIdentity: "custom/settled",
					resolvedModelIsFallback: settledFallback,
				});
			});
			const manager = createManager();
			const tool = await TaskTool.create(createSession({ manager }));
			const result = await tool.execute("tc-fallback", {
				agent: "task",
				name: "Fallback",
				task: "work",
			} as TaskParams);
			const job = manager.getJob(result.details!.async!.jobId)!;
			try {
				await pollUntil(() => getJobProgress(job)?.resolvedModel === "custom/previous");
				expect(getJobProgress(job)?.resolvedModelIsFallback).toBe(settledFallback !== true);
			} finally {
				gate.resolve();
				await job.promise;
			}
			expect(job.status).toBe("completed");
			expect(getJobProgress(job)?.resolvedModel).toBe("custom/settled");
			expect(getJobProgress(job)?.resolvedModelIsFallback).toBe(settledFallback);
		},
	);

	for (const maxConcurrency of [0, 0.5]) {
		it(`runs spawn job bodies unbounded when task.maxConcurrency is ${maxConcurrency}`, async () => {
			vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
				agents: [taskAgent],
				projectAgentsDir: null,
			});
			const started: string[] = [];
			const gates = new Map<string, Deferred>();
			vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
				const id = options.id ?? "?";
				started.push(id);
				const gate = deferred();
				gates.set(id, gate);
				await gate.promise;
				return makeResult(id);
			});

			const manager = createManager();
			const tool = await TaskTool.create(
				createSession({ manager, settings: { "task.maxConcurrency": maxConcurrency } }),
			);

			const first = await tool.execute("tc-1", { agent: "task", name: "First", task: "Work A." } as TaskParams);
			const second = await tool.execute("tc-2", { agent: "task", name: "Second", task: "Work B." } as TaskParams);
			const third = await tool.execute("tc-3", { agent: "task", name: "Third", task: "Work C." } as TaskParams);

			// All three job bodies clear the spawn semaphore in parallel — none stays queued.
			await pollUntil(() => started.length === 3);
			expect(started.sort()).toEqual(["First", "Second", "Third"]);

			for (const id of ["First", "Second", "Third"]) gates.get(id)!.resolve();
			await Promise.all([
				manager.getJob(first.details!.async!.jobId)!.promise,
				manager.getJob(second.details!.async!.jobId)!.promise,
				manager.getJob(third.details!.async!.jobId)!.promise,
			]);
		});
	}

	it("forks the parent's journal into a flat spawn, cut at the spawn call", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [taskAgent], projectAgentsDir: null });
		const seen: Array<{ id: string | undefined; messages: unknown[] | undefined }> = [];
		const gates = new Map<string, Deferred>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const gate = deferred();
			gates.set(options.id ?? "?", gate);
			seen.push({ id: options.id, messages: options.fork?.messages });
			await gate.promise;
			return makeResult(options.id ?? "?");
		});

		const parentHistory = [
			{ role: "user", content: "first turn", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "text", text: "first answer" }],
				api: "openai-responses",
				provider: "openai",
				model: "mock",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 2,
			},
			{ role: "user", content: "second turn", timestamp: 3 },
			// The in-flight spawn call that produced this run; the child must not
			// inherit it or its toolResult.
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "tc-fork", name: "task", arguments: { task: "Do the thing." } }],
				api: "openai-responses",
				provider: "openai",
				model: "mock",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 4,
			},
			{
				role: "toolResult",
				toolCallId: "tc-fork",
				toolName: "task",
				content: [{ type: "text", text: "" }],
				isError: false,
				timestamp: 5,
			},
		] satisfies AgentMessage[];
		const parentSession = {
			cwd: "/tmp",
			hasUI: false,
			settings: Settings.isolated({}),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			sessionManager: { buildSessionContext: () => ({ messages: parentHistory }) },
		} as unknown as ToolSession;

		const manager = createManager();
		parentSession.asyncJobManager = manager;
		const tool = await TaskTool.create(parentSession);

		const result = await tool.execute("tc-fork", {
			agent: "task",
			name: "Forked",
			task: "Do the thing.",
			fork: 1,
		} as TaskParams);
		const jobId = result.details?.async?.jobId;
		// Sync or async: the spawn options must carry the forked slice either way.
		await pollUntil(() => seen.length === 1, 2000);
		expect(seen[0]!.messages).toEqual([{ role: "user", content: "second turn", attribution: "user", timestamp: 3 }]);
		for (const gate of gates.values()) gate.resolve();
		if (jobId) await manager.getJob(jobId)?.promise;
	});

	it("carries the parent's request snapshot on fork:all, never on an N-turn fork", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [taskAgent], projectAgentsDir: null });
		const seen: Array<{ id: string | undefined; fork: ExecutorOptions["fork"] }> = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			seen.push({ id: options.id, fork: options.fork });
			return makeResult(options.id ?? "?");
		});

		const parentRequest: ForkRequestSnapshot = {
			request: {
				provider: "openai-codex-responses",
				model: "gpt-5",
				baseUrl: "https://api.openai.com/v1",
				accountId: "acct-parent",
				sessionId: "sess-parent",
				threadId: "thread-parent",
				input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "seed" }] }],
			},
			messageFingerprints: [],
		};
		const parentSession = {
			cwd: "/tmp",
			hasUI: false,
			settings: Settings.isolated({}),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getForkRequestSnapshot: () => parentRequest,
			sessionManager: {
				buildSessionContext: () => ({
					messages: [{ role: "user", content: "first turn", timestamp: 1 }] satisfies AgentMessage[],
				}),
			},
		} as unknown as ToolSession;

		const manager = createManager();
		parentSession.asyncJobManager = manager;
		const tool = await TaskTool.create(parentSession);

		await tool.execute("tc-fork-all", {
			agent: "task",
			name: "AllFork",
			task: "Inherit everything.",
			fork: "all",
		} as TaskParams);
		await pollUntil(() => seen.length === 1, 2000);
		expect(seen[0]!.fork?.request?.request.sessionId).toBe("sess-parent");

		await tool.execute("tc-fork-one", {
			agent: "task",
			name: "TurnFork",
			task: "Inherit the last turn only.",
			fork: 1,
		} as TaskParams);
		await pollUntil(() => seen.length === 2, 2000);
		expect(seen[1]!.fork?.request).toBeUndefined();
	});

	it("rejects invalid fork values and fork+batch before any spawn work", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [taskAgent], projectAgentsDir: null });
		const runSpy = vi.spyOn(executorModule, "runSubprocess");
		const manager = createManager();
		const tool = await TaskTool.create(createSession({ manager, settings: { "task.batch": true } }));

		const invalidForks = [0, -1, 1.5, Number.NaN, "yes", "NONE"] as const;
		for (const fork of invalidForks) {
			const result = await tool.execute("tc-bad-fork", {
				agent: "task",
				name: "Bad",
				task: "Do the thing.",
				fork,
			} as unknown as TaskParams);
			expect(getFirstText(result)).toContain("invalid `fork` value");
		}
		expect(runSpy).not.toHaveBeenCalled();

		const batched = await tool.execute("tc-fork-batch", {
			tasks: [{ task: "one" }, { task: "two" }],
			context: "shared context",
			fork: "all",
		} as unknown as TaskParams);
		expect(getFirstText(batched)).toContain("only applies to a single spawn");
		expect(runSpy).not.toHaveBeenCalled();
	});

	it("freezes the fork snapshot at call time, before a queued spawn starts", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [taskAgent], projectAgentsDir: null });
		const seen: Array<{ id: string | undefined; messages: unknown[] | undefined }> = [];
		const gates = new Map<string, Deferred>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const id = options.id ?? "?";
			const gate = deferred();
			gates.set(id, gate);
			seen.push({ id, messages: options.fork?.messages });
			await gate.promise;
			return makeResult(id);
		});

		// A real journal on the parent: the snapshot is what the child would
		// actually inherit, not a stubbed message list.
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage({ role: "user", content: "first turn", timestamp: 1 } as never);
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "toolCall", id: "tc-blocker", name: "task", arguments: {} }],
			api: "openai-responses",
			provider: "openai",
			model: "mock",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 2,
		} as never);

		const manager = createManager();
		const tool = await TaskTool.create({
			cwd: "/tmp",
			hasUI: false,
			settings: Settings.isolated({ "task.maxConcurrency": 1 }),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			asyncJobManager: manager,
			sessionManager,
		} as unknown as ToolSession);

		// Occupy the single semaphore slot so the forked spawn queues behind it.
		const blocker = await tool.execute("tc-blocker", {
			agent: "task",
			name: "Blocker",
			task: "Hold the slot.",
		} as TaskParams);
		await pollUntil(() => seen.length === 1);

		const forked = await tool.execute("tc-forked", {
			agent: "task",
			name: "Forked",
			task: "Inherit me.",
			fork: "all",
		} as TaskParams);
		expect(forked.details?.async?.jobId).toBeTruthy();

		// Parent turns appended after the call must not leak into the snapshot.
		sessionManager.appendMessage({ role: "user", content: "too late", timestamp: 3 } as never);

		gates.get("Blocker")?.resolve();
		await pollUntil(() => seen.length === 2);
		const messages = seen[1]?.messages ?? [];
		expect(messages.map(m => (m as { role: string }).role)).toEqual(["user"]);
		expect(messages.some(m => JSON.stringify(m).includes("too late"))).toBe(false);
		expect(messages.some(m => JSON.stringify(m).includes("tc-blocker"))).toBe(false);

		gates.get("Forked")?.resolve();
		await manager.getJob(blocker.details!.async!.jobId)?.promise;
		await manager.getJob(forked.details!.async!.jobId)?.promise;
	});
});
