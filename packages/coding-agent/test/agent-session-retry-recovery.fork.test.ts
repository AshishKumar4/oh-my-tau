import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

const CODEX_STEER_REJECTION =
	"Codex error event: The experimental native turn lane cannot accept stateful WebSocket messages while a native turn is running. Start a new independent response.create turn instead. (code=unsupported_native_inflight_message)";

describe("AgentSession retry recovery", () => {
	let tempDir: TempDir;
	let fixtureDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let sessions: AgentSession[];
	let managers: SessionManager[];

	beforeAll(async () => {
		fixtureDir = TempDir.createSync("@pi-retry-recovery-fixture-");
		authStorage = await AuthStorage.create(path.join(fixtureDir.path(), "testauth.db"));
		modelRegistry = new ModelRegistry(authStorage, path.join(fixtureDir.path(), "models.yml"));
	});

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-retry-recovery-");
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		await authStorage.credentials.remove("anthropic");
		authStorage.keys.removeRuntime("anthropic");
		modelRegistry.clearSuppressedSelectors();
		sessions = [];
		managers = [];
	});

	afterEach(async () => {
		for (const activeSession of sessions.splice(0).reverse()) {
			await activeSession.dispose();
		}
		for (const manager of managers.splice(0).reverse()) {
			await manager.close();
		}
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
		fixtureDir.removeSync();
	});

	/**
	 * Runs one prompt against a primary model with a single-entry fallback chain,
	 * scripting each provider attempt in order. Returns the model each request
	 * went to and the fallback switches the session announced.
	 */
	async function runFallbackChainRecovery(
		responses: MockResponse[],
		maxRetries = 2,
		models: { primary: Model; fallback: Model } = {
			primary: getBundledModel("anthropic", "claude-sonnet-4-5"),
			fallback: getBundledModel("openai", "gpt-5.5"),
		},
	): Promise<{
		primary: string;
		fallback: string;
		requestedModels: string[];
		fallbackEvents: Array<Extract<AgentSessionEvent, { type: "retry_fallback_applied" }>>;
		sessionManager: SessionManager;
	}> {
		const { primary: model, fallback: fallbackModel } = models;
		if (!model || !fallbackModel) {
			throw new Error("Expected bundled primary and fallback test models to exist");
		}
		authStorage.keys.setRuntime(model.provider, `${model.provider}-test-key`);
		authStorage.keys.setRuntime(fallbackModel.provider, `${fallbackModel.provider}-test-key`);
		const primary = `${model.provider}/${model.id}`;
		const fallback = `${fallbackModel.provider}/${fallbackModel.id}`;

		const requestedModels: string[] = [];
		const mock = createMockModel({ responses });
		const agent = new Agent({
			getApiKey: requestedModel => modelRegistry.resolver(requestedModel, agent.sessionId),
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (requestedModel, context, options) => {
				requestedModels.push(`${requestedModel.provider}/${requestedModel.id}`);
				return mock.stream(requestedModel, context, options);
			},
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 100,
			"retry.maxRetries": maxRetries,
			"retry.modelFallback": true,
			"retry.fallbackChains": { default: [fallback] },
		});
		settings.setModelRole("default", primary);

		const sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "sessions"));
		managers.push(sessionManager);
		const session = new AgentSession({ agent, sessionManager, settings, modelRegistry });
		sessions.push(session);
		mockSchedulerWaitWithClock();
		const fallbackEvents: Array<Extract<AgentSessionEvent, { type: "retry_fallback_applied" }>> = [];
		session.subscribe(event => {
			if (event.type === "retry_fallback_applied") fallbackEvents.push(event);
		});

		await session.prompt("Trigger a socket drop");
		await session.waitForIdle();
		await sessionManager.flush();
		return { primary, fallback, requestedModels, fallbackEvents, sessionManager };
	}

	const codexModels = {
		primary: getBundledModel("openai-codex", "gpt-6-astra"),
		fallback: getBundledModel("openai-codex", "gpt-6.1-sol"),
	};
	const steerRejectedAfterThinking: MockResponse = {
		content: [{ type: "thinking", thinking: "planning the next tool call" }],
		stopReason: "error",
		errorMessage: CODEX_STEER_REJECTION,
	};

	it("does not walk the fallback chain for a Codex steering rejection even when no same-model retry is left", async () => {
		// The refusal classifies as a stale Responses replay (fork 6f422a4765): it
		// resets the provider session and retries the same model, and never walks
		// the fallback chain. With `retry.maxRetries: 0` the turn ends on the primary.
		// Deliberately differs from upstream 1979aea2dc (#14242), whose chain takes a
		// last-resort consult once the budget is spent: the refusal is session state,
		// not a model failure, and a fallback that pins the session to another model
		// is the bug 6f422a4765 fixed. Keep this when merging upstream.
		const { primary, requestedModels, fallbackEvents } = await runFallbackChainRecovery(
			[steerRejectedAfterThinking, { content: ["recovered on fallback"], stopReason: "stop" }],
			0,
			codexModels,
		);

		expect(requestedModels).toEqual([primary]);
		expect(fallbackEvents).toEqual([]);
	});
});
