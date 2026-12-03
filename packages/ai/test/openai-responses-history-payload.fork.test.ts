import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import {
	buildTransformedCodexRequestBody,
	convertCodexResponsesMessages,
} from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { type OpenAIResponsesOptions, streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { buildResponsesInput } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { Context, Model, ModelSpec, ProviderSessionState } from "@oh-my-pi/pi-ai/types";
import { createOpenAIResponsesHistoryPayload } from "@oh-my-pi/pi-ai/utils";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { type GeneratedProvider, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as piUtils from "@oh-my-pi/pi-utils";
import { createCodexModel } from "./helpers";

const TEST_INSTALLATION_ID = "00000000-0000-4000-8000-000000000001";

beforeEach(() => {
	vi.spyOn(piUtils, "getInstallId").mockReturnValue(TEST_INSTALLATION_ID);
});

afterEach(() => {
	vi.restoreAllMocks();
});

function createAbortedSignal(): AbortSignal {
	const controller = new AbortController();
	controller.abort();
	return controller.signal;
}

function getOpenAIReasoningModel(provider: GeneratedProvider, id: string): Model<"openai-responses"> {
	const model = getBundledModel<"openai-responses">(provider, id);
	return model;
}

const ISSUE_5002_PATCH = "*** Begin Patch\n*** End Patch\n";
const ISSUE_5002_TOOL_OUTPUT = "patch applied";
const issue5002XaiOAuthModel = buildModel({
	id: "grok-build",
	name: "Grok Build",
	api: "openai-responses",
	provider: "xai-oauth",
	baseUrl: "https://api.x.ai/v1",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 256000,
	maxTokens: 64000,
} satisfies ModelSpec<"openai-responses">);

const issue5002ZeroUsage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

// A self-hosted Responses server that returns reasoning as plaintext
// `reasoning_text` (no opaque `encrypted_content`) and caches the prompt it
// rendered, prior-turn thinking included.

function captureResponsesPayload(
	model: Model<"openai-responses">,
	context: Context,
	providerSessionState?: Map<string, ProviderSessionState>,
	options?: Omit<OpenAIResponsesOptions, "apiKey" | "signal" | "providerSessionState" | "onPayload">,
): Promise<unknown> {
	const { promise, resolve } = Promise.withResolvers<unknown>();
	streamOpenAIResponses(model, context, {
		apiKey: "test-key",
		signal: createAbortedSignal(),
		providerSessionState,
		...options,
		onPayload: payload => resolve(payload),
	});
	return promise;
}

function makeAssistantMessage(
	items: Record<string, unknown>[],
	incremental = false,
	provider: "openai" | "openai-codex" | "github-copilot" = "openai",
	model = provider === "openai-codex" ? "gpt-5.5" : provider === "github-copilot" ? "gpt-5.4" : "gpt-5-mini",
) {
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text: "ignored" }],
		api: provider === "openai-codex" ? ("openai-codex-responses" as const) : ("openai-responses" as const),
		provider,
		model,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		providerPayload: createOpenAIResponsesHistoryPayload(provider, items, incremental),
		timestamp: Date.now(),
	};
}

function findResponsesInputItem(input: unknown[] | undefined, type: string): Record<string, unknown> | undefined {
	return input?.find(item => {
		if (!item || typeof item !== "object") return false;
		return (item as { type?: unknown }).type === type;
	}) as Record<string, unknown> | undefined;
}

function isIssue5002Record(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	return true;
}

function findResponsesInputItemByCallId(
	input: unknown[],
	type: string,
	callId: string,
): Record<string, unknown> | undefined {
	for (const item of input) {
		if (!isIssue5002Record(item)) continue;
		if (item.type === type && item.call_id === callId) return item;
	}
	return undefined;
}

describe("OpenAI responses history payload", () => {
	it.each([
		{ provider: "openai", snapshot: false },
		{ provider: "openai", snapshot: true },
		{ provider: "openai-codex", snapshot: false },
		{ provider: "openai-codex", snapshot: true },
	] as const)(
		"strips internal response metadata from $provider replay (snapshot=$snapshot) without changing stored history",
		async ({ provider, snapshot }) => {
			const message = Object.freeze({
				type: "message",
				role: "assistant",
				phase: "commentary",
				content: [{ type: "output_text", text: "Previous answer", annotations: [] }],
				metadata: { turn_id: "turn_1" },
				internal_chat_message_metadata_passthrough: {
					content_token_count: 52,
					create_time: 1793472704,
					turn_id: "turn_1",
				},
			});
			const context: Context = {
				messages: [
					snapshot
						? {
								role: "user",
								content: "Compacted history",
								providerPayload: createOpenAIResponsesHistoryPayload(provider, [message], false),
								timestamp: Date.now(),
							}
						: makeAssistantMessage([message], true, provider),
					{ role: "user", content: "Continue", timestamp: Date.now() },
				],
			};
			const payload =
				provider === "openai-codex"
					? await buildTransformedCodexRequestBody(createCodexModel("gpt-5.5"), context, undefined)
					: ((await captureResponsesPayload(getOpenAIReasoningModel("openai", "gpt-5-mini"), context)) as {
							input?: unknown[];
						});
			const replayed = findResponsesInputItem(payload.input, "message");
			const { internal_chat_message_metadata_passthrough: _internal, ...expected } = message;
			expect(replayed).toEqual(expected);
			expect(message.internal_chat_message_metadata_passthrough.content_token_count).toBe(52);
		},
	);

	it("maps legacy apply_patch replay through the seeded wire-name map", () => {
		const legacy = [
			{ type: "custom_tool_call", call_id: "call_legacy_apply", name: "apply_patch", input: ISSUE_5002_PATCH },
			{ type: "custom_tool_call_output", call_id: "call_legacy_apply", output: ISSUE_5002_TOOL_OUTPUT },
		];
		const legacyContext: Context = {
			messages: [
				{
					role: "assistant",
					content: [{ type: "text", text: "fallback should not be replayed" }],
					api: "openai-responses",
					provider: "xai-oauth",
					model: issue5002XaiOAuthModel.id,
					usage: issue5002ZeroUsage,
					stopReason: "stop",
					providerPayload: createOpenAIResponsesHistoryPayload("xai-oauth", legacy),
					timestamp: Date.now(),
				},
				{ role: "user", content: "continue", timestamp: Date.now() },
			],
			tools: [],
		};
		const xaiInput = buildResponsesInput({
			model: issue5002XaiOAuthModel,
			context: legacyContext,
			strictResponsesPairing: false,
			supportsImageDetailOriginal: issue5002XaiOAuthModel.compat.supportsImageDetailOriginal,
			nativeHistory: { replay: true, filterReasoning: issue5002XaiOAuthModel.compat.filterReasoningHistory },
		});
		expect(findResponsesInputItemByCallId(xaiInput, "function_call", "call_legacy_apply")).toEqual({
			type: "function_call",
			call_id: "call_legacy_apply",
			name: "edit",
			arguments: JSON.stringify({ input: ISSUE_5002_PATCH }),
		});
		const reconstructed: Context = {
			messages: [
				{ role: "user", content: "apply it", timestamp: Date.now() },
				{
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "call_reconstructed_apply",
							name: "apply_patch",
							arguments: { input: ISSUE_5002_PATCH },
							customWireName: "apply_patch",
						},
					],
					api: "openai-responses",
					provider: "xai-oauth",
					model: issue5002XaiOAuthModel.id,
					usage: issue5002ZeroUsage,
					stopReason: "toolUse",
					timestamp: Date.now(),
				},
				{
					role: "toolResult",
					toolCallId: "call_reconstructed_apply",
					toolName: "edit",
					content: [{ type: "text", text: ISSUE_5002_TOOL_OUTPUT }],
					isError: false,
					timestamp: Date.now(),
				},
			],
			tools: [],
		};
		const reconstructedInput = buildResponsesInput({
			model: issue5002XaiOAuthModel,
			context: reconstructed,
			strictResponsesPairing: false,
			supportsImageDetailOriginal: issue5002XaiOAuthModel.compat.supportsImageDetailOriginal,
			nativeHistory: { replay: true, filterReasoning: issue5002XaiOAuthModel.compat.filterReasoningHistory },
		});
		expect(findResponsesInputItemByCallId(reconstructedInput, "function_call", "call_reconstructed_apply")).toEqual({
			type: "function_call",
			call_id: "call_reconstructed_apply",
			name: "edit",
			arguments: JSON.stringify({ input: ISSUE_5002_PATCH }),
		});
	});

	it("preserves encrypted_function_args on replayed Codex function calls", () => {
		// codex-rs #35845: an empty `encrypted_function_args` array marks plaintext
		// collaboration arguments; the marker must survive replay verbatim or the
		// backend would treat the replayed arguments as encrypted.
		const codexModel = getBundledModel<"openai-codex-responses">("openai-codex", "gpt-5.6-luna");
		const nativeItems = [
			{
				type: "function_call",
				id: "fc_plaintext_1",
				call_id: "call_plaintext_collab",
				name: "send_message",
				namespace: "collaboration",
				arguments: JSON.stringify({ message: "hello", task_name: "worker" }),
				encrypted_function_args: [],
				status: "completed",
			},
			{
				type: "function_call_output",
				call_id: "call_plaintext_collab",
				output: "delivered",
			},
		];
		const context: Context = {
			messages: [
				{
					role: "assistant",
					content: [{ type: "text", text: "fallback should not be replayed" }],
					api: "openai-codex-responses",
					provider: "openai-codex",
					model: codexModel.id,
					usage: issue5002ZeroUsage,
					stopReason: "stop",
					providerPayload: createOpenAIResponsesHistoryPayload("openai-codex", nativeItems),
					timestamp: Date.now(),
				},
				{ role: "user", content: "continue", timestamp: Date.now() },
			],
		};

		const input = convertCodexResponsesMessages(codexModel, context);
		expect(findResponsesInputItemByCallId(input, "function_call", "call_plaintext_collab")).toEqual({
			type: "function_call",
			call_id: "call_plaintext_collab",
			name: "send_message",
			namespace: "collaboration",
			arguments: JSON.stringify({ message: "hello", task_name: "worker" }),
			encrypted_function_args: [],
			// Upstream replays Codex call statuses (78bcabada8).
			status: "completed",
		});
	});

	it.each([
		{ callSuffix: "|fc_call", resultSuffix: "" },
		{ callSuffix: "", resultSuffix: "|fc_result" },
	])("preserves real output for mixed Responses ids ($callSuffix, $resultSuffix)", ({ callSuffix, resultSuffix }) => {
		const callId = `googleai-ts1:${"opaque/signature+token=".repeat(12)}`;
		const context: Context = {
			messages: [
				{ role: "user", content: "weather?", timestamp: 0 },
				{
					...makeAssistantMessage([]),
					content: [
						{
							type: "toolCall",
							id: `${callId}${callSuffix}`,
							name: "get_weather",
							arguments: { city: "Paris" },
						},
					],
					providerPayload: undefined,
					stopReason: "toolUse",
					timestamp: 0,
				},
				{
					role: "toolResult",
					toolCallId: `${callId}${resultSuffix}`,
					toolName: "get_weather",
					content: [{ type: "text", text: "15C" }],
					isError: false,
					timestamp: 0,
				},
			],
		};
		const input = buildResponsesInput({
			model: getOpenAIReasoningModel("openai", "gpt-5-mini"),
			context,
			strictResponsesPairing: true,
			supportsImageDetailOriginal: true,
		});

		expect(findResponsesInputItem(input, "function_call")?.call_id).toBe(callId);
		expect(input.filter(item => item.type === "function_call_output")).toEqual([
			{ type: "function_call_output", call_id: callId, output: "15C" },
		]);
	});
});
