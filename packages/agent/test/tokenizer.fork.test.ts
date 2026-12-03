import { afterEach, describe, expect, test, vi } from "bun:test";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { adoptFactoryReplay } from "@oh-my-pi/pi-ai/providers/factory-droid/gemini";
import { transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Tokenizer } from "../src/tokenizer";

afterEach(() => {
	vi.restoreAllMocks();
});

// Contract: a replayed signed thinking block costs what the reading model bills
// for it: Claude rebuilds the full reasoning from the signature and bills it at
// the size the turn billed as output; other readers are charged the
// signature's bytes.
describe("countMessage replayed thinking", () => {
	const SIGNATURE = "s".repeat(4000);
	const VISIBLE = "Check the call sites first.";
	// What the visible blocks count to in the test env (bytes/4 per fragment).
	const VISIBLE_TOKENS = 9;
	// The text block alone, once a filtered reader's own thinking is not sent.

	const OUTPUT_TOKENS = 3000;

	function reader(provider: "anthropic" | "openrouter" | "amazon-bedrock" | "google", id: string): Model {
		const model = getBundledModel(provider, id);
		if (!model) throw new Error(`missing bundled model ${provider}/${id}`);
		return model;
	}

	function signedTurn(
		from: Pick<Model, "api" | "provider" | "id">,
		thinking: string,
		thinkingSignature?: string,
		stopReason: AssistantMessage["stopReason"] = "toolUse",
	): AssistantMessage {
		return {
			role: "assistant",
			content: [
				{ type: "thinking", thinking, thinkingSignature },
				{ type: "text", text: "Done." },
			],
			api: from.api,
			provider: from.provider,
			model: from.id,
			usage: {
				input: 100,
				output: OUTPUT_TOKENS,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 100 + OUTPUT_TOKENS,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason,
			timestamp: 1,
		};
	}

	const opus = reader("anthropic", "claude-opus-5-5");
	const bedrockOpus = reader("amazon-bedrock", "global.anthropic.claude-opus-5-5");

	test.each([
		["on the Claude API", opus, opus, VISIBLE, "toolUse"],
		["on Bedrock", bedrockOpus, bedrockOpus, VISIBLE, "toolUse"],
		// Omitted display: no visible thinking, the same reasoning billed.
		["with its thinking omitted", opus, opus, "", "toolUse"],
		// The Claude API keeps another model's signature from the same deployment,
		// and Opus 5.5 reads Opus 5's thinking.
		[
			"from another Claude model on the same deployment",
			opus,
			reader("anthropic", "claude-opus-5"),
			VISIBLE,
			"toolUse",
		],
		// The thinking finished, signed, before the text hit max_tokens.
		["that stopped on length", opus, opus, VISIBLE, "length"],
		// The thinking finished, signed, before the abort cut the text short.
		["aborted after its thinking", opus, opus, VISIBLE, "aborted"],
	] as const)("charges a Claude turn replayed natively %s its output size", (_case, model, from, thinking, stop) => {
		expect(new Tokenizer(model).countMessage(signedTurn(from, thinking, SIGNATURE, stop))).toBe(OUTPUT_TOKENS);
	});

	test.each([
		// A signature is bound to the deployment that minted it.
		["a turn from another host", bedrockOpus, opus],
		// Bedrock binds it to the model too: another model's turn replays as text.
		[
			"another Claude model's turn on Bedrock",
			bedrockOpus,
			reader("amazon-bedrock", "global.anthropic.claude-opus-5"),
		],
	] as const)("charges only the visible blocks for %s, never the signature", (_case, model, from) => {
		expect(new Tokenizer(model).countMessage(signedTurn(from, VISIBLE, SIGNATURE))).toBe(VISIBLE_TOKENS);
	});

	// The signature is charged exactly when the request encoder keeps it: what
	// `transformMessages` (after Factory's Gemini adoption pass) leaves on the turn.
	function keptSignature(model: Model, turn: AssistantMessage): boolean {
		const history =
			model.api === "factory-droid-agent"
				? [adoptFactoryReplay(turn, model as Model<"factory-droid-agent">)]
				: [turn];
		return transformMessages(history, model).some(
			message =>
				message.role === "assistant" &&
				message.content.some(block => block.type === "thinking" && block.thinkingSignature === SIGNATURE),
		);
	}
	const gemini = reader("google", "gemini-3-pro-preview");
	// Factory serves this id on its Gemini generate wire.
	const factoryGemini = {
		...gemini,
		id: "gemini-3.8-flash",
		api: "factory-droid-agent",
		provider: "factory-droid",
	} as Model;
	const glm = getBundledModel("zai", "glm-5.3") as Model;
	test.each([
		["a Claude turn to Gemini", gemini, reader("anthropic", "claude-opus-5-5"), false],
		["another Gemini model's turn to Gemini", gemini, reader("google", "gemini-3-flash-preview"), false],
		["a Claude turn to Factory Gemini", factoryGemini, reader("anthropic", "claude-opus-5-5"), false],
		["Factory Gemini's own turn", factoryGemini, { ...factoryGemini, api: "google-generative-ai" }, true],
		["another GLM's turn to a compatible Anthropic endpoint", glm, getBundledModel("zai", "glm-5.2") as Model, true],
		[
			"a MiniMax turn to a compatible Anthropic endpoint",
			glm,
			getBundledModel("minimax", "MiniMax-M3") as Model,
			true,
		],
	] as const)("charges the signature of %s only when the request keeps it", (_case, model, from, kept) => {
		const turn = signedTurn(from, VISIBLE, SIGNATURE);
		expect(keptSignature(model, turn)).toBe(kept);
		expect(new Tokenizer(model).countMessage(turn)).toBe(VISIBLE_TOKENS + (kept ? 1000 : 0));
		expect(new Tokenizer(model).countMessage(turn, { excludeEncryptedReasoning: true })).toBe(VISIBLE_TOKENS);
	});
});
