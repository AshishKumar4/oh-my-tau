import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager, type AsyncJobManagerApi } from "@oh-my-pi/pi-coding-agent/async";
import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { TempDir, untilAborted } from "@oh-my-pi/pi-utils";

const zeroUsage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} satisfies AssistantMessage["usage"];

describe("AgentSession aside delivery", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-aside-delivery-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("openai", "openai-test-key");
	});

	afterEach(async () => {
		await session?.dispose();
		authStorage.close();
		tempDir.removeSync();
		AsyncJobManager.resetForTests();
	});

	it.each([false, true])(
		"a user aside ends an owned-job wait without consuming the later job result (agent registry: %s)",
		async withRegistry => {
			const model = createMockModel({ provider: "openai", id: "gpt-test" }).model;
			const contexts: Context[] = [];
			const nextCall = Promise.withResolvers<void>();
			const waitStarted = Promise.withResolvers<void>();
			const job = Promise.withResolvers<string>();
			const manager: AsyncJobManagerApi = new AsyncJobManager({});
			const settings = Settings.isolated({
				"compaction.enabled": false,
				"todo.enabled": false,
				"launch.enabled": false,
			});
			settings.setModelRole("default", `${model.provider}/${model.id}`);
			const wait = new WaitTool({
				cwd: tempDir.path(),
				settings,
				asyncJobManager: manager,
				getAgentId: () => "Main",
				...(withRegistry ? { agentRegistry: AgentRegistry.global() } : {}),
			} as ToolSession);
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [wait], messages: [] },
				convertToLlm,
				streamFn: (_model, context) => {
					contexts.push(context);
					const first = contexts.length === 1;
					if (contexts.length === 2) nextCall.resolve();
					const message: AssistantMessage = {
						role: "assistant",
						content: first
							? [{ type: "toolCall", id: "wait-1", name: "wait", arguments: {} }]
							: [{ type: "text", text: "Acknowledged." }],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage: zeroUsage,
						stopReason: first ? "toolUse" : "stop",
						timestamp: Date.now(),
					};
					const stream = new AssistantMessageEventStream();
					queueMicrotask(() => {
						stream.push({ type: "start", partial: message });
						stream.push({ type: "done", reason: first ? "toolUse" : "stop", message });
					});
					return stream;
				},
			});
			session = new AgentSession({
				agent,
				sessionManager: SessionManager.inMemory(tempDir.path()),
				settings,
				modelRegistry: new ModelRegistry(authStorage),
				toolRegistry: new Map([[wait.name, wait as unknown as AgentTool]]),
				agentId: "Main",
				asyncJobManager: manager,
			});
			await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
			await session.deliverIrcMessage({
				id: "parked-peer",
				from: "Peer",
				to: "Main",
				body: "deferred wake",
				ts: Date.now(),
			});
			await setImmediate();
			session.subscribe(event => {
				if (event.type === "tool_execution_start" && event.toolName === "wait") waitStarted.resolve();
			});
			manager.register("bash", "pending", () => job.promise, { ownerId: "Main" });
			const run = session.prompt("go");
			try {
				await waitStarted.promise;
				await Bun.sleep(450);
				expect(contexts).toHaveLength(1);
				expect(manager.getRunningJobs({ ownerId: "Main" })).toHaveLength(1);
				await session.sendUserMessage("ASIDE_DURING_WAIT", { deliverAs: "aside" });
				const timer = setTimeout(() => nextCall.reject(new Error("Aside remained behind the pending wait")), 1_500);
				try {
					await nextCall.promise;
				} finally {
					clearTimeout(timer);
				}
				expect(JSON.stringify(contexts[1]?.messages)).toContain("ASIDE_DURING_WAIT");
				expect(JSON.stringify(contexts[1]?.messages)).toContain("Wait interrupted by message.");
				expect(JSON.stringify(contexts[1]?.messages)).not.toContain("deferred wake");
				expect(manager.getRunningJobs({ ownerId: "Main" })).toHaveLength(1);
			} finally {
				job.resolve("JOB_RESULT_AFTER_ASIDE");
				await run;
				await session.waitForRunEnd();
			}
			expect(
				session.agent.state.messages.filter(
					message => message.role === "user" && JSON.stringify(message.content).includes("ASIDE_DURING_WAIT"),
				),
			).toHaveLength(1);
			expect(JSON.stringify(contexts.at(-1)?.messages)).toContain("JOB_RESULT_AFTER_ASIDE");
			expect(
				session.agent.state.messages.filter(message => JSON.stringify(message).includes("JOB_RESULT_AFTER_ASIDE")),
			).toHaveLength(1);
			await session.setWorkPoolYieldItems([]);
			await session.waitForIdle();
			expect(JSON.stringify(contexts.at(-1)?.messages)).toContain("deferred wake");
		},
	);

	it("finishes the aside wake observation at turn end and still delivers the job's continuation (#11564)", async () => {
		const modelRegistry = new ModelRegistry(authStorage);
		const started = Promise.withResolvers<void>();
		const wakeModelCalled = Promise.withResolvers<void>();
		const observerFinished = Promise.withResolvers<void>();
		const continuationRan = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<string>();
		const events: string[] = [];
		const mock = createMockModel({
			provider: "openai",
			id: "gpt-test",
			responses: [
				() => {
					started.resolve();
					return { content: ["go turn"], delayMs: 60_000 };
				},
				() => {
					wakeModelCalled.resolve();
					return { content: ["started the rebuild"] };
				},
				() => {
					events.push("continuation-ran");
					continuationRan.resolve();
					return { content: ["rebuild finished"] };
				},
			],
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock.model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		const settings = Settings.isolated({ "compaction.enabled": false, "todo.enabled": false });
		settings.setModelRole("default", `${mock.model.provider}/${mock.model.id}`);
		const manager = new AsyncJobManager({});
		AsyncJobManager.setInstance(manager);
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry,
			toolRegistry: new Map(),
			agentId: "SubAgent",
			ownedAsyncJobManager: manager,
		});

		let buildStarted = false;
		session.setIrcWakeTurnObserver(_records => {
			events.push("observer-start");
			// The agent auto-backgrounded a build during the wake turn: the job
			// outlives the turn, and its async-result continuation still reaches
			// the agent after the observation ends. The continuation is a delivery
			// turn with its own observation, which starts nothing.
			if (!buildStarted) {
				buildStarted = true;
				manager.register(
					"bash",
					"wake rebuild",
					({ signal }) => untilAborted(signal, gate.promise).then(() => "build ok"),
					{ id: "wake-job", ownerId: "SubAgent" },
				);
			}
			return async () => {
				events.push("observer-finish");
				observerFinished.resolve();
			};
		});

		// The subagent's own run is executor-driven (agent-attributed), so only the
		// aside wake turn starts an observation; a user prompt would open its own.
		const run = session.prompt("go", { attribution: "agent" });
		await started.promise;
		await session.sendUserMessage("WAKE_BG_ASIDE", { deliverAs: "aside" });
		await session.abort({ reason: "internal" });
		await session.waitForIdle();
		await run.catch(() => {});
		await wakeModelCalled.promise;

		// The aside wake observation ends with its turn: the subagent's lane driver
		// (runLane) waits on the job and its continuation, so the session must not
		// also hold the observation open for them (both waiting deadlocks).
		await observerFinished.promise;
		gate.resolve("BUILD GREEN");
		await continuationRan.promise;
		await session.waitForIdle();

		expect(events).toEqual([
			"observer-start",
			"observer-finish",
			"observer-start",
			"continuation-ran",
			"observer-finish",
		]);
		expect(mock.calls.length).toBe(3);
		// The continuation turn received the job result through the delivery
		// (injected as the background-completion system notice).
		expect(JSON.stringify(mock.calls[2]!.context.messages)).toContain("build ok");
	});
});
