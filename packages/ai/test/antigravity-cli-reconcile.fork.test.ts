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
		expect(text).toContain(`The ${omitted} earliest messages are not included`);
		// One long reply is cut with a visible marker instead of crowding out the rest.
		expect(truncated).toBe(1);
		expect(text).toContain("LONG-");
		expect(text).not.toContain("-TAIL");
	});

	it("refuses new input larger than agy's prompt limit instead of losing its end", () => {
		expect(() => handoffPrompt([user("x".repeat(PROMPT_BUDGET_BYTES + 1))])).toThrow(/accepts at most/);
	});

	it("resumes past the results of tools agy ran itself, which agy already holds", () => {
		const reply = assistant("Ran it.", ["agy_native-1"]);
		const history: Message[] = [user("run the tests"), { ...reply, stopReason: "stop" }];
		const ledger = { entries: ledgerEntries(history), nativeToolCallIds: ["agy_native-1"] };
		const next = [...history, toolResult("agy_native-1", "3 passed"), user("now commit")];
		expect(planTurn(next, ledger)).toEqual({ kind: "resume", toolResult: undefined, input: [user("now commit")] });
		// Any other tool result after the reply is not agy's to skip.
		expect(planTurn([...history, toolResult("other", "x"), user("now commit")], ledger).kind).toBe("fresh");
	});
});
