import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { Agent, CompactionCancelledError } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	type AsyncResultEntry,
	buildAsyncResultBatchMessage,
} from "@oh-my-pi/pi-coding-agent/session/async-job-delivery";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	ContextNotesTool,
	GrepTool,
	NewContextTool,
	ReadTool,
	type Tool,
	type ToolSession,
} from "@oh-my-pi/pi-coding-agent/tools";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";

import {
	cfgCompactionAutoContinue,
	cfgCompactionExperimentalContextManagement,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";

type HookMode = "extension-veto" | "park";

describe.each([false, true])("AgentSession compaction cancellation source (experimental=%s)", experimental => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-compaction-cancellation-");
		vi.spyOn(globalThis, "fetch").mockRejectedValue(
			new Error("Network access is forbidden in compaction cancellation tests"),
		);
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
	});

	afterEach(async () => {
		await session?.dispose();
		authStorage.close();
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	async function createSession(mode: HookMode, entered?: () => void, gate?: Promise<void>): Promise<AgentSession> {
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("session_before_compact", async event => {
					if (mode === "extension-veto") return { cancel: true };
					entered?.();
					await gate;
					return {
						compaction: {
							summary: "compacted",
							shortSummary: undefined,
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					};
				});
			},
			tempDir.path(),
			new EventBus(),
			runtime,
			"compaction-cancellation-source",
		);
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const modelRegistry = new ModelRegistry(authStorage);
		const extensionRunner = new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic model");
		const settings = Settings.isolated({
			"compaction.keepRecentTokens": 1,
			"compaction.experimentalContextManagement": experimental,
		});
		const toolSession: ToolSession = {
			cwd: tempDir.path(),
			hasUI: false,
			settings,
			sessionManager,
			getSessionId: () => sessionManager.getSessionId(),
			getSessionFile: () => null,
			getSessionSpawns: () => null,
		};
		const tools: Tool[] = experimental
			? [
					new ReadTool(toolSession),
					new GrepTool(toolSession),
					new ContextNotesTool(toolSession),
					new NewContextTool(toolSession),
				]
			: [];
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools, messages: [] },
			convertToLlm,
		});

		sessionManager.appendMessage({ role: "user", content: "first turn", timestamp: Date.now() });
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "first answer" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: model.id,
			stopReason: "stop",
			usage: {
				input: 1_000,
				output: 100,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 1_100,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		});
		sessionManager.appendMessage({ role: "user", content: "second turn", timestamp: Date.now() });

		return new AgentSession({
			agent,
			sessionManager,
			settings,
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			builtInToolNames: tools.map(tool => tool.name),
			modelRegistry,
			extensionRunner,
		});
	}

	async function cancellationFrom(promise: Promise<unknown>): Promise<CompactionCancelledError> {
		try {
			await promise;
		} catch (error) {
			if (error instanceof CompactionCancelledError) return error;
			throw error;
		}
		throw new Error("Expected compaction cancellation");
	}

	if (!experimental) {
		it("delivers an idle async result after manual compaction on the persisted compacted context", async () => {
			const entered = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			session = await createSession("park", entered.resolve, gate.promise);
			const model = createMockModel({ responses: [{ content: ["result acknowledged"] }] });
			const requests: string[] = [];
			session.agent.streamFn = (activeModel, context, options) => {
				requests.push(JSON.stringify(context));
				return model.stream(activeModel, context, options);
			};
			session.agent.getApiKey = () => "test-key";
			session.yieldQueue.register<AsyncResultEntry>("async-result-repro", {
				build: buildAsyncResultBatchMessage,
			});
			const originalWait = SessionMaintenance.prototype.waitForContextReplacement;
			const flushStarted = Promise.withResolvers<void>();
			vi.spyOn(SessionMaintenance.prototype, "waitForContextReplacement").mockImplementation(function (
				this: SessionMaintenance,
			) {
				flushStarted.resolve();
				return originalWait.call(this);
			});

			const compaction = session.compact();
			await entered.promise;
			const receipt = session.yieldQueue.enqueueWithReceipt<AsyncResultEntry>("async-result-repro", {
				jobId: "job-during-compact",
				result: "JOB_DELIVERY_MARKER",
				job: undefined,
				durationMs: 0,
				epoch: 0,
			});
			let delivered = false;
			void receipt.then(() => {
				delivered = true;
			});
			try {
				await withTimeout(flushStarted.promise, 2_000, "Idle flush did not reach the compaction barrier");
				await scheduler.yield();
				expect(requests).toHaveLength(0);
				expect(delivered).toBe(false);
			} finally {
				gate.resolve();
				await compaction;
			}
			await withTimeout(receipt, 2_000, "Async result was not delivered after compaction");
			await session.waitForIdle();
			expect(session.sessionManager.getBranch()).toContainEqual(
				expect.objectContaining({
					type: "custom_message",
					customType: "async-result",
					content: expect.stringContaining("JOB_DELIVERY_MARKER"),
				}),
			);
			expect(requests).toHaveLength(1);
			expect(requests[0]).toContain("compacted");
			// The compacted turn is gone; of it the user's words stay and the agent's answer to them, marked as its own,
			// in the block beside the summary.
			expect(requests[0].split("first answer")).toHaveLength(2);
			expect(requests[0]).toMatch(/your answer:\\nfirst answer/);
			expect(requests[0]).toContain("JOB_DELIVERY_MARKER");
		});
	}

	it("drops the interrupted-turn resume when a parked prompt queues behind a turn started during its image normalization", async () => {
		const started = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		session = await createSession("park", started.resolve, gate.promise);
		cfgCompactionAutoContinue.override(session.settings, true);
		// The turn the manual compaction interrupts, so it owes a resume.
		session.agent.state.isStreaming = true;
		vi.spyOn(session, "abort").mockImplementation(async () => {
			session.agent.state.isStreaming = false;
		});
		const prompts = vi.spyOn(session.agent, "prompt").mockImplementation(async () => {});
		const continues = vi.spyOn(session.agent, "continue").mockImplementation(async () => {});
		const normalizing = Promise.withResolvers<void>();
		const normalized = Promise.withResolvers<void>();
		vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			normalizing.resolve();
			await normalized.promise;
			return images;
		});

		const compaction = session.compact();
		await started.promise;
		// Parks on the compaction barrier, then passes the idle check and suspends
		// in image normalization.
		const prompt = session.prompt("look at this", {
			images: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }],
			streamingBehavior: "followUp",
		});
		gate.resolve();
		await compaction;
		await normalizing.promise;
		// Another turn takes the session meanwhile, so the prompt queues behind it.
		session.agent.state.isStreaming = true;
		normalized.resolve();
		expect(await prompt).toBe(true);
		expect(session.agent.hasQueuedMessages()).toBe(true);

		// The queued prompt is the user's next intent: the interrupted turn is not
		// resumed on top of it once the session settles.
		session.agent.state.isStreaming = false;
		await Bun.sleep(250);
		await session.waitForIdle();
		expect(prompts).not.toHaveBeenCalled();
		expect(continues).not.toHaveBeenCalled();
	});
	if (experimental) {
		for (const mutation of ["branch", "disable"] as const) {
			it(`rejects a rollover when ${mutation} changes during an awaited hook`, async () => {
				const started = Promise.withResolvers<void>();
				const gate = Promise.withResolvers<void>();
				session = await createSession("park", started.resolve, gate.promise);
				const cancellation = cancellationFrom(session.compact());
				await started.promise;
				if (mutation === "branch") {
					const first = session.sessionManager.getBranch()[0];
					if (!first) throw new Error("Expected seeded history");
					session.sessionManager.branch(first.id);
				} else {
					cfgCompactionExperimentalContextManagement.override(session.settings, false);
				}
				gate.resolve();
				await cancellation;
				expect(session.sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(0);
			});
		}

		it("retains saved notes when disabling the experiment before legacy compaction", async () => {
			session = await createSession("park");
			session.sessionManager.appendCustomEntry("experimental_context_notes", {
				version: 1,
				text: "Preserve the rollback decision.",
			});
			cfgCompactionExperimentalContextManagement.override(session.settings, false);
			const result = await session.compact();
			if (!result) throw new Error("expected a compaction result");
			expect(result.summary).toBe("compacted");
			expect(JSON.stringify(session.agent.state.messages)).toContain("Preserve the rollback decision.");
		});
	}
});
