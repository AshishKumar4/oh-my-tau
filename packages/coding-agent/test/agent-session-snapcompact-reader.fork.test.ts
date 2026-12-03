/**
 * A snapcompact archive is rendered for the model that compacted, and the
 * model reading it later may differ:
 * - The archive keeps its `¶think:` sections and reasoning legend. Claude
 *   refuses requests that replay them (`reasoning_extraction`), so whatever
 *   brings a Claude model to such an archive (a model switch, a resume, a side
 *   request) must send the archive's no-reasoning view.
 * - A model without image input reads frames as image-omitted placeholders, so
 *   it must get the archive's kept text in place of the frames.
 * The original stays intact for other readers.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { deflateSync } from "node:zlib";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { type GeneratedProvider, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getAgentDir, isRecord, setAgentDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";

const REASONING = "PRIVATE-REASONING";
const PLAIN_LEGEND = "`¶user:`, `¶ai:`, `¶call:`: user, assistant reply, tool call.";

function bundled(provider: GeneratedProvider, modelId: string): Model {
	const model = getBundledModel(provider, modelId);
	if (!model) throw new Error(`Expected bundled ${provider}/${modelId}`);
	return model;
}

const gpt = bundled("openai", "gpt-5.4");
const claude = bundled("anthropic", "claude-opus-5-5");
// Takes no image input.

function assistant(model: Model, content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

/** Every text block and image payload the request's user turns carry. */
function requestContent(messages: readonly Message[] | undefined): { text: string; images: string[] } {
	const texts: string[] = [];
	const images: string[] = [];
	for (const message of messages ?? []) {
		if (message.role !== "user" || typeof message.content === "string") continue;
		for (const block of message.content) {
			if (block.type === "text") texts.push(block.text);
			else images.push(block.data);
		}
	}
	return { text: texts.join("\n"), images };
}

/** A valid `size`×`size` RGB PNG of noise from `seed`: incompressible, so its base64 runs about 4·size² bytes. */
function noisePng(seed: number, size: number): string {
	const stride = 1 + size * 3;
	const raw = new Uint8Array(stride * size);
	let state = seed * 0x9e3779b1 || 1;
	for (let row = 0; row < size; row++) {
		// Each row's filter byte stays 0 (none).
		for (let at = row * stride + 1; at < (row + 1) * stride; at++) {
			state ^= state << 13;
			state ^= state >>> 17;
			state ^= state << 5;
			raw[at] = state & 0xff;
		}
	}
	const chunk = (type: string, data: Uint8Array): Buffer => {
		const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
		const out = Buffer.alloc(4 + body.length + 4);
		out.writeUInt32BE(data.length, 0);
		body.copy(out, 4);
		out.writeUInt32BE(Bun.hash.crc32(body) >>> 0, 4 + body.length);
		return out;
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(size, 0);
	header.writeUInt32BE(size, 4);
	header[8] = 8; // bit depth
	header[9] = 2; // truecolor RGB
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(raw)),
		chunk("IEND", new Uint8Array()),
	]).toString("base64");
}

function preservedArchive(preserveData: Record<string, unknown> | undefined): snapcompact.Archive {
	const archive = snapcompact.getPreservedArchive(preserveData);
	if (!archive) throw new Error("Expected a snapcompact archive");
	return archive;
}

describe("snapcompact archive read by another model", () => {
	const originalAgentDir = getAgentDir();
	let tempDir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];

	beforeAll(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-snapcompact-reader-"));
		setAgentDir(path.join(tempDir, "agent"));
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("openai", "test-key");
		authStorage.keys.setRuntime("fireworks", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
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

	function startSession(
		sessionManager: SessionManager,
		model: Model,
		options: { settings?: Settings; maxFrameDataBytes?: number } = {},
	): { session: AgentSession; mock: MockModel } {
		const mock = createMockModel({ handler: { content: ["ok"] } });
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: sessionManager.buildSessionContext({ maxFrameDataBytes: options.maxFrameDataBytes }).messages,
			},
			convertToLlm,
			streamFn: mock.stream,
		});
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: options.settings ?? Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});
		sessions.push(session);
		return { session, mock };
	}

	it("leaves out reasoning an older planner's truncation kept without its label, after a reload", async () => {
		// Written by the planner before cuts restated their scope (one frame, under a
		// reasoning model): the cut dropped a `¶think:` label and kept the reasoning after it.
		const fixture: unknown = await Bun.file(
			path.join(import.meta.dir, "fixtures", "legacy-truncated-snapcompact-archive.json"),
		).json();
		if (!isRecord(fixture) || typeof fixture.summary !== "string" || !isRecord(fixture.preserveData)) {
			throw new Error("Expected a persisted snapcompact compaction");
		}
		const legacyText = preservedArchive(fixture.preserveData).text ?? "";
		expect(legacyText).toContain(REASONING);
		expect(legacyText).not.toContain("¶think:");
		const cwd = path.join(tempDir, "legacy");
		const sessionDir = path.join(cwd, "sessions");
		const sessionManager = SessionManager.create(cwd, sessionDir);
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		sessionManager.appendCompaction(fixture.summary, undefined, keptId, 10_000, {
			preserveData: fixture.preserveData,
			method: "snapcompact",
		});
		sessionManager.appendMessage(assistant(gpt, [{ type: "text", text: "Kept reply." }]));
		await sessionManager.flush();
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");

		const resumedManager = await SessionManager.open(sessionFile, sessionDir, undefined, {
			suppressBreadcrumb: true,
		});
		const { session, mock } = startSession(resumedManager, claude);
		await session.prompt("Continue.");

		const { text } = requestContent(mock.calls[0]?.context.messages);
		expect(text).toContain("Plan the migration.");
		expect(text).toContain("SHORT_ANSWER");
		expect(text).not.toContain(REASONING);
	});

	it("gives repeated side requests to Claude one reasoning-free copy of a summary with no archive", async () => {
		// A summarizer can fold archive text, reasoning legend included, into a plain summary.
		const sessionManager = SessionManager.inMemory();
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		sessionManager.appendCompaction(
			`- \`¶user:\`, \`¶think:\`, \`¶ai:\`, \`¶call:\`: user, assistant reasoning, assistant reply, tool call.\nHISTORY\n¶think: ${REASONING}\n¶ai: done`,
			undefined,
			keptId,
			50_000,
		);
		const { session } = startSession(sessionManager, gpt);
		const messages = session.messages;
		const summaryOf = (converted: Message[]) =>
			converted.find(message => message.role === "user" && JSON.stringify(message.content).includes("HISTORY"));

		const first = summaryOf(await session.convertMessagesToLlm(messages, undefined, claude));
		const second = summaryOf(await session.convertMessagesToLlm(messages, undefined, claude));

		expect(JSON.stringify(first)).not.toContain(REASONING);
		expect(JSON.stringify(first)).toContain(PLAIN_LEGEND);
		// One identity, so conversion caches and the date/cwd reminder root hold across requests.
		expect(second).toBe(first);
	});

	/**
	 * Appends a GPT archive whose stored no-reasoning variant carries `count`
	 * distinct ~1 MB frames. Returns the variant's frame payloads, oldest first.
	 */
	function seedLargeVariant(sessionManager: SessionManager, count: number): string[] {
		const frame = (seed: number, size: number) => ({
			data: noisePng(seed, size),
			mimeType: "image/png",
			cols: 4,
			rows: 2,
			chars: 8,
		});
		const variantFrames = Array.from({ length: count }, (_, index) => frame(index + 1, 512));
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		sessionManager.appendCompaction(
			`- \`¶user:\`, \`¶think:\`, \`¶ai:\`, \`¶call:\`: user, assistant reasoning, assistant reply, tool call.\nHISTORY`,
			undefined,
			keptId,
			100_000,
			{
				method: "snapcompact",
				preserveData: {
					[snapcompact.PRESERVE_KEY]: {
						frames: [frame(1_000, 16)],
						totalChars: 100,
						truncatedChars: 0,
						textHead: `¶user: ask\n¶think: ${REASONING}\n`,
						textTail: "¶ai: answer",
						withoutThinking: {
							summary: `- ${PLAIN_LEGEND}\nHISTORY`,
							archive: {
								frames: variantFrames,
								totalChars: 100,
								truncatedChars: 0,
								textHead: "¶user: ask\n",
								textTail: "¶ai: answer",
							},
						},
					},
				},
			},
		);
		sessionManager.appendMessage(assistant(gpt, [{ type: "text", text: "Kept reply." }]));
		return variantFrames.map(entry => entry.data);
	}

	it("reads the no-reasoning view at each reader's own frame budget on switch, side conversion and resume", async () => {
		const official = claude;
		const proxy = buildModel({ ...toModelSpec(claude), baseUrl: "https://anthropic-proxy.example.com" });
		const proxyBudget = snapcompact.frameDataBytesBudget(proxy);
		const officialBudget = snapcompact.frameDataBytesBudget(official);
		expect(proxyBudget).toBe(snapcompact.DEFAULT_FRAME_DATA_BYTES_BUDGET);
		const cwd = path.join(tempDir, "frame-budget");
		const sessionDir = path.join(cwd, "sessions");
		const sessionManager = SessionManager.create(cwd, sessionDir);
		const frames = seedLargeVariant(sessionManager, 8);
		const variantBytes = frames.reduce((bytes, data) => bytes + data.length, 0);
		expect(variantBytes).toBeGreaterThan(proxyBudget);
		expect(variantBytes).toBeLessThan(officialBudget);
		expect(new Set(frames).size).toBe(frames.length);
		// The newest frames that fit the proxy's budget.
		const proxyFrames: string[] = [];
		let proxyBytes = 0;
		for (const data of frames.toReversed()) {
			if (proxyBytes + data.length > proxyBudget) continue;
			proxyBytes += data.length;
			proxyFrames.unshift(data);
		}
		expect(proxyFrames.length).toBeLessThan(frames.length);
		const summaryOf = (messages: readonly Message[] | undefined) =>
			messages?.find(message => message.role === "user" && JSON.stringify(message.content).includes("HISTORY"));
		const { session, mock } = startSession(sessionManager, gpt);

		// A switch to official Claude sends every frame of the view.
		await session.setModel(official);
		await session.prompt("Continue.");
		const switched = requestContent(mock.calls[0]?.context.messages);
		expect(switched.images).toEqual(frames);
		expect(switched.text).toContain(PLAIN_LEGEND);
		expect(switched.text).not.toContain(REASONING);

		// Side conversion: the proxy reader gets the frames its budget holds, and
		// repeated official conversions keep one summary message and its bytes.
		const messages = session.messages;
		const forProxy = requestContent(await session.convertMessagesToLlm(messages, undefined, proxy));
		expect(forProxy.images).toEqual(proxyFrames);
		expect(forProxy.text).not.toContain(REASONING);
		const first = summaryOf(await session.convertMessagesToLlm(messages, undefined, official));
		const second = summaryOf(await session.convertMessagesToLlm(messages, undefined, official));
		expect(second).toBe(first);
		expect(requestContent(first ? [first] : []).images).toEqual(frames);

		// A live switch to the proxy caps the frames; switching back regains them
		// under the summary message official Claude was sent before.
		await session.setModel(proxy);
		await session.prompt("Through the proxy.");
		expect(requestContent(mock.calls[1]?.context.messages).images).toEqual(proxyFrames);
		await session.setModel(official);
		await session.prompt("Back on the official API.");
		const regained = mock.calls[2]?.context.messages;
		expect(requestContent(regained).images).toEqual(frames);
		expect(summaryOf(regained)).toBe(summaryOf(mock.calls[0]?.context.messages));
		expect(requestContent(regained).text).not.toContain(REASONING);

		// A resume under official Claude reads every frame from the persisted blobs.
		await sessionManager.flush();
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		const resumedManager = await SessionManager.open(sessionFile, sessionDir, undefined, {
			suppressBreadcrumb: true,
		});
		const resumed = startSession(resumedManager, official);
		await resumed.session.prompt("Continue.");
		const afterResume = requestContent(resumed.mock.calls[0]?.context.messages);
		expect(afterResume.images).toEqual(frames);
		expect(afterResume.text).not.toContain(REASONING);
	});

	// An extension or custom template may write its own summary over a snapcompact archive, without
	// the `¶think:` legend, while the archive's kept source still carries GPT's reasoning. The fact it
	// alone holds must survive the swap.
});
