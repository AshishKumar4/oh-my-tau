import { afterEach, describe, expect, test, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { generateSummary, type SummaryProgress } from "@oh-my-pi/pi-agent-core/compaction";
import type { Context, Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { sonnet, textReply } from "./helpers/tagent2";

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
		const progress: SummaryProgress = { done: 0 };

		await expect(summarize(messages, { progress })).rejects.toThrow("RESOURCE_EXHAUSTED");
		const before = prompts.length;
		// The next model has quota left.
		prompts.state.quota = Number.POSITIVE_INFINITY;
		await summarize(messages, { progress });

		const windows = prompts.map(prompt => [...prompt.matchAll(/turn-(\d+)-start/g)].map(match => Number(match[1])));
		const sent = windows.flat();
		expect(new Set(sent).size).toBe(sent.length);
		expect(sent).toContain(11);
		// The continuation starts from what the failed model summarized.
		expect(prompts[before]).toContain(`summary after ${before}`);
	});
});
