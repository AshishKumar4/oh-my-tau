import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { ApiKey, AssistantMessage, ToolCall } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { resolveApiKeyOnce } from "@oh-my-pi/pi-ai/auth-retry";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createMockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import * as aiStream from "@oh-my-pi/pi-ai/stream";
import { kStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { opencodeGoUsageProvider } from "@oh-my-pi/pi-ai/usage/opencode-go";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

type AutoRetryEndEvent = Extract<AgentSessionEvent, { type: "auto_retry_end" }>;
type AutoRetryStartEvent = Extract<AgentSessionEvent, { type: "auto_retry_start" }>;

const RETRY_CAP_MOCK_API_SOURCE = "agent-session-retry-cap-test";
const CODEX_BODY_READ_ERROR =
	"Anthropic stream error (api_error): Transport error reading Codex response body: error decoding response body";
const CYBER_POLICY_ERROR =
	"Codex error event: This content was flagged for possible cybersecurity risk. Join Trusted Access for Cyber. (code=cyber_policy)";

function lastAssistant(session: AgentSession): AssistantMessage {
	const message = session.agent.state.messages.at(-1);
	if (message?.role !== "assistant") {
		throw new Error("Expected trailing assistant message");
	}
	return message as AssistantMessage;
}

function resolveInitialApiKey(apiKey: ApiKey | undefined): string {
	const resolved = typeof apiKey === "function" ? apiKey({ lastChance: false, error: undefined }) : apiKey;
	const bearer =
		typeof resolved === "string" ? resolved : resolved && "apiKey" in resolved ? resolved.apiKey : undefined;
	if (typeof bearer !== "string") {
		throw new Error("Expected API key to be resolved before streaming");
	}
	return bearer;
}

/**
 * Contract: when the provider asks us to wait longer than `retry.maxDelayMs`
 * and we have no credential/model fallback to switch to, the auto-retry
 * loop MUST fail fast — preserving the terminal error message in agent
 * state and skipping the long sleep entirely.
 *
 * Without this defense, an Anthropic `429 rate_limit_error` with
 * `retry-after-ms=11180000` (≈3 hours) pinned a subagent in the retry
 * sleep, leaving the parent task tool stuck on the review phase for hours
 * (see GitHub issue #607).
 */
describe("AgentSession retry delay cap", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeAll(async () => {
		tempDir = TempDir.createSync("@pi-retry-cap-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	});

	beforeEach(async () => {
		// A live env var now overrides a stored static api_key; these tests rotate stored Anthropic
		// credentials, so neutralize env resolution (ignores every provider's ambient env key).
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		for (const provider of ["anthropic", "openai-codex"]) {
			await authStorage.credentials.remove(provider);
		}
		for (const provider of [
			"anthropic",
			"openai",
			"openai-codex",
			"opencode-go",
			"openrouter",
			"github-copilot",
			"zai",
			"cc-switch-zhipu-glm",
			"cursor",
		]) {
			authStorage.keys.removeRuntime(provider);
		}
		authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
		modelRegistry.clearSuppressedSelectors();
	});

	afterEach(async () => {
		if (session) {
			await session.dispose();
			session = undefined;
		}
		unregisterCustomApis(RETRY_CAP_MOCK_API_SOURCE);
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	it("recovers a transient OAuth refresh failure through the normal request retry loop", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected test model");
		let refreshes = 0;
		const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")), {
			usageProviderResolver: () => undefined,
			rankingStrategyResolver: () => undefined,
			refreshOAuthCredential: async (_provider, _id, credential) => {
				if (++refreshes === 1) throw new Error("fetch failed: ECONNRESET");
				return {
					...credential,
					access: "recovered-access",
					refresh: "recovered-refresh",
					expires: Date.now() + 3_600_000,
				};
			},
		});
		try {
			await storage.credentials.set("anthropic", {
				type: "oauth",
				access: "expired",
				refresh: "stored",
				expires: Date.now() - 60_000,
				accountId: "stable-account",
			});
			const registry = new ModelRegistry(storage, path.join(tempDir.path(), "models.yml"));
			const mock = createMockModel();
			const keys: string[] = [];
			const agent = new Agent({
				getApiKey: request => registry.resolver(request, agent.sessionId),
				initialState: { model, systemPrompt: ["Test"], messages: [], tools: [] },
				streamFn: async (request, context, options) => {
					const key = await resolveApiKeyOnce(options?.apiKey, options?.signal);
					if (!key) throw new Error("Expected configured OAuth access");
					keys.push(key);
					mock.push({ content: ["Recovered"] });
					return mock.stream(request, context, options);
				},
			});
			session = new AgentSession({
				agent,
				sessionManager: SessionManager.inMemory(),
				modelRegistry: registry,
				settings: Settings.isolated({ "compaction.enabled": false, "retry.baseDelayMs": 5, "retry.maxRetries": 2 }),
			});
			await session.prompt("Continue after a temporary refresh failure");
			await session.waitForIdle();
			expect(lastAssistant(session).stopReason).toBe("stop");
			expect(keys).toEqual(["recovered-access"]);
			expect(refreshes).toBe(2);
			expect(storage.oauth.accounts("anthropic").map(account => account.accountId)).toEqual(["stable-account"]);
		} finally {
			storage.close();
		}
	});

	it("names every exhausted credential pool when the subscription and pooled keys are all spent", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) {
			throw new Error("Expected bundled Anthropic test model to exist");
		}
		authStorage.keys.removeRuntime("anthropic");
		await authStorage.credentials.upsert("anthropic", {
			type: "oauth",
			access: "oauth-max-access",
			refresh: "oauth-max-refresh",
			expires: Date.now() + 3_600_000,
			email: "max@example.com",
		});
		for (const key of ["sk-ant-api03-poolkeyone", "sk-ant-api03-poolkeytwo"]) {
			await authStorage.credentials.addApiKey("anthropic", key);
		}

		const servedKeys: string[] = [];
		const agent = new Agent({
			getApiKey: requestedModel => modelRegistry.resolver(requestedModel, session?.sessionId),
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (requestedModel, context, options) => {
				const bearer = resolveInitialApiKey(options?.apiKey);
				servedKeys.push(bearer);
				const error = bearer.startsWith("oauth-")
					? "429 usage limit reached for your plan. Try again in 158 min."
					: '400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}';
				return createMockModel({ handler: () => ({ throw: error }) }).stream(requestedModel, context, options);
			},
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 100,
			"retry.modelFallback": false,
		});
		settings.setModelRole("default", `${model.provider}/${model.id}`);
		session = new AgentSession({ agent, sessionManager: SessionManager.inMemory(), settings, modelRegistry });
		mockSchedulerWaitWithClock();
		const retryEndEvents: AutoRetryEndEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_end") retryEndEvents.push(event);
		});

		await session.prompt("Spend every credential");
		await session.waitForIdle();

		expect(new Set(servedKeys)).toEqual(
			new Set(["oauth-max-access", "sk-ant-api03-poolkeyone", "sk-ant-api03-poolkeytwo"]),
		);
		expect(servedKeys[0]).toBe("oauth-max-access");
		expect(retryEndEvents.at(-1)).toMatchObject({ success: false });
		expect(retryEndEvents.at(-1)?.finalError).toContain(
			"Every anthropic credential is exhausted (1 subscription and 2 API keys)",
		);
		expect(session.isRetrying).toBe(false);
	});

	/**
	 * Isolated AuthStorage whose opencode-go usage endpoint reports the given
	 * rolling/weekly windows. Lets recovery tests drive report-derived
	 * unblock deadlines without network access. A past `resetsAtIso` models
	 * an exhausted window with no future reset (e.g. a permanent cap). The
	 * caller owns closing the storage.
	 */
	interface OpencodeWindowSpec {
		status: "ok" | "rate-limited";
		percent: number;
		resetsAtIso: string;
	}
	async function createOpencodeStorageWithUsage(
		rolling: OpencodeWindowSpec,
		weekly: OpencodeWindowSpec,
	): Promise<AuthStorage> {
		const windowPayload = (spec: OpencodeWindowSpec): Record<string, unknown> => ({
			status: spec.status,
			percent: spec.percent,
			resetsAt: spec.resetsAtIso,
		});
		const localStore = new SqliteAuthCredentialStore(new Database(":memory:"));
		const localStorage = new AuthStorage(localStore, {
			usageProviderResolver: provider => (provider === "opencode-go" ? opencodeGoUsageProvider : undefined),
			usageFetch: (async () =>
				new Response(
					JSON.stringify({
						usage: {
							rolling: windowPayload(rolling),
							weekly: windowPayload(weekly),
							monthly: {
								status: "ok",
								percent: 8,
								resetsAt: new Date(Date.now() + 30 * 24 * 3_600_000).toISOString(),
							},
						},
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				)) as unknown as typeof fetch,
		});
		await localStorage.credentials.reload();
		await localStorage.credentials.set("opencode-go", { type: "api_key", key: "opencode-go-usage-key" });
		return localStorage;
	}

	it("stays on fallback until the exhausted primary's reported reset", async () => {
		const primary = getBundledModel("opencode-go", "deepseek-v4-flash");
		const fallback = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!primary || !fallback) throw new Error("Expected the retry fixture models");
		const primarySelector = `${primary.provider}/${primary.id}`;
		const fallbackSelector = `${fallback.provider}/${fallback.id}`;
		const start = Date.now();
		const reset = start + 7_200_000;
		const storage = await createOpencodeStorageWithUsage(
			{ status: "ok", percent: 12, resetsAtIso: new Date(start + 300_000).toISOString() },
			{ status: "rate-limited", percent: 100, resetsAtIso: new Date(reset).toISOString() },
		);
		try {
			storage.keys.setRuntime("anthropic", "test-key");
			const registry = new ModelRegistry(storage, path.join(tempDir.path(), "models.yml"));
			let now = start;
			const mock = createMockModel();
			const requests: string[] = [];
			const agent = new Agent({
				getApiKey: model => registry.resolver(model, agent.sessionId),
				initialState: { model: primary, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: (model, context, options) => {
					const selector = `${model.provider}/${model.id}`;
					requests.push(selector);
					mock.push(
						selector === primarySelector && now < reset
							? { throw: "429 quota exceeded for this account" }
							: { content: ["ok"] },
					);
					return mock.stream(model, context, options);
				},
			});
			const settings = Settings.isolated({
				"compaction.enabled": false,
				"retry.baseDelayMs": 5,
				"retry.fallbackChains": { [primarySelector]: [fallbackSelector] },
				"retry.fallbackRevertPolicy": "cooldown-expiry",
			});
			settings.setModelRole("default", primarySelector);
			session = new AgentSession({
				agent,
				sessionManager: SessionManager.inMemory(),
				settings,
				modelRegistry: registry,
			});
			vi.spyOn(Date, "now").mockImplementation(() => now);
			await session.prompt("Primary quota is exhausted");
			await session.waitForIdle();
			expect(requests).toEqual([primarySelector, fallbackSelector]);
			now = start + 31 * 60_000;
			await session.prompt("Continue before reset");
			await session.waitForIdle();
			expect(requests).toEqual([primarySelector, fallbackSelector, fallbackSelector]);
			now = reset + 60_000;
			await session.prompt("Continue after reset");
			await session.waitForIdle();
			expect(requests).toEqual([primarySelector, fallbackSelector, fallbackSelector, primarySelector]);
		} finally {
			storage.close();
		}
	});

	it("returns to a free sibling account without waiting for the spent account's long reset", async () => {
		const primary = getBundledModel("opencode-go", "deepseek-v4-flash");
		const fallback = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!primary || !fallback) throw new Error("Expected the retry fixture models");
		const primarySelector = `${primary.provider}/${primary.id}`;
		const fallbackSelector = `${fallback.provider}/${fallback.id}`;
		const start = Date.now();
		let now = start;
		let spent: string | undefined;
		const usageFetch = Object.assign(
			async (_url: string | URL | Request, init?: RequestInit) => {
				const exhausted =
					spent !== undefined && new Headers(init?.headers).get("authorization") === `Bearer ${spent}`;
				const window = (percent: number) => ({
					status: percent === 100 ? "rate-limited" : "ok",
					percent,
					resetsAt: new Date(start + 2 * 24 * 3_600_000).toISOString(),
				});
				return Response.json({
					usage: { rolling: window(12), weekly: window(exhausted ? 100 : 20), monthly: window(8) },
				});
			},
			{ preconnect() {} },
		);
		const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")), {
			usageProviderResolver: provider => (provider === "opencode-go" ? opencodeGoUsageProvider : undefined),
			usageFetch,
		});
		try {
			await storage.credentials.reload();
			await storage.credentials.set("opencode-go", [
				{ type: "api_key", key: "key-a" },
				{ type: "api_key", key: "key-b" },
			]);
			storage.keys.setRuntime("anthropic", "test-key");
			const registry = new ModelRegistry(storage, path.join(tempDir.path(), "models.yml"));
			const mock = createMockModel();
			const requests: string[] = [];
			const keys: string[] = [];
			const agent = new Agent({
				getApiKey: model => registry.resolver(model, agent.sessionId),
				initialState: { model: primary, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: async (model, context, options) => {
					const selector = `${model.provider}/${model.id}`;
					requests.push(selector);
					if (selector === primarySelector) {
						const key = resolveInitialApiKey(options?.apiKey);
						keys.push(key);
						if (spent === undefined) {
							spent = key;
							await storage.usage.invalidate("opencode-go");
						}
						mock.push(key === spent ? { throw: "429 quota exceeded for this account" } : { content: ["ok"] });
					} else mock.push({ content: ["ok"] });
					return mock.stream(model, context, options);
				},
			});
			const settings = Settings.isolated({
				"compaction.enabled": false,
				"retry.baseDelayMs": 5,
				"retry.maxRetries": 0,
				"retry.fallbackChains": { [primarySelector]: [fallbackSelector] },
				"retry.fallbackRevertPolicy": "cooldown-expiry",
			});
			settings.setModelRole("default", primarySelector);
			session = new AgentSession({
				agent,
				sessionManager: SessionManager.inMemory(),
				settings,
				modelRegistry: registry,
			});
			vi.spyOn(Date, "now").mockImplementation(() => now);
			await session.prompt("Account A is exhausted");
			await session.waitForIdle();
			expect(requests).toEqual([primarySelector, fallbackSelector]);
			now = start + 31 * 60_000;
			await session.prompt("Account B is available");
			await session.waitForIdle();
			expect(requests).toEqual([primarySelector, fallbackSelector, primarySelector]);
			expect(keys.at(-1)).not.toBe(spent);
		} finally {
			storage.close();
		}
	});

	it.each([false, true])(
		"bounds alternating account-policy denials to one account walk (model fallback: %s)",
		async modelFallback => {
			const maxRetries = 2;
			const primaryModel = getBundledModel("openai-codex", "gpt-5.6-sol");
			const fallbackModel = getBundledModel("openai", "gpt-5.5");
			if (!primaryModel || !fallbackModel) {
				throw new Error("Expected bundled primary and fallback test models to exist");
			}
			const keys = ["codex-policy-A", "codex-policy-B"];
			await authStorage.credentials.set(
				"openai-codex",
				keys.map((access, index) => ({
					type: "oauth" as const,
					access,
					refresh: `policy-refresh-${index}`,
					expires: Date.now() + 3_600_000,
					accountId: `policy-account-${index}`,
				})),
			);
			authStorage.keys.setRuntime("openai", "openai-fallback-key");
			registerMockApi(RETRY_CAP_MOCK_API_SOURCE);

			// Simulate a selector repeatedly offering the same two accounts despite
			// their denials. Recovery must stay bounded independently of block expiry.
			const rotateSpy = vi.spyOn(authStorage.limits, "rotate").mockResolvedValue({ switched: true });
			const modelDenial = `Codex error event: The '${primaryModel.id}' model is not supported when using Codex with a ChatGPT account. (code=model_not_found)`;
			const requestedKeys: string[] = [];
			let sagaAttempts = 0;
			const primaryMock = createMockModel({
				id: primaryModel.id,
				provider: primaryModel.provider,
				handler: (_context, options) => {
					const key = resolveInitialApiKey(options?.apiKey);
					requestedKeys.push(key);
					sagaAttempts++;
					// A hard cap makes the unfixed loop fail assertions rather than hang.
					if (sagaAttempts > maxRetries + keys.length + 1) {
						return { content: ["unexpected retry past account bound"], stopReason: "stop" };
					}
					return {
						stopReason: "error",
						errorMessage: key === keys[0] ? CYBER_POLICY_ERROR : modelDenial,
					};
				},
			});
			const fallbackMock = createMockModel({
				responses: [{ content: ["recovered on fallback"], stopReason: "stop" }],
			});
			const requestedModels: string[] = [];
			const agent = new Agent({
				getApiKey: model =>
					model.provider === primaryModel.provider
						? keys[requestedKeys.length % keys.length]
						: "openai-fallback-key",
				initialState: { model: primaryModel, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: (model, context, options) => {
					requestedModels.push(`${model.provider}/${model.id}`);
					return aiStream.streamSimple(
						model.provider === primaryModel.provider ? primaryMock.model : fallbackMock.model,
						context,
						options,
					);
				},
			});
			const settings = Settings.isolated({
				"compaction.enabled": false,
				"retry.maxRetries": maxRetries,
				"retry.baseDelayMs": 1,
				"retry.modelFallback": modelFallback,
				"retry.fallbackChains": { default: [`${fallbackModel.provider}/${fallbackModel.id}`] },
			});
			settings.setModelRole("default", `${primaryModel.provider}/${primaryModel.id}`);
			session = new AgentSession({
				agent,
				sessionManager: SessionManager.inMemory(),
				settings,
				modelRegistry,
			});
			const retryEndEvents: AutoRetryEndEvent[] = [];
			session.subscribe(event => {
				if (event.type === "auto_retry_end") retryEndEvents.push(event);
			});

			await session.prompt("Test account-policy recovery");
			await session.waitForIdle();

			expect(requestedKeys).toEqual(keys);
			expect(rotateSpy).toHaveBeenCalledTimes(keys.length);
			expect(session.isRetrying).toBe(false);
			expect(retryEndEvents).toHaveLength(1);
			if (modelFallback) {
				expect(requestedModels.at(-1)).toBe(`${fallbackModel.provider}/${fallbackModel.id}`);
				expect(lastAssistant(session).stopReason).toBe("stop");
				expect(retryEndEvents[0].success).toBe(true);
			} else {
				expect(lastAssistant(session).stopReason).toBe("error");
				expect(lastAssistant(session).errorMessage).toContain(modelDenial);
				expect(retryEndEvents[0]).toMatchObject({ success: false, finalError: modelDenial });

				// A later prompt gets its own account walk, not the spent saga's bound.
				sagaAttempts = 0;
				await session.prompt("Try a new turn");
				await session.waitForIdle();
				expect(requestedKeys).toEqual([...keys, ...keys]);
				expect(retryEndEvents).toHaveLength(2);
				expect(session.isRetrying).toBe(false);
			}
		},
	);

	it.each([
		["a timeout after streaming a complete unexecuted write tool call", "The operation timed out.", ["complete"]],
		["a Codex body-read error with incomplete args", CODEX_BODY_READ_ERROR, ["partial"]],
		["a Codex body-read error with a completed unexecuted call", CODEX_BODY_READ_ERROR, ["complete"]],
		["a Codex body-read error with toolcall_end after partial args", CODEX_BODY_READ_ERROR, ["partial-ended"]],
		["a Codex body-read error with a complete+partial batch", CODEX_BODY_READ_ERROR, ["complete", "partial"]],
	] as const)("auto-retries %s", async (_scenario, errorMessage, callStates) => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) {
			throw new Error("Expected bundled Anthropic test model to exist");
		}

		const oldCalls: ToolCall[] = callStates.map((state, index) => ({
			type: "toolCall",
			id: `tc-old-${index}`,
			name: "write",
			arguments:
				state === "complete" ? { path: "doc/report.md", content: "large report chunk" } : { path: "doc/report.md" },
			...(state !== "complete" ? { [kStreamingPartialJson]: '{"path":"doc/report.md","content":' } : {}),
		}));
		const freshCall: ToolCall = {
			type: "toolCall",
			id: "tc-fresh",
			name: "write",
			arguments: { path: "doc/report.md", content: "complete recovered report" },
		};
		const executedIds: string[] = [];
		const countingTool: AgentTool = {
			name: "write",
			label: "Count writes",
			description: "Records invocations without writing files",
			// Accept partial args so an unsafe execution cannot hide behind schema validation.
			parameters: type({ "path?": "string", "content?": "string" }),
			execute: async id => {
				executedIds.push(id);
				return { content: [{ type: "text", text: "Counted write" }] };
			},
		};
		let streamCalls = 0;
		let resumedWithSafeHistory = false;
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [countingTool],
				messages: [],
			},
			streamFn: (requestedModel, context, options) => {
				streamCalls += 1;
				if (streamCalls > 1) {
					if (streamCalls === 2) {
						resumedWithSafeHistory = oldCalls.every((toolCall, index) => {
							if (callStates[index] === "partial") {
								return !context.messages.some(
									message =>
										message.role === "assistant" &&
										message.content.some(block => block.type === "toolCall" && block.id === toolCall.id),
								);
							}
							return context.messages.some(
								message =>
									message.role === "toolResult" &&
									message.toolCallId === toolCall.id &&
									typeof message.details === "object" &&
									message.details !== null &&
									"executed" in message.details &&
									message.details.executed === false,
							);
						});
					}
					const recoveryModel = createMockModel({
						id: requestedModel.id,
						provider: requestedModel.provider,
					});
					recoveryModel.push({ content: streamCalls === 2 ? [freshCall] : ["Recovered after transport error"] });
					return recoveryModel.stream(recoveryModel, context, options);
				}

				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					const partial: AssistantMessage = {
						role: "assistant",
						content: [],
						api: requestedModel.api,
						provider: requestedModel.provider,
						model: requestedModel.id,
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: Date.now(),
					};
					stream.push({ type: "start", partial });
					for (const [contentIndex, toolCall] of oldCalls.entries()) {
						partial.content.push(toolCall);
						stream.push({ type: "toolcall_start", contentIndex, partial });
						stream.push({
							type: "toolcall_delta",
							contentIndex,
							delta: toolCall[kStreamingPartialJson] ?? JSON.stringify(toolCall.arguments),
							partial,
						});
						if (callStates[contentIndex] !== "partial") {
							stream.push({ type: "toolcall_end", contentIndex, toolCall, partial });
						}
					}
					stream.push({
						type: "error",
						reason: "error",
						error: {
							...partial,
							stopReason: "error",
							errorMessage,
							duration: 1000,
						},
					});
				});
				return stream;
			},
		});

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 5_000,
		});
		settings.setModelRole("default", `${model.provider}/${model.id}`);

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});

		const retryStartEvents: AutoRetryStartEvent[] = [];
		const retryEndEvents: AutoRetryEndEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStartEvents.push(event);
			if (event.type === "auto_retry_end") retryEndEvents.push(event);
		});

		await session.prompt("Write a large report");
		await session.waitForIdle();

		expect(streamCalls).toBe(3);
		expect(executedIds).toEqual([freshCall.id]);
		expect(resumedWithSafeHistory).toBe(true);
		expect(retryStartEvents).toHaveLength(1);
		expect(retryEndEvents).toContainEqual(expect.objectContaining({ success: true, attempt: 1 }));
		expect(lastAssistant(session).content).toContainEqual({
			type: "text",
			text: "Recovered after transport error",
		});
	});

	it.each([
		[
			"OpenAI-completions stall",
			"error",
			"OpenAI completions stream stalled while waiting for the next event",
			undefined,
		],
		[
			"pi-native premature close",
			"error",
			"pi-native stream read error: stream closed before a terminal response event",
			undefined,
		],
		[
			"Codex premature close",
			"error",
			"Codex stream ended before terminal completion event",
			AIError.create(AIError.Flag.Transient),
		],
		["reasonless abort", "aborted", "Request was aborted", undefined],
	] as const)(
		"resumes a %s after a synthetic unexecuted tool result",
		async (_case, stopReason, errorMessage, errorId) => {
			const model = createMockModel({
				id: "grok-4",
				provider: "openrouter",
			});
			authStorage.keys.setRuntime("openrouter", "openrouter-test-key");
			const toolCall: ToolCall = {
				type: "toolCall",
				id: "grok-write-1",
				name: "write",
				arguments: { path: "review.md", content: "partial review" },
			};
			let streamCalls = 0;
			let resumedWithSyntheticResult = false;
			const agent = new Agent({
				getApiKey: requestedModel => `${requestedModel.provider}-test-key`,
				initialState: {
					model,
					systemPrompt: ["Test"],
					tools: [],
					messages: [],
				},
				streamFn: (_requestedModel, context, options) => {
					streamCalls += 1;
					if (streamCalls > 1) {
						const matchingResult = context.messages.find(
							message => message.role === "toolResult" && message.toolCallId === toolCall.id,
						);
						resumedWithSyntheticResult =
							matchingResult?.role === "toolResult" &&
							typeof matchingResult.details === "object" &&
							matchingResult.details !== null &&
							"executed" in matchingResult.details &&
							matchingResult.details.executed === false;
						model.push({ content: ["Recovered after interrupted tool call"] });
						return model.stream(model, context, options);
					}

					const stream = new AssistantMessageEventStream();
					queueMicrotask(() => {
						const partial: AssistantMessage = {
							role: "assistant",
							content: [toolCall],
							api: model.api,
							provider: model.provider,
							model: model.id,
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							stopReason: "stop",
							timestamp: Date.now(),
						};
						stream.push({ type: "start", partial });
						stream.push({ type: "toolcall_start", contentIndex: 0, partial });
						stream.push({
							type: "toolcall_delta",
							contentIndex: 0,
							delta: JSON.stringify(toolCall.arguments),
							partial,
						});
						stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
						stream.push({
							type: "error",
							reason: stopReason,
							error: {
								...partial,
								stopReason,
								errorMessage,
								errorId,
							},
						});
					});
					return stream;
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
			const retryStartEvents: AutoRetryStartEvent[] = [];
			const retryEndEvents: AutoRetryEndEvent[] = [];
			session.subscribe(event => {
				if (event.type === "auto_retry_start") retryStartEvents.push(event);
				if (event.type === "auto_retry_end") retryEndEvents.push(event);
			});

			await session.prompt("Write a review");
			await session.waitForIdle();

			expect(streamCalls).toBe(2);
			expect(resumedWithSyntheticResult).toBe(true);
			expect(
				session.agent.state.messages.filter(
					message => message.role === "toolResult" && message.toolCallId === toolCall.id,
				),
			).toHaveLength(1);
			expect(retryStartEvents).toHaveLength(1);
			expect(retryEndEvents).toContainEqual(expect.objectContaining({ success: true, attempt: 1 }));
			expect(lastAssistant(session).content).toContainEqual({
				type: "text",
				text: "Recovered after interrupted tool call",
			});
		},
	);

	it.each([
		["verbose socket close", "The socket connection was closed unexpectedly"],
		["bare socket close", "Socket is closed"],
		["pi-native premature close", "pi-native stream read error: stream closed before a terminal response event"],
		["gateway 500", "auth-gateway 500: <none>"],
		["gateway 524", "auth-gateway 524: <none>"],
	])("retries a transient %s after partial text and thinking", async (_label, errorMessage) => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) {
			throw new Error("Expected bundled Anthropic test model to exist");
		}

		let streamCalls = 0;
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: requestedModel => {
				streamCalls += 1;
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					const partial: AssistantMessage = {
						role: "assistant",
						content: [],
						api: requestedModel.api,
						provider: requestedModel.provider,
						model: requestedModel.id,
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: Date.now(),
					};

					if (streamCalls === 1) {
						const thinking = { type: "thinking" as const, thinking: "partial thought" };
						const text = { type: "text" as const, text: "partial buffered answer" };
						partial.content.push(thinking, text);
						stream.push({ type: "start", partial });
						stream.push({ type: "thinking_start", contentIndex: 0, partial });
						stream.push({ type: "thinking_delta", contentIndex: 0, delta: thinking.thinking, partial });
						stream.push({ type: "thinking_end", contentIndex: 0, content: thinking.thinking, partial });
						stream.push({ type: "text_start", contentIndex: 1, partial });
						stream.push({ type: "text_delta", contentIndex: 1, delta: text.text, partial });
						stream.push({
							type: "error",
							reason: "error",
							error: {
								...partial,
								stopReason: "error",
								errorMessage,
								duration: 1000,
							},
						});
						return;
					}

					const recovered = { type: "text" as const, text: "recovered after partial socket close" };
					partial.content.push(recovered);
					stream.push({ type: "start", partial });
					stream.push({ type: "text_start", contentIndex: 0, partial });
					stream.push({ type: "text_delta", contentIndex: 0, delta: recovered.text, partial });
					stream.push({ type: "text_end", contentIndex: 0, content: recovered.text, partial });
					stream.push({
						type: "done",
						reason: "stop",
						message: {
							...partial,
							stopReason: "stop",
							duration: 1000,
						},
					});
				});
				return stream;
			},
		});

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 5_000,
		});
		settings.setModelRole("default", `${model.provider}/${model.id}`);

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});

		mockSchedulerWaitWithClock();
		const retryStartEvents: AutoRetryStartEvent[] = [];
		const retryEndEvents: AutoRetryEndEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStartEvents.push(event);
			if (event.type === "auto_retry_end") retryEndEvents.push(event);
		});

		session.setTextOutputCommitted(false);
		await session.prompt("Trigger partial socket close");
		await session.waitForIdle();

		expect(streamCalls).toBe(2);
		expect(retryStartEvents).toHaveLength(1);
		expect(retryEndEvents).toHaveLength(1);
		expect(retryEndEvents[0]).toMatchObject({ success: true });
		const last = lastAssistant(session);
		expect(last.stopReason).toBe("stop");
		expect(last.content).toContainEqual({ type: "text", text: "recovered after partial socket close" });
	});

	it.each([
		["sub", 2, 1],
		["main", 2, 0],
	] as const)(
		"a %s session recovers the partial-text Anthropic envelope error with %s stream call(s)",
		async (agentKind, expectedStreamCalls, expectedRetryStarts) => {
			// Production 2026-09-21: `scout` subagents whose stream died with
			// "stream ended before message_stop" after streaming prose exited 1
			// instead of retrying. A subagent's streamed text reaches no output
			// sink (the parent only ever sees the yield), so it is replay-safe
			// without the print-mode `setTextOutputCommitted(false)` dance and the
			// provider replay retries it. A main session keeps the replay veto
			// because the text is already rendered, so it continues from the
			// partial answer instead — the same recovery a stall, an HTTP/2 reset
			// or a gateway's in-band `error` frame gets, and no auto-retry.
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) {
				throw new Error("Expected bundled Anthropic test model to exist");
			}
			const envelopeError = "Anthropic stream envelope error: stream ended before message_stop";

			let streamCalls = 0;
			const agent = new Agent({
				getApiKey: model => `${model.provider}-test-key`,
				initialState: {
					model,
					systemPrompt: ["Test"],
					tools: [],
					messages: [],
				},
				streamFn: requestedModel => {
					streamCalls += 1;
					const stream = new AssistantMessageEventStream();
					queueMicrotask(() => {
						const partial: AssistantMessage = {
							role: "assistant",
							content: [],
							api: requestedModel.api,
							provider: requestedModel.provider,
							model: requestedModel.id,
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							stopReason: "stop",
							timestamp: Date.now(),
						};

						if (streamCalls === 1) {
							const text = { type: "text" as const, text: "I'll systematically investigate the codebase" };
							partial.content.push(text);
							stream.push({ type: "start", partial });
							stream.push({ type: "text_start", contentIndex: 0, partial });
							stream.push({ type: "text_delta", contentIndex: 0, delta: text.text, partial });
							stream.push({
								type: "error",
								reason: "error",
								error: { ...partial, stopReason: "error", errorMessage: envelopeError, duration: 1000 },
							});
							return;
						}

						const recovered = { type: "text" as const, text: "recovered after envelope retry" };
						partial.content.push(recovered);
						stream.push({ type: "start", partial });
						stream.push({ type: "text_start", contentIndex: 0, partial });
						stream.push({ type: "text_delta", contentIndex: 0, delta: recovered.text, partial });
						stream.push({ type: "text_end", contentIndex: 0, content: recovered.text, partial });
						stream.push({
							type: "done",
							reason: "stop",
							message: { ...partial, stopReason: "stop", duration: 1000 },
						});
					});
					return stream;
				},
			});

			const settings = Settings.isolated({
				"compaction.enabled": false,
				"retry.baseDelayMs": 5,
				"retry.maxDelayMs": 5_000,
				"retry.maxRetries": 1,
				"retry.modelFallback": false,
			});
			settings.setModelRole("default", `${model.provider}/${model.id}`);

			session = new AgentSession({
				agent,
				sessionManager: SessionManager.inMemory(),
				settings,
				modelRegistry,
				agentKind,
			});

			mockSchedulerWaitWithClock();
			const retryStartEvents: AutoRetryStartEvent[] = [];
			session.subscribe(event => {
				if (event.type === "auto_retry_start") retryStartEvents.push(event);
			});

			await session.prompt("Trigger envelope error after partial text");
			await session.waitForIdle();

			expect(streamCalls).toBe(expectedStreamCalls);
			expect(retryStartEvents).toHaveLength(expectedRetryStarts);
			const last = lastAssistant(session);
			expect(last.stopReason).toBe("stop");
			expect(last.content).toContainEqual({ type: "text", text: "recovered after envelope retry" });
		},
	);

	it.each([
		[
			"Bun HTTP/2",
			{
				throw: 'HTTP2StreamReset fetching "https://chatgpt.com/backend-api/codex/responses". For more information, pass `verbose: true` in the second argument to fetch()',
			},
		],
		[
			"proxied Python HTTP/2",
			{
				content: [{ type: "thinking", thinking: "Checking the request." }],
				stopReason: "error",
				errorMessage:
					"Codex error event: <StreamReset stream_id:1283, error_code:2, remote_reset:True> (code=api_error)",
			},
		],
		[
			"proxied Python HTTP/1.1 chunked body",
			{
				content: [],
				stopReason: "error",
				errorMessage:
					"Codex error event: peer closed connection without sending complete message body (incomplete chunked read) (code=api_error)",
			},
		],
	] satisfies [string, MockResponse][])("retries on %s stream interruption errors", async (_label, failure) => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) {
			throw new Error("Expected bundled Anthropic test model to exist");
		}

		const mock = createMockModel({
			responses: [failure, { content: ["recovered after stream reset"] }],
		});
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
		});

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 5_000,
		});
		settings.setModelRole("default", `${model.provider}/${model.id}`);

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});

		mockSchedulerWaitWithClock();
		const retryStartEvents: AutoRetryStartEvent[] = [];
		const retryEndEvents: AutoRetryEndEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStartEvents.push(event);
			if (event.type === "auto_retry_end") retryEndEvents.push(event);
		});

		await session.prompt("Trigger stream interruption");
		await session.waitForIdle();

		expect(retryStartEvents).toHaveLength(1);
		expect(retryEndEvents).toHaveLength(1);
		expect(retryEndEvents[0]).toMatchObject({ success: true });
		const last = lastAssistant(session);
		expect(last.stopReason).toBe("stop");
	});
});
