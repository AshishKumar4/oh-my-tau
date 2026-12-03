import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { Agent, Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model, Usage } from "@oh-my-pi/pi-ai";
import { resolveHarnessProfile } from "@oh-my-pi/pi-catalog/compat/harness";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

describe("AgentSession session stats", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;
	const model = (): Model => {
		const found = modelRegistry.getAll().find(candidate => candidate.contextWindow && candidate.contextWindow > 0);
		if (!found) throw new Error("Expected a bundled model");
		return found;
	};
	const appendUsage = (manager: SessionManager, target: Model, input: number, overrides: Partial<Usage> = {}) =>
		manager.appendModelUsage(
			{
				purpose: "auto-thinking",
				role: "smol",
				api: target.api,
				provider: target.provider,
				model: target.id,
				stopReason: "stop",
				usage: {
					input,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: input,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: input },
					...overrides,
				},
			},
			{ sessionId: manager.getSessionId(), parentId: manager.getLeafId() },
		);
	const createStatsSession = (manager: SessionManager, target: Model): AgentSession =>
		new AgentSession({
			agent: new Agent({
				initialState: {
					model: target,
					systemPrompt: ["Test"],
					tools: [],
					messages: manager.buildSessionContext().messages,
				},
			}),
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => {
		authStorage.close();
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
	});

	it.each([
		["reset", (manager: SessionManager) => manager.appendResetBoundary()],
		[
			"compaction",
			(manager: SessionManager) => {
				manager.appendMessage({ role: "user", content: "old", timestamp: 1 });
				const kept = manager.appendMessage({ role: "user", content: "kept", timestamp: 2 });
				manager.appendCompaction("summary", undefined, kept, 100);
			},
		],
	] as const)("excludes model usage outside the latest %s window", (_name, boundary) => {
		const target = model();
		const manager = SessionManager.inMemory();
		appendUsage(manager, target, 100);
		boundary(manager);
		appendUsage(manager, target, 7);
		session = createStatsSession(manager, target);

		expect(session.getSessionStats()).toMatchObject({ tokens: { total: 7 }, cost: 7 });
	});

	// Contract: the context figure the status line and pre-prompt compaction read is in the active
	// model's accounting. After a switch the newest report is the previous model's (Claude counts the
	// same transcript ~1.5x what GPT does), so it compacted the new model needlessly or let it overflow.
	it("counts the context locally after a switch until the new model reports its own usage", () => {
		const gpt = getBundledModel("openai", "gpt-5.4");
		const claude = getBundledModel("anthropic", "claude-opus-5-5");
		const report = (from: Model, input: number): AssistantMessage => ({
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: from.api,
			provider: from.provider,
			model: from.id,
			usage: {
				input,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: input,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage({ role: "user", content: "Hello", timestamp: Date.now() });
		sessionManager.appendMessage(report(gpt, 600_000));
		session = createStatsSession(sessionManager, gpt);
		expect(session.getContextUsage()?.tokens).toBe(600_000);

		session.agent.setModel(claude);
		const local = session.getContextUsage()?.tokens ?? 0;
		expect(local).toBeGreaterThan(0);
		expect(local).toBeLessThan(10_000);
		// Judged for a switch back, GPT still reads its own newest report.
		expect(session.getContextUsage({ reader: { model: gpt, tokenizer: new Tokenizer(gpt) } })?.tokens).toBe(600_000);

		const own = report(claude, 700_000);
		sessionManager.appendMessage(own);
		session.agent.appendMessage(own);
		expect(session.getContextUsage()?.tokens).toBe(700_000);
	});

	it("splits prompt-cache hit rate across harness profiles served in one session", () => {
		const fable = getBundledModel("anthropic", "claude-fable-5-1");
		const astra = getBundledModel("openai-codex", "gpt-6-astra");
		expect(resolveHarnessProfile(fable)).toBe("claude-code");
		expect(resolveHarnessProfile(astra)).toBe("codex");

		const served = (target: Model, input: number, cacheRead: number, cacheWrite: number, timestamp: number) => ({
			role: "assistant" as const,
			content: [{ type: "text" as const, text: `turn ${timestamp}` }],
			api: target.api,
			provider: target.provider,
			model: target.id,
			usage: {
				input,
				output: 10,
				cacheRead,
				cacheWrite,
				totalTokens: input + cacheRead + cacheWrite + 10,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop" as const,
			timestamp,
		});

		const manager = SessionManager.inMemory();
		appendUsage(manager, astra, 300, { cacheRead: 200, totalTokens: 500 });
		const agent = new Agent({
			initialState: {
				model: model(),
				systemPrompt: ["Test"],
				tools: [],
				messages: [served(fable, 100, 300, 100, 1), served(fable, 100, 900, 0, 2), served(astra, 100, 200, 200, 3)],
			},
		});
		session = new AgentSession({
			agent,
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});

		const stats = session.getSessionStats();

		expect(stats.promptCacheByHarness).toEqual({
			"claude-code": { requests: 2, input: 200, cacheRead: 1200, cacheWrite: 100, hitPct: 80 },
			codex: { requests: 2, input: 400, cacheRead: 400, cacheWrite: 200, hitPct: 40 },
		});
		expect(Object.keys(stats.promptCacheByHarness ?? {})).toEqual(["claude-code", "codex"]);
		expect(stats.tokens.cacheRead).toBe(1600);
	});
});
