import { describe, expect, it } from "bun:test";
import { renderDemotedThinking } from "@oh-my-pi/pi-ai/dialect";
import { transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import type { Api, AssistantMessage, Message, Model, ModelSpec, UserMessage } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

/**
 * Cross-provider model switches (e.g. Anthropic → Gemini mid-session) cannot
 * replay a prior turn's `thinking` block natively: the target's reasoning slot
 * either rejects a foreign signature or — verified end-to-end against Gemini 3 —
 * silently discards unsigned thought content (a replayed `thought:true` part is
 * neither recalled nor influences generation). `transformMessages` therefore
 * demotes the reasoning to a `text` block so it survives as conversation
 * context, wrapping it in the TARGET model's own canonical thinking-block
 * dialect (e.g. a ```thinking fence for Gemini). Claude targets are the
 * exception: Anthropic's `reasoning_extraction` classifier refuses requests
 * that re-send prior reasoning — tagged or as bare prose — so every
 * Anthropic-dialect target drops foreign reasoning instead. Same-model
 * continuations keep the native `thinking` block untouched.
 */
const REASONING = "The user wants the Paris weather; I will call get_weather with city=Paris.";

function makeModel<T extends Api>(api: T, provider: string, id: string, baseUrl = ""): Model<T> {
	return buildModel({
		id,
		name: id,
		api,
		provider,
		baseUrl,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		maxTokens: 8_192,
		contextWindow: 200_000,
		reasoning: true,
	} as ModelSpec<T>);
}

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 0 };
}

/** A prior assistant turn authored by an Anthropic model: signed thinking + a text reply. */
function anthropicThinkingTurn(): AssistantMessage {
	return {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: REASONING, thinkingSignature: "anthropic-sig" },
			{ type: "text", text: "Checking the forecast." },
		],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-4-8",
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
	};
}

/** A prior assistant turn authored by a Gemini model: foreign thinking + a text reply. */
function geminiThinkingTurn(): AssistantMessage {
	return {
		...anthropicThinkingTurn(),
		api: "google-generative-ai",
		provider: "google",
		model: "gemini-3-pro-preview",
		content: [
			{ type: "thinking", thinking: REASONING, thinkingSignature: "google-sig" },
			{ type: "text", text: "Checking the forecast." },
		],
	};
}

function transformedAssistant(messages: Message[], target: Model<Api>): AssistantMessage {
	const out = transformMessages(messages, target);
	const assistant = out.find((m): m is AssistantMessage => m.role === "assistant");
	if (!assistant) throw new Error("expected an assistant message in the transformed output");
	return assistant;
}

describe("transformMessages cross-provider thinking demotion → canonical dialect", () => {
	it("drops foreign reasoning for every Anthropic-dialect Claude target instead of demoting it", () => {
		// Re-sent reasoning trips Anthropic's `reasoning_extraction` classifier
		// whether it is wrapped in `<thinking>` / `antml:thinking` tags or sent as
		// bare prose, and a foreign thinking block cannot replay natively on
		// Claude (only Claude-signed blocks verify). The block is dropped; the
		// visible reply survives unchanged.
		const targets = [
			{ name: "Claude Opus", id: "claude-opus-4-8" },
			{ name: "Claude Sonnet", id: "claude-sonnet-4-6" },
			{ name: "Claude Haiku", id: "claude-haiku-4-5" },
			{ name: "Claude Fable", id: "claude-fable-5" },
			{ name: "Claude Mythos", id: "claude-mythos-5" },
			// Bedrock cross-region inference profiles exercise dotted-prefix
			// structured identity classification.
			{ name: "Claude Haiku (Bedrock US)", id: "us.anthropic.claude-haiku-4-5-20251001-v1:0" },
			{ name: "Claude Haiku (Bedrock EU)", id: "eu.anthropic.claude-haiku-4-5-20251001-v1:0" },
			{ name: "Claude Opus (Bedrock Global)", id: "global.anthropic.claude-opus-4-8" },
		] as const;

		for (const target of targets) {
			const model = makeModel("anthropic-messages", "anthropic", target.id);
			const assistant = transformedAssistant(
				[user(`weather in Paris for ${target.name}?`), geminiThinkingTurn()],
				model,
			);

			expect(assistant.content).toEqual([{ type: "text", text: "Checking the forecast." }]);
			// Every encoder-side demotion site relies on this: nothing to emit.
			expect(renderDemotedThinking(target.id, REASONING)).toBe("");
		}
	});

	it("drops foreign reasoning for Claude even on an endpoint that replays unsigned thinking natively", () => {
		// A non-signing gateway resolves `replayUnsignedThinking`, under which
		// Anthropic-compatible targets (Z.AI, DeepSeek, …) read foreign reasoning
		// as native unsigned thinking. Claude verifies only its own signed blocks,
		// so another model's reasoning is dropped there too.
		const gateway = makeModel(
			"anthropic-messages",
			"claude-gateway",
			"claude-opus-5-5",
			"https://llm.example.com/anthropic",
		);
		expect(gateway.compat.replayUnsignedThinking).toBe(true);

		const assistant = transformedAssistant([user("weather in Paris?"), geminiThinkingTurn()], gateway);

		expect(assistant.content).toEqual([{ type: "text", text: "Checking the forecast." }]);
	});
});
