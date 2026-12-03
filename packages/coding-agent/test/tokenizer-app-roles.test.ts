/**
 * Contract: the app roles this package declares count what `convertToLlm` sends for them. A `$`
 * Python cell or an `@file` mention that counts as free lets the rate-limit fallback, compaction
 * and the status line read a large context as small; a `!!` run, which no request carries,
 * counted as sent and read a small context as large.
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type {
	BashExecutionMessage,
	FileMentionMessage,
	PythonExecutionMessage,
} from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { TempDir } from "@oh-my-pi/pi-utils";

const COMMAND = "cat build.log";
const CODE = "print(open('build.log').read())";
const OUTPUT = "build step finished without warnings\n".repeat(400);
const IMAGE: ImageContent = { type: "image", data: "A".repeat(40_000), mimeType: "image/png" };
/** Tokens the rendering's fixed framing (lead-in, fences, `<file>` tags) may add. */
const FRAMING = 50;
const tokenizer = new Tokenizer();

/** What a user message carrying `texts` counts; the request sends each app role as such text. */
function asUserText(...texts: string[]): number {
	return tokenizer.countMessage({
		role: "user",
		content: texts.map(text => ({ type: "text" as const, text })),
		timestamp: 0,
	});
}

/** What one image costs where the user role carries it. */
function imageAsUser(): number {
	return tokenizer.countMessage({ role: "user", content: [IMAGE], timestamp: 0 });
}

function bash(fields: Partial<BashExecutionMessage> = {}): BashExecutionMessage {
	return {
		role: "bashExecution",
		command: COMMAND,
		output: OUTPUT,
		exitCode: 0,
		cancelled: false,
		truncated: false,
		timestamp: 0,
		...fields,
	};
}

function python(fields: Partial<PythonExecutionMessage> = {}): PythonExecutionMessage {
	return {
		role: "pythonExecution",
		code: CODE,
		output: OUTPUT,
		exitCode: 0,
		cancelled: false,
		truncated: false,
		timestamp: 0,
		...fields,
	};
}

function fileMention(files: FileMentionMessage["files"]): FileMentionMessage {
	return { role: "fileMention", files, timestamp: 0 };
}

describe("countMessage app roles", () => {
	test.each([
		{ name: "bashExecution", source: COMMAND, run: bash },
		{ name: "pythonExecution", source: CODE, run: python },
	])("$name counts its source and output, and 0 when excluded from context", ({ source, run }) => {
		const content = asUserText(source, OUTPUT);
		const included = tokenizer.countMessage(run());
		expect(included).toBeGreaterThanOrEqual(content);
		expect(included).toBeLessThan(content + FRAMING);
		expect(tokenizer.countMessage(run({ excludeFromContext: true }))).toBe(0);
	});

	test("an @file mention counts each file's path and content", () => {
		const second = "export const answer = 42;\n".repeat(200);
		const content = asUserText("build.log", OUTPUT, "src/answer.ts", second);
		const mention = tokenizer.countMessage(
			fileMention([
				{ path: "build.log", content: OUTPUT },
				{ path: "src/answer.ts", content: second },
			]),
		);
		expect(mention).toBeGreaterThanOrEqual(content);
		expect(mention).toBeLessThan(content + 2 * FRAMING);
	});

	test("charges a bash run's terminal images and an @file image as a user message charges them", () => {
		const image = imageAsUser() - tokenizer.countMessage({ role: "user", content: [], timestamp: 0 });
		expect(tokenizer.countMessage(bash({ images: [IMAGE] }))).toBe(tokenizer.countMessage(bash()) + image);
		const screenshot = { path: "screenshot.png", content: "" };
		expect(tokenizer.countMessage(fileMention([{ ...screenshot, image: IMAGE }]))).toBe(
			tokenizer.countMessage(fileMention([screenshot])) + image,
		);
	});

	// Storage contract, not a tokenizer one: a custom message stored without content (an older or
	// hand-edited session) is dropped when the session is reopened (`customMessageEntryMessage`), so
	// it never reaches the tokenizer and the reopened context counts nothing for it.
	test("storage: a reopened session drops a stored custom message without content", async () => {
		const dir = TempDir.createSync("@pi-tokenizer-app-roles-");
		try {
			const stored = SessionManager.create(dir.path(), dir.path());
			const parentId = stored.appendMessage({ role: "user", content: "hi", timestamp: 1 });
			await stored.ensureOnDisk();
			const file = stored.getSessionFile();
			if (!file) throw new Error("Expected a session file");
			const entry = { type: "custom_message", customType: "note", display: false, id: "c0ffee01", parentId };
			await fs.appendFile(file, `${JSON.stringify({ ...entry, timestamp: new Date().toISOString() })}\n`);
			const reopened = await SessionManager.open(file, dir.path());
			const messages = reopened.buildSessionContext().messages;
			expect(tokenizer.countMessages(messages)).toBe(
				tokenizer.countMessage({ role: "user", content: "hi", timestamp: 1 }),
			);
		} finally {
			dir.removeSync();
		}
	});
});
