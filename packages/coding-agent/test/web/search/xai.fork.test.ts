import { afterAll, describe, expect, it, vi } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import { searchXAI } from "@oh-my-pi/pi-coding-agent/web/search/providers/xai";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const SELECTED_MODEL_ID = "grok-selected-grounding";
const SELECTED_BASE_URL = "https://xai-grounding.example.test/v1";
const authStorage = createInMemoryAuthStorage();
authStorage.keys.setRuntime("xai", "selected-xai-key");
const modelRegistry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
const model = buildModel({
	id: SELECTED_MODEL_ID,
	name: "Selected xAI Grounding",
	api: "openai-responses",
	provider: "xai",
	baseUrl: SELECTED_BASE_URL,
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 16_384,
});

afterAll(() => {
	authStorage.close();
});

function makeParams(fetch: FetchImpl, extras: Partial<SearchParams> = {}): SearchParams {
	return {
		query: "Bun latest release",
		systemPrompt: "xAI integration test prompt",
		authStorage,
		modelRegistry,
		model,
		fetch,
		...extras,
	};
}

describe("xAI custom-endpoint guard with pooled API keys", () => {
	it("never sends a subscription token that a pooled-key fallback served", async () => {
		const customBaseUrl = "https://xai-proxy.example.test/v1";
		const registryAuth = createInMemoryAuthStorage();
		const callerAuth = createInMemoryAuthStorage();
		try {
			registryAuth.setAccountPolicies({
				accountPolicies: [],
				defaultReservePct: 10,
				poolOrders: { "xai-oauth": "api-keys-first" },
			});
			await registryAuth.credentials.upsert("xai-oauth", {
				type: "oauth",
				access: "subscription-token",
				refresh: "subscription-refresh",
				expires: Date.now() + 3_600_000,
				email: "max@example.com",
			});
			await registryAuth.credentials.addApiKey("xai-oauth", "xai-pooled-key");
			await registryAuth.limits.markReached("xai-oauth", undefined, {
				apiKey: "xai-pooled-key",
				retryAfterMs: 3_600_000,
				errorMessage: "insufficient credits",
			});
			// The caller's own handle holds only an API key, unlike the registry's pools.
			await callerAuth.credentials.addApiKey("xai-oauth", "caller-only-key");
			const registry = new ModelRegistry(registryAuth, undefined, { ignoreLocalModelConfig: true });
			// A command-backed key only falls back beneath stored OAuth, so it must not exempt the guard.
			vi.spyOn(registry, "hasCommandBackedApiKey").mockReturnValue(true);
			const sentBearers: string[] = [];
			const fetch: FetchImpl = async (_input, init) => {
				sentBearers.push(new Headers(init?.headers).get("authorization") ?? "");
				return new Response(JSON.stringify({ id: "r", model: SELECTED_MODEL_ID, output_text: "Answer." }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			};

			await expect(
				searchXAI({
					...makeParams(fetch, { model: { ...model, provider: "xai-oauth", baseUrl: customBaseUrl } }),
					authStorage: callerAuth,
					modelRegistry: registry,
				}),
			).rejects.toThrow("Refusing to send official xAI OAuth credentials");
			expect(sentBearers).toEqual([]);
		} finally {
			registryAuth.close();
			callerAuth.close();
		}
	});

	it("never sends an XAI_OAUTH_TOKEN bearer that serves after the pooled keys", async () => {
		const originalToken = Bun.env.XAI_OAUTH_TOKEN;
		Bun.env.XAI_OAUTH_TOKEN = "env-subscription-token";
		const registryAuth = createInMemoryAuthStorage();
		try {
			registryAuth.setAccountPolicies({
				accountPolicies: [],
				defaultReservePct: 10,
				poolOrders: { "xai-oauth": "api-keys-first" },
			});
			await registryAuth.credentials.addApiKey("xai-oauth", "xai-pooled-key");
			const registry = new ModelRegistry(registryAuth, undefined, { ignoreLocalModelConfig: true });
			// Pooled keys come first, so the up-front guard passes. A failed OAuth
			// refresh then falls through to the env token on a later attempt.
			expect(registryAuth.keys.source("xai-oauth")?.kind).toBe("api_key");
			vi.spyOn(registry, "resolver").mockReturnValue(async () => "env-subscription-token");
			const sentBearers: string[] = [];
			const fetch: FetchImpl = async (_input, init) => {
				sentBearers.push(new Headers(init?.headers).get("authorization") ?? "");
				return new Response(JSON.stringify({ id: "r", model: SELECTED_MODEL_ID, output_text: "Answer." }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			};

			await expect(
				searchXAI({
					...makeParams(fetch, {
						model: { ...model, provider: "xai-oauth", baseUrl: "https://xai-proxy.example.test/v1" },
					}),
					modelRegistry: registry,
				}),
			).rejects.toThrow("Refusing to send official xAI OAuth credentials");
			expect(sentBearers).toEqual([]);
		} finally {
			if (originalToken === undefined) delete Bun.env.XAI_OAUTH_TOKEN;
			else Bun.env.XAI_OAUTH_TOKEN = originalToken;
			registryAuth.close();
		}
	});
});
