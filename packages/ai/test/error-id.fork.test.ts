import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";

function message(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		timestamp: Date.now(),
		...overrides,
	};
}

describe("error-id classification", () => {
	it.each([
		"Transport error reading Codex response body: error decoding response body",
		"Anthropic stream error (api_error): Transport error reading Codex response body: error decoding response body",
	])("retries Codex HTTP body transport failures: %s", errorMessage => {
		const error = new AIError.ProviderResponseError(errorMessage, { provider: "anthropic", kind: "output" });
		for (const id of [
			AIError.classify(error, "anthropic-messages"),
			AIError.classifyMessage(message({ errorMessage })),
		]) {
			expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
			expect(AIError.is(id, AIError.Flag.UsageLimit)).toBe(false);
			expect(AIError.retriable(id)).toBe(true);
		}
		expect(AIError.isProviderRetryableError(error)).toBe(true);
		expect(AIError.isStreamReadErrorText(errorMessage)).toBe(false);
	});

	it.each([400, 401, 403])("keeps Codex body-read diagnostics on HTTP %s terminal", errorStatus => {
		const errorMessage = "Transport error reading Codex response body: error decoding response body";
		const error = new AIError.ProviderHttpError(errorMessage, errorStatus);
		const wrapped = new AIError.ProviderHttpError("Request rejected", errorStatus, {
			cause: new Error(errorMessage),
		});
		for (const id of [
			AIError.classify(error, "anthropic-messages"),
			AIError.classify(wrapped, "anthropic-messages"),
			AIError.classifyMessage(message({ errorMessage, errorStatus })),
			AIError.classifyMessage(message({ errorMessage: `${errorStatus} ${errorMessage}` })),
		]) {
			expect(AIError.is(id, AIError.Flag.Transient)).toBe(false);
			expect(AIError.retriable(id)).toBe(false);
		}
		expect(AIError.isProviderRetryableError(error)).toBe(false);
	});

	it.each([408, 429, 500])("allows Codex body-read recovery on HTTP %s", errorStatus => {
		const errorMessage = "Transport error reading Codex response body: error decoding response body";
		const error = new AIError.ProviderHttpError(errorMessage, errorStatus);
		expect(AIError.retriable(AIError.classifyMessage(message({ errorMessage, errorStatus })))).toBe(true);
		expect(AIError.isProviderRetryableError(error)).toBe(true);
	});

	it.each([
		"error decoding response body",
		"Anthropic stream error (api_error): invalid response",
		"Failed to parse tool call arguments as JSON",
		"Anthropic stream error (authentication_error): 401 Unauthorized",
	])("does not infer a transport retry from unrelated failures: %s", errorMessage => {
		const error = new AIError.ProviderResponseError(errorMessage, { provider: "anthropic", kind: "output" });
		const id = AIError.classifyMessage(message({ errorMessage }));
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(false);
		expect(AIError.retriable(id)).toBe(false);
		expect(AIError.isProviderRetryableError(error)).toBe(false);
	});

	it.each([
		"stream error: stream disconnected before completion: stream closed before response.completed",
		"Upstream response stream was interrupted",
		"Upstream stream ended before terminal chunk",
		"Client network socket disconnected before secure TLS connection was established",
	])("classifies statusless stream-drop families as transient + retryable on both paths: %s", errorMessage => {
		const id = AIError.classifyMessage(message({ errorMessage }));
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
		expect(AIError.retriable(id)).toBe(true);
		expect(AIError.isProviderRetryableError(new Error(errorMessage))).toBe(true);
	});

	it.each([
		"The service is temporarily unavailable, please try again later",
		"Model temporarily_unavailable",
		"Temporary unavailable: capacity",
	])("classifies temporary-unavailability wording as transient + retryable: %s", errorMessage => {
		const id = AIError.classifyMessage(message({ errorMessage }));
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
		expect(AIError.retriable(id)).toBe(true);
	});

	it("classifies an Anthropic OAuth organization denial as account-scoped so rotation reaches another credential", () => {
		const denial = message({
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-fable-5-1",
			errorStatus: 403,
			errorMessage:
				'403 {"type":"error","error":{"type":"permission_error","message":"OAuth authentication is currently not allowed for this organization.","details":{"error_code":"oauth_not_allowed_for_organization"}},"request_id":"req_011Cex6VyetemYpe8MH4B3bz"}',
		});
		const denialId = AIError.classifyMessage(denial);
		expect(AIError.is(denialId, AIError.Flag.AccountPolicy)).toBe(true);
		expect(AIError.retriable(denialId)).toBe(false);
		expect(AIError.isAccountPolicyError(denial)).toBe(true);

		// Providers also surface the denial as a structured code rather than in
		// the message body, and that path is classified separately.
		expect(
			AIError.isAccountPolicyError(new Error("denied", { cause: { code: "oauth_not_allowed_for_organization" } })),
		).toBe(true);

		// Upstream widened the classifier: `ANTHROPIC_ACCOUNT_POLICY_PATTERN` now
		// matches a bare `permission_error`, so every Anthropic 403 of that shape
		// is account-scoped and rotates the credential. This assertion pins the
		// wider contract — it previously expected `false`, back when only the
		// org-OAuth phrasing counted.
		const bare = message({
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-fable-5-1",
			errorStatus: 403,
			errorMessage: '403 {"type":"error","error":{"type":"permission_error","message":"Forbidden."}}',
		});
		const bareId = AIError.classifyMessage(bare);
		expect(AIError.is(bareId, AIError.Flag.AccountPolicy)).toBe(true);
		expect(AIError.is(bareId, AIError.Flag.ContentBlocked)).toBe(false);

		// A 403 from another provider still falls through to the generic auth path.
		const otherProvider = message({
			api: "openai-responses",
			provider: "openai",
			model: "gpt-6-astra",
			errorStatus: 403,
			errorMessage: '403 {"type":"error","error":{"type":"permission_error","message":"Forbidden."}}',
		});
		expect(AIError.is(AIError.classifyMessage(otherProvider), AIError.Flag.AccountPolicy)).toBe(false);
	});

	// Contract: agy builds its model roster per signed-in account, so a model one account's tier lacks
	// must rotate to a sibling account instead of failing the session.
	it("treats agy's unknown-model rejection as a denial of only the requested antigravity-cli model", async () => {
		const provider = "antigravity-cli";
		const agy = (errorMessage: string, model = "gemini-4-neon") =>
			message({ api: "antigravity-acp", provider, model, errorMessage });

		// The provider finalizes the ACP RequestError; its text must survive unchanged.
		const finalized = await AIError.finalize(new Error("Unknown model ID: gemini-4-neon"), {
			api: "antigravity-acp",
			provider,
			model: "gemini-4-neon",
		});
		const denial = agy(finalized.message);
		expect(AIError.modelEntitlementDenialKinds(denial, provider, "gemini-4-neon")).toBe(AIError.Flag.AccountPolicy);
		expect(AIError.isModelEntitlementDenial(denial, provider, "gemini-4-neon")).toBe(true);
		expect(AIError.isMismatchedModelEntitlementDenial(denial, provider, "gemini-4-neon")).toBe(false);

		// agy may be asked for the effort-suffixed roster value.
		const suffixed = agy("Unknown model ID: gemini-4-neon-high");
		expect(AIError.isModelEntitlementDenial(suffixed, provider, "gemini-4-neon")).toBe(true);

		// A different model, a non-effort suffix, another provider or other wording must not block this model.
		for (const [error, modelId, errorProvider] of [
			[agy("Unknown model ID: gemini-4-neon"), "gemini-3.8-flash", provider],
			[agy("Unknown model ID: gemini-4-neon-preview"), "gemini-4-neon", provider],
			[agy("Unknown model ID: gemini-4-neon"), "gemini-4-neon", "google-antigravity"],
		] as const) {
			expect(AIError.isModelEntitlementDenial(error, errorProvider, modelId)).toBe(false);
		}
		expect(
			AIError.isMismatchedModelEntitlementDenial(
				agy("Unknown model ID: gemini-4-neon"),
				provider,
				"gemini-3.8-flash",
			),
		).toBe(true);
		expect(AIError.isModelEntitlementDenial(agy("model gemini-4-neon is unknown"), provider, "gemini-4-neon")).toBe(
			false,
		);
	});

	it("classifies a Codex native-lane refusal as a stale Responses replay", () => {
		const text =
			"Codex error event: The experimental native turn lane cannot accept stateful WebSocket messages while a native turn is running. Start a new independent response.create turn instead. (code=unsupported_native_inflight_message)";
		const codexId = AIError.classify(new Error(text), "openai-codex-responses");
		expect(AIError.is(codexId, AIError.Flag.StaleResponsesItem)).toBe(true);
		expect(AIError.retriable(codexId)).toBe(true);
		expect(AIError.is(AIError.classify(new Error(text), "anthropic-messages"), AIError.Flag.StaleResponsesItem)).toBe(
			false,
		);
	});
});
