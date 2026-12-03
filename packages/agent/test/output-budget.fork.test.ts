import { describe, expect, test } from "bun:test";
import type { AssistantMessage, Context, Message, Model } from "@oh-my-pi/pi-ai";
import { transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	fitOutputTokensToContextWindow,
	MESSAGE_FRAMING_TOKENS,
	OUTPUT_FIT_HEADWAY_TOKENS,
} from "../src/output-budget";
import { Tokenizer } from "../src/tokenizer";

// Contract: prompt plus requested output never exceeds the model's context
// window, which Chat Completions-style providers enforce with a 400. Test-env
// token counts are bytes/4, so `tokens * 4` ASCII bytes is exactly `tokens`.

function userOf(tokens: number, timestamp: number): Message {
	return { role: "user", content: "x".repeat(tokens * 4), timestamp };
}

describe("fitOutputTokensToContextWindow", () => {
	test.each([
		// Summarized display shows one line of the reasoning.
		["summarized", "Checked the call sites."],
		// Omitted display shows none of it.
		["omitted", ""],
	] as const)("charges a kept Claude turn's %s reasoning at the size it billed as output", (_display, thinking) => {
		// Compaction at 10 kept a turn from 5, so its usage report is stale and the
		// whole context is counted locally. The turn billed 12,000 reasoning tokens
		// as output and the replay bills all of them, whatever the display showed:
		// counting the visible text, or the signature's 2,000 byte-tokens, leaves
		// the 32k cap in place and overflows the window.
		const model: Model = {
			...getBundledModel("amazon-bedrock", "global.anthropic.claude-opus-5"),
			contextWindow: 40_000,
		};
		const signature = "s".repeat(8_000);
		const kept: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking, thinkingSignature: signature },
				{ type: "text", text: "Done." },
			],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 100,
				output: 12_000,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 12_100,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 5,
		};
		const summary: Message = { role: "user", content: "summary", historyRewriteAt: 10, timestamp: 10 };
		const messages = transformMessages([summary, kept, userOf(4_000, 11)], model);
		// The provider still receives the signed reasoning it rebuilds and bills.
		expect(messages[1]).toMatchObject({
			content: [{ type: "thinking", thinkingSignature: signature }, { type: "text" }],
		});
		// The summary, the kept turn at its output size, and the tail.
		const prompt = 2 + 12_000 + 4_000;
		expect(fitOutputTokensToContextWindow(model, { messages }, 32_000, new Tokenizer(model))).toBe(
			40_000 - (prompt + Math.ceil(prompt / 10) + 3 * MESSAGE_FRAMING_TOKENS) - OUTPUT_FIT_HEADWAY_TOKENS,
		);
	});

	test("fits the output cap over a reference-backed image a GPT-6 reader cannot size", () => {
		// Lazy frames and URL or provider-file images carry no bytes to read a size
		// from; GPT-6 sizes `original` images without a pixel limit.
		const gpt = getBundledModel("openai", "gpt-6.1-sol");
		if (!gpt) throw new Error("Expected bundled openai/gpt-6.1-sol");
		const context: Context = {
			messages: [
				{
					role: "user",
					content: [{ type: "image", data: "", mimeType: "image/png", url: "https://example.com/frame.png" }],
					timestamp: 0,
				},
			],
		};
		expect(fitOutputTokensToContextWindow(gpt, context, 32_000, new Tokenizer(gpt))).toBe(32_000);
	});
});
