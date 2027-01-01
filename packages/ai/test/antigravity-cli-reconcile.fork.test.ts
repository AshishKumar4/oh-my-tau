import { describe, expect, it } from "bun:test";
import {
	HANDOFF_BUDGET_BYTES,
	handoffPrompt,
	ledgerEntries,
	PROMPT_BUDGET_BYTES,
	planTurn,
	toolResultImagesPrompt,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import type {
	AntigravityCliPayload,
	AssistantMessage,
	Message,
	ToolResultMessage,
	UserMessage,
} from "@oh-my-pi/pi-ai/types";

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 0 };
}

function assistant(text: string, toolCallIds: string[] = [], payload?: AntigravityCliPayload): AssistantMessage {
	return {
		role: "assistant",
		content: [
			{ type: "text", text },
			...toolCallIds.map(id => ({ type: "toolCall" as const, id, name: "read", arguments: { path: "a.txt" } })),
		],
		api: "antigravity-acp",
		provider: "antigravity-cli",
		model: "gemini-3.8-flash",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: toolCallIds.length > 0 ? "toolUse" : "stop",
		providerPayload: payload,
		timestamp: 0,
	};
}

function toolResult(toolCallId: string, text: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "read",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 0,
	};
}

describe("agy prompts", () => {
	it("extracts only image blocks with a tool_result envelope for live MCP continuations", () => {
		expect(toolResultImagesPrompt(toolResult("call-1", "plain text"))).toEqual([]);
		const first = { type: "image" as const, data: "Zmlyc3Q=", mimeType: "image/jpeg" };
		const second = { type: "image" as const, data: "c2Vjb25k", mimeType: "image/png" };
		const mixed: ToolResultMessage = {
			...toolResult("call-2", "Read image file [image/jpeg]"),
			content: [
				{ type: "text", text: "Read image file [image/jpeg]" },
				first,
				{ type: "text", text: "note" },
				second,
			],
		};
		expect(toolResultImagesPrompt(mixed)).toEqual([
			{ type: "text", text: '<tool_result id="call-2" name="read">' },
			first,
			second,
			{ type: "text", text: "</tool_result>" },
		]);
		expect(toolResultImagesPrompt({ ...mixed, isError: true })[0]).toEqual({
			type: "text",
			text: '<tool_result id="call-2" name="read" error="true">',
		});
		const quoted = { ...mixed, toolCallId: 'call-"quoted"\\path', toolName: 'read "image"\nfile' };
		expect(toolResultImagesPrompt(quoted)[0]).toEqual({
			type: "text",
			text: `<tool_result id=${JSON.stringify(quoted.toolCallId)} name=${JSON.stringify(quoted.toolName)}>`,
		});
	});
	it("briefs a fresh conversation on the earlier text only, newest first within its budget, then the whole input", () => {
		const history: Message[] = [];
		for (let index = 0; index < 60; index++) {
			history.push(
				user(`question ${index} ${"q".repeat(1500)}`),
				assistant(`answer ${index} ${"a".repeat(1500)}`, [`call-${index}`]),
				toolResult(`call-${index}`, `TOOL-OUTPUT-${index}`),
			);
		}
		history.push(assistant(`LONG-${"r".repeat(20_000)}-TAIL`));
		const { blocks, omitted, truncated } = handoffPrompt([...history, user("NEW: the code word is zebra.")]);

		const text = blocks.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(HANDOFF_BUDGET_BYTES + 2_000);
		expect(blocks.at(-1)).toEqual({ type: "text", text: "NEW: the code word is zebra." });
		// Text only: no tool calls, no tool results.
		expect(text).not.toContain("TOOL-OUTPUT-");
		expect(text).not.toContain("call-59");
		// The newest messages stay, the earliest go first, and the model is told how many.
		expect(text).toContain("answer 59 ");
		expect(text).not.toContain("question 0 ");
		expect(omitted).toBeGreaterThan(0);
		expect(text).toContain(`${omitted} messages between the start of the conversation and the first message`);
		// One long reply is cut with a visible marker instead of crowding out the rest.
		expect(truncated).toBe(1);
		expect(text).toContain("LONG-");
		expect(text).not.toContain("-TAIL");
	});

	it("keeps the whole new input inside agy's prompt limit, and hands a finished reply over as text", () => {
		const finished: Message[] = [
			user("audit the repo"),
			{ ...assistant("Done: the audit found 3 issues.", []), stopReason: "stop" },
		];
		const calls = Array.from({ length: 30 }, (_, index) => `agy_native-${index}`);
		finished.push({ ...assistant("Ran the checks.", calls), stopReason: "stop" });
		for (const id of calls) finished.push(toolResult(id, `OUTPUT-${"o".repeat(16_000)}`));
		const input = `NEW: ${"x".repeat(150_000)} END`;
		const { blocks } = handoffPrompt([...finished, user(input)]);
		const text = blocks.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
		// agy reads at most PROMPT_BUDGET_BYTES of a prompt; the input is never what falls off.
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(PROMPT_BUDGET_BYTES);
		expect(blocks.at(-1)).toEqual({ type: "text", text: input });
		// A finished reply's own tool results are done work, not work in progress.
		expect(text).not.toContain("<in_progress>");
		expect(text).not.toContain("OUTPUT-");
		expect(text).toContain("Ran the checks.");

		// A reply cut short mid-tool brings its calls and results, sharing half the budget.
		const cut = [...finished.slice(0, -31), { ...assistant("Running.", calls), stopReason: "toolUse" as const }];
		for (const id of calls) cut.push(toolResult(id, `OUTPUT-${"o".repeat(16_000)}`));
		const resumed = handoffPrompt([...cut, user("continue")]);
		const resumedText = resumed.blocks.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
		expect(resumedText).toContain("<in_progress>");
		expect(resumedText.split("OUTPUT-").length - 1).toBe(30);
		expect(Buffer.byteLength(resumedText)).toBeLessThanOrEqual(HANDOFF_BUDGET_BYTES + "continue".length);
		expect(resumedText).toContain("Done: the audit found 3 issues.");
	});

	it("leads a lossy handoff with the newest compaction summary, so the oldest work stays covered", () => {
		const summary: Message = {
			role: "user",
			content: "<summary>\nSUMMARY: trained LoopRes 9B; the 27B pilot is paused.\n</summary>",
			historyRewriteAt: 1,
			timestamp: 1,
		};
		const turns: Message[] = [];
		for (let index = 0; index < 40; index++) {
			turns.push(user(`question ${index} ${"q".repeat(2_000)}`));
			turns.push({ ...assistant(`answer ${index} ${"a".repeat(2_000)}`, []), stopReason: "stop" });
		}
		const { blocks, omitted } = handoffPrompt([summary, ...turns, user("what next?")]);
		const text = blocks.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
		expect(omitted).toBeGreaterThan(0);
		// The summary leads; the newest messages follow; the oldest after the summary give way.
		expect(text.indexOf("SUMMARY: trained LoopRes 9B")).toBeGreaterThan(-1);
		expect(text.indexOf("SUMMARY: trained LoopRes 9B")).toBeLessThan(text.indexOf("answer 39"));
		expect(text).not.toContain("question 0 ");
		expect(text).not.toContain("<summary>\n</user>");
		// It can be much older than the messages after it, and says so.
		expect(text).toContain('<compacted_history written="1970-01-01T00:00Z">');
		expect(blocks.at(-1)).toEqual({ type: "text", text: "what next?" });
	});

	it("refuses new input larger than agy's prompt limit instead of losing its end", () => {
		expect(() => handoffPrompt([user("x".repeat(PROMPT_BUDGET_BYTES + 1))])).toThrow(/accepts at most/);
	});

	it("resumes past the results of tools agy ran itself, which agy already holds", () => {
		const reply = assistant("Ran it.", ["agy_native-1"]);
		const history: Message[] = [user("run the tests"), { ...reply, stopReason: "stop" }];
		const ledger = { entries: ledgerEntries(history), nativeToolCallIds: ["agy_native-1"] };
		const next = [...history, toolResult("agy_native-1", "3 passed"), user("now commit")];
		expect(planTurn(next, ledger)).toEqual({
			kind: "resume",
			toolResult: undefined,
			foreign: [],
			input: [user("now commit")],
		});
		// Any other tool result after the reply is not agy's to skip: agy gets it in an update.
		const other = toolResult("other", "x");
		expect(planTurn([...history, other, user("now commit")], ledger)).toMatchObject({ foreign: [other] });
	});
});
