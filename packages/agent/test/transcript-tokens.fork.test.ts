import { describe, expect, test } from "bun:test";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import { estimateTranscriptTokens } from "@oh-my-pi/pi-agent-core/compaction";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core/types";
import type { AssistantMessage, Usage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

function usage(overrides: Partial<Usage> = {}): Usage {
	return {
		input: 1_000,
		output: 200,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 1_200,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		...overrides,
	};
}

function assistant(text: string, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "mock",
		provider: "mock",
		model: "mock-model",
		usage: usage(),
		stopReason: "stop",
		timestamp: Date.now(),
		...overrides,
	};
}

function user(text: string): AgentMessage {
	return { role: "user", content: text, timestamp: Date.now() };
}

describe("estimateTranscriptTokens", () => {
	// Contract: after a model switch the newest report is in the previous model's
	// units (Claude counts the same transcript ~1.5x what GPT does) and describes
	// its request. Anchoring on it compacts the new model needlessly or lets it
	// overflow; the reader counts locally until it reports its own usage.
	test("counts locally until the reader itself reports the newest usage", () => {
		const claude = getBundledModel("anthropic", "claude-opus-5-5");
		const gpt = getBundledModel("openai", "gpt-5.4");
		const reader = new Tokenizer(claude);
		const turn = (model: typeof claude, text: string, input: number) =>
			assistant(text, {
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: usage({ input, totalTokens: input + 200 }),
			});
		const tail = user("y".repeat(400));
		const local = (messages: AgentMessage[]) => reader.countMessages(messages);

		const afterSwitch = [user("a"), turn(gpt, "gpt reply", 900_000), tail];
		expect(estimateTranscriptTokens(afterSwitch, reader)).toBe(local(afterSwitch));
		// An older report of the reader's own does not anchor past a newer foreign one.
		const backAgain = [
			user("a"),
			turn(claude, "claude reply", 600_000),
			user("b"),
			turn(gpt, "gpt reply", 400_000),
			tail,
		];
		expect(estimateTranscriptTokens(backAgain, reader)).toBe(local(backAgain));
		// Its own newest report anchors again.
		const own = [...backAgain, turn(claude, "claude reply", 700_000), tail];
		expect(estimateTranscriptTokens(own, reader)).toBe(700_200 + local([tail]));
	});
});
