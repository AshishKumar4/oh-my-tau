/** Anthropic on-demand compaction: prefix-only requests, signed replay and failure fallback. */
import { afterEach, describe, expect, test, vi } from "bun:test";
import {
	type CompactionPreparation,
	compact,
	createCompactionSummaryMessage,
	DEFAULT_COMPACTION_SETTINGS,
	getAnthropicCompactionPayload,
} from "@oh-my-pi/pi-agent-core/compaction";
import * as ai from "@oh-my-pi/pi-ai";
import type { AssistantMessage, Context, Model, SimpleStreamOptions, Usage } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import * as snapcompact from "@oh-my-pi/snapcompact";

const ZERO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const NATIVE_SUMMARY = "## Goal\nAudit the handlers.\n\n## Next Steps\n1. Continue with chunk 11.";

function makeAnthropicModel(overrides: Partial<ModelSpec<"anthropic-messages">> = {}): Model<"anthropic-messages"> {
	return buildModel({
		id: "claude-fable-5",
		name: "Claude Fable 5",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		input: ["text"],
		cost: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		...overrides,
	} as ModelSpec<"anthropic-messages">);
}

function makePreparation(overrides: Partial<CompactionPreparation> = {}): CompactionPreparation {
	return {
		firstKeptEntryId: "kept-1",
		messagesToSummarize: [{ role: "user", content: "long history", timestamp: 1 }],
		turnPrefixMessages: [],
		recentMessages: [
			assistantMessage(makeAnthropicModel(), { content: [{ type: "text", text: "recent" }], timestamp: 2 }),
		],
		isSplitTurn: false,
		tokensBefore: 100_000,
		fileOps: snapcompact.createFileOps(),
		settings: { ...DEFAULT_COMPACTION_SETTINGS },
		...overrides,
	};
}

function assistantMessage(model: Model, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		timestamp: Date.now(),
		provider: model.provider,
		model: model.id,
		api: model.api,
		usage: ZERO_USAGE,
		stopReason: "stop",
		...overrides,
	};
}

/** Records every completion the lane issues and answers with `respond`. */
function recordingCompleteImpl(respond: (ctx: Context, options: SimpleStreamOptions) => AssistantMessage) {
	const calls: Array<{ model: Model; ctx: Context; options: SimpleStreamOptions }> = [];
	const completeImpl = async <TApi extends ai.Api>(model: Model<TApi>, ctx: Context, options: SimpleStreamOptions) => {
		calls.push({ model, ctx, options });
		return respond(ctx, options);
	};
	return { calls, completeImpl };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("compact() Anthropic native lane", () => {
	test("carries signed tool_changes from the response through persistence into replay and recompaction", async () => {
		const model = makeAnthropicModel();
		const toolChanges = [{ type: "tool_addition", tool: { type: "tool_reference", name: "search" } }];
		const { completeImpl } = recordingCompleteImpl(() =>
			assistantMessage(model, {
				providerPayload: {
					type: "anthropicCompaction",
					provider: "anthropic",
					content: NATIVE_SUMMARY,
					signature: "sig_tools",
					toolChanges,
				},
				stopDetails: { type: "compaction" },
			}),
		);

		const result = await compact(makePreparation(), model, "sk-ant-test", undefined, undefined, { completeImpl });
		// The session file stores preserve data as JSON; reading it back must keep the signed records.
		const reloaded: Record<string, unknown> = JSON.parse(JSON.stringify(result.preserveData));
		expect(getAnthropicCompactionPayload(reloaded)).toMatchObject({ signature: "sig_tools", toolChanges });

		// A follow-up compaction re-sends the previous block with its tool changes.
		const followUp = recordingCompleteImpl(() =>
			assistantMessage(model, {
				providerPayload: {
					type: "anthropicCompaction",
					provider: "anthropic",
					content: "second",
					signature: "sig_2",
				},
				stopDetails: { type: "compaction" },
			}),
		);
		await compact(
			makePreparation({
				previousSummary: result.summary,
				previousSummaryTimestamp: new Date(1_500).toISOString(),
				previousPreserveData: reloaded,
			}),
			model,
			"sk-ant-test",
			undefined,
			undefined,
			{ completeImpl: followUp.completeImpl },
		);
		expect(followUp.calls[0]?.ctx.messages[0]).toMatchObject({
			providerPayload: { type: "anthropicCompaction", signature: "sig_tools", toolChanges },
		});

		// Records mangled on disk cannot replay as signed: the summary falls back to its text.
		const mangled = { anthropicCompaction: { ...(reloaded.anthropicCompaction as object), toolChanges: [null] } };
		expect(getAnthropicCompactionPayload(mangled)).toBeUndefined();
	});

	// A prior archive's source text is several times its frames' tokens; sent
	// as text it can outgrow the window the live request fits in.
	test("leads with the host's reading of a prior snapcompact archive, not its source text", async () => {
		const model = makeAnthropicModel();
		const { calls, completeImpl } = recordingCompleteImpl(() =>
			assistantMessage(model, {
				providerPayload: {
					type: "anthropicCompaction",
					provider: "anthropic",
					content: "after archive",
					signature: "sig_archive",
				},
				stopDetails: { type: "compaction" },
			}),
		);
		const archiveText = "ARCHIVE-SOURCE-SENTINEL";
		const frame = { type: "image" as const, data: "iVBORw0KGgo=", mimeType: "image/png" };
		const readers: Model[] = [];
		const preparation = makePreparation({
			previousSummary: "snapcompact lead-in",
			previousSummaryTimestamp: new Date(1).toISOString(),
			previousPreserveData: {
				[snapcompact.PRESERVE_KEY]: {
					frames: [],
					totalChars: archiveText.length,
					truncatedChars: 0,
					text: archiveText,
				},
			},
		});

		await compact(preparation, model, "sk-ant-test", undefined, undefined, {
			completeImpl,
			readPreviousSummary: async reader => {
				readers.push(reader);
				return createCompactionSummaryMessage("snapcompact lead-in", 100_000, new Date(1).toISOString(), {
					blocks: [{ type: "text", text: "HISTORY:" }, frame],
					method: "snapcompact",
				});
			},
		});

		expect(readers).toEqual([model]);
		const lead = calls[0]?.ctx.messages[0];
		expect(lead?.role === "user" ? lead.content : undefined).toEqual([
			{ type: "text", text: "snapcompact lead-in" },
			{ type: "text", text: "HISTORY:" },
			frame,
		]);
		expect(JSON.stringify(calls[0]?.ctx.messages)).not.toContain(archiveText);
	});
});
