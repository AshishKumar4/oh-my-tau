import { describe, expect, it } from "bun:test";
import { buildTransformedCodexRequestBody } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import type { AssistantMessage, Message } from "@oh-my-pi/pi-ai/types";
import { createCodexModel } from "./helpers";

const model = createCodexModel("gpt-6.2-astra");

function reply(id: string, text: string, timestamp: number, removed: string[] = []): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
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
		timestamp,
		providerPayload: {
			type: "openaiResponsesHistory",
			provider: model.provider,
			dt: true,
			items: [
				{ type: "reasoning", id: `rs_${id}`, summary: [], encrypted_content: `ENC_${id}` },
				{
					type: "message",
					id: `msg_${id}`,
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text, annotations: [] }],
				},
			],
		},
		...(removed.length > 0 && {
			inputTransformations: removed.map(rs => ({
				type: "reasoning",
				id: rs,
				action: "removed",
				reason: "prefix_mismatch",
			})),
		}),
	};
}

async function sentReasoning(messages: Message[]): Promise<unknown[]> {
	const body = await buildTransformedCodexRequestBody(
		model,
		{ systemPrompt: ["system"], messages },
		{ sessionId: "s" },
		"s",
	);
	return (body.input ?? []).flatMap(item =>
		item.type === "reasoning" && "encrypted_content" in item ? [item.encrypted_content] : [],
	);
}

describe("Responses replay of removed reasoning", () => {
	it("stops sending reasoning the API removed for a changed prefix, and offers it again on a branch without the report", async () => {
		const user = (text: string, timestamp: number): Message => ({ role: "user", content: text, timestamp });
		const first = reply("a", "one", 2);
		const second = reply("b", "two", 4, ["rs_a"]);
		const history = [user("first", 1), first, user("second", 3), second, user("third", 5)];
		expect(await sentReasoning(history)).toEqual(["ENC_b"]);
		// Rewound to before the reply that reported the removal: nothing says `rs_a` is gone.
		expect(await sentReasoning([user("first", 1), first, user("again", 3)])).toEqual(["ENC_a"]);
	});
});
