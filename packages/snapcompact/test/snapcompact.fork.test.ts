import { describe, expect, it } from "bun:test";
import type { AssistantMessage, Message, Usage } from "@oh-my-pi/pi-ai";
import * as snapcompact from "../src";

// Small frames keep render time negligible. Legacy 5x8 shape: 320px → 64 cols
// x 40 rows = 2560 chars. Default (anthropic 8x8r-bw): 40 cols x 20 rows = 800.
const TEST_FRAME_SIZE = 320;

function createUserMessage(content: string): Message {
	return { role: "user", content, timestamp: 0 };
}

const ZERO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		total: 0,
	},
};

function createAssistantMessage(content: AssistantMessage["content"]): Message {
	return {
		role: "assistant",
		content,
		api: "mock",
		provider: "mock",
		model: "mock",
		usage: ZERO_USAGE,
		stopReason: "stop",
		timestamp: 0,
	};
}

function createToolResultMessage(text: string): Message {
	return {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "bash",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 0,
	};
}

function makePreparation(
	overrides: Partial<snapcompact.CompactionPreparation<Message>> = {},
): snapcompact.CompactionPreparation<Message> {
	return {
		firstKeptEntryId: "kept-1",
		messagesToSummarize: [
			createUserMessage("Fix the login bug. The token expires too early!"),
			createAssistantMessage([{ type: "text", text: "Fixed the TTL comparison in src/login.ts." }]),
		],
		turnPrefixMessages: [],
		tokensBefore: 99000,
		previousSummary: undefined,
		previousPreserveData: undefined,
		fileOps: snapcompact.createFileOps(),
		...overrides,
	};
}

describe("compact", () => {
	it("leaves the tail of a reasoning section out after truncation drops its label", async () => {
		// One frame: the user turn fills the text head, the oldest imaged pages are
		// dropped, so the cut lands inside the reasoning and its label goes with them.
		const reasoning = Array.from({ length: 400 }, (_, i) => `PRIVATE-REASONING step ${i}.`).join("\n");
		const first = await snapcompact.compact(
			makePreparation({
				messagesToSummarize: [
					createUserMessage(`Plan the migration. ${"Context line for the request. ".repeat(40)}`),
					createAssistantMessage([
						{ type: "thinking", thinking: reasoning },
						{ type: "text", text: "SHORT_ANSWER" },
					]),
				],
			}),
			{ frameSize: TEST_FRAME_SIZE, maxFrames: 1 },
		);
		const archive = snapcompact.getPreservedArchive(first.preserveData);
		if (!archive) throw new Error("Expected a snapcompact archive");
		expect(archive.truncatedChars).toBeGreaterThan(0);
		// Readers that keep reasoning still read the kept tail of it.
		expect(snapcompact.archiveSourceText(archive)).toContain("PRIVATE-REASONING step 399.");

		const reread = await snapcompact.compact(
			makePreparation({
				messagesToSummarize: [],
				previousSummary: first.summary,
				previousPreserveData: first.preserveData,
			}),
			{ frameSize: TEST_FRAME_SIZE, maxFrames: 1, includeThinking: false },
		);
		const rereadArchive = snapcompact.getPreservedArchive(reread.preserveData);
		if (!rereadArchive) throw new Error("Expected the re-rendered archive");
		const rereadText = snapcompact.archiveSourceText(rereadArchive) ?? "";
		expect(rereadText).not.toContain("PRIVATE-REASONING");
		expect(rereadText).toContain("Plan the migration.");
		expect(rereadText).toContain("SHORT_ANSWER");
		const view = snapcompact.viewWithoutThinking(first.summary, archive);
		expect(snapcompact.archiveSourceText(view.archive) ?? "").not.toContain("PRIVATE-REASONING");
	});

	it("keeps the imaged middle of a truncated archive whose cuts restated their scope", async () => {
		const reasoning = Array.from({ length: 400 }, (_, i) => `PRIVATE-REASONING step ${i}.`).join("\n");
		const first = await snapcompact.compact(
			makePreparation({
				messagesToSummarize: [
					createUserMessage(`Plan the migration. ${"Context line for the request. ".repeat(40)}`),
					createAssistantMessage([
						{ type: "thinking", thinking: reasoning },
						{ type: "text", text: "MIDDLE_REPLY" },
					]),
					createUserMessage(`Next step. ${"Tail line for the request. ".repeat(30)}`),
				],
			}),
			{ frameSize: TEST_FRAME_SIZE, maxFrames: 2 },
		);
		const archive = snapcompact.getPreservedArchive(first.preserveData);
		if (!archive?.text) throw new Error("Expected a snapcompact archive with text");
		expect(archive.truncatedChars).toBeGreaterThan(0);
		// The reply sits in the imaged middle, past the text head and before the tail.
		const reply = archive.text.indexOf("MIDDLE_REPLY");
		expect(reply).toBeGreaterThan(archive.textHead?.length ?? 0);
		expect(reply).toBeLessThan(archive.text.length - (archive.textTail?.length ?? 0));

		const reread = await snapcompact.compact(
			makePreparation({
				messagesToSummarize: [],
				previousSummary: first.summary,
				previousPreserveData: first.preserveData,
			}),
			{ frameSize: TEST_FRAME_SIZE, maxFrames: 2, includeThinking: false },
		);
		const rereadArchive = snapcompact.getPreservedArchive(reread.preserveData);
		if (!rereadArchive) throw new Error("Expected the re-rendered archive");
		const rereadText = snapcompact.archiveSourceText(rereadArchive);
		expect(rereadText).toContain("MIDDLE_REPLY");
		expect(rereadText).not.toContain("PRIVATE-REASONING");
		const view = snapcompact.viewWithoutThinking(first.summary, archive);
		expect(snapcompact.archiveSourceText(view.archive)).toContain("MIDDLE_REPLY");
	});

	it("leaves the reasoning tail out when the kept head ends inside a tool output", async () => {
		const reasoning = Array.from({ length: 400 }, (_, i) => `PRIVATE-REASONING step ${i}.`).join("\n");
		const first = await snapcompact.compact(
			makePreparation({
				messagesToSummarize: [
					createUserMessage("Read the log."),
					createAssistantMessage([
						{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "cat build.log" } },
					]),
					createToolResultMessage("Log line from the build. ".repeat(60)),
					createAssistantMessage([
						{ type: "thinking", thinking: reasoning },
						{ type: "text", text: "SHORT_ANSWER" },
					]),
				],
			}),
			{ frameSize: TEST_FRAME_SIZE, maxFrames: 1 },
		);
		const reread = await snapcompact.compact(
			makePreparation({
				messagesToSummarize: [],
				previousSummary: first.summary,
				previousPreserveData: first.preserveData,
			}),
			{ frameSize: TEST_FRAME_SIZE, maxFrames: 1, includeThinking: false },
		);
		const rereadArchive = snapcompact.getPreservedArchive(reread.preserveData);
		if (!rereadArchive) throw new Error("Expected the re-rendered archive");
		const rereadText = snapcompact.archiveSourceText(rereadArchive) ?? "";
		expect(rereadText).not.toContain("PRIVATE-REASONING");
		expect(rereadText).toContain("Log line from the build.");
		expect(rereadText).toContain("SHORT_ANSWER");
	});
});

describe("archive helpers", () => {
	describe("viewWithoutThinking", () => {
		// Ends like a template-rendered summary, which a view renders again (`viewSummary`).
		const THINKING_SUMMARY =
			"Archived transcript scopes:\n- `¶user:`, `¶think:`, `¶ai:`, `¶call:`: user, assistant reasoning, assistant reply, tool call.\nHISTORY\n===================";
		const frame = { data: "ZmFrZQ==", mimeType: "image/png", cols: 64, rows: 40, chars: 10 };

		it("reads a truncated archive an older planner cut by its edges", () => {
			// That planner joined the kept source across its cut as is: after the head,
			// a reasoning section continues with its label dropped in the cut.
			const textHead = "¶user: ask\n";
			const textTail = "more secret\n¶ai: answer two";
			const text = `${textHead}secret continuation\n${textTail}`;
			const view = snapcompact.viewWithoutThinking(THINKING_SUMMARY, {
				frames: [frame],
				totalChars: 100,
				truncatedChars: 5,
				text,
				textHead,
				textTail,
			});
			const sent = snapcompact
				.historyBlocks(view.archive)
				.map(block => (block.type === "text" ? block.text : ""))
				.join("\n");
			expect(sent).toContain("¶user: ask");
			expect(sent).toContain("¶ai: answer two");
			expect(sent).not.toContain("secret");
		});

		it("keeps an older planner's unscoped lines out of a later archive grown from its archive", async () => {
			const textHead = "¶user: ask\n";
			const textTail = "more secret\n¶ai: answer two";
			const older: snapcompact.Archive = {
				frames: [frame],
				totalChars: 100,
				truncatedChars: 5,
				text: `${textHead}secret continuation\n${textTail}`,
				textHead,
				textTail,
			};
			// A reasoning reader compacts again: the older text, unscoped cut and all, carries over.
			const later = await snapcompact.compact(
				makePreparation({
					messagesToSummarize: [createUserMessage("Next question.")],
					previousSummary: THINKING_SUMMARY,
					previousPreserveData: { [snapcompact.PRESERVE_KEY]: older },
				}),
				{ frameSize: TEST_FRAME_SIZE },
			);
			const archive = snapcompact.getPreservedArchive(later.preserveData);
			if (!archive) throw new Error("Expected the later archive");
			expect(snapcompact.archiveSourceText(archive)).toContain("secret continuation");
			const view = snapcompact.viewWithoutThinking(later.summary, archive);
			expect(snapcompact.archiveSourceText(view.archive)).not.toContain("secret");
		});

		it("keeps an older planner's unscoped lines out of a later archive whose growth heals data URLs around them", async () => {
			// Healing shortens a long data URL in the head and lengthens short ones after
			// the unscoped lines: only the change before them moves where they start.
			const textHead = `¶user: see data:image/png;base64,${"QUJD".repeat(40)}\n`;
			const textTail = `${"see data:image/png;base64,abc ".repeat(4)}\n¶ai: answer two`;
			const older: snapcompact.Archive = {
				frames: [frame],
				totalChars: 100,
				truncatedChars: 5,
				text: `${textHead}SECRET-REASONING continues\n${textTail}`,
				textHead,
				textTail,
			};
			// A reasoning reader grows it without cutting again.
			const later = await snapcompact.compact(
				makePreparation({
					messagesToSummarize: [createUserMessage("Next question.")],
					previousSummary: THINKING_SUMMARY,
					previousPreserveData: { [snapcompact.PRESERVE_KEY]: older },
				}),
				{ frameSize: TEST_FRAME_SIZE },
			);
			const archive = snapcompact.getPreservedArchive(later.preserveData);
			if (!archive) throw new Error("Expected the later archive");
			expect(archive.truncatedChars).toBe(older.truncatedChars);
			expect(snapcompact.archiveSourceText(archive)).toContain("data URL omitted");

			const view = snapcompact.viewWithoutThinking(later.summary, archive);
			const sent = snapcompact.archiveSourceText(view.archive) ?? "";
			expect(sent).not.toContain("SECRET");
			expect(sent).toContain("¶user: see");
			expect(sent).toContain("answer two");
		});

		it("keeps an older planner's unscoped lines out of a later archive whose growth heals data URLs inside them", async () => {
			// A label inside the unscoped lines proves nothing: the old cut may follow it.
			const textHead = "¶user: ask\n";
			const textTail = "¶ai: answer two";
			const unscoped = `SECRET-ONE ${"data:image/png;base64,abc ".repeat(2)}\n¶ai: noted\nSECRET-TWO\n`;
			const older: snapcompact.Archive = {
				frames: [frame],
				totalChars: 100,
				truncatedChars: 5,
				text: `${textHead}${unscoped}${textTail}`,
				textHead,
				textTail,
			};
			const later = await snapcompact.compact(
				makePreparation({
					messagesToSummarize: [createUserMessage("Next question.")],
					previousSummary: THINKING_SUMMARY,
					previousPreserveData: { [snapcompact.PRESERVE_KEY]: older },
				}),
				{ frameSize: TEST_FRAME_SIZE },
			);
			const archive = snapcompact.getPreservedArchive(later.preserveData);
			if (!archive) throw new Error("Expected the later archive");

			const view = snapcompact.viewWithoutThinking(later.summary, archive);
			const sent = snapcompact.archiveSourceText(view.archive) ?? "";
			expect(sent).not.toContain("SECRET");
			expect(sent).toContain("answer two");
		});

		it("keeps an older planner's unscoped lines out after a later plan with a shorter head cuts across them", async () => {
			const textHead = `¶user: ${"a".repeat(2000)}\n`;
			const textTail = "¶ai: answer two";
			const older: snapcompact.Archive = {
				frames: [frame],
				totalChars: 100,
				truncatedChars: 5,
				text: `${textHead}${"secret continuation\n".repeat(60)}${textTail}`,
				textHead,
				textTail,
			};
			const later = await snapcompact.compact(
				makePreparation({
					messagesToSummarize: [createUserMessage("Next question.")],
					previousSummary: THINKING_SUMMARY,
					previousPreserveData: { [snapcompact.PRESERVE_KEY]: older },
				}),
				{ frameSize: TEST_FRAME_SIZE, maxFrames: 1 },
			);
			const archive = snapcompact.getPreservedArchive(later.preserveData);
			if (!archive?.textHead) throw new Error("Expected the later archive");
			// The later head is shorter than the older one, and its cut lands in the unscoped lines.
			expect(archive.textHead.length).toBeLessThan(textHead.length);
			expect(snapcompact.archiveSourceText(archive)).toContain("secret continuation");
			const view = snapcompact.viewWithoutThinking(later.summary, archive);
			expect(snapcompact.archiveSourceText(view.archive)).not.toContain("secret");
		});
	});
});
