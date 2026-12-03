import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, FetchImpl, Model, Usage } from "@oh-my-pi/pi-ai";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { ResponseInput, ResponseOutputItem } from "@oh-my-pi/pi-ai/providers/openai-responses-wire";
import { createOpenAIResponsesHistoryPayload } from "@oh-my-pi/pi-ai/utils";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAutoLearnCaptureRunner } from "@oh-my-pi/pi-coding-agent/sdk";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";

const ZERO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

describe("isolated auto-learn capture", () => {
	function captureTool(name: string, description: string): AgentTool {
		return {
			name,
			label: name,
			description,
			parameters: type({}),
			execute: async () => ({ content: [{ type: "text", text: "captured" }] }),
		};
	}

	it("starts no capture conversation behind an agent client, whose cache a side conversation cannot share", async () => {
		const agentClientModel = getBundledModel("antigravity-cli", "gemini-4-neon");
		if (!agentClientModel) throw new Error("antigravity-cli/gemini-4-neon is not bundled");
		const sourceAgent = new Agent({
			initialState: {
				model: agentClientModel,
				systemPrompt: ["Primary system prompt"],
				tools: [captureTool("learn", "Remember a fact")],
				messages: [{ role: "user", content: "Earlier task", timestamp: 0 }],
			},
		});
		let started = 0;
		const runCapture = createAutoLearnCaptureRunner({
			sourceAgent,
			settings: Settings.isolated(),
			captureTools: () => [captureTool("learn", "Remember a fact")],
			createAgent: options => {
				started++;
				return new Agent(options);
			},
		});

		await runCapture("Automated capture prompt");

		expect(started).toBe(0);
	});

	const replayCases = [
		{ api: "openai-responses", history: "native" },
		{ api: "openrouter", history: "native" },
		{ api: "openai-responses", history: "signature-only" },
		{ api: "openai-responses", history: "cross-model" },
	] as const;
	for (const { api, history } of replayCases) {
		it(`keeps inherited ${api} ${history} history stable after a capture tool round`, async () => {
			const model = buildModel({
				id: "gpt-5-mini",
				name: "Capture test",
				api,
				provider: "capture-test",
				baseUrl: "https://example.invalid/v1",
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 8_192,
			});
			const sourceReasoning = {
				type: "reasoning" as const,
				id: "rs_source",
				encrypted_content: "enc_source",
				summary: [],
			};
			const sourceAssistant: AssistantMessage = {
				role: "assistant",
				api,
				provider: model.provider,
				model: history === "cross-model" ? "other-model" : model.id,
				content: [
					{ type: "thinking", thinking: "Source reasoning", thinkingSignature: JSON.stringify(sourceReasoning) },
					{
						type: "text",
						text: "Checking source",
						textSignature: JSON.stringify({ v: 1, id: "msg_source", phase: "commentary" }),
					},
					{ type: "toolCall", id: "call_read|fc_source", name: "read", arguments: {} },
				],
				responseId: "response_source",
				providerPayload:
					history === "signature-only"
						? undefined
						: createOpenAIResponsesHistoryPayload(model.provider, [sourceReasoning]),
				usage: ZERO_USAGE,
				stopReason: "toolUse",
				timestamp: 2,
			};
			const learnTool = captureTool("learn", "Record a lesson");
			let learned = 0;
			learnTool.execute = async () => {
				learned++;
				return { content: [{ type: "text", text: "Lesson recorded" }] };
			};
			const sourceAgent = new Agent({
				initialState: {
					model,
					systemPrompt: ["Capture test system"],
					tools: [captureTool("read", "Read source"), learnTool],
					messages: [
						{ role: "user", content: "Inspect source", timestamp: 1 },
						sourceAssistant,
						{
							role: "toolResult",
							toolCallId: "call_read|fc_source",
							toolName: "read",
							content: [{ type: "text", text: "Source inspected" }],
							isError: false,
							timestamp: 3,
						},
					],
				},
			});
			const original = structuredClone(sourceAgent.state.messages);
			const requests: Array<{
				input: ResponseInput;
				tools: unknown;
				instructions: unknown;
				prompt_cache_key: string;
			}> = [];
			const captureReasoning: ResponseOutputItem = {
				...sourceReasoning,
				id: "rs_capture",
				encrypted_content: "enc_capture",
			};
			const fetchMock: FetchImpl = async (_input, init) => {
				requests.push(JSON.parse(String(init?.body)));
				const items: ResponseOutputItem[] =
					requests.length === 1
						? [
								captureReasoning,
								{
									type: "function_call",
									id: "fc_learn",
									call_id: "call_learn",
									name: "learn",
									arguments: "{}",
								},
							]
						: [
								{
									type: "message",
									id: "msg_capture",
									role: "assistant",
									status: "completed",
									content: [{ type: "output_text", text: "Captured", annotations: [] }],
								},
							];
				const events = [
					{ type: "response.created", response: { id: `response_capture_${requests.length}` } },
					...items.flatMap((item, output_index) => [
						{ type: "response.output_item.added", output_index, item },
						{ type: "response.output_item.done", output_index, item },
					]),
					{
						type: "response.completed",
						response: { id: `response_capture_${requests.length}`, status: "completed", output: items },
					},
				];
				return new Response(`${events.map(event => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\n`, {
					headers: { "content-type": "text/event-stream" },
				});
			};
			Object.assign(fetchMock, { preconnect: fetch.preconnect });
			const runCapture = createAutoLearnCaptureRunner({
				sourceAgent,
				settings: Settings.isolated(),
				captureTools: () => [learnTool, captureTool("manage_skill", "Manage skills")],
				createAgent: options =>
					new Agent({
						...options,
						convertToLlm,
						streamFn: (_model, context, streamOptions) =>
							streamOpenAIResponses(model as Model<"openai-responses">, context, {
								...streamOptions,
								apiKey: "test-key",
								fetch: fetchMock,
								statefulResponses: false,
							}),
					}),
			});
			const previousOpenRouterResponses = Bun.env.PI_OPENROUTER_RESPONSES;
			if (api === "openrouter") Bun.env.PI_OPENROUTER_RESPONSES = "1";
			try {
				await runCapture("Record the lesson");
			} finally {
				if (api === "openrouter") {
					if (previousOpenRouterResponses === undefined) {
						delete Bun.env.PI_OPENROUTER_RESPONSES;
					} else {
						Bun.env.PI_OPENROUTER_RESPONSES = previousOpenRouterResponses;
					}
				}
			}
			expect(requests).toHaveLength(2);
			const [first, second] = requests;
			expect(second.input.slice(0, first.input.length)).toEqual(first.input);
			expect(second.tools).toEqual(first.tools);
			expect(second.instructions).toEqual(first.instructions);
			expect(second.prompt_cache_key).toBe(first.prompt_cache_key);
			expect(JSON.stringify(second.input)).not.toContain("enc_source");
			expect(second.input.slice(first.input.length)).toContainEqual(
				expect.objectContaining({
					type: "reasoning",
					encrypted_content: "enc_capture",
					summary: [],
				}),
			);
			expect(second.input).toContainEqual({
				type: "function_call_output",
				call_id: "call_learn",
				output: "Lesson recorded",
			});
			if (history !== "cross-model") {
				expect(first.input).toContainEqual(expect.objectContaining({ role: "assistant", phase: "commentary" }));
			}
			expect(learned).toBe(1);
			expect(sourceAgent.state.messages).toEqual(original);
		});
	}
});
