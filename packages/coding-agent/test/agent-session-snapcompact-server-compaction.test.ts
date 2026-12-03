/**
 * Server-side compaction after a snapcompact compaction must read the archive
 * the way the live request sends it to the compactor: frames as images for a
 * reader with image input, the reader's text copy otherwise.
 *
 * Failure mode if this regresses: the request carries the archive's full
 * source text, several times the tokens of its frames. Once the archive is
 * large the request can never fit the compactor's window, server-side
 * compaction fails on every attempt, and each fallback snapcompact writes a new
 * archive that fails the same way.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context, Message, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { type GeneratedProvider, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getAgentDir, isRecord, setAgentDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";

function bundled(provider: GeneratedProvider, modelId: string): Model {
	const model = getBundledModel(provider, modelId);
	if (!model) throw new Error(`Expected bundled ${provider}/${modelId}`);
	return model;
}

const claude = bundled("anthropic", "claude-opus-5-5");
const gpt = bundled("openai", "gpt-5.4");
/** The window the stubbed Anthropic server enforces: the archive's frames fit it, its source text does not. */
const ANTHROPIC_WINDOW = 263_000;
/** GPT with a window its archive's frames fit and its source text overflows. */
const smallGpt: Model = { ...gpt, contextWindow: 110_000 };
/** The same model without image input: it reads the archive's text copy. */
const textOnlyGpt: Model = { ...smallGpt, input: ["text"] };

const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(model: Model, text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: ZERO_USAGE,
		timestamp: Date.now(),
	};
}

const FILLER = "the quick brown fox jumps over the lazy dog. ".repeat(20);

/** `turns` archived exchanges, long enough that frames carry most of the archive. */
function archivedTurns(model: Model, turns: number): Message[] {
	return Array.from({ length: turns }, (_, i) => [
		{ role: "user" as const, content: `turn ${i}: ${FILLER}`, timestamp: Date.now() },
		assistant(model, `reply ${i}: ${FILLER}`),
	]).flat();
}

/** Every text block and the image count of the request's user turns. */
function requestContent(messages: readonly Message[]): { text: string; images: number } {
	let text = "";
	let images = 0;
	for (const message of messages) {
		if (message.role !== "user") continue;
		if (typeof message.content === "string") {
			text += `${message.content}\n`;
			continue;
		}
		for (const block of message.content) {
			if (block.type === "text") text += `${block.text}\n`;
			else images++;
		}
	}
	return { text, images };
}

/** A reply marker the archive keeps only on its frames, not in its plain text edges. */
function imagedReply(archive: snapcompact.Archive): string {
	for (let i = 0; ; i++) {
		const marker = `reply ${i}:`;
		if (!archive.text?.includes(marker)) break;
		if (archive.textHead?.includes(marker) || archive.textTail?.includes(marker)) continue;
		if (archive.text?.includes(marker)) return marker;
	}
	throw new Error("Expected a reply kept only on frames");
}

function latestCompaction(sessionManager: SessionManager): CompactionEntry {
	const entry = sessionManager.getBranch().findLast(entry => entry.type === "compaction");
	if (entry?.type !== "compaction") throw new Error("Expected a compaction entry");
	return entry;
}

describe("server-side compaction after a snapcompact archive", () => {
	const originalAgentDir = getAgentDir();
	let tempDir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];

	beforeAll(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-snapcompact-server-compaction-"));
		setAgentDir(path.join(tempDir, "agent"));
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("openai", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	beforeEach(() => {
		// No request leaves the test; each test stubs the endpoint it expects.
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network access is forbidden in this test"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await Promise.all(sessions.splice(0).map(session => session.dispose()));
	});

	afterAll(async () => {
		authStorage.close();
		setAgentDir(originalAgentDir);
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	/**
	 * A session whose latest compaction is a snapcompact archive of `turns`
	 * exchanges rendered for `model`, followed by turns to summarize. Returns the archive.
	 */
	async function seedArchive(
		sessionManager: SessionManager,
		model: Model,
		turns: number,
	): Promise<snapcompact.Archive> {
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const rendered = await snapcompact.compact(
			{
				firstKeptEntryId: keptId,
				messagesToSummarize: archivedTurns(model, turns),
				turnPrefixMessages: [],
				tokensBefore: 400_000,
				fileOps: snapcompact.createFileOps(),
			},
			{ model },
		);
		const archive = snapcompact.getPreservedArchive(rendered.preserveData);
		if (!archive || archive.frames.length === 0) throw new Error("Expected an archive with frames");
		sessionManager.appendCompaction(rendered.summary, rendered.shortSummary, keptId, rendered.tokensBefore, {
			details: rendered.details,
			preserveData: rendered.preserveData,
			method: "snapcompact",
		});
		for (let i = 0; i < 3; i++) {
			sessionManager.appendMessage({ role: "user", content: `Later turn ${i}.`, timestamp: Date.now() });
			sessionManager.appendMessage(assistant(model, `Later reply ${i}.`));
		}
		return archive;
	}

	function startSession(
		sessionManager: SessionManager,
		model: Model,
		sideStreamFn?: (model: Model, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream,
		settings: Record<string, unknown> = {},
	): AgentSession {
		const mock = createMockModel({ handler: { content: ["ok"] } });
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: sessionManager.buildSessionContext({
					maxFrameDataBytes: snapcompact.frameDataBytesBudget(model),
				}).messages,
			},
			convertToLlm,
			streamFn: mock.stream,
		});
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.methodOrder": ["remote", "snapcompact"],
				"compaction.keepRecentTokens": 1,
				...settings,
			}),
			modelRegistry,
			sideStreamFn: sideStreamFn ?? mock.stream,
		});
		sessions.push(session);
		return session;
	}

	/** Answers the OpenAI `/responses/compact` request with a compaction item and records its input. */
	function stubOpenAiCompact(): Array<Array<Record<string, unknown>>> {
		const inputs: Array<Array<Record<string, unknown>>> = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async (url: string | URL | Request, init?: RequestInit) => {
					if (!String(url).endsWith("/responses/compact")) throw new Error(`Unexpected request to ${String(url)}`);
					const body: unknown = JSON.parse(String(init?.body));
					if (isRecord(body) && Array.isArray(body.input)) inputs.push(body.input.filter(isRecord));
					return Response.json({ output: [{ type: "compaction", encrypted_content: "native-state" }] });
				},
				{ preconnect: fetch.preconnect },
			),
		);
		return inputs;
	}

	/** The `input_image` and text parts of a Responses input. */
	function responsesContent(input: Array<Record<string, unknown>>): { text: string; images: number } {
		let text = "";
		let images = 0;
		for (const item of input) {
			const content = Array.isArray(item.content) ? item.content.filter(isRecord) : [];
			for (const part of content) {
				if (part.type === "input_image") images++;
				else if (typeof part.text === "string") text += `${part.text}\n`;
			}
		}
		return { text, images };
	}

	it("sends Anthropic native compaction the archive's frames, which fit, and compacts natively", async () => {
		const sessionManager = SessionManager.inMemory();
		const archive = await seedArchive(sessionManager, claude, 600);
		const requests: Context[] = [];
		const session = startSession(sessionManager, claude, (model, context, options) => {
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				const message = (text: string): AssistantMessage => ({ ...assistant(model, text), usage: ZERO_USAGE });
				if (!options?.anthropicCompaction) {
					stream.push({ type: "done", reason: "stop", message: message("ok") });
					return;
				}
				requests.push(context);
				const tokens =
					new Tokenizer(model).countMessages(context.messages as AgentMessage[]) +
					new Tokenizer(model).countTokens(context.systemPrompt?.join("\n") ?? "");
				if (tokens > ANTHROPIC_WINDOW) {
					stream.push({
						type: "error",
						reason: "error",
						error: {
							...message(""),
							stopReason: "error",
							errorStatus: 400,
							errorMessage: `prompt is too long: ${tokens} tokens > ${ANTHROPIC_WINDOW} maximum`,
						},
					});
					return;
				}
				stream.push({
					type: "done",
					reason: "stop",
					message: {
						...message("Native summary."),
						stopDetails: { type: "compaction" },
						providerPayload: {
							type: "anthropicCompaction",
							provider: "anthropic",
							content: "Native summary.",
							signature: "native-signature",
						},
					},
				});
			});
			return stream;
		});

		await session.compact();

		const [request] = requests;
		if (!request) throw new Error("Expected an Anthropic native compaction request");
		const { text, images } = requestContent(request.messages);
		expect(images).toBeGreaterThan(0);
		expect(text).not.toContain(imagedReply(archive));
		expect(latestCompaction(sessionManager).method).toBe("remote");
	});

	it("sends OpenAI remote compaction the archive's frames, which fit, and compacts remotely", async () => {
		const sessionManager = SessionManager.inMemory();
		const archive = await seedArchive(sessionManager, smallGpt, 300);
		const inputs = stubOpenAiCompact();
		const session = startSession(sessionManager, smallGpt);

		await session.compact();

		const [input] = inputs;
		if (!input) throw new Error("Expected an OpenAI remote compaction request");
		const { text, images } = responsesContent(input);
		expect(images).toBeGreaterThan(0);
		expect(text).not.toContain(imagedReply(archive));
		expect(latestCompaction(sessionManager).method).toBe("remote");
	});

	it("sends a remote compactor without image input the archive's text copy, which fits", async () => {
		const sessionManager = SessionManager.inMemory();
		const archive = await seedArchive(sessionManager, smallGpt, 300);
		const inputs = stubOpenAiCompact();
		const session = startSession(sessionManager, textOnlyGpt);

		await session.compact();

		const [input] = inputs;
		if (!input) throw new Error("Expected an OpenAI remote compaction request");
		const { text, images } = responsesContent(input);
		expect(images).toBe(0);
		expect(text).toContain(archive.textHead?.slice(0, 200) ?? "");
		expect(latestCompaction(sessionManager).method).toBe("remote");
	});

	// "Never send images to providers" covers compaction requests too: the archive goes as its text
	// copy, and a screenshot in the summarized turns goes as a note.
	it("sends OpenAI remote compaction no images when the user blocked them, and still compacts", async () => {
		const sessionManager = SessionManager.inMemory();
		const archive = await seedArchive(sessionManager, smallGpt, 300);
		sessionManager.appendMessage({
			role: "user",
			content: [
				{ type: "text", text: "Here is a screenshot." },
				{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
			],
			timestamp: Date.now(),
		});
		sessionManager.appendMessage(assistant(smallGpt, "Seen."));
		sessionManager.appendMessage({ role: "user", content: "Latest turn.", timestamp: Date.now() });
		const inputs = stubOpenAiCompact();
		const session = startSession(sessionManager, smallGpt, undefined, { "images.blockImages": true });

		await session.compact();

		const [input] = inputs;
		if (!input) throw new Error("Expected an OpenAI remote compaction request");
		const { text, images } = responsesContent(input);
		expect(images).toBe(0);
		expect(text).toContain(archive.textHead?.slice(0, 200) ?? "");
		// The screenshot's note only: the archive arrives as its text copy, not as frames dropped to a note.
		expect(text.split("Image reading is disabled.").length - 1).toBe(1);
		expect(text).toContain("Here is a screenshot.");
		expect(latestCompaction(sessionManager).method).toBe("remote");
	});
});
