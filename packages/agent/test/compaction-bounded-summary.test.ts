import { afterEach, describe, expect, test, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { compact, generateSummary, type SummaryProgress } from "@oh-my-pi/pi-agent-core/compaction";
import type { Context, Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { makePreparation, sonnet, textReply } from "./helpers/tagent2";

const model: Model = { ...sonnet(), contextWindow: 200_000 };

/** A turn of about 40k tokens of input, named by its index. */
const turn = (index: number): AgentMessage => ({
	role: "user",
	content: `turn-${index}-start ${"work ".repeat(20_000)} turn-${index}-end`,
	timestamp: index,
});
const history = (count: number) => Array.from({ length: count }, (_, index) => turn(index));

function promptOf(context: Context): string {
	const content = context.messages[0]?.content;
	if (typeof content === "string" || content?.[0]?.type !== "text") throw new Error("Expected a text prompt");
	return content[0].text;
}

/** Records each summarization prompt; past `quota` prompts, requests fail as a used-up quota does. */
function summarizer(quota = Number.POSITIVE_INFINITY) {
	const prompts: string[] = [];
	const state = { quota };
	vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
		if (prompts.length >= state.quota) {
			throw new Error("429 RESOURCE_EXHAUSTED: Resource has been exhausted (e.g. check quota).");
		}
		prompts.push(promptOf(context));
		return textReply(`summary after ${prompts.length}`);
	});
	return Object.assign(prompts, { state });
}

const summarize = (messages: AgentMessage[], options: Parameters<typeof generateSummary>[7]) =>
	generateSummary(messages, model, 16_384, "key", undefined, undefined, "the previous summary", options);

afterEach(() => vi.restoreAllMocks());

describe("a bounded summary", () => {
	test("reads the newest history its requests hold, after the previous summary, and names the rest", async () => {
		const prompts = summarizer();
		const messages = history(40);

		const summary = await summarize(messages, {
			maxWindows: 2,
			unreadNote: unread => `left out ${unread.length}, from turn-${unread[0]?.timestamp}`,
		});

		expect(prompts.length).toBeLessThanOrEqual(2);
		const read = prompts.join("\n");
		expect(read).toContain("turn-39-end");
		expect(read).not.toContain("turn-0-start");
		expect(prompts[0]).toContain("the previous summary");
		expect(summary).toMatch(/left out \d+, from turn-0$/);
	});

	test("reads everything when it fits the bound, and says nothing of what it left out", async () => {
		const prompts = summarizer();

		const summary = await summarize(history(3), { maxWindows: 2, unreadNote: () => "left out" });

		expect(prompts.join("\n")).toContain("turn-0-start");
		expect(summary).not.toContain("left out");
	});

	test("lets the next model of a pass continue where a failed one stopped, summarizing nothing twice", async () => {
		const prompts = summarizer(1);
		const messages = history(12);
		const progress: SummaryProgress = { done: 0, resent: 0 };

		await expect(summarize(messages, { maxWindows: 12, progress })).rejects.toThrow("RESOURCE_EXHAUSTED");
		const before = prompts.length;
		// The next model has quota left.
		prompts.state.quota = Number.POSITIVE_INFINITY;
		await summarize(messages, { maxWindows: 12, progress });

		const windows = prompts.map(prompt => [...prompt.matchAll(/turn-(\d+)-start/g)].map(match => Number(match[1])));
		const sent = windows.flat();
		expect(new Set(sent).size).toBe(sent.length);
		expect(sent).toContain(11);
		// The continuation starts from what the failed model summarized.
		expect(prompts[before]).toContain(`summary after ${before}`);
	});

	test("never sends more requests than its bound when the sizes it was given understate the history", async () => {
		const prompts = summarizer();

		await summarize(history(40), { maxWindows: 2, estimateTokens: () => 1, unreadNote: () => "left out" });

		expect(prompts).toHaveLength(1);
		// What the window could not hold is cut from its oldest end: the newest of the history is read.
		expect(prompts[0]).toContain("turn-39-end");
		expect(prompts[0]).not.toContain("turn-0-start");
	});

	test("gives a split turn's context one request of the bound, the newest of the turn, and names the rest", async () => {
		const prompts = summarizer();
		const step = (index: number): AgentMessage => ({
			role: "user",
			content: `step-${index}-start ${"work ".repeat(20_000)} step-${index}-end`,
			timestamp: 100 + index,
		});
		const turnPrefix = Array.from({ length: 30 }, (_, index) => step(index));

		const result = await compact(
			makePreparation({ messagesToSummarize: history(30), isSplitTurn: true, turnPrefixMessages: turnPrefix }),
			model,
			"key",
			undefined,
			undefined,
			{ maxWindows: 3, unreadNote: unread => `left out ${unread.length}` },
		);

		const turnPrompts = prompts.filter(prompt => prompt.includes("step-"));
		const historyPrompts = prompts.filter(prompt => prompt.includes("turn-") && !prompt.includes("step-"));
		// One request reads the turn, at most two the history before it: three, as bounded.
		expect(turnPrompts).toHaveLength(1);
		expect(historyPrompts.length).toBeLessThanOrEqual(2);
		expect(turnPrompts[0]).toContain("step-29-end");
		expect(turnPrompts[0]).not.toContain("step-0-start");
		expect(result.summary.split("**Turn Context (split turn):**")[1]).toMatch(/left out \d+/);
	});
});
