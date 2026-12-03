import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import type { AssistantMessage, AssistantMessageEvent, SimpleStreamOptions, Usage } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import {
	type CacheBridgeCompactor,
	type CacheBridgeOutcome,
	CacheWarmer,
	type CacheWarmerDeps,
	type CacheWarmingRefreshEnd,
	type CacheWarmingRefreshStart,
	type CacheWarmingStrategy,
	type CacheWarmStream,
	capCacheWarmingMode,
	type PromptCacheChange,
	resolveBridgeCompactionThreshold,
} from "../src/session/cache-warmer";

const SHORT_DELAY_MS = 4.5 * 60_000; // 90% of the 300s short tier
// 90% of the 3600s long tier
const PROMPT_TOKENS = 100_000;

function makeModel(): Model {
	return buildModel({
		id: "claude-sonnet-5",
		name: "Claude Sonnet 5",
		api: "anthropic-messages",
		provider: "anthropic",
		// The official endpoint is what enables the 1h tier for OAuth seats.
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		input: ["text"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		promptCache: { short: 300, long: 3600 },
		contextWindow: 200_000,
		maxTokens: 8_192,
	});
}

function makeUsage(tokens: Partial<Pick<Usage, "cacheRead" | "cacheWrite" | "output" | "cttl">>): Usage {
	const usage: Usage = {
		input: 1,
		output: tokens.output ?? 0,
		cacheRead: tokens.cacheRead ?? 0,
		cacheWrite: tokens.cacheWrite ?? 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		...(tokens.cttl ? { cttl: tokens.cttl } : {}),
	};
	usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
	return usage;
}

function makeMessage(usage: Usage, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return {
		role: "assistant",
		timestamp: Date.now(),
		content: [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-5",
		usage,
		stopReason,
	};
}

type ReplayScript =
	/** Envelope carries `usage`, then the model starts generating (the warmer cuts it off). */
	| { kind: "generate"; usage: Usage }
	/** The replay completes without generating (e.g. a one-token cap on a non-thinking model). */
	| { kind: "done"; usage: Usage }
	/** A refresh stays in flight until its run is cancelled. */
	| { kind: "pending"; usage: Usage }
	/** The provider rejects the replay. */
	| { kind: "error" };

interface ReplayRecord {
	options?: SimpleStreamOptions;
	/** Event types the warmer actually consumed before it stopped reading. */
	consumed: AssistantMessageEvent["type"][];
	cutOff: boolean;
}

/** A provider event stream that honors the replay's abort signal like a real stream. */
function scriptedStream(script: ReplayScript, record: ReplayRecord): CacheWarmStream {
	const signal = record.options?.signal;
	const events: AssistantMessageEvent[] = [];
	let final: AssistantMessage;
	if (script.kind === "error") {
		final = makeMessage(makeUsage({}), "error");
		events.push({ type: "error", reason: "error", error: final });
	} else {
		const partial = makeMessage(script.usage);
		events.push({ type: "start", partial });
		if (script.kind === "generate") {
			events.push({ type: "thinking_start", contentIndex: 0, partial });
			events.push({ type: "thinking_delta", contentIndex: 0, delta: "more thinking", partial });
		}
		final = script.kind === "done" ? partial : makeMessage(script.usage, "aborted");
		if (script.kind === "done") events.push({ type: "done", reason: "stop", message: final });
	}
	return {
		async *[Symbol.asyncIterator]() {
			try {
				for (const event of events) {
					if (signal?.aborted) return;
					record.consumed.push(event.type);
					yield event;
				}
				if (script.kind === "pending" && !signal?.aborted) {
					const aborted = Promise.withResolvers<void>();
					signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
					await aborted.promise;
				}
			} finally {
				record.cutOff = signal?.aborted === true;
			}
		},
		result: () => Promise.resolve(final),
	};
}

interface Harness {
	warmer: CacheWarmer;
	replays: ReplayRecord[];
	script: ReplayScript;
	promptTokens: number;
	mode: "off" | "streaming" | "idle";
	current: boolean;
	warmed: Array<{ message: AssistantMessage; extensionOverride: boolean }>;
	refreshes: Array<({ type: "start" } & CacheWarmingRefreshStart) | ({ type: "end" } & CacheWarmingRefreshEnd)>;
}

function harness(overrides: Partial<CacheWarmerDeps> = {}): Harness {
	const state: Omit<Harness, "warmer"> = {
		replays: [],
		script: { kind: "generate", usage: makeUsage({ cacheRead: PROMPT_TOKENS }) },
		promptTokens: PROMPT_TOKENS,
		mode: "idle",
		current: true,
		warmed: [],
		refreshes: [],
	};
	const warmer = new CacheWarmer({
		stream: (_model, _context, options) => {
			const record: ReplayRecord = { options, consumed: [], cutOff: false };
			state.replays.push(record);
			return scriptedStream(state.script, record);
		},
		getPromptTokens: () => state.promptTokens,
		getMode: () => state.mode,
		...overrides,
	});
	warmer.onWarmed = (message, extensionOverride) => {
		state.warmed.push({ message, extensionOverride });
	};
	warmer.onRefreshStart = refresh => state.refreshes.push({ type: "start", ...refresh });
	warmer.onRefreshEnd = refresh => state.refreshes.push({ type: "end", ...refresh });
	return Object.assign(state, { warmer });
}

/** Drains pending promise continuations after firing fake timers (no real time). */
async function drain(): Promise<void> {
	for (let i = 0; i < 100; i++) await Promise.resolve();
}

/** The conversation change the warmer sees once a test marks its context stale. */
function change(h: Harness): PromptCacheChange | undefined {
	return h.current ? undefined : { kind: "history" };
}

function start(h: Harness, options: SimpleStreamOptions = {}, model = makeModel()): void {
	h.warmer.start({ model, context: { messages: [] }, options }, () => change(h));
}

async function advance(ms: number): Promise<void> {
	vi.advanceTimersByTime(ms);
	await drain();
}

describe("cache warming scheduling math", () => {
	test("a session cap lowers the configured mode but never raises it", () => {
		expect(capCacheWarmingMode("idle", "streaming")).toBe("streaming");
		expect(capCacheWarmingMode("streaming", "idle")).toBe("streaming");
		expect(capCacheWarmingMode("off", "streaming")).toBe("off");
	});

	test("bridges with compaction from the lower of the window share and the token cap", () => {
		expect(resolveBridgeCompactionThreshold(200_000, 60, 150_000)).toBe(120_000);
		expect(resolveBridgeCompactionThreshold(1_000_000, 60, 150_000)).toBe(150_000);
		expect(resolveBridgeCompactionThreshold(0, 60, 150_000)).toBe(150_000);
	});
});

/** Usage the provider billed `dollars` for. */
function billed(tokens: Parameters<typeof makeUsage>[0], dollars: number): Usage {
	const usage = makeUsage(tokens);
	usage.cost.total = dollars;
	return usage;
}

function bridge(
	outcome: CacheBridgeOutcome,
	compactions: number[],
	overrides: Partial<CacheBridgeCompactor> = {},
): CacheBridgeCompactor {
	return {
		strategy: () => "auto",
		thresholdTokens: () => 50_000,
		estimate: () => ({ summaryTokens: 5_000, keptTokens: 20_000 }),
		compact: async () => {
			compactions.push(Date.now());
			return outcome;
		},
		...overrides,
	};
}

describe("cache warmer rent and buy-out", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		delete process.env.PI_CACHE_RETENTION;
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	test("never compacts a prompt under the threshold or under the keepalive strategy", async () => {
		for (const overrides of [
			{ thresholdTokens: () => PROMPT_TOKENS + 1 },
			{ strategy: (): CacheWarmingStrategy => "keepalive" },
		]) {
			const compactions: number[] = [];
			const h = harness({ bridge: bridge("armed", compactions, overrides) });
			h.script = { kind: "done", usage: billed({ cacheRead: PROMPT_TOKENS }, 0.1) };
			start(h);
			for (let refresh = 0; refresh < 5; refresh++) await advance(SHORT_DELAY_MS);
			expect(compactions).toEqual([]);
			// Expire ($0.345) is the only buy-out: refreshes at $0, $0.10, $0.20, $0.30 spent.
			expect(h.replays).toHaveLength(4);
			expect(h.warmer.status.reason).toBe("refresh spend reached the cost of losing the cache");
		}
	});
});
