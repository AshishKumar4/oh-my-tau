import { afterEach, describe, expect, it, vi } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { AnthropicMessages, type AnthropicMessagesClientLike } from "@oh-my-pi/pi-ai/providers/anthropic-client";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	Model,
	ProviderSessionState,
} from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { withOfficialAnthropicEndpoint } from "./helpers";

const model: Model<"anthropic-messages"> = buildModel({
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
});

const context: Context = {
	messages: [{ role: "user", content: "Say hi", timestamp: Date.now() }],
};
const queryObjectSchema = {
	type: "object",
	properties: { query: { type: "string" } },
	required: ["query"],
};

type MockAnthropicEvent = Record<string, unknown>;
type MockAnthropicStream = AsyncIterable<MockAnthropicEvent>;

// Provider session state is keyed per endpoint+model (`anthropic-messages:<baseUrl>\0<id>`),
// with a legacy unscoped `anthropic-messages` key still honored. Look up the strict-tools
// flag without depending on the exact key shape.
function anthropicStrictToolsDisabled(map: Map<string, ProviderSessionState>): boolean | undefined {
	for (const [key, value] of map) {
		if (key === "anthropic-messages" || key.startsWith("anthropic-messages:")) {
			return (value as { strictToolsDisabled?: boolean }).strictToolsDisabled;
		}
	}
	return undefined;
}
type MockAnthropicRequest = {
	withResponse(): Promise<{
		data: MockAnthropicStream;
		response: Response;
		request_id: string | null;
	}>;
};

function createMockRequest(events: MockAnthropicEvent[]): MockAnthropicRequest {
	const response = new Response(null, {
		status: 200,
		headers: { "request-id": "req_mock" },
	});

	const stream: MockAnthropicStream = {
		async *[Symbol.asyncIterator]() {
			for (const event of events) {
				yield event;
			}
		},
	};

	return {
		async withResponse() {
			return {
				data: stream,
				response,
				request_id: response.headers.get("request-id"),
			};
		},
	};
}

function createRejectedMockRequest(error: Error): MockAnthropicRequest {
	return {
		async withResponse() {
			throw error;
		},
	};
}

function getStrictFlags(params: unknown): boolean[] {
	const tools = (params as { tools?: Array<{ strict?: unknown }> }).tools ?? [];
	return tools.map(tool => tool.strict === true);
}

function createTextSuccessEvents(
	text: string,
	options: { duplicateMessageStart?: boolean; stopReason?: string } = {},
): MockAnthropicEvent[] {
	const events: MockAnthropicEvent[] = [
		{
			type: "message_start",
			message: {
				id: "msg_text_success",
				usage: {
					input_tokens: 12,
					output_tokens: 0,
					cache_read_input_tokens: 0,
					cache_creation_input_tokens: 0,
				},
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
		{ type: "content_block_stop", index: 0 },
		{
			type: "message_delta",
			delta: { stop_reason: options.stopReason ?? "end_turn" },
			usage: {
				input_tokens: 12,
				output_tokens: 4,
				cache_read_input_tokens: 0,
				cache_creation_input_tokens: 0,
			},
		},
		{ type: "message_stop" },
	];
	if (options.duplicateMessageStart) {
		events.splice(2, 0, {
			type: "message_start",
			message: { id: "msg_duplicate", usage: { input_tokens: 99, output_tokens: 99 } },
		});
	}
	return events;
}

function countEvents(events: AssistantMessageEvent[], type: AssistantMessageEvent["type"]): number {
	return events.filter(event => event.type === type).length;
}

afterEach(() => {
	vi.restoreAllMocks();
});

withOfficialAnthropicEndpoint();

describe("anthropic stream envelope handling", () => {
	it.each([
		[
			"unsupported structured outputs",
			Object.assign(new Error('400 {"error":{"code":"BadRequest","message":"structured_outputs not supported"}}'), {
				status: 400,
			}),
		],
		[
			"an unsupported strict field",
			Object.assign(
				new Error(
					'400 {"error":{"message":"{\\"message\\":\\"tools.2.custom.strict: Extra inputs are not permitted\\"}"}}',
				),
				{ status: 400 },
			),
		],
		[
			"a strict tool schema a translating gateway forwarded to an OpenAI upstream",
			Object.assign(
				new Error(
					"400 {\"error\":{\"message\":\"Invalid schema for function 'bash': In context=(), 'required' is required to be supplied and to be an array including every key in properties. Missing 'timeout'.\"}}",
				),
				{ status: 400 },
			),
		],
	])("retries without strict tools when the endpoint rejects %s", async (_case, rejection) => {
		const toolContext: Context = {
			...context,
			tools: [
				{
					name: "edit",
					description: "Edit a value",
					strict: true,
					parameters: queryObjectSchema,
				},
			],
		};
		const providerSessionState = new Map<string, ProviderSessionState>();
		const strictFlags: boolean[][] = [];
		let attempt = 0;
		vi.spyOn(AnthropicMessages.prototype, "create").mockImplementation((params: unknown) => {
			attempt += 1;
			strictFlags.push(getStrictFlags(params));
			if (attempt === 1) {
				return createRejectedMockRequest(rejection) as never;
			}
			return createMockRequest(createTextSuccessEvents("recovered")) as never;
		});

		const stream = streamAnthropic(model, toolContext, { apiKey: "sk-ant-test", providerSessionState });
		const events: AssistantMessageEvent[] = [];
		for await (const event of stream) {
			events.push(event);
		}
		const result = await stream.result();

		expect(result.stopReason).toBe("stop");
		expect(result.errorMessage).toBeUndefined();
		expect(JSON.parse(JSON.stringify(result.content))).toEqual([{ type: "text", text: "recovered" }]);
		expect(countEvents(events, "error")).toBe(0);
		expect(strictFlags).toEqual([[true], [false]]);
		expect(anthropicStrictToolsDisabled(providerSessionState)).toBe(true);
	});

	// Gemini's reasoning crosses APIs and Kimi's signature cannot verify on official
	// Anthropic, so both replay as text. Opus signed its own turn on this deployment:
	// the unsigned block beside that signed thinking is the turn's own.
	const crossModelReasoningContext = (): Context => {
		const assistant = (
			api: AssistantMessage["api"],
			provider: string,
			id: string,
			content: AssistantMessage["content"],
		): AssistantMessage => ({
			role: "assistant",
			content,
			api,
			provider,
			model: id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 0,
		});
		return {
			messages: [
				{ role: "user", content: "Plan the migration", timestamp: 0 },
				assistant("google-generative-ai", "google", "gemini-3-pro-preview", [
					{ type: "thinking", thinking: "gemini private plan" },
					{ type: "text", text: "Gemini answer" },
				]),
				{ role: "user", content: "Refine it", timestamp: 0 },
				assistant("anthropic-messages", "kimi-code", "k3", [
					{ type: "thinking", thinking: "kimi private plan", thinkingSignature: "kimi-signature" },
					{ type: "text", text: "Kimi answer" },
				]),
				{ role: "user", content: "Check it", timestamp: 0 },
				assistant("anthropic-messages", "anthropic", "claude-opus-4-5", [
					{ type: "thinking", thinking: "opus signed plan", thinkingSignature: "sig_opus" },
					{ type: "thinking", thinking: "opus unsigned note" },
					{ type: "text", text: "Opus answer" },
				]),
				{ role: "user", content: "Ship it", timestamp: 0 },
			],
		};
	};
	const refusalEvents = (stopDetails: Record<string, unknown>): MockAnthropicEvent[] => [
		{
			type: "message_start",
			message: { id: "msg_reasoning_refusal", usage: { input_tokens: 10, output_tokens: 0 } },
		},
		{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Considering the plan" } },
		{ type: "content_block_stop", index: 0 },
		{
			type: "message_delta",
			delta: { stop_reason: "refusal", stop_sequence: null, stop_details: { type: "refusal", ...stopDetails } },
			usage: { input_tokens: 10, output_tokens: 4 },
		},
		{ type: "message_stop" },
	];
	/** A client that refuses every request (as `reasoning_extraction` by default), recording each request body. */
	const refusingClient = (
		sent: string[],
		stopDetails: Record<string, unknown> = { category: "reasoning_extraction", explanation: null },
	): AnthropicMessagesClientLike => ({
		messages: {
			create(params) {
				sent.push(JSON.stringify(params));
				return createMockRequest(refusalEvents(stopDetails));
			},
		},
	});

	// A Claude target receives prior reasoning only as native thinking it accepts
	// (see `dropsUnreplayableThinking`): other models' reasoning and Claude's own
	// unsigned note beside signed thinking never reach it, so a refusal has no
	// demoted reasoning to report or to leave out on a retry.
	const expectNoForeignReasoning = (body: string) => {
		expect(body).not.toContain("gemini private plan");
		expect(body).not.toContain("kimi private plan");
		expect(body).not.toContain("opus unsigned note");
		expect(body).toContain("Gemini answer");
		expect(body).toContain("Kimi answer");
		expect(body).toContain("opus signed plan");
	};

	it("sends a Claude target no other model's reasoning, so a refusal reports none", async () => {
		const sent: string[] = [];
		const result = await streamAnthropic(model, crossModelReasoningContext(), {
			client: refusingClient(sent),
		}).result();

		expect(sent).toHaveLength(1);
		expectNoForeignReasoning(sent[0]!);
		expect(result.errorMessage).toBe("Refusal (reasoning_extraction)");
		expect(result.demotedReasoningBlocks).toBeUndefined();
	});

	it("sends the same request under omitDemotedReasoning, which has nothing to leave out", async () => {
		const sent: string[] = [];
		await streamAnthropic(model, crossModelReasoningContext(), { client: refusingClient(sent) }).result();
		const result = await streamAnthropic(model, crossModelReasoningContext(), {
			client: refusingClient(sent),
			omitDemotedReasoning: true,
		}).result();

		expect(sent).toHaveLength(2);
		expect(sent[1]).toBe(sent[0]!);
		expectNoForeignReasoning(sent[1]!);
		expect(result.stopReason).toBe("error");
		expect(result.demotedReasoningBlocks).toBeUndefined();
	});

	it("redeems fallback credit for a refused request that carried no demoted reasoning", async () => {
		const sent: string[] = [];
		const refused = await streamAnthropic(model, crossModelReasoningContext(), {
			client: refusingClient(sent, { category: "cyber", explanation: null, fallback_credit_token: "fct_carried" }),
		}).result();
		expect(refused.fallbackCreditHandle?.demotedReasoningBlocks ?? 0).toBe(0);

		// The fallback model replays the frozen body, which carries no foreign reasoning either.
		const redeemed = await streamAnthropic({ ...model, id: "claude-opus-4-8" }, crossModelReasoningContext(), {
			client: refusingClient(sent),
			fallbackCreditRedemption: refused.fallbackCreditHandle,
		}).result();

		expect(sent).toHaveLength(2);
		expect(sent[1]).toContain("fct_carried");
		expectNoForeignReasoning(sent[1]!);
		expect(redeemed.errorMessage).toBe("Refusal (reasoning_extraction)");
		expect(redeemed.demotedReasoningBlocks).toBeUndefined();
	});
});
