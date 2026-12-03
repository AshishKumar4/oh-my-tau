import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Api, AssistantMessage, ChoiceQuestion, Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { cfgJudgmentAttemptTimeoutMs, cfgModelRoles } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ChainJudge } from "@oh-my-pi/pi-coding-agent/judgment";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { asGlobalFetch } from "./helpers/fetch-mock";

const JEV_PREVIEW = {
	id: "jev-preview",
	name: "JEV Preview",
	api: "typesafe",
	provider: "typesafe",
	baseUrl: "https://judge.example.test/",
	kind: "judge",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
} as Model<Api>;

const OPENROUTER_DECISIONS_URL = "https://decisions.example.test/decisions";
const OPENROUTER_JEV = {
	...JEV_PREVIEW,
	id: "~typesafe/jev-latest",
	api: "openrouter-decisions",
	provider: "openrouter",
	baseUrl: "https://decisions.example.test",
	input: ["text", "image"],
} as Model<Api>;

const LOCAL = getBundledModel("local", "qwen2.5-1.5b");
const ONLINE = getBundledModel("anthropic", "claude-sonnet-4-6");
if (!LOCAL || !ONLINE) throw new Error("Expected bundled local and online judge models");

const ONLINE_BACKUP = { ...ONLINE, id: "claude-sonnet-judge-backup", name: "Judge Backup" } as Model<Api>;

const TIER_QUESTION: ChoiceQuestion<"low" | "high"> = {
	type: "choice",
	instructions: "Choose the reasoning tier.",
	criteria: { low: "simple", high: "complex" },
};

function makeRegistry(models: Model<Api>[], keys: Record<string, string> = {}): ModelRegistry {
	const authStorage = createInMemoryAuthStorage();
	for (const provider in keys) authStorage.keys.setRuntime(provider, keys[provider]!);
	const registry = new ModelRegistry(authStorage, "/nonexistent/judgment-chain-models.yml");
	// Return the supplied fixtures directly; getAvailable's normal auth filtering is intentionally bypassed.
	vi.spyOn(registry, "getAvailable").mockReturnValue(models);
	return registry;
}

/** Native judges on a loopback server; the primary hangs until `recover()`. Attempts get a 200 ms deadline. */
function nativeLoopback({
	hangBody = false,
	delayPrimaryMs = 0,
	configuredFallback = true,
}: { hangBody?: boolean; delayPrimaryMs?: number; configuredFallback?: boolean } = {}) {
	const attempted: string[] = [];
	const started = Promise.withResolvers<void>();
	const pending = Promise.withResolvers<Response>();
	let healthy = false;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(request) {
			const { model } = (await request.json()) as { model: string };
			attempted.push(model);
			if (model === "loopback-primary" && !healthy) {
				started.resolve();
				return hangBody
					? new Response(new ReadableStream(), { headers: { "Content-Type": "application/json" } })
					: pending.promise;
			}
			if (model === "loopback-primary" && delayPrimaryMs > 0) {
				// Exercise the real HTTP/platform deadline, not a simulated timer.
				await Bun.sleep(delayPrimaryMs);
			}
			return Response.json({
				model,
				answers: { level: { type: "choice", choice: "high", probabilities: { low: 0, high: 1 }, confidence: 1 } },
				usage: { input_tokens: 4, output_tokens: 1 },
			});
		},
	});
	const models = ["loopback-primary", "loopback-backup"].map(
		id =>
			({
				...ONLINE,
				id,
				name: id,
				api: "openrouter-decisions",
				provider: "openrouter",
				baseUrl: `http://127.0.0.1:${server.port}`,
				kind: "judge",
				reasoning: false,
				input: ["text", "image"],
			}) as Model,
	);
	const settings = Settings.isolated({
		modelRoles: { judge: "openrouter/loopback-primary" },
		...(configuredFallback ? { "retry.fallbackChains": { judge: ["openrouter/loopback-backup"] } } : {}),
	});
	cfgJudgmentAttemptTimeoutMs.override(settings, 200);
	const registry = makeRegistry(models, { openrouter: "loopback-key" });
	return {
		deps: { settings, registry, purpose: "test", sessionId: "loopback-session" },
		attempted,
		started: started.promise,
		recover: () => {
			healthy = true;
		},
		[Symbol.dispose]() {
			pending.resolve(new Response("fixture stopped", { status: 503 }));
			server.stop(true);
		},
	};
}

function hangNativeSetup(registry: ModelRegistry, stage: "credentials" | "headers") {
	const started = Promise.withResolvers<void>();
	const pending = Promise.withResolvers<undefined>();
	const state: { signal?: AbortSignal } = {};
	if (stage === "credentials") {
		const getApiKey = registry.getApiKey.bind(registry);
		vi.spyOn(registry, "getApiKey").mockImplementation((model, sessionId, options) => {
			if (model.id !== "loopback-primary") return getApiKey(model, sessionId, options);
			state.signal = options?.signal;
			started.resolve();
			return pending.promise;
		});
	} else {
		const resolveHeaders = registry.resolveModelHeaders.bind(registry);
		vi.spyOn(registry, "resolveModelHeaders").mockImplementation((model, signal) => {
			if (model.id !== "loopback-primary") return resolveHeaders(model, signal);
			state.signal = signal;
			started.resolve();
			return pending.promise;
		});
	}
	return {
		started: started.promise,
		state,
		[Symbol.dispose]() {
			pending.resolve(undefined);
		},
	};
}

function reply(model: Model<Api>, text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 3,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 4,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("ChainJudge", () => {
	it.each(["models.noJudge", "models.offline"])(
		"%s prevents foreign judge requests and retains same-provider fallback",
		async key => {
			const settings = Settings.isolated({
				[key]: true,
				modelRoles: { judge: "typesafe/jev-preview" },
			});
			const registry = makeRegistry([JEV_PREVIEW, ONLINE], { typesafe: "ts-key", [ONLINE.provider]: "online-key" });
			const fetch = vi.spyOn(globalThis, "fetch");
			const complete = vi.spyOn(ai, "completeSimple").mockImplementation(async model => reply(model, "level: low"));
			const judge = new ChainJudge({ settings, registry, purpose: "test", sessionModel: ONLINE });

			const result = await judge.judge({ state: "rename a local", questions: { level: TIER_QUESTION } });

			expect(result.answers.level.choice).toBe("low");
			expect(fetch).not.toHaveBeenCalled();
			expect(complete).toHaveBeenCalled();
		},
	);
	it.each([false, true])("tries the lead first and falls back on failure (%s)", async leadFails => {
		const settings = Settings.isolated({ modelRoles: { judge: "typesafe/jev-preview" } });
		const registry = makeRegistry([JEV_PREVIEW, OPENROUTER_JEV], { typesafe: "ts-key", openrouter: "or-key" });
		const urls: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async url => {
				urls.push(String(url));
				if (leadFails && String(url) === OPENROUTER_DECISIONS_URL) {
					return new Response("rejected", { status: 400 });
				}
				return Response.json({
					model: "jev-1.13.0",
					answers: { level: { type: "choice", choice: "high" } },
					usage: { input_tokens: 8, output_tokens: 2 },
				});
			}),
		);
		const onUsage = vi.fn();
		const judge = new ChainJudge({
			settings,
			registry,
			purpose: "test",
			leadModel: "openrouter/~typesafe/jev-latest",
			onUsage,
		});

		expect(judge.primaryModel()?.id).toBe(OPENROUTER_JEV.id);
		const result = await judge.judge({ state: "redesign the scheduler", questions: { level: TIER_QUESTION } });

		expect(result.answers.level.choice).toBe("high");
		expect(urls).toEqual(
			leadFails ? [OPENROUTER_DECISIONS_URL, "https://judge.example.test/v1/systemone"] : [OPENROUTER_DECISIONS_URL],
		);
		expect(onUsage).toHaveBeenCalledTimes(leadFails ? 2 : 1);
		expect(onUsage).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({ model: OPENROUTER_JEV.id, stopReason: leadFails ? "error" : "stop" }),
		);
		if (leadFails) {
			expect(onUsage).toHaveBeenNthCalledWith(
				2,
				expect.objectContaining({ model: JEV_PREVIEW.id, stopReason: "stop" }),
			);
		}
	});

	it("routes the next judgment through an edited role during the existing chain cache window", async () => {
		const settings = Settings.isolated({ modelRoles: { judge: `${ONLINE.provider}/${ONLINE.id}` } });
		const registry = makeRegistry([ONLINE, ONLINE_BACKUP], {
			[ONLINE.provider]: "fixture-key",
			[ONLINE_BACKUP.provider]: "backup-key",
		});
		const attempted: string[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async model => {
			attempted.push(model.id);
			return reply(model, "level: low");
		});
		await new ChainJudge({ settings, registry, purpose: "test" }).judge({
			state: "before",
			questions: { level: TIER_QUESTION },
		});
		cfgModelRoles.override(settings, { judge: `${ONLINE_BACKUP.provider}/${ONLINE_BACKUP.id}` });
		await new ChainJudge({ settings, registry, purpose: "test" }).judge({
			state: "after",
			questions: { level: TIER_QUESTION },
		});
		expect(attempted).toEqual([ONLINE.id, ONLINE_BACKUP.id]);
	});
	it.each(["credentials", "headers"] as const)(
		"fails over when native %s resolution hangs and cancels that attempt",
		async stage => {
			using fixture = nativeLoopback();
			using setup = hangNativeSetup(fixture.deps.registry, stage);
			const result = await new ChainJudge(fixture.deps).judge(
				{ state: "locate the scheduler", questions: { level: TIER_QUESTION } },
				{ signal: AbortSignal.timeout(4_500) },
			);
			expect(result.model).toBe("loopback-backup");
			expect(setup.state.signal?.aborted).toBe(true);
			expect(fixture.attempted).toEqual(["loopback-backup"]);
		},
		7_000,
	);
});
