import { describe, expect, it } from "bun:test";
import {
	REPLAY_BUDGET_BYTES,
	replayPrompt,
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

describe("replayPrompt", () => {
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
	it("fits a long history under agy's prompt limit, keeping the newest messages and the whole new input", () => {
		const history: Message[] = [];
		for (let index = 0; index < 120; index++) {
			history.push(user(`question ${index} ${"q".repeat(1500)}`), assistant(`answer ${index} ${"a".repeat(1500)}`));
		}
		history.push(toolResult("call-big", `HUGE-${"t".repeat(100_000)}-END`));
		const { blocks, omitted } = replayPrompt([...history, user("NEW: the code word is zebra.")]);

		const text = blocks.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(REPLAY_BUDGET_BYTES);
		expect(blocks.at(-1)).toEqual({ type: "text", text: "NEW: the code word is zebra." });
		// The earliest turns go first; the model is told how many.
		expect(omitted).toBeGreaterThan(0);
		expect(text).not.toContain("question 0 ");
		expect(text).toContain("answer 119 ");
		expect(text).toContain(`The ${omitted} earliest messages are not shown`);
		// One oversized result is trimmed with a visible marker instead of crowding out the rest.
		expect(text).toContain("HUGE-");
		expect(text).not.toContain("-END");
		expect(text).toMatch(/\[… \d+ bytes of this message omitted …\]/);
	});

	it("refuses new input larger than agy's prompt limit instead of losing its end", () => {
		expect(() => replayPrompt([user("x".repeat(REPLAY_BUDGET_BYTES + 1))])).toThrow(/accepts at most/);
	});
});
