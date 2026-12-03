import { describe, expect, test } from "bun:test";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { AssistantMessage, Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { createOpenAIResponsesHistoryPayload } from "@oh-my-pi/pi-ai/utils";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";

// Meta answers this 400 for a replayed blob it no longer honors (key rotation,
// another credential, idle resume); OpenCode's gateway wraps the same refusal.

// A gateway in front of Bedrock refuses a blob from another account without
// naming `encrypted_content`. BEDROCK_ERROR is that 400 as omp surfaces it.
const BEDROCK_REFUSAL = "Bedrock us-east-1: encrypted reasoning was created for a different account or provider";
const BEDROCK_ERROR = `400 ${BEDROCK_REFUSAL} (type=invalid_request_error param=validation_error)`;

const model: Model<"openai-responses"> = buildModel(
	seedModels<"openai-responses">("meta").find(spec => spec.id === "muse-spark-1.3")!,
);

const usage: AssistantMessage["usage"] = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** A tool-call turn and an answer turn, both carrying encrypted reasoning the server no longer honors. */
function staleHistory(): Context {
	return {
		messages: [
			{ role: "user", content: "list files", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "call_ls|fc_ls", name: "bash", arguments: { command: "ls" } }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage,
				stopReason: "toolUse",
				providerPayload: createOpenAIResponsesHistoryPayload(model.provider, [
					{ type: "reasoning", id: "rs_dead_1", summary: [], encrypted_content: "dead-blob-1" },
					{
						type: "function_call",
						id: "fc_ls",
						call_id: "call_ls",
						name: "bash",
						arguments: '{"command":"ls"}',
						status: "completed",
					},
				]),
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "call_ls|fc_ls",
				toolName: "bash",
				content: [{ type: "text", text: "README.md" }],
				isError: false,
				timestamp: 3,
			},
			{
				role: "assistant",
				content: [{ type: "text", text: "Found README.md." }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage,
				stopReason: "stop",
				providerPayload: createOpenAIResponsesHistoryPayload(model.provider, [
					{ type: "reasoning", id: "rs_dead_2", summary: [], encrypted_content: "dead-blob-2" },
					{
						type: "message",
						id: "msg_found",
						role: "assistant",
						status: "completed",
						content: [{ type: "output_text", text: "Found README.md.", annotations: [] }],
					},
				]),
				timestamp: 4,
			},
			{ role: "user", content: "summarize it", timestamp: 5 },
		],
	};
}

function refusal(message: string, param?: string): Response {
	return new Response(JSON.stringify({ error: { message, type: "invalid_request_error", param } }), {
		status: 400,
		headers: { "content-type": "application/json" },
	});
}

type WireItem = { type?: string; role?: string; call_id?: string; encrypted_content?: unknown; content?: unknown };

/** Serves `responses` in order and records every request body. */
function scriptedFetch(responses: Array<() => Response>) {
	const bodies: Array<{ input: WireItem[] }> = [];
	const fetch: FetchImpl = async (_input, init) => {
		bodies.push(JSON.parse(String(init?.body)));
		const next = responses[bodies.length - 1];
		if (!next) throw new Error(`unexpected request ${bodies.length}`);
		return next();
	};
	return { fetch, bodies };
}

describe("Responses replay of refused encrypted reasoning", () => {
	test("treats a Bedrock gateway's different-account refusal as refused encrypted reasoning", async () => {
		const bedrockRefusal = () => refusal(BEDROCK_REFUSAL, "validation_error");
		const { fetch, bodies } = scriptedFetch([bedrockRefusal, bedrockRefusal]);

		const result = await streamOpenAIResponses(model, staleHistory(), { apiKey: "key", fetch }).result();

		expect(bodies).toHaveLength(2);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe(BEDROCK_ERROR);
	});
});
