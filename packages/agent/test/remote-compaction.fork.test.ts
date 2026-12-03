import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import {
	type CompactionPreparation,
	compact,
	createCustomMessage,
	DEFAULT_COMPACTION_SETTINGS,
	NativeCompactionError,
} from "@oh-my-pi/pi-agent-core/compaction";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { getCompactionV2PreserveData } from "@oh-my-pi/pi-agent-core/compaction/openai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { __resetProxyCache } from "@oh-my-pi/pi-ai/utils/proxy";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import * as piUtils from "@oh-my-pi/pi-utils";

const { isRecord } = piUtils;
const TEST_INSTALLATION_ID = "00000000-0000-4000-8000-000000000001";

beforeEach(() => {
	vi.spyOn(piUtils, "getInstallId").mockReturnValue(TEST_INSTALLATION_ID);
});

afterEach(() => {
	vi.restoreAllMocks();
});

function makeOpenAiModel(overrides: Partial<ModelSpec<"openai-responses">> = {}): Model<"openai-responses"> {
	return buildModel({
		id: "gpt-5",
		name: "GPT-5",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400000,
		maxTokens: 128000,
		...overrides,
	});
}

function sseResponse(events: Array<Record<string, unknown>>): Response {
	const encoder = new TextEncoder();
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const event of events) {
				controller.enqueue(encoder.encode(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`));
			}
			controller.close();
		},
	});
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

// Codex carries native responses-API items on `providerPayload`. The history
// builder reads call ids from there (not the message content blocks), so each
// turn pairs a content `toolCall` (kept by `transformMessages` so the matching
// result survives) with a `providerPayload` function/custom call of the same id.
// `dt: true` appends to the running history; `dt: false` is a full snapshot that
// replaces it.

describe("compact() remote compaction failure handling", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	function makePreparation(): CompactionPreparation {
		return {
			firstKeptEntryId: "kept-1",
			messagesToSummarize: [{ role: "user", content: "long history", timestamp: 1 }],
			turnPrefixMessages: [],
			recentMessages: [{ role: "user", content: "recent", timestamp: 2 }],
			isSplitTurn: false,
			tokensBefore: 100_000,
			fileOps: snapcompact.createFileOps(),
			settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteStreamingV2Enabled: false },
		};
	}

	test("V1 compaction keeps cleaned preserve data rather than restoring foreign native state", async () => {
		const preparation = makePreparation();
		preparation.previousPreserveData = {
			anthropicCompaction: { provider: "anthropic", content: "old summary" },
			sessionHint: "retain",
			openaiRemoteCompaction: {
				provider: "openai",
				replacementHistory: [{ type: "compaction", encrypted_content: "old" }],
				compactionItem: { type: "compaction", encrypted_content: "old" },
			},
		};
		const item = { type: "compaction", encrypted_content: "fresh" };
		const paths: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				paths.push(`${request.method} ${new URL(request.url).pathname}`);
				return Response.json({ output: [item] });
			},
		});
		try {
			const model = makeOpenAiModel({
				baseUrl: `http://127.0.0.1:${server.port}/v1`,
				remoteCompaction: { enabled: true, v2StreamingEnabled: false },
			});
			const result = await compact(preparation, model, "fixture");
			expect(paths).toEqual(["POST /v1/responses/compact"]);
			expect(result.preserveData?.anthropicCompaction).toBeUndefined();
			expect(result.preserveData?.sessionHint).toBe("retain");
			expect(result.preserveData?.openaiRemoteCompaction).toEqual({
				provider: "openai",
				replacementHistory: [item],
				compactionItem: item,
			});
		} finally {
			await server.stop(true);
		}
	});

	test("V2 retains operator text and prior retained turns without treating wire-role context as authorship", async () => {
		const preparation = makePreparation();
		preparation.settings = { ...preparation.settings, remoteStreamingV2Enabled: true };
		preparation.previousSummary = "previous generated summary";
		preparation.messagesToSummarize = [
			{ role: "user", content: "<environment_context>Operator quoting a literal example", timestamp: 1 },
			{ role: "user", content: "generated continuation", attribution: "agent", timestamp: 2 },
			{ role: "user", content: "release skill request", timestamp: 3 },
		];
		const model = makeOpenAiModel({ remoteCompaction: { enabled: true, v2StreamingEnabled: true } });
		let attempt = 0;
		const fetch: FetchImpl = async () =>
			sseResponse([
				{
					type: "response.output_item.done",
					output_index: 0,
					item: { type: "compaction", encrypted_content: `compact-${++attempt}` },
				},
				{
					type: "response.completed",
					response: { usage: { input_tokens: 12, output_tokens: 2, total_tokens: 14 } },
				},
			]);
		const first = await compact(preparation, model, "fixture", undefined, undefined, { fetch });
		const firstHistory = getCompactionV2PreserveData(first.preserveData)?.replacementHistory;
		if (!firstHistory) throw new Error("Expected V2 replacement history");
		const retained = JSON.stringify(firstHistory);
		expect(retained).toContain("Operator quoting a literal example");
		expect(retained).toContain("release skill request");
		expect(retained).not.toContain("generated continuation");
		expect(retained).not.toContain("previous generated summary");
		preparation.previousPreserveData = first.preserveData;
		preparation.previousSummary = first.summary;
		preparation.messagesToSummarize = [{ role: "user", content: "next operator request", timestamp: 4 }];
		preparation.recentMessages = [];
		const next = await compact(preparation, model, "fixture", undefined, undefined, { fetch });
		const nextHistory = getCompactionV2PreserveData(next.preserveData)?.replacementHistory;
		if (!nextHistory) throw new Error("Expected successive replacement history");
		expect(nextHistory.slice(0, firstHistory.length - 1)).toEqual(firstHistory.slice(0, -1));
		expect(JSON.stringify(nextHistory)).toContain("next operator request");
		expect(nextHistory.filter(item => item.type === "compaction")).toEqual([
			{ type: "compaction", encrypted_content: "compact-2" },
		]);
	});

	test.each(["v1", "v2", "codex-v2"])(
		"preserves local summary history when entering native replay (%s)",
		async protocol => {
			const streaming = protocol !== "v1";
			const preparation = makePreparation();
			preparation.previousSummary = "Archived decision: use port 4242.";
			preparation.settings = { ...preparation.settings, remoteStreamingV2Enabled: streaming };
			const baseModel = makeOpenAiModel({
				remoteCompaction: { enabled: true, v2StreamingEnabled: streaming },
			});
			const model: Model =
				protocol === "codex-v2"
					? {
							...baseModel,
							api: "openai-codex-responses",
							provider: "openai-codex",
							baseUrl: "https://chatgpt.example/backend-api",
							preferWebsockets: false,
							remoteCompaction: { enabled: true, api: "openai-codex-responses", v2StreamingEnabled: true },
						}
					: baseModel;
			const requests: Array<{ input: Array<Record<string, unknown>> }> = [];
			const fetchMock: FetchImpl = async (_url, init) => {
				requests.push(JSON.parse(String(init?.body)) as (typeof requests)[number]);
				const item = { type: "compaction", encrypted_content: `history-${requests.length}` };
				return streaming
					? sseResponse([
							{ type: "response.output_item.done", output_index: 0, item },
							{
								type: "response.completed",
								response: { usage: { input_tokens: 100, output_tokens: 1, total_tokens: 101 } },
							},
						])
					: new Response(JSON.stringify({ output: [item] }));
			};
			const first = await compact(preparation, model, "test-key", undefined, undefined, { fetch: fetchMock });
			const firstInput = JSON.stringify(requests[0].input);
			expect(firstInput.match(/Archived decision: use port 4242\./g)).toHaveLength(1);
			expect(firstInput).toContain("long history");
			expect(firstInput).toContain("recent");

			await compact(
				{ ...preparation, previousSummary: first.summary, previousPreserveData: first.preserveData },
				model,
				"test-key",
				undefined,
				undefined,
				{ fetch: fetchMock },
			);
			const secondInput = JSON.stringify(requests[1].input);
			expect(secondInput.match(/history-1/g)).toHaveLength(1);
			expect(secondInput).not.toContain(first.summary);
			expect(secondInput).not.toContain(preparation.previousSummary);
		},
	);

	test.each(["v1", "v2"])("does not dispatch a native request that cannot fit the window (%s)", async protocol => {
		const streaming = protocol === "v2";
		const preparation = makePreparation();
		preparation.settings = { ...preparation.settings, remoteStreamingV2Enabled: streaming };
		preparation.messagesToSummarize = [{ role: "user", content: "re-expanded history ".repeat(4_000), timestamp: 1 }];
		const model: Model = {
			...makeOpenAiModel({ remoteCompaction: { enabled: true, v2StreamingEnabled: streaming } }),
			contextWindow: 2_000,
		};
		const fetchMock = vi.fn<FetchImpl>(async () => {
			throw new Error("native compaction must not reach the network");
		});

		const error = await compact(preparation, model, "test-key", undefined, undefined, { fetch: fetchMock }).catch(
			cause => cause,
		);

		expect(fetchMock).not.toHaveBeenCalled();
		expect(error).toBeInstanceOf(NativeCompactionError);
		// Overflow is deterministic: callers must advance to the next method, not retry.
		const id = AIError.classify(error.cause);
		expect(AIError.is(id, AIError.Flag.ContextOverflow)).toBe(true);
		expect(AIError.retriable(id)).toBe(false);
	});

	test.each([
		{ provider: "openai", fallsBackToV1: true },
		{ provider: "openai-codex", fallsBackToV1: false },
	])("claims a V1 fallback only when V1 runs ($provider)", async ({ provider, fallsBackToV1 }) => {
		const warn = vi.spyOn(piUtils.logger, "warn");
		const preparation = makePreparation();
		preparation.settings = { ...preparation.settings, remoteStreamingV2Enabled: true };
		const baseModel = makeOpenAiModel({ remoteCompaction: { enabled: true, v2StreamingEnabled: true } });
		const model: Model =
			provider === "openai-codex"
				? {
						...baseModel,
						api: "openai-codex-responses",
						provider: "openai-codex",
						baseUrl: "https://chatgpt.example/backend-api",
						preferWebsockets: false,
						remoteCompaction: { enabled: true, api: "openai-codex-responses", v2StreamingEnabled: true },
					}
				: baseModel;
		const requestedUrls: string[] = [];
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			requestedUrls.push(url);
			return url.endsWith("/responses/compact")
				? Response.json({ output: [{ type: "compaction", encrypted_content: "enc-v1" }] })
				: new Response("V2 unavailable", { status: 400, statusText: "Bad Request" });
		};

		await compact(preparation, model, "test-key", undefined, undefined, { fetch: fetchMock }).catch(() => undefined);

		const ranV1 = requestedUrls.some(url => url.endsWith("/responses/compact"));
		const claimedV1 = warn.mock.calls.some(([message]) => message.includes("falling back to V1"));
		expect(ranV1).toBe(fallsBackToV1);
		expect(claimedV1).toBe(ranV1);
	});

	test.each(["v2", "codex-v2"])(
		"retains only user-written turns, as serialized, in V2 replacement history (%s)",
		async protocol => {
			const compactionItem = { type: "compaction", encrypted_content: "enc_v2" };
			const quotedLeadIn = "Previous snapcompact archive source text:\n\nPlease rename this heading in our UI.";
			const imageData = Buffer.from("screenshot").toString("base64");
			const preparation = makePreparation();
			preparation.settings = { ...preparation.settings, remoteStreamingV2Enabled: true };
			preparation.previousSummary = "Archived decision: use port 4242.";
			preparation.messagesToSummarize = [
				{ role: "user", content: "first user request", timestamp: 1 },
				{ role: "developer", content: "harness developer note", timestamp: 2 },
				createCustomMessage("hook", "extension hook note", false, undefined, new Date(3).toISOString()),
				{
					role: "user",
					content: [
						{ type: "text", text: quotedLeadIn },
						{ type: "image", data: imageData, mimeType: "image/png" },
					],
					timestamp: 4,
				},
			];
			const baseModel = makeOpenAiModel({
				input: ["text", "image"],
				remoteCompaction: { enabled: true, v2StreamingEnabled: true },
			});
			const model: Model =
				protocol === "codex-v2"
					? {
							...baseModel,
							api: "openai-codex-responses",
							provider: "openai-codex",
							baseUrl: "https://chatgpt.example/backend-api",
							preferWebsockets: false,
							remoteCompaction: { enabled: true, api: "openai-codex-responses", v2StreamingEnabled: true },
						}
					: baseModel;
			let requestInput: Array<Record<string, unknown>> = [];
			const fetchMock: FetchImpl = async (_url, init) => {
				const body: unknown = JSON.parse(String(init?.body));
				requestInput = isRecord(body) && Array.isArray(body.input) ? body.input.filter(isRecord) : [];
				return sseResponse([
					{ type: "response.output_item.done", output_index: 0, item: compactionItem },
					{
						type: "response.completed",
						response: { usage: { input_tokens: 55, output_tokens: 3, total_tokens: 58 } },
					},
				]);
			};

			const result = await compact(preparation, model, "test-key", undefined, undefined, { fetch: fetchMock });

			const textOf = (item: Record<string, unknown>) =>
				Array.isArray(item.content)
					? item.content.filter(isRecord).map(part => (typeof part.text === "string" ? part.text : ""))
					: [];
			const wireUsers = requestInput.filter(item => item.role === "user");
			// The serializer sends user turns without `type`; the summary is a user-role turn on
			// both transports, and OpenAI also sends developer and hook messages as user-role turns.
			expect(wireUsers.every(item => item.type === undefined)).toBe(true);
			expect(JSON.stringify(wireUsers)).toContain("Archived decision: use port 4242.");
			if (protocol === "v2") expect(JSON.stringify(wireUsers)).toContain("extension hook note");

			const remote = getCompactionV2PreserveData(result.preserveData);
			const retained = remote?.replacementHistory.slice(0, -1) ?? [];
			expect(remote?.replacementHistory.at(-1)).toEqual(compactionItem);
			expect(retained.map(item => textOf(item)[0])).toEqual(["first user request", quotedLeadIn, "recent"]);
			for (const item of retained) expect(wireUsers).toContainEqual(item);
			expect(result.preserveData?.openaiRemoteCompaction).toMatchObject({ retainedImageCount: 1 });
		},
	);
});
