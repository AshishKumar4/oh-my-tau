import { describe, expect, it } from "bun:test";
import { Effort } from "@oh-my-pi/pi-ai";
import { claudeCodeSystemInstruction, streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { CacheRetention, Context, Model, ModelSpec, TJsonSchema, TokenTaskBudget } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { withOfficialAnthropicEndpoint } from "./helpers";

const ANTHROPIC_MODEL_SPEC: ModelSpec<"anthropic-messages"> = {
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
};

const ANTHROPIC_MODEL: Model<"anthropic-messages"> = buildModel(ANTHROPIC_MODEL_SPEC);

function createAbortedSignal(): AbortSignal {
	const controller = new AbortController();
	controller.abort();
	return controller.signal;
}

type CaptureAnthropicOptions = {
	isOAuth?: boolean;
	cacheRetention?: CacheRetention;
	metadata?: { user_id?: string; account_uuid?: string; accountId?: string; account_id?: string };
	thinkingEnabled?: boolean;
	reasoning?: Effort;
	temperature?: number;
	topP?: number;
	topK?: number;
	taskBudget?: TokenTaskBudget;
	toolChoice?: "auto" | "any" | "none" | { type: "tool"; name: string };
	thinkingDisplay?: "summarized" | "omitted";
	sessionId?: string;
	headers?: Record<string, string>;
};

function captureAnthropicPayload(
	model: Model<"anthropic-messages">,
	context: Context,
	options?: CaptureAnthropicOptions,
): Promise<unknown> {
	const { promise, resolve } = Promise.withResolvers<unknown>();
	streamAnthropic(model, context, {
		apiKey: "sk-ant-oat-test",
		isOAuth: options?.isOAuth ?? true,
		cacheRetention: options?.cacheRetention,
		metadata: options?.metadata,
		signal: createAbortedSignal(),
		thinkingEnabled: options?.thinkingEnabled,
		reasoning: options?.reasoning,
		temperature: options?.temperature,
		topP: options?.topP,
		topK: options?.topK,
		taskBudget: options?.taskBudget,
		toolChoice: options?.toolChoice,
		thinkingDisplay: options?.thinkingDisplay,
		sessionId: options?.sessionId,
		headers: options?.headers,
		onPayload: payload => resolve(payload),
	});
	return promise;
}

function countSerializedSchemaParameters(schema: unknown): { optionalCount: number; unionCount: number } {
	const counts = { optionalCount: 0, unionCount: 0 };
	const visit = (node: unknown): void => {
		if (node === null || typeof node !== "object") return;
		const record = node as Record<string, unknown>;
		if (record.properties !== null && typeof record.properties === "object") {
			const required = new Set(Array.isArray(record.required) ? record.required : []);
			counts.optionalCount += Object.keys(record.properties).filter(name => !required.has(name)).length;
		}
		if (Array.isArray(record.type) || Array.isArray(record.anyOf)) counts.unionCount++;
		for (const value of Object.values(node)) visit(value);
	};
	// Match the wire representation, without deduplicating shared schema objects.
	visit(JSON.parse(JSON.stringify(schema)));
	return counts;
}

withOfficialAnthropicEndpoint();

describe("Anthropic request fingerprint alignment", () => {
	// Fork contract: the stable head (tools, system anchor) takes a 1h breakpoint by
	// default, but the message tail keeps the 5m default unless retention is
	// explicitly `long`. The tail is rewritten every turn and a 1h write costs 2x
	// base input against 1.25x for 5m, so a 1h tail only pays off on large
	// contexts; callers opt in (providers.cacheRetention: long).
	it("pins a 1h head but keeps the 5m tail unless retention is explicitly long", async () => {
		const request = {
			systemPrompt: ["Stay concise."],
			messages: [{ role: "user" as const, content: "Hi", timestamp: Date.now() }],
		};
		type Payload = {
			system?: Array<{ text?: string; cache_control?: unknown }>;
			messages?: Array<{ content?: Array<{ cache_control?: unknown }> | string }>;
		};
		const tailOf = (payload: Payload) => {
			const content = payload.messages?.[0]?.content;
			return Array.isArray(content) ? content[0]?.cache_control : undefined;
		};

		const payload = (await captureAnthropicPayload(ANTHROPIC_MODEL, request)) as Payload;
		expect(payload.system?.[0]?.text).toStartWith("x-anthropic-billing-header:");
		expect(payload.system?.[0]?.cache_control).toBeUndefined();
		expect(claudeCodeSystemInstruction).toBe("You are Claude Code, Anthropic's official CLI for Claude.");
		expect(payload.system?.[1]?.text).toBe(claudeCodeSystemInstruction);
		// Native profile: the identity breakpoint moves to the last system block.
		expect(payload.system?.[1]?.cache_control).toBeUndefined();
		expect(payload.system?.[2]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
		expect(tailOf(payload)).toEqual({ type: "ephemeral" });

		const long = (await captureAnthropicPayload(ANTHROPIC_MODEL, request, {
			cacheRetention: "long",
		})) as Payload;
		expect(long.system?.[2]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
		expect(tailOf(long)).toEqual({ type: "ephemeral", ttl: "1h" });
	});

	for (const copies of [11, 12]) {
		it(`charges optional parameters for all ${copies} occurrences of a shared schema`, async () => {
			const shared = {
				type: "object",
				properties: { first: { type: "string" }, second: { type: "string" } },
			};
			const payloads: Array<{ tools: Array<{ strict?: boolean; input_schema: unknown }> }> = [];
			for (const reuse of [true, false]) {
				const properties = Object.fromEntries(
					Array.from({ length: copies }, (_, index) => [`item${index}`, reuse ? shared : structuredClone(shared)]),
				);
				const parameters = { type: "object", properties, required: Object.keys(properties) } as TJsonSchema;
				payloads.push(
					(await captureAnthropicPayload(
						ANTHROPIC_MODEL,
						{
							messages: [{ role: "user", content: "Hi", timestamp: Date.now() }],
							tools: [
								{
									name: "find",
									description: "Find a value",
									parameters: { type: "object", properties: { query: { type: "string" } } } as TJsonSchema,
								},
								{ name: "edit", description: "Edit values", parameters },
							],
						},
						{ isOAuth: false },
					)) as { tools: Array<{ strict?: boolean; input_schema: unknown }> },
				);
			}

			for (const payload of payloads) {
				const counts = countSerializedSchemaParameters(
					payload.tools.filter(tool => tool.strict).map(tool => tool.input_schema),
				);
				expect(counts.unionCount).toBeLessThanOrEqual(16);
				expect(payload.tools[0].strict).toBe(true);
				expect(payload.tools[1].strict).toBe(true);
				expect(counts.optionalCount).toBe(copies === 11 ? 23 : 24);
			}
			expect(JSON.stringify(payloads[0].tools)).toBe(JSON.stringify(payloads[1].tools));
		});
	}

	for (const copies of [16, 17]) {
		it(`charges union parameters for all ${copies} occurrences of a shared schema`, async () => {
			const shared = { anyOf: [{ type: "string" }, { type: "number" }] };
			const properties = Object.fromEntries(Array.from({ length: copies }, (_, index) => [`item${index}`, shared]));
			const parameters = { type: "object", properties, required: Object.keys(properties) } as TJsonSchema;
			const payload = (await captureAnthropicPayload(
				ANTHROPIC_MODEL,
				{
					messages: [{ role: "user", content: "Hi", timestamp: Date.now() }],
					tools: [{ name: "edit", description: "Edit values", parameters }],
				},
				{ isOAuth: false },
			)) as { tools: Array<{ strict?: boolean; input_schema: unknown }> };

			const tool = payload.tools[0];
			expect(tool.strict).toBe(copies === 16 ? true : undefined);
			if (tool.strict) expect(countSerializedSchemaParameters(tool.input_schema).unionCount).toBeLessThanOrEqual(16);
		});
	}

	for (const flag of ["disableReasoning", "forceReasoningOff"] as const) {
		it(`disables Fable adaptive thinking when the public stream sets ${flag}`, async () => {
			const { promise, resolve } = Promise.withResolvers<unknown>();
			streamSimple(
				buildModel({
					...ANTHROPIC_MODEL_SPEC,
					id: "claude-fable-5",
					name: "Claude Fable 5",
					thinking: {
						mode: "anthropic-adaptive",
						efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
					},
				}),
				{
					systemPrompt: ["Stay concise."],
					messages: [{ role: "user", content: "Hi", timestamp: Date.now() }],
					tools: [
						{
							name: "think",
							description: "Private scratchpad; not shown to user.",
							strict: true,
							parameters: {
								type: "object",
								properties: { thoughts: { type: "string" } },
								required: ["thoughts"],
								additionalProperties: false,
							} as TJsonSchema,
						},
					],
				},
				{
					apiKey: "sk-ant-oat-test",
					signal: createAbortedSignal(),
					reasoning: Effort.High,
					[flag]: true,
					onPayload: payload => resolve(payload),
				},
			);
			const payload = (await promise) as {
				thinking?: unknown;
				output_config?: { effort?: string };
				tools?: Array<{
					eager_input_streaming?: boolean;
					input_schema?: { properties?: Record<string, unknown>; required?: string[] };
				}>;
			};

			expect(payload.thinking).toBeUndefined();
			expect(payload.output_config).toEqual({ effort: "low" });
			expect(payload.tools?.[0]?.eager_input_streaming).toBe(true);
			expect(payload.tools?.[0]?.input_schema?.properties).toHaveProperty("thoughts");
			expect(payload.tools?.[0]?.input_schema?.required).toEqual(["thoughts"]);
		});
	}
});
