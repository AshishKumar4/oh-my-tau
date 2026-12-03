import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createCompactionSummaryMessage } from "@oh-my-pi/pi-agent-core/compaction";
import {
	type AnthropicFallbackCreditHandle,
	type Api,
	type AssistantMessage,
	Effort,
	type Model,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { buildParams } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { __resetDirsFromEnvForTests, TempDir } from "@oh-my-pi/pi-utils";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { restoreEnvValue } from "./helpers/settings-test-state";

type AutoRetryStartEvent = Extract<AgentSessionEvent, { type: "auto_retry_start" }>;
type AutoRetryEndEvent = Extract<AgentSessionEvent, { type: "auto_retry_end" }>;

const FALLBACK_TEST_RETRY_AFTER_MS = 60_000;

function trackRetryEvents(session: AgentSession): {
	retryStartEvents: AutoRetryStartEvent[];
	retryEndEvents: AutoRetryEndEvent[];
} {
	const retryStartEvents: AutoRetryStartEvent[] = [];
	const retryEndEvents: AutoRetryEndEvent[] = [];
	session.subscribe(event => {
		if (event.type === "auto_retry_start") {
			retryStartEvents.push(event);
		}
		if (event.type === "auto_retry_end") {
			retryEndEvents.push(event);
		}
	});
	return { retryStartEvents, retryEndEvents };
}

function getLastAssistantMessage(session: AgentSession): AssistantMessage {
	const lastMessage = session.messages.at(-1);
	if (lastMessage?.role !== "assistant") {
		throw new Error("Expected final assistant message");
	}
	return lastMessage;
}

function createFallbackAgent(
	primaryModel: Model,
	requestedModels: string[],
	options: { retryAfterMs?: number; firstError?: string | Error } = {},
): Agent {
	const retryAfterMs = options.retryAfterMs ?? FALLBACK_TEST_RETRY_AFTER_MS;
	const firstError = options.firstError ?? `rate limit exceeded retry-after-ms=${retryAfterMs}`;
	const mock = createMockModel();
	let primaryAttempts = 0;
	return new Agent({
		getApiKey: model => `${model.provider}-test-key`,
		initialState: {
			model: primaryModel,
			systemPrompt: ["Test"],
			tools: [],
			messages: [],
		},
		streamFn: (model, context, options) => {
			requestedModels.push(`${model.provider}/${model.id}`);
			if (model.provider === primaryModel.provider && model.id === primaryModel.id && primaryAttempts === 0) {
				primaryAttempts += 1;
				mock.push({ throw: firstError });
			} else {
				mock.push({ content: [`ok:${model.provider}/${model.id}`] });
			}
			return mock.stream(model, context, options);
		},
	});
}

function emptyUsage(): AssistantMessage["usage"] {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function advisorNativeSummary(provider: string) {
	const compactionItem = { type: "compaction", encrypted_content: "native-advisor-transition-state" };
	const replacementHistory = [
		{
			type: "message",
			role: "user",
			content: [{ type: "input_text", text: "retained-advisor-transition-decision" }],
		},
		compactionItem,
	];
	return {
		...createCompactionSummaryMessage("Native advisor history", 100_000, new Date().toISOString(), {
			providerPayload: { type: "openaiResponsesHistory", provider, items: replacementHistory },
		}),
		preserveData: { openaiRemoteCompaction: { provider, replacementHistory, compactionItem } },
		advisorUsageAnchorStartIndex: 1,
	};
}

/** A stream that ends with a finalized provider error, as a provider stream does. */
function finalizedErrorStream(model: Model<Api>, failure: AIError.FinalizeResult): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		const partial: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: emptyUsage(),
			stopReason: failure.stopReason,
			errorMessage: failure.message,
			errorStatus: failure.status,
			errorId: failure.id,
			timestamp: Date.now(),
		};
		stream.push({ type: "error", reason: "error", error: partial });
	});
	return stream;
}

describe("AgentSession retry fallback", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let sharedRegistry: ModelRegistry;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	// Restored in afterEach after any test that redirects the agent dir.
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	const originalPiProfile = process.env.PI_PROFILE;
	const originalOmpProfile = process.env.OMP_PROFILE;

	// The model registry is an immutable fixture whose construction builds a
	// canonical index over ~2.7k bundled models (~100ms). Build it (and the
	// auth DB) once for the whole file instead of per-test; reset only the
	// mutable retry-fallback cooldown state between tests.
	beforeAll(async () => {
		tempDir = TempDir.createSync("@pi-retry-fallback-");
		await initTheme();
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
		authStorage.keys.setRuntime("openai", "openai-test-key");
		authStorage.keys.setRuntime("fireworks", "fireworks-test-key");
		authStorage.keys.setRuntime("google", "google-test-key");
		authStorage.keys.setRuntime("google-vertex", "google-vertex-test-key");
		authStorage.keys.setRuntime("openrouter", "openrouter-test-key");
		authStorage.keys.setRuntime("devin", "devin-test-key");
		authStorage.keys.setRuntime("openai-codex", "openai-codex-test-key");
		sharedRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	beforeEach(() => {
		// Reset to the shared registry (a few tests reassign it to a scoped
		// instance) and clear cooldown suppressions left by fallback-path tests
		// (default 5-minute suppression) so state never leaks between tests.
		modelRegistry = sharedRegistry;
		modelRegistry.clearSuppressedSelectors();
	});

	afterEach(async () => {
		if (session) {
			await session.dispose();
			session = undefined;
		}
		vi.restoreAllMocks();
		restoreEnvValue("PI_CODING_AGENT_DIR", originalAgentDir);
		restoreEnvValue("PI_PROFILE", originalPiProfile);
		restoreEnvValue("OMP_PROFILE", originalOmpProfile);
		__resetDirsFromEnvForTests();
	});

	it("retries a Codex native-lane refusal on the same model despite a configured chain", async () => {
		const primaryModel = getBundledModel("openai-codex", "gpt-5.6-sol");
		const fallbackModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!primaryModel || !fallbackModel) {
			throw new Error("Expected bundled native-lane retry models");
		}

		const requestedModels: string[] = [];
		const agent = createFallbackAgent(primaryModel, requestedModels, {
			firstError:
				"Codex error event: The experimental native turn lane cannot accept stateful WebSocket messages while a native turn is running. Start a new independent response.create turn instead. (code=unsupported_native_inflight_message)",
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.fallbackChains": {
				default: [`${fallbackModel.provider}/${fallbackModel.id}`],
			},
		});
		settings.setModelRole("default", `${primaryModel.provider}/${primaryModel.id}`);

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});
		await session.prompt("Answer while the native lane is busy");
		await session.waitForIdle();

		expect(requestedModels).toEqual([
			`${primaryModel.provider}/${primaryModel.id}`,
			`${primaryModel.provider}/${primaryModel.id}`,
		]);
		expect(session.model?.provider).toBe(primaryModel.provider);
		expect(session.model?.id).toBe(primaryModel.id);
	});

	it("adopts a fallback refitted to the session's own window settings", async () => {
		// The registry's settings put the fallback on its extended window; the
		// session's settings (a subagent with model thresholds off) keep it standard.
		// The agent fits every model it adopts, so the swap lands on a refitted row.
		const primaryModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!primaryModel) throw new Error("Expected bundled anthropic/claude-sonnet-4-5");
		const registrySettings = Settings.isolated({
			"compaction.modelThresholds": { "openai/gpt-5.6-terra": 400_000 },
		});
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models-window.yml"), {
			settings: registrySettings,
		});
		const registryRow = modelRegistry.find("openai", "gpt-5.6-terra");
		const tiers = modelRegistry.contextWindowTiers({ provider: "openai", id: "gpt-5.6-terra" });
		if (!registryRow || !tiers) throw new Error("Expected openai/gpt-5.6-terra with two window tiers");
		expect(registryRow.contextWindow).toBe(tiers.extended);

		const requestedModels: string[] = [];
		const agent = createFallbackAgent(primaryModel, requestedModels);
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"compaction.modelThresholdsEnabled": false,
			"retry.baseDelayMs": 5,
			"retry.fallbackChains": { default: ["openai/gpt-5.6-terra"] },
		});
		settings.setModelRole("default", `${primaryModel.provider}/${primaryModel.id}`);
		const registry = modelRegistry;
		agent.setModelResolver(next => registry.fitContextWindow(next, settings));
		const sessionManager = SessionManager.inMemory();
		session = new AgentSession({ agent, sessionManager, settings, modelRegistry });
		const fallbackAppliedEvents: Array<Extract<AgentSessionEvent, { type: "retry_fallback_applied" }>> = [];
		session.subscribe(event => {
			if (event.type === "retry_fallback_applied") fallbackAppliedEvents.push(event);
		});

		await session.prompt("Recover on the fallback");
		await session.waitForIdle();

		expect(fallbackAppliedEvents.map(event => event.to)).toEqual(["openai/gpt-5.6-terra"]);
		expect(session.model?.id).toBe("gpt-5.6-terra");
		expect(session.model?.contextWindow).toBe(tiers.standard);
		expect(
			sessionManager
				.getEntries()
				.some(entry => entry.type === "model_change" && entry.model === "openai/gpt-5.6-terra"),
		).toBe(true);
		expect(requestedModels.at(-1)).toBe("openai/gpt-5.6-terra");
	});

	it("skips a fallback whose window at the session's settings the context exceeds, though the registry's row fits it", async () => {
		// Between the fallback's tiers: the registry's extended row fits this context,
		// the standard window the session would run the fallback with does not.
		const primaryModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!primaryModel) throw new Error("Expected bundled anthropic/claude-sonnet-4-5");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models-window.yml"), {
			settings: Settings.isolated({ "compaction.modelThresholds": { "openai/gpt-5.6-terra": 400_000 } }),
		});
		const tiers = modelRegistry.contextWindowTiers({ provider: "openai", id: "gpt-5.6-terra" });
		if (!tiers) throw new Error("Expected openai/gpt-5.6-terra with two window tiers");
		// The standard window's worth of text: over its budget, well inside the extended one's.
		const contextTokens = tiers.standard;

		const requestedModels: string[] = [];
		const agent = createFallbackAgent(primaryModel, requestedModels);
		// About one token per repeat: the stored context the fallback would be sent.
		agent.replaceMessages([{ role: "user", content: "lorem ".repeat(contextTokens), timestamp: 1 }]);
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"compaction.modelThresholdsEnabled": false,
			"retry.baseDelayMs": 5,
			// With the fallback skipped, the turn ends on the primary's wait instead of sleeping through it.
			"retry.maxDelayMs": 1_000,
			"retry.fallbackChains": { default: ["openai/gpt-5.6-terra"] },
		});
		settings.setModelRole("default", `${primaryModel.provider}/${primaryModel.id}`);
		const registry = modelRegistry;
		agent.setModelResolver(next => registry.fitContextWindow(next, settings));
		session = new AgentSession({ agent, sessionManager: SessionManager.inMemory(), settings, modelRegistry });
		const fallbackAppliedEvents: Array<Extract<AgentSessionEvent, { type: "retry_fallback_applied" }>> = [];
		session.subscribe(event => {
			if (event.type === "retry_fallback_applied") fallbackAppliedEvents.push(event);
		});

		await session.prompt("Recover without the undersized fallback");
		await session.waitForIdle();

		expect(fallbackAppliedEvents).toEqual([]);
		expect(requestedModels).not.toContain("openai/gpt-5.6-terra");
		expect(session.model?.id).toBe(primaryModel.id);
	});

	it.each(["enabled", "remote-disabled", "model-disabled"])(
		"skips incompatible advisor retries and replays compatible history with %s compaction",
		async policy => {
			const primary = getBundledModel("openai", "gpt-5")!;
			const compatibleBase = getBundledModel("openai", "gpt-5-mini")!;
			const compatible =
				policy === "model-disabled"
					? { ...compatibleBase, remoteCompaction: { ...compatibleBase.remoteCompaction, enabled: false } }
					: compatibleBase;
			const foreign = getBundledModel("anthropic", "claude-sonnet-4-5")!;
			const wrongApi: Model = { ...getBundledModel("openai", "gpt-4o")!, api: "openai-completions" };
			const wrongAnthropicApi: Model = {
				...getBundledModel("openai", "gpt-4o-mini")!,
				api: "anthropic-messages",
				remoteCompaction: { enabled: true, api: "openai-responses" },
			};
			const selector = (model: Model) => `${model.provider}/${model.id}`;
			const mainMock = createMockModel({ responses: [{ content: ["Primary complete"] }] });
			const advisorMock = createMockModel();
			const requestedModels: Model[] = [];
			const recovered = Promise.withResolvers<void>();
			const settings = Settings.isolated({
				"compaction.enabled": false,
				"compaction.methodOrder": policy === "remote-disabled" ? ["soft"] : ["remote", "soft"],
				"retry.baseDelayMs": 5,
				"retry.fallbackChains": {
					advisor: [selector(foreign), selector(wrongApi), selector(wrongAnthropicApi), selector(compatible)],
				},
				"advisor.syncBacklog": "1",
			});
			settings.setModelRole("advisor", selector(primary));
			vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([
				primary,
				foreign,
				wrongApi,
				wrongAnthropicApi,
				compatible,
			]);
			vi.spyOn(modelRegistry.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
			session = new AgentSession({
				agent: new Agent({
					getApiKey: () => "test-key",
					initialState: { model: primary, systemPrompt: [], tools: [] },
					streamFn: mainMock.stream,
				}),
				sessionManager: SessionManager.inMemory(),
				settings,
				modelRegistry,
				advisorStreamFn: (model, context, options) => {
					requestedModels.push(model);
					advisorMock.push(
						model.id === primary.id
							? { throw: "rate limit exceeded retry-after-ms=60000" }
							: { content: ["Advisor recovered"] },
					);
					return advisorMock.stream(model, context, options);
				},
			});
			session.subscribe(event => {
				if (event.type === "retry_fallback_succeeded") recovered.resolve();
			});
			session.setAdvisorEnabled(true);
			const advisor = session.getAdvisorAgent()!;
			advisor.replaceMessages([advisorNativeSummary(primary.provider)]);

			await session.prompt("review with native history through a provider outage");
			await recovered.promise;

			expect(requestedModels.map(selector)).toEqual([selector(primary), selector(compatible)]);
			expect(advisor.state.model.api).toBe(compatible.api);
			const wire = JSON.stringify(
				buildParams(
					advisor.state.model as Model<"openai-responses">,
					advisorMock.calls.at(-1)!.context,
					undefined,
					undefined,
				).params.input,
			);
			expect(wire.match(/retained-advisor-transition-decision/g)).toHaveLength(1);
			expect(wire.match(/native-advisor-transition-state/g)).toHaveLength(1);
		},
	);

	it.each(["foreign", "enabled", "remote-disabled", "model-disabled"])(
		"restores an advisor primary without losing native replay with %s compaction",
		async policy => {
			const compatible = policy !== "foreign";
			const primaryBase = compatible
				? getBundledModel("openai", "gpt-5-mini")!
				: getBundledModel("anthropic", "claude-sonnet-4-5")!;
			const primary =
				policy === "model-disabled"
					? { ...primaryBase, remoteCompaction: { ...primaryBase.remoteCompaction, enabled: false } }
					: primaryBase;
			const fallback = getBundledModel("openai", "gpt-5")!;
			const primarySelector = `${primary.provider}/${primary.id}`;
			const fallbackSelector = `${fallback.provider}/${fallback.id}`;
			const mainMock = createMockModel({
				responses: [{ content: ["Primary complete"] }, { content: ["Primary complete again"] }],
			});
			const advisorMock = createMockModel();
			const requestedModels: string[] = [];
			const recovered = Promise.withResolvers<void>();
			const settings = Settings.isolated({
				"compaction.enabled": false,
				"compaction.methodOrder": policy === "remote-disabled" ? ["soft"] : ["remote", "soft"],
				"retry.baseDelayMs": 5,
				"retry.fallbackChains": { advisor: [fallbackSelector] },
				"advisor.syncBacklog": "1",
			});
			settings.setModelRole("advisor", primarySelector);
			vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([primary, fallback]);
			vi.spyOn(modelRegistry.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
			session = new AgentSession({
				agent: new Agent({
					getApiKey: () => "test-key",
					initialState: { model: primary, systemPrompt: [], tools: [] },
					streamFn: mainMock.stream,
				}),
				sessionManager: SessionManager.inMemory(),
				settings,
				modelRegistry,
				advisorStreamFn: (model, context, options) => {
					requestedModels.push(`${model.provider}/${model.id}`);
					advisorMock.push(
						requestedModels.length === 1
							? { throw: "rate limit exceeded retry-after-ms=1000" }
							: { content: ["Advisor reviewed"] },
					);
					return advisorMock.stream(model, context, options);
				},
			});
			session.subscribe(event => {
				if (event.type === "retry_fallback_succeeded") recovered.resolve();
			});
			session.setAdvisorEnabled(true);

			await session.prompt("cross providers while history is still portable");
			await recovered.promise;
			expect(requestedModels).toEqual([primarySelector, fallbackSelector]);
			const advisor = session.getAdvisorAgent()!;
			advisor.replaceMessages([advisorNativeSummary(fallback.provider)]);
			vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2_000);

			await session.prompt("review after primary cooldown expires");
			await session.waitForIdle();

			expect(requestedModels).toEqual([
				primarySelector,
				fallbackSelector,
				compatible ? primarySelector : fallbackSelector,
			]);
			expect(advisor.state.model.id).toBe(compatible ? primary.id : fallback.id);
			const wire = JSON.stringify(
				buildParams(
					advisor.state.model as Model<"openai-responses">,
					advisorMock.calls.at(-1)!.context,
					undefined,
					undefined,
				).params.input,
			);
			expect(wire.match(/retained-advisor-transition-decision/g)).toHaveLength(1);
			expect(wire.match(/native-advisor-transition-state/g)).toHaveLength(1);
		},
	);

	it.each([
		{
			fallbackOn: "usage-limit",
			error: "503 Service Unavailable",
			failures: 1,
			requests: ["primary", "primary"],
			stop: "stop",
		},
		{
			fallbackOn: "usage-limit",
			error: "503 Service Unavailable",
			failures: 9,
			requests: ["primary", "primary", "primary"],
			stop: "error",
		},
		{
			fallbackOn: "usage-limit",
			error: "unrecoverable model quirk",
			failures: 9,
			requests: ["primary"],
			stop: "error",
		},
		{
			fallbackOn: "usage-limit",
			error: "429 usage_limit_reached",
			failures: 9,
			requests: ["primary", "fallback"],
			stop: "stop",
		},
		{
			fallbackOn: "except-usage-limit",
			error: "429 usage_limit_reached",
			failures: 9,
			requests: ["primary"],
			stop: "error",
		},
		{
			fallbackOn: "except-usage-limit",
			error: "503 Service Unavailable",
			failures: 9,
			requests: ["primary", "fallback"],
			stop: "stop",
		},
	] as const)(
		"retry.fallbackOn $fallbackOn: $error failing $failures time(s) requests $requests",
		async ({ fallbackOn, error, failures, requests, stop }) => {
			mockSchedulerWaitWithClock();
			vi.spyOn(modelRegistry.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
			const primaryModel = getBundledModel("anthropic", "claude-sonnet-4-5");
			const fallbackModel = getBundledModel("openai", "gpt-4o-mini");
			if (!primaryModel || !fallbackModel) {
				throw new Error("Expected bundled test models to exist");
			}

			const mock = createMockModel();
			const requested: string[] = [];
			let primaryFailures = 0;
			const agent = new Agent({
				getApiKey: model => `${model.provider}-test-key`,
				initialState: {
					model: primaryModel,
					systemPrompt: ["Test"],
					tools: [],
					messages: [],
				},
				streamFn: (model, context, options) => {
					const onPrimary = model.provider === primaryModel.provider;
					requested.push(onPrimary ? "primary" : "fallback");
					if (onPrimary && primaryFailures < failures) {
						primaryFailures++;
						mock.push({ throw: error });
					} else {
						mock.push({ content: ["ok"] });
					}
					return mock.stream(model, context, options);
				},
			});

			const settings = Settings.isolated({
				"compaction.enabled": false,
				"retry.maxRetries": 2,
				"retry.fallbackOn": fallbackOn,
				"retry.fallbackChains": {
					[`${primaryModel.provider}/${primaryModel.id}`]: [`${fallbackModel.provider}/${fallbackModel.id}`],
				},
			});

			session = new AgentSession({
				agent,
				sessionManager: SessionManager.inMemory(),
				settings,
				modelRegistry,
			});

			await session.prompt("Recover or surface");
			await session.waitForIdle();

			expect(requested).toEqual([...requests]);
			expect(session.model?.provider).toBe(
				requests.at(-1) === "fallback" ? fallbackModel.provider : primaryModel.provider,
			);
			expect(getLastAssistantMessage(session).stopReason).toBe(stop);
		},
	);
	it.each<{
		name: string;
		failure: MockResponse | (() => Promise<AIError.FinalizeResult>);
		extraSettings?: Record<string, unknown>;
		primaryAttempts: number;
	}>([
		{
			// The org-wide input-tokens-per-minute cap, as Anthropic (and a LiteLLM
			// gateway in front of it) reports it: transient, so the same model is
			// retryable, but the model itself is the one being throttled. With
			// retry.rateLimitWalksChain on, the chain is walked at once.
			name: "a per-minute rate limit with retry.rateLimitWalksChain on",
			failure: {
				throw: '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your organization\'s rate limit of 10,000,000 input tokens per minute (org: test-org, model: claude-sonnet-4-5). Reduce the prompt length or the maximum tokens requested, or try again later."}} retry-after-ms=1',
			},
			extraSettings: { "retry.rateLimitWalksChain": true },
			primaryAttempts: 1,
		},
		{
			// A retryable 429 whose text names another cap (here a concurrency cap):
			// the status alone says the model is throttled.
			name: "a 429 concurrency cap with retry.rateLimitWalksChain on",
			failure: () =>
				AIError.finalize(
					Object.assign(new Error("concurrent connections limit (retry-after-ms=1)"), { status: 429 }),
					{
						api: "anthropic-messages",
						provider: "anthropic",
						model: "claude-sonnet-4-5",
					},
				),
			extraSettings: { "retry.rateLimitWalksChain": true },
			primaryAttempts: 1,
		},
		{
			// "Too many tokens" on a 429 is a throttle, not overflow: it walks the chain.
			name: "a Bedrock 429 token-cap body with retry.rateLimitWalksChain on",
			failure: () =>
				AIError.finalize(
					Object.assign(
						new Error(
							"429 Too many tokens, please wait before trying again. (type=rate_limit_error param=rate_limit_exceeded) retry-after-ms=1",
						),
						{ status: 429 },
					),
					{
						api: "anthropic-messages",
						provider: "anthropic",
						model: "claude-sonnet-4-5",
					},
				),
			extraSettings: { "retry.rateLimitWalksChain": true },
			primaryAttempts: 1,
		},
		{
			// The default keeps the signed-thinking deferral for rate limits: the
			// throttled model keeps its whole retry budget before the chain.
			name: "a per-minute rate limit under the default settings",
			failure: {
				throw: '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your organization\'s rate limit of 10,000,000 input tokens per minute (org: test-org, model: claude-sonnet-4-5). Reduce the prompt length or the maximum tokens requested, or try again later."}} retry-after-ms=1',
			},
			primaryAttempts: 4,
		},
	])(
		"reaches the Anthropic fallback after $primaryAttempts attempt(s) on the signing model when it fails with $name",
		async ({ failure, extraSettings, primaryAttempts }) => {
			const primaryModel = getBundledModel("anthropic", "claude-sonnet-4-5");
			const fallbackModel = getBundledModel("anthropic", "claude-opus-4-5");
			if (!primaryModel || !fallbackModel) {
				throw new Error("Expected bundled Anthropic test models to exist");
			}

			const finalized = typeof failure === "function" ? await failure() : undefined;
			const scripted = typeof failure === "function" ? undefined : failure;
			const mock = createMockModel();
			const requestedModels: string[] = [];
			const fallbackAppliedEvents: Array<Extract<AgentSessionEvent, { type: "retry_fallback_applied" }>> = [];
			let requestCount = 0;
			const agent = new Agent({
				getApiKey: model => `${model.provider}-test-key`,
				initialState: { model: primaryModel, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: (model, context, options) => {
					requestCount++;
					requestedModels.push(`${model.provider}/${model.id}`);
					if (requestCount === 1) {
						mock.push({
							content: [
								{
									type: "thinking",
									thinking: "Signed Sonnet reasoning.",
									thinkingSignature: "sonnet-signature",
								},
								"Seeded turn",
							],
						});
					} else if (model.id === primaryModel.id) {
						if (finalized) return finalizedErrorStream(model, finalized);
						if (scripted) mock.push(scripted);
					} else {
						mock.push({ content: ["Recovered on Opus"] });
					}
					return mock.stream(model, context, options);
				},
			});

			session = new AgentSession({
				agent,
				sessionManager: SessionManager.inMemory(),
				settings: Settings.isolated({
					"compaction.enabled": false,
					"retry.baseDelayMs": 1,
					"retry.maxRetries": 3,
					"retry.fallbackChains": {
						"anthropic/*": [`${fallbackModel.provider}/${fallbackModel.id}`],
					},
					...extraSettings,
				}),
				modelRegistry,
			});
			session.subscribe(event => {
				if (event.type === "retry_fallback_applied") fallbackAppliedEvents.push(event);
			});

			await session.prompt("Seed signed thinking");
			await session.waitForIdle();
			const seededAssistant = agent.state.messages.findLast(
				(message): message is AssistantMessage => message.role === "assistant",
			);
			if (!seededAssistant) throw new Error("Expected seeded assistant message");
			seededAssistant.api = primaryModel.api;
			seededAssistant.provider = primaryModel.provider;
			seededAssistant.model = primaryModel.id;
			await session.prompt("Hit the rate limit on the signing model");
			await session.waitForIdle();

			expect(requestedModels).toEqual([
				`${primaryModel.provider}/${primaryModel.id}`,
				...Array.from({ length: primaryAttempts }, () => `${primaryModel.provider}/${primaryModel.id}`),
				`${fallbackModel.provider}/${fallbackModel.id}`,
			]);
			expect(fallbackAppliedEvents).toEqual([
				expect.objectContaining({ to: `${fallbackModel.provider}/${fallbackModel.id}` }),
			]);
			expect(session.model?.id).toBe(fallbackModel.id);
			expect(getLastAssistantMessage(session).stopReason).toBe("stop");
		},
	);

	it.each<{ name: string; failure: MockResponse; settings: Record<string, unknown> }>([
		{
			name: "a rate-limit wait past retry.maxDelayMs",
			failure: {
				throw: '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}} retry-after=11180',
			},
			settings: { "retry.maxDelayMs": 100 },
		},
		{
			name: "a classifier refusal",
			failure: {
				stopReason: "error",
				stopDetails: { type: "refusal", category: "cyber", explanation: "Classifier declined." },
				errorMessage: "Refusal (cyber): Classifier declined this turn.",
			},
			settings: {},
		},
		{
			name: "an account-policy denial and no sibling credential to rotate to",
			failure: {
				stopReason: "error",
				errorMessage:
					"This content was flagged for possible cybersecurity risk. Join Trusted Access for Cyber. (code=cyber_policy)",
			},
			settings: {},
		},
		{
			name: "a non-retryable error",
			failure: { throw: "unrecoverable model quirk" },
			settings: {},
		},
	])(
		"walks the Anthropic chain when the signing model fails with $name, which it does not retry",
		async ({ failure, settings: extraSettings }) => {
			const primaryModel = getBundledModel("anthropic", "claude-sonnet-4-5");
			const fallbackModel = getBundledModel("anthropic", "claude-opus-4-5");
			if (!primaryModel || !fallbackModel) {
				throw new Error("Expected bundled Anthropic test models to exist");
			}

			const mock = createMockModel();
			const requestedModels: string[] = [];
			const fallbackAppliedEvents: Array<Extract<AgentSessionEvent, { type: "retry_fallback_applied" }>> = [];
			let requestCount = 0;
			const agent = new Agent({
				getApiKey: model => `${model.provider}-test-key`,
				initialState: { model: primaryModel, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: (model, context, options) => {
					requestCount++;
					requestedModels.push(`${model.provider}/${model.id}`);
					if (requestCount === 1) {
						mock.push({
							content: [
								{
									type: "thinking",
									thinking: "Signed Sonnet reasoning.",
									thinkingSignature: "sonnet-signature",
								},
								"Seeded turn",
							],
						});
					} else if (model.id === primaryModel.id) {
						mock.push(failure);
					} else {
						mock.push({ content: ["Recovered on Opus"] });
					}
					return mock.stream(model, context, options);
				},
			});

			session = new AgentSession({
				agent,
				sessionManager: SessionManager.inMemory(),
				settings: Settings.isolated({
					"compaction.enabled": false,
					"retry.baseDelayMs": 1,
					"retry.maxRetries": 3,
					"retry.fallbackChains": {
						"anthropic/*": [`${fallbackModel.provider}/${fallbackModel.id}`],
					},
					...extraSettings,
				}),
				modelRegistry,
			});
			session.subscribe(event => {
				if (event.type === "retry_fallback_applied") fallbackAppliedEvents.push(event);
			});

			await session.prompt("Seed signed thinking");
			await session.waitForIdle();
			const seededAssistant = agent.state.messages.findLast(
				(message): message is AssistantMessage => message.role === "assistant",
			);
			if (!seededAssistant) throw new Error("Expected seeded assistant message");
			seededAssistant.api = primaryModel.api;
			seededAssistant.provider = primaryModel.provider;
			seededAssistant.model = primaryModel.id;
			await session.prompt("Fail on the signing model");
			await session.waitForIdle();

			expect(requestedModels).toEqual([
				`${primaryModel.provider}/${primaryModel.id}`,
				`${primaryModel.provider}/${primaryModel.id}`,
				`${fallbackModel.provider}/${fallbackModel.id}`,
			]);
			expect(fallbackAppliedEvents).toEqual([
				expect.objectContaining({ to: `${fallbackModel.provider}/${fallbackModel.id}` }),
			]);
			expect(session.model?.id).toBe(fallbackModel.id);
			expect(getLastAssistantMessage(session).stopReason).toBe("stop");
		},
	);

	it.each([
		// Fable → Opus 4.8 and Opus 5.5 → Opus 5 are catalog-permitted fallback-credit target pairs.
		{ primaryId: "claude-fable-5", fallbackId: "claude-opus-4-8", swapRebuildsPrompt: false, nonTargetFirst: false },
		{ primaryId: "claude-fable-5", fallbackId: "claude-opus-4-8", swapRebuildsPrompt: true, nonTargetFirst: false },
		{ primaryId: "claude-opus-5-5", fallbackId: "claude-opus-5", swapRebuildsPrompt: false, nonTargetFirst: false },
		// A refusal may move to another Claude model, but a chain entry the credit cannot
		// target (Opus 5.5 for Fable) must not take the hop ahead of one it can and forfeit the credit.
		{ primaryId: "claude-fable-5", fallbackId: "claude-opus-4-8", swapRebuildsPrompt: false, nonTargetFirst: true },
	])(
		"redeems Anthropic fallback credit across a same-provider refusal fallback with signed thinking unless the swap rebuilt the prompt (%o)",
		async ({ primaryId, fallbackId, swapRebuildsPrompt, nonTargetFirst }) => {
			const primaryModel = getBundledModel("anthropic", primaryId);
			const fallbackModel = getBundledModel("anthropic", fallbackId);
			if (!primaryModel || !fallbackModel) {
				throw new Error("Expected bundled test models to exist");
			}

			const requestedModels: string[] = [];
			const fallbackAppliedEvents: Array<Extract<AgentSessionEvent, { type: "retry_fallback_applied" }>> = [];
			const mock = createMockModel({ provider: "anthropic", id: primaryModel.id });
			const refusalDetails = {
				type: "refusal",
				category: "cyber",
				explanation: "Classifier declined this turn.",
				fallback_credit_token: "fct_signed_test",
				fallback_has_prefill_claim: true,
			};
			let requestCount = 0;
			let fallbackTurnRedemption: AnthropicFallbackCreditHandle | undefined;
			const agent = new Agent({
				getApiKey: model => `${model.provider}-test-key`,
				initialState: {
					model: primaryModel,
					systemPrompt: ["Test"],
					tools: [],
					messages: [],
				},
				streamFn: (model, context, options) => {
					requestCount++;
					requestedModels.push(`${model.provider}/${model.id}`);
					if (requestCount === 1) {
						mock.push({
							content: [
								{
									type: "thinking",
									thinking: "Signed Sonnet reasoning.",
									thinkingSignature: "sonnet-signature",
								},
								"Seeded turn",
							],
						});
					} else if (requestCount === 2) {
						mock.push({
							content: [
								{
									type: "thinking",
									thinking: "Fable thinking before refusal.",
									thinkingSignature: "sig_fable_opaque_signature_12345",
								},
							],
							stopReason: "error",
							stopDetails: refusalDetails,
							errorMessage: "Refusal (cyber): Classifier declined this turn.",
							fallbackCreditHandle: {
								token: "fct_signed_test",
								prefillClaim: true,
								params: {
									model: primaryModel.id,
									messages: [{ role: "user", content: "Test prompt" }],
									max_tokens: 1024,
									stream: true,
								},
								betas: ["fallback-credit-2026-06-01"],
								expiresAt: Date.now() + 60000,
							},
						});
					} else if (requestCount === 3) {
						fallbackTurnRedemption = session?.consumeActiveFallbackCreditRedemption(model);
						mock.push({ content: ["Recovered on Opus with credit"] });
					} else {
						throw new Error(
							`Unexpected model requested during refusal fallback test: ${model.provider}/${model.id}`,
						);
					}
					return mock.stream(model, context, options);
				},
			});

			const settings = Settings.isolated({
				"compaction.enabled": false,
				"retry.baseDelayMs": 5,
				"retry.maxRetries": 1,
				"retry.fallbackChains": {
					default: [
						...(nonTargetFirst ? ["anthropic/claude-opus-5-5"] : []),
						`${fallbackModel.provider}/${fallbackModel.id}`,
					],
				},
				"retry.fallbackRevertPolicy": "cooldown-expiry",
				// Auto mode serves Fable 5 the claude-code surface (replace edit mode) and
				// Opus 4.8 the native one; a fallback that changes the edit mode withholds
				// the credit, so keep both models on one surface.
				"harness.mode": "native",
			});
			settings.setModelRole("default", `${primaryModel.provider}/${primaryModel.id}`);

			session = new AgentSession({
				agent,
				sessionManager: SessionManager.inMemory(),
				settings,
				modelRegistry,
			});
			session.subscribe(event => {
				if (event.type === "retry_fallback_applied") {
					fallbackAppliedEvents.push(event);
					// The frozen body carries the refused request's system prompt; a swap that
					// rebuilt it must not replay the stale body.
					if (swapRebuildsPrompt) agent.setSystemPrompt(["Rebuilt for the fallback model"]);
				}
			});

			await session.prompt("Seed signed thinking");
			await session.waitForIdle();
			const seededAssistant = agent.state.messages.findLast(
				(message): message is AssistantMessage => message.role === "assistant",
			);
			if (!seededAssistant) throw new Error("Expected seeded assistant message");
			seededAssistant.api = primaryModel.api;
			seededAssistant.provider = primaryModel.provider;
			seededAssistant.model = primaryModel.id;

			await session.prompt("Recover from classifier refusal with signed thinking");
			await session.waitForIdle();

			expect(requestedModels).toEqual([
				`${primaryModel.provider}/${primaryModel.id}`,
				`${primaryModel.provider}/${primaryModel.id}`,
				`${fallbackModel.provider}/${fallbackModel.id}`,
			]);
			expect(fallbackAppliedEvents).toHaveLength(1);
			expect(fallbackAppliedEvents[0].to).toBe(`${fallbackModel.provider}/${fallbackModel.id}`);
			expect(session.model?.id).toBe(fallbackModel.id);
			if (swapRebuildsPrompt) {
				expect(fallbackTurnRedemption).toBeUndefined();
			} else {
				expect(fallbackTurnRedemption?.token).toBe("fct_signed_test");
			}
			expect(session.consumeActiveFallbackCreditRedemption(fallbackModel)).toBeUndefined();
			expect(session.consumeActiveFallbackCreditRedemption()).toBeUndefined();
		},
	);

	it.each(["Request was aborted.", "The operation was aborted", "The operation was aborted."])(
		"auto-retries empty abort errors: %s",
		async abortMessage => {
			const model = getBundledModel("openai", "gpt-4o-mini");
			if (!model) {
				throw new Error("Expected bundled OpenAI test model to exist");
			}

			const requestedModels: string[] = [];
			// A stalled/dropped stream that the provider surfaces as stopReason:"error"
			// carrying the bare abort sentinel, then a clean recovery on the retry.
			const mock = createMockModel({
				responses: [{ throw: abortMessage }, { content: ["recovered after bare abort error"] }],
			});
			const agent = new Agent({
				getApiKey: model => `${model.provider}-test-key`,
				initialState: {
					model,
					systemPrompt: ["Test"],
					tools: [],
					messages: [],
				},
				streamFn: (requestedModel, context, options) => {
					requestedModels.push(`${requestedModel.provider}/${requestedModel.id}`);
					return mock.stream(requestedModel, context, options);
				},
			});

			const settings = Settings.isolated({
				"compaction.enabled": false,
				"retry.baseDelayMs": 5,
				"retry.maxRetries": 1,
			});
			settings.setModelRole("default", `${model.provider}/${model.id}`);

			session = new AgentSession({
				agent,
				sessionManager: SessionManager.inMemory(),
				settings,
				modelRegistry,
			});
			mockSchedulerWaitWithClock();
			const { retryStartEvents, retryEndEvents } = trackRetryEvents(session);

			await session.prompt("Retry the bare abort error");
			await session.waitForIdle();

			// Same model, retried once (no model fallback for a reason-less abort).
			expect(requestedModels).toEqual([`${model.provider}/${model.id}`, `${model.provider}/${model.id}`]);
			expect(retryStartEvents).toHaveLength(1);
			expect(retryEndEvents).toHaveLength(1);
			expect(retryEndEvents[0]).toMatchObject({ success: true, attempt: 1 });
			const lastAssistant = getLastAssistantMessage(session);
			expect(lastAssistant.stopReason).toBe("stop");
			expect(lastAssistant.content).toContainEqual({
				type: "text",
				text: "recovered after bare abort error",
			});
		},
	);

	it.each([
		{ label: "promotes while model switching is allowed", disableModelFallback: false },
		{ label: "never promotes a session with disableModelFallback", disableModelFallback: true },
	])("context promotion: $label", async ({ disableModelFallback }) => {
		const modelsConfigPath = path.join(tempDir.path(), `promotion-disabled-${disableModelFallback}.json`);
		await Bun.write(
			modelsConfigPath,
			JSON.stringify({
				providers: {
					openai: {
						modelOverrides: {
							"gpt-4o-mini": { contextWindow: 4000, contextPromotionTarget: "openai/gpt-4o" },
							"gpt-4o": { contextWindow: 1_000_000 },
						},
					},
				},
			}),
		);
		modelRegistry = new ModelRegistry(authStorage, modelsConfigPath);
		const small = modelRegistry.find("openai", "gpt-4o-mini");
		const large = modelRegistry.find("openai", "gpt-4o");
		if (!small || !large) throw new Error("Expected override models to resolve");

		const requestedModels: string[] = [];
		const mock = createMockModel();
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model: small, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (model, context, options) => {
				requestedModels.push(`${model.provider}/${model.id}`);
				mock.push({ content: ["ok"] });
				return mock.stream(model, context, options);
			},
		});
		const settings = Settings.isolated({
			"compaction.enabled": true,
			"compaction.methodOrder": ["soft"],
			"compaction.thresholdPercent": 80,
			"compaction.thresholdTokens": -1,
			"contextPromotion.enabled": true,
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			disableModelFallback,
		});

		// Grow the history past the small model's window, then prompt again.
		session.agent.appendMessage({
			role: "user",
			content: [{ type: "text", text: "lorem ipsum ".repeat(5000) }],
			timestamp: Date.now(),
		});
		await session.prompt("continue");
		await session.waitForIdle();

		const smallId = `${small.provider}/${small.id}`;
		const largeId = `${large.provider}/${large.id}`;
		if (disableModelFallback) {
			expect(requestedModels).not.toContain(largeId);
			expect(session.model?.id).toBe(small.id);
		} else {
			expect(requestedModels).toContain(largeId);
			expect(requestedModels).not.toContain(smallId);
		}
	});

	it.each([
		{ label: "switches while model switching is allowed", disableModelFallback: false },
		{ label: "retries the same model with disableModelFallback", disableModelFallback: true },
	])("retry fallback: $label", async ({ disableModelFallback }) => {
		const primaryModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		const fallbackModel = getBundledModel("openai", "gpt-4o-mini");
		if (!primaryModel || !fallbackModel) throw new Error("Expected bundled test models to exist");
		const requestedModels: string[] = [];
		const agent = createFallbackAgent(primaryModel, requestedModels, {
			firstError: "overloaded_error: provider returned error 503",
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.fallbackChains": { default: [`${fallbackModel.provider}/${fallbackModel.id}`] },
		});
		settings.setModelRole("default", `${primaryModel.provider}/${primaryModel.id}`);
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			disableModelFallback,
		});

		await session.prompt("Recover from an overloaded provider");
		await session.waitForIdle();

		const primaryId = `${primaryModel.provider}/${primaryModel.id}`;
		const fallbackId = `${fallbackModel.provider}/${fallbackModel.id}`;
		expect(requestedModels).toEqual([primaryId, disableModelFallback ? primaryId : fallbackId]);
		expect(session.model?.id).toBe(disableModelFallback ? primaryModel.id : fallbackModel.id);
	});

	it.each([
		{ label: "switches while model switching is allowed", disableModelFallback: false },
		{ label: "stays on the depleted model with disableModelFallback", disableModelFallback: true },
	])("usage-aware fallback: $label", async ({ disableModelFallback }) => {
		const primaryModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		const fallbackModel = getBundledModel("openai", "gpt-4o-mini");
		if (!primaryModel || !fallbackModel) throw new Error("Expected bundled test models to exist");
		const requestedModels: string[] = [];
		const mock = createMockModel();
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model: primaryModel, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (model, context, options) => {
				requestedModels.push(`${model.provider}/${model.id}`);
				mock.push({ content: ["ok"] });
				return mock.stream(model, context, options);
			},
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.usageAwareFallback": true,
			"retry.usageReservePolicy": "auto",
			"retry.fallbackChains": { default: [`${fallbackModel.provider}/${fallbackModel.id}`] },
		});
		settings.setModelRole("default", `${primaryModel.provider}/${primaryModel.id}`);
		vi.spyOn(modelRegistry.authStorage.health, "model").mockImplementation(async (_provider, options) =>
			options.modelId === primaryModel.id
				? { state: "depleted", accounts: [{ credentialId: 1, credentialType: "oauth", state: "depleted" }] }
				: { state: "healthy", accounts: [] },
		);
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			disableModelFallback,
		});

		await session.prompt("Run on the depleted model");
		await session.waitForIdle();

		const selected = disableModelFallback ? primaryModel : fallbackModel;
		expect(requestedModels).toEqual([`${selected.provider}/${selected.id}`]);
		expect(session.model?.id).toBe(selected.id);
	});

	for (const { name, primaryThinking, suffix, expectedThinking } of [
		{
			name: "switches fixed effort to auto for an explicit :auto fallback",
			primaryThinking: Effort.High,
			suffix: ":auto",
			expectedThinking: "auto",
		},
		{
			name: "preserves auto thinking for a bare fallback",
			primaryThinking: "auto",
			suffix: "",
			expectedThinking: "auto",
		},
		{
			name: "applies an explicit concrete fallback effort instead of auto",
			primaryThinking: "auto",
			suffix: ":low",
			expectedThinking: Effort.Low,
		},
	] satisfies Array<{
		name: string;
		primaryThinking: ConfiguredThinkingLevel;
		suffix: string;
		expectedThinking: ConfiguredThinkingLevel;
	}>) {
		it(name, async () => {
			const primaryModel = getBundledModel("anthropic", "claude-sonnet-4-5");
			const fallbackModel = getBundledModel("openai-codex", "gpt-5.6-sol");
			if (!primaryModel || !fallbackModel) {
				throw new Error("Expected bundled test models to exist");
			}

			const requestedModels: string[] = [];
			const agent = createFallbackAgent(primaryModel, requestedModels);
			const settings = Settings.isolated({
				"compaction.enabled": false,
				"retry.baseDelayMs": 5,
				"retry.fallbackChains": {
					default: [`${fallbackModel.provider}/${fallbackModel.id}${suffix}`],
				},
			});
			settings.setModelRole("default", `${primaryModel.provider}/${primaryModel.id}:${primaryThinking}`);
			session = new AgentSession({
				agent,
				sessionManager: SessionManager.inMemory(),
				settings,
				modelRegistry,
				thinkingLevel: primaryThinking,
			});

			await session.prompt("Recover with the configured fallback thinking");
			await session.waitForIdle();

			expect(requestedModels).toEqual([
				`${primaryModel.provider}/${primaryModel.id}`,
				`${fallbackModel.provider}/${fallbackModel.id}`,
			]);
			expect(session.model?.id).toBe(fallbackModel.id);
			expect(session.isAutoThinking).toBe(expectedThinking === "auto");
			expect(session.configuredThinkingLevel()).toBe(expectedThinking);
		});
	}
});
