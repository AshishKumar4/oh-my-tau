import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { completeSimple, streamSimple } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import {
	openCodexCompactionEventStream,
	prewarmOpenAICodexResponses,
	streamOpenAICodexResponses,
} from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import {
	getOpenAICodexTransportDetails,
	getOpenAICodexWebSocketDebugStats,
} from "@oh-my-pi/pi-ai/providers/openai-codex-state";
import type {
	CodexRequestSnapshot,
	Context,
	FetchImpl,
	Model,
	ModelSpec,
	ProviderSessionState,
} from "@oh-my-pi/pi-ai/types";
import { __resetProxyCache } from "@oh-my-pi/pi-ai/utils/proxy";
import { extractProviderRetryHint } from "@oh-my-pi/pi-ai/utils/retry-after";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import * as piUtils from "@oh-my-pi/pi-utils";

const { getAgentDir, setAgentDir, TempDir } = piUtils;

const originalAgentDir = getAgentDir();
const originalWebSocket = global.WebSocket;
const originalProxyEnv: Record<string, string | undefined> = {
	PI_PROXY: Bun.env.PI_PROXY,
	PI_PROXY_CODEX_PROXY_TEST: Bun.env.PI_PROXY_CODEX_PROXY_TEST,
	HTTPS_PROXY: Bun.env.HTTPS_PROXY,
	https_proxy: Bun.env.https_proxy,
	ALL_PROXY: Bun.env.ALL_PROXY,
	all_proxy: Bun.env.all_proxy,
	NO_PROXY: Bun.env.NO_PROXY,
	no_proxy: Bun.env.no_proxy,
};
const TEST_INSTALLATION_ID = "00000000-0000-4000-8000-000000000001";

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) {
		delete Bun.env[name];
		return;
	}
	Bun.env[name] = value;
}

beforeEach(() => {
	for (const key in originalProxyEnv) delete Bun.env[key];
	__resetProxyCache();
	vi.spyOn(piUtils, "getInstallId").mockReturnValue(TEST_INSTALLATION_ID);
});

afterEach(() => {
	global.WebSocket = originalWebSocket;
	setAgentDir(originalAgentDir);
	vi.useRealTimers();
	for (const key in originalProxyEnv) restoreEnv(key, originalProxyEnv[key]);
	__resetProxyCache();
	vi.restoreAllMocks();
});

function createCodexTestToken(accountId = "acc_test"): string {
	const payload = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
		"utf8",
	).toBase64();
	return `aaa.${payload}.bbb`;
}

function createCodexTestModel(baseUrl?: string): Model<"openai-codex-responses"> {
	return buildModel({
		id: "gpt-5.3-codex-spark",
		name: "GPT-5.3 Codex Spark",
		api: "openai-codex-responses",
		provider: "openai-codex",
		baseUrl: baseUrl ?? "",
		reasoning: true,
		preferWebsockets: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 128000,
	});
}

function createCodexTestContext(): Context {
	return {
		systemPrompt: ["You are a helpful assistant."],
		messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
	};
}

/**
 * Decode a captured Codex SSE request body. The provider zstd-compresses the
 * body by default, so a binary payload is decompressed before JSON parsing.
 */
function decodeCodexRequestBody(body: RequestInit["body"]): string {
	if (typeof body === "string") return body;
	if (body instanceof Uint8Array) return new TextDecoder().decode(Bun.zstdDecompressSync(body));
	throw new Error("expected a string or binary Codex request body");
}

function createCompletedCodexSse(text: string): string {
	return `${[
		`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
		`data: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}`,
		`data: ${JSON.stringify({ type: "response.output_item.done", item: { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text }] } })}`,
		`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } } } })}`,
	].join("\n\n")}\n\n`;
}

function createStatefulCodexSse(text: string, responseId: string): string {
	return `${[
		`data: ${JSON.stringify({ type: "response.created", response: { id: responseId } })}`,
		`data: ${JSON.stringify({ type: "response.output_item.added", item: { type: "message", id: `msg_${responseId}`, role: "assistant", status: "in_progress", content: [] } })}`,
		`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
		`data: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}`,
		`data: ${JSON.stringify({ type: "response.output_item.done", item: { type: "message", id: `msg_${responseId}`, role: "assistant", status: "completed", content: [{ type: "output_text", text }] } })}`,
		`data: ${JSON.stringify({ type: "response.completed", response: { id: responseId, status: "completed", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } } } })}`,
	].join("\n\n")}\n\n`;
}

function getRequestSignal(input: string | URL | Request, init: RequestInit | undefined): AbortSignal | undefined {
	if (init?.signal) return init.signal;
	if (input instanceof Request) return input.signal;
	return undefined;
}

/**
 * Non-2xx response whose error body is delivered partially and then stalls
 * forever unless the request signal aborts. Mirrors a server (or proxy) that
 * flushes error headers plus an incomplete JSON body and holds the socket open —
 * the shape that used to bypass the Codex pre-response deadline (issue #12664).
 * Wiring the body stream to the fetch signal lets the armed pre-response
 * watchdog abort the read exactly as a real socket would.
 */
function createStalledErrorResponse(status: number, signal: AbortSignal | undefined): Response {
	const encoder = new TextEncoder();
	let abortListener: (() => void) | undefined;
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(encoder.encode('{"error":{"message":"synthetic incomplete'));
			abortListener = () => {
				if (abortListener) signal?.removeEventListener("abort", abortListener);
				const reason = signal?.reason;
				controller.error(reason instanceof Error ? reason : new Error("request aborted"));
			};
			if (signal?.aborted) {
				queueMicrotask(() => abortListener?.());
			} else {
				signal?.addEventListener("abort", abortListener, { once: true });
			}
		},
		cancel() {
			if (abortListener) signal?.removeEventListener("abort", abortListener);
		},
	});
	return new Response(stream, { status, headers: { "content-type": "application/json" } });
}

type WsHeaders = Record<string, string>;
type WsOptions = { headers?: WsHeaders; proxy?: string };
type WsEventType = "open" | "message" | "error" | "close";

type CodexTestUsage = {
	input_tokens: number;
	output_tokens: number;
	total_tokens: number;
	input_tokens_details: { cached_tokens: number };
};

const DEFAULT_USAGE: CodexTestUsage = {
	input_tokens: 5,
	output_tokens: 3,
	total_tokens: 8,
	input_tokens_details: { cached_tokens: 0 },
};

/**
 * Drop-in mock for the global `WebSocket` used by the codex websocket transport.
 *
 * Production code wires lifecycle handlers via `onopen`/`onmessage`/`onerror`/`onclose`
 * properties; tests drive the connection by calling `emit()`, `scheduleOpen()`,
 * `sendJson()`, or the `emitCodexResponse()` convenience.
 */
class MockWebSocket {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;

	readyState: number = MockWebSocket.CONNECTING;
	binaryType: "blob" | "arraybuffer" | "nodebuffer" = "blob";

	onopen: ((event: Event) => void) | null = null;
	onmessage: ((event: MessageEvent) => void) | null = null;
	onerror: ((event: Event) => void) | null = null;
	onclose: ((event: Event) => void) | null = null;

	constructor(
		public readonly url: string,
		public readonly options?: WsOptions,
	) {}

	send(_data: string): void {}

	close(): void {
		this.readyState = MockWebSocket.CLOSED;
	}

	/** Dispatch an event to the matching `on{type}` handler. */
	emit(type: WsEventType, event: Event): void {
		const handler = (this as unknown as Record<string, unknown>)[`on${type}`];
		if (typeof handler === "function") (handler as (e: Event) => void).call(this, event);
	}

	/** Asynchronously transition to OPEN and emit `open`. */
	scheduleOpen(): void {
		setTimeout(() => {
			this.readyState = MockWebSocket.OPEN;
			this.emit("open", new Event("open"));
		}, 0);
	}

	/** Emit a message frame with arbitrary data. */
	sendMessage(data: unknown): void {
		this.emit("message", { data } as unknown as MessageEvent);
	}

	/** Emit a message frame with stringified-JSON data. */
	sendJson(payload: Record<string, unknown>): void {
		this.sendMessage(JSON.stringify(payload));
	}

	/** Emit the standard Codex completed-response sequence. */
	emitCodexResponse(opts: {
		messageId: string;
		responseId: string;
		text: string;
		terminalType?: "response.done" | "response.completed";
		includeCreated?: boolean;
		usage?: CodexTestUsage;
	}): void {
		const {
			messageId,
			responseId,
			text,
			terminalType = "response.done",
			includeCreated = false,
			usage = DEFAULT_USAGE,
		} = opts;
		if (includeCreated) {
			this.sendJson({ type: "response.created", response: { id: responseId } });
		}
		this.sendJson({
			type: "response.output_item.added",
			item: { type: "message", id: messageId, role: "assistant", status: "in_progress", content: [] },
		});
		this.sendJson({ type: "response.content_part.added", part: { type: "output_text", text: "" } });
		this.sendJson({ type: "response.output_text.delta", delta: text });
		this.sendJson({
			type: "response.output_item.done",
			item: {
				type: "message",
				id: messageId,
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text }],
			},
		});
		this.sendJson({
			type: terminalType,
			response: {
				id: responseId,
				status: "completed",
				usage,
			},
		});
	}
}

describe("openai-codex streaming", () => {
	it.each(["arguments.done", "output_item.done", "terminal"])(
		"refuses truncated final JSON via %s",
		async finalizer => {
			const raw = '{"path":"repaired.txt","content":"hello';
			const item = { type: "function_call", id: "fc_1", call_id: "call_1", name: "write", arguments: "" };
			const events: unknown[] = [
				{ type: "response.output_item.added", output_index: 0, item },
				{ type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_1", delta: raw },
			];
			if (finalizer === "arguments.done") {
				events.push({
					type: "response.function_call_arguments.done",
					output_index: 0,
					item_id: "fc_1",
					arguments: raw,
				});
			}
			if (finalizer !== "terminal") {
				events.push({ type: "response.output_item.done", output_index: 0, item: { ...item, arguments: raw } });
			}
			events.push({ type: "response.completed", response: { id: "resp_1", status: "completed" } });
			const output = await streamOpenAICodexResponses(
				{ ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: false },
				createCodexTestContext(),
				{
					apiKey: createCodexTestToken(),
					fetch: async () =>
						new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""), {
							headers: { "content-type": "text/event-stream" },
						}),
				},
			).result();
			expect(output.stopReason).toBe("toolUse");
			const call = output.content.find(block => block.type === "toolCall");
			if (!call) throw new Error("Expected tool call");
			expect(call.arguments).toEqual({ __parseError: expect.any(String), __rawJson: raw });
			expect(() =>
				validateToolArguments({ name: "write", description: "", parameters: { type: "object" } }, call),
			).toThrow("Tool call arguments are not valid JSON");
		},
	);

	it.each([
		["lowest-effort", { effort: "low" }],
		["none-effort", { effort: "none" }],
	] as const)("honors disableReasoning over a requested effort on a %s model", async (disableMode, expected) => {
		using tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		const base = createCodexTestModel("https://chatgpt.com/backend-api");
		const model = {
			...base,
			preferWebsockets: false,
			compat: { ...base.compat, reasoningDisableMode: disableMode },
		};
		let capturedBody: Record<string, unknown> | undefined;
		const fetchMock: FetchImpl = async (_input, init) => {
			capturedBody = JSON.parse(decodeCodexRequestBody(init?.body)) as Record<string, unknown>;
			return new Response(createCompletedCodexSse("Hello"), {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		};

		const result = await streamSimple(model, createCodexTestContext(), {
			apiKey: createCodexTestToken(),
			fetch: fetchMock,
			reasoning: Effort.High,
			disableReasoning: true,
		}).result();

		expect(result.stopReason).toBe("stop");
		expect(capturedBody?.reasoning).toEqual(expected);
	});

	async function runCodexSseEvents(events: unknown[]) {
		const token = createCodexTestToken();
		const context = createCodexTestContext();
		const model = { ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: false };
		const sse = `${events.map(event => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\n`;
		const fetchMock: FetchImpl = vi.fn(
			async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
		);
		const textEndContents: string[] = [];
		const eventTypes: string[] = [];

		const stream = streamOpenAICodexResponses(model, context, {
			apiKey: token,
			fetch: fetchMock,
		});
		const readPromise = (async () => {
			for await (const event of stream) {
				eventTypes.push(event.type);
				if (event.type === "text_end") textEndContents.push(event.content);
			}
		})();
		const result = await stream.result();
		await readPromise;

		return { result, textEndContents, eventTypes, fetchMock };
	}

	/** Streams one Codex request over a websocket that answers it with `event`. */
	async function runCodexWebSocketEvent(event: Record<string, unknown>) {
		class ReplyWebSocket extends MockWebSocket {
			constructor(url: string, options?: WsOptions) {
				super(url, options);
				this.scheduleOpen();
			}
			override send(): void {
				this.sendJson(event);
			}
		}
		global.WebSocket = ReplyWebSocket as unknown as typeof WebSocket;
		const providerSessionState = new Map<string, ProviderSessionState>();
		try {
			return await streamOpenAICodexResponses(createCodexTestModel(), createCodexTestContext(), {
				apiKey: createCodexTestToken(),
				sessionId: "websocket-event",
				providerSessionState,
				fetch: async () => {
					throw new Error("websocket events must not fall back to HTTP");
				},
			}).result();
		} finally {
			for (const state of providerSessionState.values()) state.close();
		}
	}

	describe.each(["websocket", "sse"] as const)("%s streamed retry advice", transport => {
		it.each([
			["top-level headers", "top", { "Retry-After": "425" }, 425_000, undefined],
			["nested error headers", "error", { "retry-after": "436" }, 436_000, undefined],
			["response.failed headers", "response", { "retry-after-ms": "1500" }, 1500, undefined],
			["no headers", "top", {}, undefined, undefined],
			[
				"outer headers when nested advice is malformed",
				"response",
				{ "retry-after-ms": "later" },
				30_000,
				{ "Retry-After": "30" },
			],
			["nested headers over outer ones", "error", { "retry-after-ms": "1500" }, 1500, { "Retry-After": "30" }],
		] as const)("keeps the retry hint from %s", async (_name, placement, headers, expectedDelay, outerHeaders) => {
			const error = { code: "turn_rate_limit_exceeded", message: "Codex is at capacity, please try again later" };
			const failure: Record<string, unknown> =
				placement === "response"
					? { type: "response.failed", response: { status: "failed", error: { ...error, headers } } }
					: {
							type: "error",
							status: 429,
							error: placement === "error" ? { ...error, headers } : error,
							...(placement === "top" ? { headers } : {}),
						};
			if (outerHeaders) failure.headers = outerHeaders;
			const result =
				transport === "sse" ? (await runCodexSseEvents([failure])).result : await runCodexWebSocketEvent(failure);
			expect(result.stopReason).toBe("error");
			expect(extractProviderRetryHint("openai-codex", result.errorMessage)).toBe(expectedDelay);
		});
	});

	for (const testCase of [
		{
			name: "absent terminal content preserves streamed text",
			deltas: ["Hello", " world"],
			expectedText: "Hello world",
		},
		{
			name: "empty terminal content preserves streamed text",
			deltas: ["Hello", " world"],
			terminalContent: [],
			expectedText: "Hello world",
		},
		{
			name: "identical terminal text is not appended to streamed text",
			deltas: ["Same text"],
			terminalContent: [{ type: "output_text", text: "Same text", annotations: [] }],
			expectedText: "Same text",
		},
		{
			name: "terminal text replaces streamed text",
			deltas: ["draft text"],
			terminalContent: [{ type: "output_text", text: "final text", annotations: [] }],
			expectedText: "final text",
		},
		{
			name: "explicit empty terminal text clears streamed text",
			deltas: ["draft text"],
			terminalContent: [{ type: "output_text", text: "", annotations: [] }],
			expectedText: "",
		},
		{
			name: "terminal refusal replaces streamed text",
			deltas: ["draft text"],
			terminalContent: [{ type: "refusal", refusal: "I cannot help with that." }],
			expectedText: "I cannot help with that.",
		},
	]) {
		it(`finalizes message text when ${testCase.name}`, async () => {
			const doneItem =
				"terminalContent" in testCase
					? {
							type: "message",
							id: "msg_1",
							role: "assistant",
							status: "completed",
							content: testCase.terminalContent,
						}
					: { type: "message", id: "msg_1", role: "assistant", status: "completed" };
			const events = [
				{
					type: "response.output_item.added",
					output_index: 0,
					item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
				},
				...testCase.deltas.map(delta => ({
					type: "response.output_text.delta",
					output_index: 0,
					item_id: "msg_1",
					delta,
				})),
				{ type: "response.output_item.done", output_index: 0, item: doneItem },
				{
					type: "response.completed",
					response: {
						id: "resp_1",
						status: "completed",
						usage: {
							input_tokens: 5,
							output_tokens: 3,
							total_tokens: 8,
							input_tokens_details: { cached_tokens: 0 },
						},
					},
				},
			];

			const { result, textEndContents } = await runCodexSseEvents(events);

			expect(result.content.find(block => block.type === "text")?.text).toBe(testCase.expectedText);
			expect(textEndContents).toEqual([testCase.expectedText]);
		});
	}

	it.each([
		{
			name: "streamed deltas and an empty arguments done",
			deltas: ['{"path": ', '"README.md"}'],
			done: "",
			late: [],
		},
		{
			name: "streamed deltas and no arguments done",
			deltas: ['{"path": ', '"README.md"}'],
			done: undefined,
			late: [],
		},
		{ name: "only a full arguments done", deltas: [], done: '{"path": "README.md"}', late: [] },
		{
			name: "a full arguments done and a late delta",
			deltas: ['{"path": "README.md"}'],
			done: '{"path": "README.md"}',
			late: [" "],
		},
	])(
		"keeps tool-call args from $name when output_item.done carries empty arguments",
		async ({ deltas, done, late }) => {
			const item = { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: "" };
			const delta = (text: string) => ({
				type: "response.function_call_arguments.delta",
				item_id: "fc_1",
				delta: text,
			});
			const events: unknown[] = [{ type: "response.output_item.added", item }, ...deltas.map(delta)];
			if (done !== undefined)
				events.push({ type: "response.function_call_arguments.done", item_id: "fc_1", arguments: done });
			events.push(
				...late.map(delta),
				{ type: "response.output_item.done", item },
				{ type: "response.completed", response: { id: "resp_1", status: "completed" } },
			);
			const output = await streamOpenAICodexResponses(
				{ ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: false },
				createCodexTestContext(),
				{
					apiKey: createCodexTestToken(),
					fetch: async () =>
						new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
							headers: { "content-type": "text/event-stream" },
						}),
				},
			).result();
			const toolCall = output.content.find(block => block.type === "toolCall");
			if (toolCall?.type !== "toolCall") throw new Error("expected a finalized toolCall block");
			expect(toolCall.arguments).toEqual({ path: "README.md" });
		},
	);

	it("accounts for included Fast usage on explicit and inherited model rate cards", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;

		const sse = `${[
			`data: ${JSON.stringify({ type: "response.output_item.added", item: { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello" }] } })}`,
			`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", service_tier: "priority", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } } } })}`,
		].join("\n\n")}\n\n`;
		const fetchMock: FetchImpl = async () =>
			new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });

		const context: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};
		const spec: Omit<ModelSpec<"openai-codex-responses">, "id"> = {
			name: "Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};

		// gpt-5.5: the exact `service-tier-cost` rule bakes { flex: 0.5, priority: 2.5 }.
		const tiered = buildModel({ ...spec, id: "gpt-5.5" });
		expect(tiered.serviceTierCost).toEqual({ flex: 0.5, priority: 2.5 });
		const tieredResult = await streamOpenAICodexResponses(tiered, context, {
			fetch: fetchMock,
			apiKey: token,
			serviceTier: "priority",
		}).result();
		// 5 input tokens at $1/MTok * 2.5, 3 output at $2/MTok * 2.5.
		expect(tieredResult.usage.cost.input).toBeCloseTo(0.0000125, 10);
		expect(tieredResult.usage.cost.output).toBeCloseTo(0.000015, 10);
		expect(tieredResult.serviceTier).toBe("priority");

		// Other Codex models use the same included-usage multiplier.
		const generic = buildModel({ ...spec, id: "gpt-5.1-codex" });
		expect(generic.serviceTierCost).toEqual({ flex: 0.5, priority: 2.5 });
		const genericResult = await streamOpenAICodexResponses(generic, context, {
			fetch: fetchMock,
			apiKey: token,
			serviceTier: "priority",
		}).result();
		expect(genericResult.usage.cost.input).toBeCloseTo(0.0000125, 10);
		expect(genericResult.usage.cost.output).toBeCloseTo(0.000015, 10);
		expect(genericResult.usage.premiumRequests).toBe(1);
	});

	it.each(["default", "auto"] as const)(
		"bills a requested priority turn at the priority rate when the response echoes %s",
		async echo => {
			using tempDir = TempDir.createSync("@pi-codex-stream-");
			setAgentDir(tempDir.path());
			const sse = `${[
				`data: ${JSON.stringify({ type: "response.output_item.added", item: { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello" }] } })}`,
				`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", service_tier: echo, usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } } } })}`,
			].join("\n\n")}\n\n`;
			const model = buildModel({
				id: "gpt-5.5",
				name: "Codex",
				api: "openai-codex-responses",
				provider: "openai-codex",
				baseUrl: "https://chatgpt.com/backend-api",
				reasoning: true,
				input: ["text"],
				cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 },
				contextWindow: 400000,
				maxTokens: 128000,
			});
			expect(model.serviceTierCost?.priority).toBe(2.5);
			const result = await streamOpenAICodexResponses(
				model,
				{
					systemPrompt: ["You are a helpful assistant."],
					messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
				},
				{
					fetch: async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
					apiKey: createCodexTestToken(),
					serviceTier: "priority",
				},
			).result();
			// The Codex backend echoes `default` on turns it serves Fast, so neither
			// that echo nor `auto` overrides the sent tier: 5 input tokens at $1/MTok
			// and 3 output at $2/MTok, times 2.5, counted as one premium request.
			expect(result.serviceTier).toBe("priority");
			expect(result.usage.cost.input).toBeCloseTo(0.0000125, 12);
			expect(result.usage.cost.output).toBeCloseTo(0.000015, 12);
			expect(result.usage.premiumRequests).toBe(1);
		},
	);

	it.each([
		[
			"model_error",
			{
				type: "error",
				code: "model_error",
				message: "An error occurred while processing your request. You can retry your request.",
			},
		],
		[
			"proxied Python HTTP/2 reset",
			{
				type: "error",
				error: {
					type: "api_error",
					message: "<StreamReset stream_id:1283, error_code:2, remote_reset:True>",
				},
			},
		],
		[
			"proxied Python HTTP/1.1 interruption",
			{
				type: "response.failed",
				response: {
					error: {
						type: "api_error",
						message: "peer closed connection without sending complete message body (incomplete chunked read)",
					},
				},
			},
		],
	])("completeSimple retries transient %s SSE events before surfacing an error", async (_label, errorEvent) => {
		using tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;
		let requestCount = 0;

		const successSse = `${[
			`data: ${JSON.stringify({ type: "response.output_item.added", item: { type: "message", id: "msg_retry", role: "assistant", status: "in_progress", content: [] } })}`,
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello after retry" })}`,
			`data: ${JSON.stringify({ type: "response.output_item.done", item: { type: "message", id: "msg_retry", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello after retry" }] } })}`,
			`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } } } })}`,
		].join("\n\n")}\n\n`;
		const errorSse = `data: ${JSON.stringify(errorEvent)}\n\n`;

		const fetchMock = vi.fn(async (input: string | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://chatgpt.com/backend-api/codex/responses") {
				requestCount += 1;
				return new Response(requestCount === 1 ? errorSse : successSse, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		});

		const model: Model<"openai-codex-responses"> = buildModel({
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			preferWebsockets: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		});

		const context: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};

		const result = await completeSimple(model, context, {
			apiKey: token,
			fetch: fetchMock as FetchImpl,
		});
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(result.stopReason).toBe("stop");
		expect(result.content.find(block => block.type === "text")?.text).toBe("Hello after retry");
	});

	it.each([
		[
			"whitespace text",
			"text_delta",
			[
				{
					type: "response.output_item.added",
					item: { type: "message", id: "msg_partial", role: "assistant", status: "in_progress", content: [] },
				},
				{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
				{ type: "response.output_text.delta", delta: " " },
			],
		],
		[
			"thinking",
			"thinking_delta",
			[
				{
					type: "response.output_item.added",
					item: { type: "reasoning", id: "rs_partial", summary: [] },
				},
				{
					type: "response.reasoning_summary_part.added",
					item_id: "rs_partial",
					summary_index: 0,
					part: { type: "summary_text", text: "" },
				},
				{ type: "response.reasoning_summary_text.delta", item_id: "rs_partial", summary_index: 0, delta: "think" },
			],
		],
		[
			"a tool call",
			"toolcall_end",
			[
				{
					type: "response.output_item.added",
					item: { type: "function_call", id: "fc_partial", call_id: "call_partial", name: "test", arguments: "" },
				},
				{
					type: "response.output_item.done",
					item: {
						type: "function_call",
						id: "fc_partial",
						call_id: "call_partial",
						name: "test",
						arguments: "{}",
					},
				},
			],
		],
	] as const)(
		"preserves delivered %s when a proxied chunked response is interrupted",
		async (_label, deliveredType, events) => {
			vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
			const { result, eventTypes, fetchMock } = await runCodexSseEvents([
				...events,
				{
					type: "error",
					error: {
						type: "api_error",
						message: "peer closed connection without sending complete message body (incomplete chunked read)",
					},
				},
			]);
			expect(fetchMock).toHaveBeenCalledTimes(1);
			expect(result.stopReason).toBe("error");
			expect(eventTypes).toContain(deliveredType);
			expect(eventTypes.at(-1)).toBe("error");
			expect(result.errorMessage).toContain("incomplete chunked read");
		},
	);

	it.each([
		["non-retryable 403 parsed by CodexApiError.fromResponse", 403],
		["retryable 503 inspected by fetchWithRetry", 503],
	] as const)("bounds a stalled error body with the pre-response deadline (%s)", async (_label, status) => {
		using tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		const token = createCodexTestToken();
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const callerAbort = new AbortController();
		const { promise: requestStarted, resolve: markRequestStarted } = Promise.withResolvers<void>();
		let requestCount = 0;
		const fetchMock: FetchImpl = async (input, init) => {
			requestCount += 1;
			const requestSignal = getRequestSignal(input, init);
			markRequestStarted();
			return createStalledErrorResponse(status, requestSignal);
		};
		const model = { ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: false };

		const resultPromise = streamOpenAICodexResponses(model, createCodexTestContext(), {
			apiKey: token,
			fetch: fetchMock,
			signal: callerAbort.signal,
			streamFirstEventTimeoutMs: 10,
		}).result();
		await requestStarted;
		const backstop = Promise.withResolvers<never>();
		// Bun fake timers incorrectly fire this production watchdog after clearTimeout,
		// so use the platform clock to ensure the test fails if the body remains stuck.
		const backstopTimer = setTimeout(() => {
			callerAbort.abort();
			backstop.reject(new Error("stalled error body exceeded the test backstop"));
		}, 1_000);
		let result;
		try {
			result = await Promise.race([resultPromise, backstop.promise]);
		} finally {
			clearTimeout(backstopTimer);
		}

		expect(requestCount).toBe(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("timed out");
	});

	it("sets session-id and prompt_cache_key when sessionId is provided", async () => {
		using tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;

		const sse = `${[
			`data: ${JSON.stringify({
				type: "response.output_item.added",
				item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
			})}`,
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello" })}`,
			`data: ${JSON.stringify({
				type: "response.output_item.done",
				item: {
					type: "message",
					id: "msg_1",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "Hello" }],
				},
			})}`,
			`data: ${JSON.stringify({
				type: "response.completed",
				response: {
					status: "completed",
					usage: {
						input_tokens: 5,
						output_tokens: 3,
						total_tokens: 8,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			})}`,
		].join("\n\n")}\n\n`;

		const encoder = new TextEncoder();
		const stream = new ReadableStream({
			start(controller) {
				controller.enqueue(encoder.encode(sse));
				controller.close();
			},
		});

		const sessionId = "test-session-123";
		const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://api.github.com/repos/openai/codex/releases/latest") {
				return new Response(JSON.stringify({ tag_name: "rust-v0.0.0" }), { status: 200 });
			}
			if (url.startsWith("https://raw.githubusercontent.com/openai/codex/")) {
				return new Response("PROMPT", { status: 200, headers: { etag: '"etag"' } });
			}
			if (url === "https://chatgpt.com/backend-api/codex/responses") {
				const headers = init?.headers instanceof Headers ? init.headers : undefined;
				expect(headers?.get("session-id")).toBe(sessionId);
				expect(headers?.has("session_id")).toBe(false);
				expect(headers?.has("conversation_id")).toBe(false);
				expect(headers?.get("x-client-request-id")).toBe(sessionId);

				// Verify sessionId is set in request body as prompt_cache_key
				const body = JSON.parse(decodeCodexRequestBody(init?.body)) as Record<string, unknown>;
				expect(body?.prompt_cache_key).toBe(sessionId);

				return new Response(stream, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		});

		const model: Model<"openai-codex-responses"> = buildModel({
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		});

		const context: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};

		const streamResult = streamOpenAICodexResponses(model, context, {
			apiKey: token,
			sessionId,
			fetch: fetchMock as FetchImpl,
		});
		await streamResult.result();
	});
	it("does not set a caller request ID when sessionId is not provided", async () => {
		using tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;

		const sse = `${[
			`data: ${JSON.stringify({
				type: "response.output_item.added",
				item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
			})}`,
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello" })}`,
			`data: ${JSON.stringify({
				type: "response.output_item.done",
				item: {
					type: "message",
					id: "msg_1",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "Hello" }],
				},
			})}`,
			`data: ${JSON.stringify({
				type: "response.completed",
				response: {
					status: "completed",
					usage: {
						input_tokens: 5,
						output_tokens: 3,
						total_tokens: 8,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			})}`,
		].join("\n\n")}\n\n`;

		const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://api.github.com/repos/openai/codex/releases/latest") {
				return new Response(JSON.stringify({ tag_name: "rust-v0.0.0" }), { status: 200 });
			}
			if (url.startsWith("https://raw.githubusercontent.com/openai/codex/")) {
				return new Response("PROMPT", { status: 200, headers: { etag: '"etag"' } });
			}
			if (url === "https://chatgpt.com/backend-api/codex/responses") {
				const headers = init?.headers instanceof Headers ? init.headers : undefined;
				expect(headers?.has("x-client-request-id")).toBe(false);

				return new Response(sse, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		});

		const model: Model<"openai-codex-responses"> = buildModel({
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		});

		const context: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};

		// No sessionId provided
		const streamResult = streamOpenAICodexResponses(model, context, { apiKey: token, fetch: fetchMock as FetchImpl });
		await streamResult.result();
	});

	it.each(["during handshake", "before request", "during request"] as const)(
		"preserves timeout classification when compaction is aborted %s",
		async phase => {
			using tempDir = TempDir.createSync("@pi-codex-stream-");
			setAgentDir(tempDir.path());
			const controller = new AbortController();
			const timeout = new DOMException("The operation timed out.", "TimeoutError");
			const providerSessionState = new Map<string, ProviderSessionState>();
			const fetchMock = vi.fn<FetchImpl>(() => {
				throw new Error("Aborted compaction must not fall back to SSE");
			});
			class TimeoutWebSocket extends MockWebSocket {
				constructor(url: string, options?: WsOptions) {
					super(url, options);
					if (phase === "during handshake") {
						queueMicrotask(() => controller.abort(timeout));
					} else {
						this.scheduleOpen();
					}
				}

				override send(): void {
					controller.abort(timeout);
				}

				override close(): void {
					super.close();
					this.emit("close", { code: 1000 } as CloseEvent);
				}
			}
			global.WebSocket = TimeoutWebSocket as unknown as typeof WebSocket;
			const model = createCodexTestModel();
			try {
				const error = await (async () => {
					const events = await openCodexCompactionEventStream(
						model,
						{ model: model.id, input: [{ type: "compaction_trigger" }] },
						{
							apiKey: createCodexTestToken(),
							signal: controller.signal,
							fetch: fetchMock,
							sessionId: `compaction-timeout-${phase}`,
							providerSessionState,
						},
					);
					if (phase === "before request") controller.abort(timeout);
					return events.next();
				})().then(
					() => {
						throw new Error("Compaction must reject when its deadline expires");
					},
					(error: unknown) => error,
				);
				expect(AIError.is(AIError.classify(error), AIError.Flag.Timeout)).toBe(true);
				expect(fetchMock).not.toHaveBeenCalled();
			} finally {
				for (const state of providerSessionState.values()) state.close();
			}
		},
	);

	it("snapshots the full websocket request input, not the sent delta", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		const sentRequests: Array<Record<string, unknown>> = [];
		const fetchMock = vi.fn(async () => {
			throw new Error("SSE fallback should not be called");
		});

		class SnapshotWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				this.scheduleOpen();
			}

			override send(data: string): void {
				sentRequests.push(JSON.parse(data) as Record<string, unknown>);
				const responseIndex = sentRequests.length;
				this.emitCodexResponse({
					messageId: `msg_${responseIndex}`,
					responseId: `resp_${responseIndex}`,
					text: `Answer ${responseIndex}`,
					terminalType: "response.completed",
					includeCreated: true,
				});
			}
		}

		global.WebSocket = SnapshotWebSocket as unknown as typeof WebSocket;
		const model: Model<"openai-codex-responses"> = buildModel({
			id: "gpt-6-astra",
			name: "GPT-6 Astra",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			preferWebsockets: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 272000,
			maxTokens: 128000,
		});
		const providerSessionState = new Map<string, ProviderSessionState>();
		const snapshots: CodexRequestSnapshot[] = [];
		const baseOptions = {
			fetch: fetchMock as FetchImpl,
			apiKey: createCodexTestToken(),
			sessionId: "ws-snapshot-session",
			providerSessionState,
			onCodexRequestSnapshot: (snapshot: CodexRequestSnapshot) => snapshots.push(snapshot),
		};
		const startedAt = Date.now();
		const firstContext: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "First question", timestamp: startedAt }],
		};
		const firstResponse = await streamOpenAICodexResponses(model, firstContext, baseOptions).result();
		const secondContext: Context = {
			systemPrompt: firstContext.systemPrompt,
			messages: [
				...firstContext.messages,
				firstResponse,
				{ role: "user", content: "Second question", timestamp: startedAt + 1 },
			],
		};
		await streamOpenAICodexResponses(model, secondContext, baseOptions).result();

		expect(fetchMock).not.toHaveBeenCalled();
		expect(sentRequests).toHaveLength(2);
		expect(snapshots).toHaveLength(2);

		// The wire's second frame is an append delta chained on resp_1; the
		// snapshot must carry the whole request body so a fork can replay it.
		expect(sentRequests[1]?.previous_response_id).toBe("resp_1");
		expect(JSON.stringify(sentRequests[1]?.input)).toContain("Second question");
		expect(JSON.stringify(sentRequests[1]?.input)).not.toContain("First question");
		const secondSnapshotInput = JSON.stringify(snapshots[1]?.input);
		expect(secondSnapshotInput).toContain("First question");
		expect(secondSnapshotInput).toContain("Answer 1");
		expect(secondSnapshotInput).toContain("Second question");
		// The first turn has no append baseline, so its snapshot equals the frame.
		expect(JSON.stringify(snapshots[0]?.input)).toBe(JSON.stringify(sentRequests[0]?.input));
		expect(snapshots[0]?.sessionId).toBe("ws-snapshot-session");
		expect(snapshots[1]?.sessionId).toBe("ws-snapshot-session");
		expect(snapshots[1]?.model).toBe("gpt-6-astra");
	});

	it.each([
		["a pre-response rate_limit_exceeded rejection", "rate_limit_exceeded", false],
		["slow_down interrupts response progress", "slow_down", true],
	] as const)("preserves websocket continuation when %s", async (_case, code, emitPartialResponse) => {
		using tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		const sentRequests: Array<Record<string, unknown>> = [];
		const fetchMock = vi.fn(async () => {
			throw new Error("SSE fallback should not be called");
		});

		class RateLimitedContinuationWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				this.scheduleOpen();
			}

			override send(data: string): void {
				const request = JSON.parse(data) as Record<string, unknown>;
				sentRequests.push(request);
				const requestIndex = sentRequests.length;

				if (requestIndex === 1) {
					this.emitCodexResponse({
						messageId: "msg_1",
						responseId: "resp_1",
						text: "First answer",
						terminalType: "response.completed",
						includeCreated: true,
					});
					return;
				}

				if (requestIndex === 2) {
					expect(request.previous_response_id).toBe("resp_1");
					if (emitPartialResponse) {
						this.sendJson({ type: "response.created", response: { id: "resp_rejected" } });
						this.sendJson({
							type: "response.output_item.added",
							item: {
								type: "message",
								id: "msg_rejected",
								role: "assistant",
								status: "in_progress",
								content: [],
							},
						});
						this.sendJson({ type: "response.content_part.added", part: { type: "output_text", text: "" } });
						this.sendJson({ type: "response.output_text.delta", delta: "Partial answer" });
					}
					this.sendJson({
						type: "error",
						code,
						message:
							"Your request rate increased too quickly. Please reduce the request rate and gradually increase it again.",
					});
					return;
				}

				if (requestIndex === 3) {
					this.emitCodexResponse({
						messageId: "msg_3",
						responseId: "resp_3",
						text: "Second answer",
						terminalType: "response.completed",
						includeCreated: true,
					});
					return;
				}

				throw new Error(`Unexpected websocket request index: ${requestIndex}`);
			}
		}

		global.WebSocket = RateLimitedContinuationWebSocket as unknown as typeof WebSocket;
		const model = createCodexTestModel("https://chatgpt.com/backend-api");
		const providerSessionState = new Map<string, ProviderSessionState>();
		const firstContext: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "First question", timestamp: Date.now() }],
		};
		const options = {
			fetch: fetchMock as FetchImpl,
			apiKey: createCodexTestToken(),
			sessionId: `ws-${code}-continuation-session`,
			providerSessionState,
		};
		const firstResponse = await streamOpenAICodexResponses(model, firstContext, options).result();
		const secondContext: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [
				...firstContext.messages,
				firstResponse,
				{ role: "user", content: "Second question", timestamp: Date.now() + 1 },
			],
		};

		const rejectedResponse = await streamOpenAICodexResponses(model, secondContext, options).result();
		expect(rejectedResponse.stopReason).toBe("error");
		expect(rejectedResponse.errorMessage).toContain(code);
		if (emitPartialResponse) {
			expect(JSON.stringify(rejectedResponse.content)).toContain("Partial answer");
		} else {
			expect(rejectedResponse.content).toHaveLength(0);
		}

		const retriedResponse = await streamOpenAICodexResponses(model, secondContext, options).result();
		expect(retriedResponse.stopReason).toBe("stop");
		expect(fetchMock).not.toHaveBeenCalled();
		expect(sentRequests).toHaveLength(3);
		expect(sentRequests[2]?.previous_response_id).toBe("resp_1");
		const retryInput = sentRequests[2]?.input;
		expect(Array.isArray(retryInput)).toBe(true);
		expect(retryInput).toHaveLength(1);
		expect(JSON.stringify(retryInput)).toContain("Second question");
		expect(JSON.stringify(retryInput)).not.toContain("First answer");
		expect(JSON.stringify(retryInput)).not.toContain("Partial answer");
	});

	it.each(["while the first streams", "in the same tick"])(
		"sends a same-session request started %s over SSE without closing the active websocket",
		async start => {
			using tempDir = TempDir.createSync("@pi-codex-stream-");
			setAgentDir(tempDir.path());
			const token = createCodexTestToken();
			const fetchMock = vi.fn(
				async () =>
					new Response(createStatefulCodexSse("Second over SSE", "resp_second"), {
						status: 200,
						headers: { "content-type": "text/event-stream" },
					}),
			);

			const sockets: HoldingWebSocket[] = [];
			let closeCount = 0;
			const firstSent = Promise.withResolvers<void>();
			class HoldingWebSocket extends MockWebSocket {
				constructor(url: string, options?: { headers?: WsHeaders }) {
					super(url, options);
					sockets.push(this);
					this.scheduleOpen();
				}

				override send(): void {
					if (this !== sockets[0]) {
						this.emitCodexResponse({
							messageId: "msg_other",
							responseId: "resp_other",
							text: "Second over websocket",
						});
						return;
					}
					// Start the response but hold its terminal event, so the first request
					// keeps streaming while the second one arrives.
					this.sendJson({
						type: "response.output_item.added",
						item: { type: "message", id: "msg_first", role: "assistant", status: "in_progress", content: [] },
					});
					this.sendJson({ type: "response.content_part.added", part: { type: "output_text", text: "" } });
					this.sendJson({ type: "response.output_text.delta", delta: "First over websocket" });
					firstSent.resolve();
				}

				override close(): void {
					const wasOpen = this.readyState === MockWebSocket.OPEN;
					closeCount += 1;
					super.close();
					if (wasOpen) setTimeout(() => this.emit("close", { code: 1000 } as unknown as Event), 0);
				}

				finishFirstResponse(): void {
					this.sendJson({
						type: "response.output_item.done",
						item: {
							type: "message",
							id: "msg_first",
							role: "assistant",
							status: "completed",
							content: [{ type: "output_text", text: "First over websocket" }],
						},
					});
					this.sendJson({
						type: "response.done",
						response: { id: "resp_first", status: "completed", usage: DEFAULT_USAGE },
					});
				}
			}
			global.WebSocket = HoldingWebSocket as unknown as typeof WebSocket;

			const model = createCodexTestModel("https://chatgpt.com/backend-api");
			const providerSessionState = new Map<string, ProviderSessionState>();
			const options = {
				fetch: fetchMock as FetchImpl,
				apiKey: token,
				sessionId: "ws-overlap-session",
				providerSessionState,
			};

			const firstResult = streamOpenAICodexResponses(model, createCodexTestContext(), options).result();
			if (start === "while the first streams") await firstSent.promise;
			const secondResult = streamOpenAICodexResponses(model, createCodexTestContext(), options).result();
			await firstSent.promise;
			// The request that lost the socket finishes on its own; then let any close
			// it triggered reach the socket before the held response completes.
			await Promise.race([firstResult, secondResult]);
			await Bun.sleep(5);
			sockets[0]?.finishFirstResponse();
			const results = await Promise.all([firstResult, secondResult]);

			// The socket owner finished on that socket, which nobody closed, and the
			// other request went over SSE instead of opening a replacement socket.
			expect(closeCount).toBe(0);
			for (const result of results) {
				expect(result.stopReason).toBe("stop");
				expect(result.errorMessage).toBeUndefined();
			}
			expect(results.map(result => result.content.find(block => block.type === "text")?.text).sort()).toEqual([
				"First over websocket",
				"Second over SSE",
			]);
			expect(sockets).toHaveLength(1);
			expect(fetchMock).toHaveBeenCalledTimes(1);
			const details = getOpenAICodexTransportDetails(model, {
				sessionId: "ws-overlap-session",
				providerSessionState,
			});
			expect(details.websocketDisabled).toBe(false);
			expect(details.websocketConnected).toBe(true);
		},
	);
	it("binds a forked child's prewarmed socket to the root lineage and rebinds on clear", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;

		const fetchMock = vi.fn(async () => {
			throw new Error("SSE fallback should not be called");
		});

		let constructorCount = 0;
		let sendCount = 0;
		const handshakeHeaders: Array<WsHeaders | undefined> = [];
		class ForkedWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				constructorCount += 1;
				handshakeHeaders.push(options?.headers);
				this.scheduleOpen();
			}

			override send(_data: string): void {
				sendCount += 1;
				this.emitCodexResponse({
					messageId: `msg_${sendCount}`,
					responseId: `resp_${sendCount}`,
					text: `Hello ${sendCount}`,
				});
			}
		}

		global.WebSocket = ForkedWebSocket as unknown as typeof WebSocket;

		const model: Model<"openai-codex-responses"> = buildModel({
			id: "gpt-5.3-codex-spark",
			name: "GPT-5.3 Codex Spark",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			preferWebsockets: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 128000,
		});

		const forkSource = {
			provider: "openai-codex",
			model: model.id,
			baseUrl: model.baseUrl,
			accountId: "acc_test",
			sessionId: "parent-root-session",
			threadId: "parent-root-thread",
			input: [],
		};
		const providerSessionState = new Map<string, ProviderSessionState>();

		// Prewarm with the fork source: the handshake must already project the
		// shared root identity — socket headers are frozen at upgrade.
		await prewarmOpenAICodexResponses(model, {
			apiKey: token,
			sessionId: "child-session",
			providerSessionState,
			codexFork: { source: forkSource },
		});
		const prewarmHeaders = handshakeHeaders[0];
		expect(prewarmHeaders?.["session-id"]).toBe("parent-root-session");
		expect(prewarmHeaders?.["x-codex-parent-thread-id"]).toBe("parent-root-thread");
		expect(prewarmHeaders?.["thread-id"]).toBeDefined();
		expect(prewarmHeaders?.["thread-id"]).not.toBe("parent-root-thread");

		// The first real request under the same fork reuses the warmed socket.
		const firstContext: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "Child turn", timestamp: Date.now() }],
		};
		await streamOpenAICodexResponses(model, firstContext, {
			fetch: fetchMock as FetchImpl,
			apiKey: token,
			sessionId: "child-session",
			providerSessionState,
			codexFork: { source: forkSource },
		}).result();
		expect(constructorCount).toBe(1);
		expect(sendCount).toBe(1);

		// Clearing the fork (e.g. /clear retires the origin) changes the
		// connection-scoped lineage, so the next request must handshake a fresh
		// socket bound to the child's own root.
		await streamOpenAICodexResponses(model, firstContext, {
			fetch: fetchMock as FetchImpl,
			apiKey: token,
			sessionId: "child-session",
			providerSessionState,
		}).result();
		expect(constructorCount).toBe(2);
		expect(sendCount).toBe(2);
		const reboundHeaders = handshakeHeaders[1];
		expect(reboundHeaders?.["session-id"]).toBe("child-session");
		expect(reboundHeaders?.["x-codex-parent-thread-id"]).toBeUndefined();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it.each(["closed", "idle", "token-refresh"] as const)(
		"replays the full transcript instead of a delta when the websocket reconnects (%s)",
		async mode => {
			using tempDir = TempDir.createSync("@pi-codex-stream-");
			setAgentDir(tempDir.path());
			const sockets: MockWebSocket[] = [];
			const sentRequests: Array<Record<string, unknown>> = [];
			const fetchMock = vi.fn(async () => {
				throw new Error("SSE fallback should not be called");
			});
			class ReconnectWebSocket extends MockWebSocket {
				constructor(url: string, options?: WsOptions) {
					super(url, options);
					sockets.push(this);
					this.scheduleOpen();
				}

				override send(data: string): void {
					sentRequests.push(JSON.parse(data) as Record<string, unknown>);
					const index = sentRequests.length;
					this.emitCodexResponse({
						messageId: `msg_${index}`,
						responseId: `resp_${index}`,
						text: `Answer ${index}`,
						terminalType: "response.completed",
						includeCreated: true,
					});
				}
			}
			global.WebSocket = ReconnectWebSocket as unknown as typeof WebSocket;
			const model = createCodexTestModel("https://chatgpt.com/backend-api");
			const providerSessionState = new Map<string, ProviderSessionState>();
			const options = {
				fetch: fetchMock as FetchImpl,
				apiKey: createCodexTestToken(),
				sessionId: `ws-reconnect-${mode}`,
				providerSessionState,
			};
			const context: Context = {
				messages: [{ role: "user", content: "Remember the original question", timestamp: Date.now() }],
			};
			try {
				const first = await streamOpenAICodexResponses(model, context, options).result();
				expect(first.stopReason).toBe("stop");
				context.messages.push(first, { role: "user", content: "Continue", timestamp: Date.now() + 1 });
				if (mode === "closed") {
					sockets[0]!.close();
				} else if (mode === "idle") {
					vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
				} else if (mode === "token-refresh") {
					options.apiKey = options.apiKey.replace("aaa.", "refreshed.");
				}
				const observedPayloads: Array<Record<string, unknown>> = [];
				const second = await streamOpenAICodexResponses(model, context, {
					...options,
					onPayload: payload => {
						observedPayloads.push(structuredClone(payload as Record<string, unknown>));
						return undefined;
					},
				}).result();
				expect(second.stopReason).toBe("stop");
				expect(sockets).toHaveLength(2);
				expect(observedPayloads[0]?.previous_response_id).toBeUndefined();
				expect(sentRequests[1]?.previous_response_id).toBeUndefined();
				const replayedInput = JSON.stringify(sentRequests[1]?.input);
				expect(replayedInput).toContain("Remember the original question");
				expect(replayedInput).toContain("Continue");

				const statsAfterReconnect = getOpenAICodexWebSocketDebugStats(model, options);
				expect(statsAfterReconnect?.fullContextRequests).toBe(2);
				expect(statsAfterReconnect?.deltaRequests).toBe(0);
				expect(statsAfterReconnect?.lastTurn?.request.canAppendBeforeRequest).toBe(false);

				context.messages.push(second, { role: "user", content: "Follow up", timestamp: Date.now() + 2 });
				const third = await streamOpenAICodexResponses(model, context, options).result();
				expect(third.stopReason).toBe("stop");
				expect(sockets).toHaveLength(2);
				expect(sentRequests[2]?.previous_response_id).toBe("resp_2");
				const deltaInput = JSON.stringify(sentRequests[2]?.input);
				expect(deltaInput).toContain("Follow up");
				expect(deltaInput).not.toContain("Remember the original question");
			} finally {
				for (const state of providerSessionState.values()) state.close();
			}
		},
	);

	it.each(["unchanged", "rewritten"] as const)(
		"replays full input when onPayload deletes previous_response_id on a chained websocket turn (%s delta)",
		async deltaMode => {
			using tempDir = TempDir.createSync("@pi-codex-stream-");
			setAgentDir(tempDir.path());
			const sentRequests: Array<Record<string, unknown>> = [];
			class HookDeleteContinuationWebSocket extends MockWebSocket {
				constructor(url: string, options?: WsOptions) {
					super(url, options);
					this.scheduleOpen();
				}

				override send(data: string): void {
					sentRequests.push(JSON.parse(data) as Record<string, unknown>);
					const index = sentRequests.length;
					this.emitCodexResponse({
						messageId: `msg_${index}`,
						responseId: `resp_${index}`,
						text: `Answer ${index}`,
						terminalType: "response.completed",
						includeCreated: true,
					});
				}
			}
			global.WebSocket = HookDeleteContinuationWebSocket as unknown as typeof WebSocket;
			const model = createCodexTestModel("https://chatgpt.com/backend-api");
			const providerSessionState = new Map<string, ProviderSessionState>();
			const options = {
				apiKey: createCodexTestToken(),
				sessionId: "ws-hook-delete-continuation",
				providerSessionState,
			};
			const context: Context = {
				messages: [{ role: "user", content: "Turn one question", timestamp: Date.now() }],
			};
			try {
				const first = await streamOpenAICodexResponses(model, context, options).result();
				context.messages.push(first, { role: "user", content: "Turn two question", timestamp: Date.now() + 1 });
				const second = await streamOpenAICodexResponses(model, context, {
					...options,
					onPayload: payload => {
						const next = { ...(payload as Record<string, unknown>) };
						delete next.previous_response_id;
						if (deltaMode === "rewritten") {
							next.input = [
								...(next.input as unknown[]),
								{ role: "user", content: [{ type: "input_text", text: "Hook appended note" }] },
							];
						}
						return next;
					},
				}).result();
				expect(second.stopReason).toBe("stop");
				expect(sentRequests[1]?.previous_response_id).toBeUndefined();
				const secondInput = JSON.stringify(sentRequests[1]?.input);
				expect(secondInput).toContain("Turn one question");
				expect(secondInput).toContain("Answer 1");
				expect(secondInput).toContain("Turn two question");
				if (deltaMode === "rewritten") expect(secondInput).toContain("Hook appended note");
			} finally {
				for (const state of providerSessionState.values()) state.close();
			}
		},
	);
});
