import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { buildReground } from "@oh-my-pi/pi-coding-agent/session/reground";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { blockAnswers, UserWordsCollector } from "@oh-my-pi/pi-coding-agent/session/user-words";
import { assistant, pinnedModel } from "../helpers/t-agent-session-6";

const MODEL = pinnedModel("anthropic", "claude-opus-5-5", 1_000_000);
const NOW = Date.parse("2026-12-30T12:00:00Z");
const MINUTE = 60_000;
const count = (text: string) => Math.ceil(text.length / 4);

/** A conversation, each message `at` minutes before {@link NOW}. */
type Step = { user: string } | { answer: string } | { ask: string } | { answered: string; question: string };

function conversation(steps: Step[]): SessionManager {
	const manager = SessionManager.inMemory();
	steps.forEach((step, index) => {
		const at = NOW - (steps.length - index) * MINUTE;
		setSystemTime(new Date(at));
		if ("user" in step) manager.appendMessage({ role: "user", content: step.user, timestamp: at });
		else if ("answer" in step) manager.appendMessage({ ...assistant(MODEL, step.answer), timestamp: at });
		else if ("answered" in step) {
			manager.appendMessage({
				role: "toolResult",
				toolCallId: `ask-${index - 1}`,
				toolName: "ask",
				content: [{ type: "text", text: step.answered }],
				details: { answers: [{ question: step.question, answer: step.answered }] },
				isError: false,
				timestamp: at,
			});
		} else {
			const asking: AssistantMessage = {
				...assistant(MODEL, ""),
				content: [
					{
						type: "toolCall",
						id: `ask-${index}`,
						name: "ask",
						arguments: { questions: [{ question: step.ask }] },
					},
				],
				stopReason: "toolUse",
				timestamp: at,
			};
			manager.appendMessage(asking);
		}
	});
	return manager;
}

function block(manager: SessionManager, tokens: number, answers: boolean): string {
	const collector = new UserWordsCollector({
		tokens,
		count,
		sessionId: "s",
		...(answers && { answers: blockAnswers(tokens, false) }),
	});
	const branch = manager.getBranch();
	for (let index = branch.length - 1; index >= 0 && collector.add(branch[index], false); index--);
	return collector.render();
}

const occurrences = (text: string, mark: string) => text.split(mark).length - 1;

describe("the agent's own answers in the block", () => {
	afterEach(() => setSystemTime());

	it("leave the user's words every token they do not need", () => {
		// Many messages of the user's, one short answer: the answers' floor is no room held empty.
		const manager = conversation([
			...Array.from({ length: 80 }, (_, index) => ({ user: `WORDS-${index} ${"keep this rule ".repeat(8)}` })),
			{ answer: "CLAIM: done" },
		]);
		const withAnswers = block(manager, 2_000, true);
		const wordsOnly = block(manager, 2_000, false);

		expect(withAnswers).toContain("CLAIM: done");
		// The answer and its lead cost a message or two of the user's, not the quarter their floor could hold.
		expect(occurrences(withAnswers, "WORDS-")).toBeGreaterThanOrEqual(occurrences(wordsOnly, "WORDS-") - 3);
	});

	it("show a question the agent asked cut like any message, with the link to the whole", () => {
		const manager = conversation([
			{ user: "RULE: ask before you deploy" },
			{ ask: `QUESTION-HEAD ${"which of the clusters should take it ".repeat(200)}QUESTION-TAIL` },
			{ user: "the second one" },
		]);
		const askId = manager
			.getBranch()
			.find(entry => entry.type === "message" && entry.message.role === "assistant")?.id;

		const shown = block(manager, 20_000, true);

		expect(shown).toContain("QUESTION-HEAD");
		expect(shown).toContain("QUESTION-TAIL");
		expect(shown).not.toContain("which of the clusters should take it ".repeat(60));
		expect(shown).toContain(`conversation?entry=${askId}`);
	});

	it("bring back an answer that is the only message of a time frame", () => {
		const manager = conversation([
			{ user: "RULE: ship it" },
			...Array(90).fill({ answer: "working" }),
			{ answer: "CLAIM: shipped" },
		]);
		const reground = buildReground(
			{ branch: manager.getBranch(), sessionId: "s", model: MODEL, count, redact: text => text },
			{ window: { since: NOW - 1.5 * MINUTE } },
		);

		expect(reground.kind).toBe("message");
		expect(reground.kind === "message" && reground.message.content).toContain("CLAIM: shipped");
	});

	it("give the words back what whole answers leave of their floor", () => {
		// The floor holds the newest short answer; the long one before it does not fit what is left of it.
		const manager = conversation([
			...Array.from({ length: 80 }, (_, index) => ({ user: `WORDS-${index} ${"keep this rule ".repeat(8)}` })),
			{ answer: `CLAIM-LONG ${"did it ".repeat(300)}` },
			{ user: "and the docs?" },
			{ answer: "CLAIM-SHORT: done" },
		]);
		const withAnswers = block(manager, 1_500, true);
		const wordsOnly = block(manager, 1_500, false);

		expect(withAnswers).toContain("CLAIM-SHORT: done");
		expect(occurrences(withAnswers, "WORDS-")).toBeGreaterThanOrEqual(occurrences(wordsOnly, "WORDS-") - 2);
	});

	it("keep a message with the link of what it cut within its quarter of the block", () => {
		const question = `QUESTION ${"which cluster takes the run ".repeat(40)}`;
		const manager = conversation([
			{ user: "RULE: ask before you deploy" },
			{ ask: question },
			// The user's answer nearly fills a quarter on its own; the question beside it must give way, link included.
			{ answered: `ANSWERED ${"the second cluster, as before ".repeat(98)}`, question },
		]);
		const tokens = 3_000;
		const shown = block(manager, tokens, false);
		const start = shown.indexOf("\n\n[", shown.indexOf("RULE:"));
		const message = shown.slice(start, shown.indexOf("\n</user-words>"));

		expect(message).toContain("ANSWERED");
		expect(message).toContain("conversation?entry=");
		expect(count(message)).toBeLessThanOrEqual(tokens / 4 + 1);
	});
});
