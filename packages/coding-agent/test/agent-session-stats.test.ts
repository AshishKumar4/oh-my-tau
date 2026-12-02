import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool, Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message, Model, Usage, UserMessage } from "@oh-my-pi/pi-ai";
import { resolveHarnessProfile } from "@oh-my-pi/pi-catalog/compat/harness";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { estimateToolSchemaTokens } from "@oh-my-pi/pi-tui/status-line/context-usage";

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

	it("includes non-transcript model usage without inflating message counts", () => {
		const target = model();
		const sessionManager = SessionManager.inMemory();
		appendUsage(sessionManager, target, 11, {
			output: 2,
			cacheRead: 3,
			totalTokens: 16,
			reasoningTokens: 1,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 6 },
		});
		session = createStatsSession(sessionManager, target);

		const stats = session.getSessionStats();

		expect(stats.tokens).toEqual({
			input: 11,
			output: 2,
			reasoning: 1,
			cacheRead: 3,
			cacheWrite: 0,
			total: 16,
		});
		expect(stats.cost).toBe(6);
		expect(stats.totalMessages).toBe(0);
		expect(stats.assistantMessages).toBe(0);
	});

	it("keeps mixed peak and off-peak charges in session and footer totals after resume", async () => {
		const target = modelRegistry.find("deepseek", "deepseek-v4-flash");
		if (!target) throw new Error("Expected bundled DeepSeek Flash");
		using tempDir = TempDir.createSync("@omp-session-mixed-cost-");
		const manager = SessionManager.create(tempDir.path(), tempDir.path());
		manager.appendMessage({ role: "user", content: "First request", timestamp: 1 });
		for (const [timestamp, inputCost, outputCost] of [
			[Date.parse("2026-09-10T03:59:59Z"), 0.3, 1.2],
			[Date.parse("2026-09-10T04:00:00Z"), 0.15, 0.6],
		]) {
			manager.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "Recorded response" }],
				api: target.api,
				provider: target.provider,
				model: target.id,
				timestamp,
				stopReason: "stop",
				usage: {
					input: 1_000_000,
					output: 1_000_000,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2_000_000,
					cost: {
						input: inputCost,
						output: outputCost,
						cacheRead: 0,
						cacheWrite: 0,
						total: inputCost + outputCost,
					},
				},
			});
		}
		session = createStatsSession(manager, target);
		expect(session.getSessionStats().cost).toBeCloseTo(2.25, 8);
		// This is the production status line's cumulative usage aggregator.
		expect(manager.getUsageStatistics().cost).toBeCloseTo(2.25, 8);
		await manager.flush();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected persisted session file");
		await session.dispose();
		session = undefined;
		await manager.close();

		const resumed = await SessionManager.open(file, undefined, undefined, {
			initialCwd: tempDir.path(),
			suppressBreadcrumb: true,
		});
		session = createStatsSession(resumed, target);
		try {
			expect(session.getSessionStats().cost).toBeCloseTo(2.25, 8);
			expect(resumed.getUsageStatistics()).toMatchObject({
				input: 2_000_000,
				output: 2_000_000,
				cost: 2.25,
			});
		} finally {
			await session.dispose();
			session = undefined;
			await resumed.close();
		}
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

	it("preserves authoritative provider occupancy above the local transcript estimate", () => {
		const model = modelRegistry.getAll().find(candidate => candidate.contextWindow && candidate.contextWindow > 0);
		if (!model?.contextWindow) {
			throw new Error("Expected bundled model with a context window");
		}

		const userMessage: UserMessage = {
			role: "user",
			content: "Hello",
			timestamp: Date.now(),
		};
		const assistantMessage: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 120_000,
				output: 2,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 120_002,
				cost: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					total: 0,
				},
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};

		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [userMessage, assistantMessage],
			},
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});

		const directUsage = session.getContextUsage();
		const stats = session.getSessionStats();

		expect(directUsage).toEqual({
			tokens: 120_000,
			contextWindow: model.contextWindow,
			percent: (120_000 / model.contextWindow) * 100,
		});
		expect(stats.contextUsage).toEqual(directUsage);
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

	it("treats persisted assistant messages without usage as zero-cost history", async () => {
		const model = modelRegistry.getAll().find(candidate => candidate.contextWindow && candidate.contextWindow > 0);
		if (!model) {
			throw new Error("Expected bundled model with a context window");
		}

		using tempDir = TempDir.createSync("@omp-session-stats-");
		const sessionFile = `${tempDir.path()}/repro.jsonl`;
		await Bun.write(
			sessionFile,
			[
				{
					type: "session",
					version: 3,
					id: "00000000-0000-4000-8000-000000000001",
					timestamp: "2026-01-01T00:00:00.000Z",
					cwd: tempDir.path(),
				},
				{
					type: "message",
					id: "u1",
					parentId: null,
					timestamp: "2026-01-01T00:00:01.000Z",
					message: { role: "user", content: "Initial question", timestamp: 1 },
				},
				{
					type: "message",
					id: "a1",
					parentId: "u1",
					timestamp: "2026-01-01T00:00:02.000Z",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "Prior answer" }],
						timestamp: 2,
					},
				},
			]
				.map(entry => JSON.stringify(entry))
				.join("\n"),
		);
		const sessionManager = await SessionManager.open(sessionFile, undefined, undefined, {
			initialCwd: tempDir.path(),
			suppressBreadcrumb: true,
		});
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: sessionManager.buildSessionContext().messages,
			},
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});

		const stats = session.getSessionStats();

		expect(stats.assistantMessages).toBe(1);
		expect(stats.tokens).toEqual({
			input: 0,
			output: 0,
			reasoning: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
		});
		expect(stats.cost).toBe(0);

		const lifecycleEvents: string[] = [];
		const agentEnd = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "turn_start" || event.type === "agent_end") lifecycleEvents.push(event.type);
			if (event.type === "agent_end") agentEnd.resolve();
		});
		agent.emitExternalEvent({ type: "turn_start" });
		agent.emitExternalEvent({ type: "agent_end", messages: [] });
		await agentEnd.promise;

		expect(lifecycleEvents).toEqual(["turn_start", "agent_end"]);
	});

	it("reconstructs persisted and active tool-loop context when provider prompt usage is unavailable", async () => {
		const model = modelRegistry.getAll().find(candidate => candidate.contextWindow && candidate.contextWindow > 0);
		if (!model?.contextWindow) {
			throw new Error("Expected bundled model with a context window");
		}

		const outputOnlyUsage = {
			input: 0,
			output: 29,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 29,
			cost: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				total: 0,
			},
		};
		const messages: Message[] = [
			{
				role: "user",
				content: "Map the repository architecture before making changes.",
				timestamp: 1,
			},
			{
				role: "assistant",
				content: [
					{ type: "text", text: "I will inspect the relevant files." },
					{
						type: "toolCall",
						id: "read-architecture",
						name: "read",
						arguments: { path: "docs/architecture.md" },
					},
				],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: outputOnlyUsage,
				stopReason: "toolUse",
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "read-architecture",
				toolName: "read",
				content: [{ type: "text", text: "architecture findings\n".repeat(2_000) }],
				isError: false,
				timestamp: 3,
			},
			{
				role: "assistant",
				content: [{ type: "text", text: "Done." }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: outputOnlyUsage,
				contextSnapshot: { promptTokens: 29, nonMessageTokens: 0 },
				stopReason: "stop",
				timestamp: 4,
			},
		];
		for (const persistMessages of [true, false]) {
			const sessionManager = SessionManager.inMemory();
			if (persistMessages) {
				for (const message of messages) {
					sessionManager.appendMessage(message);
				}
			}
			const agent = new Agent({
				initialState: {
					model,
					systemPrompt: ["Test"],
					tools: [],
					messages,
				},
			});
			const candidateSession = new AgentSession({
				agent,
				sessionManager,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry,
			});

			expect(candidateSession.getContextUsage()?.tokens).toBeGreaterThan(1_000);
			await candidateSession.dispose();
		}
	});

	it("aggregates provider credits and concrete routed models", () => {
		const model = modelRegistry.getAll().find(candidate => candidate.contextWindow && candidate.contextWindow > 0);
		if (!model) throw new Error("Expected a bundled model");

		const usage = {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const messages: Message[] = [
			{
				role: "assistant",
				content: [{ type: "text", text: "first" }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				upstreamModel: "claude-opus-4-6",
				usage: { ...usage, credits: { cost: 2.5, committedCost: 2, acuCost: 0.25 } },
				stopReason: "stop",
				timestamp: 1,
			},
			{
				role: "assistant",
				content: [{ type: "text", text: "second" }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				upstreamModel: "claude-opus-4-6",
				usage: { ...usage, credits: { cost: 1.5, committedCost: 1, acuCost: 0.75 } },
				stopReason: "stop",
				timestamp: 2,
			},
			{
				role: "assistant",
				content: [{ type: "text", text: "third" }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				upstreamModel: "swe-1-7-medium",
				usage,
				stopReason: "stop",
				timestamp: 3,
			},
		];
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages },
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});

		const stats = session.getSessionStats();
		expect(stats.credits).toEqual({ cost: 4, committedCost: 3, acuCost: 1 });
		expect(stats.routedModels).toEqual({
			"claude-opus-4-6": 2,
			"swe-1-7-medium": 1,
		});
	});

	it("counts failed edits by the kind the engine recorded", () => {
		const result = (toolName: string, isError: boolean, details?: object, timestamp = 1): Message => ({
			role: "toolResult",
			toolCallId: `call-${timestamp}`,
			toolName,
			content: [{ type: "text", text: "result" }],
			details,
			isError,
			timestamp,
		});
		const messages: Message[] = [
			result("edit", true, { diff: "", errorKind: "unseen_lines" }, 1),
			result("edit", true, { diff: "", errorKind: "stale_tag" }, 2),
			result("edit", true, { diff: "", errorKind: "unseen_lines" }, 3),
			// Written before edits recorded a kind.
			result("edit", true, undefined, 4),
			result("edit", false, { diff: "+1|x" }, 5),
			result("bash", true, { errorKind: "parse" }, 6),
		];
		session = new AgentSession({
			agent: new Agent({ initialState: { model: model(), systemPrompt: ["Test"], tools: [], messages } }),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});

		expect(session.getSessionStats().editRejections).toEqual({ unseen_lines: 2, stale_tag: 1 });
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

	it("drops anchored tool schemas after switching to a model that defers them", () => {
		const inlineModel = { ...model(), toolSchemasInContext: true };
		const deferredModel: Model = { ...inlineModel, toolSchemasInContext: false };
		const tool: AgentTool = {
			name: "mcp__catalog__search",
			label: "Search",
			description: "Search account records with detailed filters. ".repeat(2_000),
			parameters: type("object"),
			execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
		};
		const agent = new Agent({ initialState: { model: inlineModel, systemPrompt: ["Test"], tools: [tool] } });
		const schemaTokens = estimateToolSchemaTokens(agent.state.tools, agent.tokenizer);
		const promptTokens = schemaTokens + 1_000;
		const messages: Message[] = [
			{ role: "user", content: "Look up the account.", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "text", text: "Found it." }],
				api: inlineModel.api,
				provider: inlineModel.provider,
				model: inlineModel.id,
				usage: {
					input: promptTokens,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: promptTokens,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				contextSnapshot: { promptTokens, nonMessageTokens: schemaTokens, toolSchemaTokens: schemaTokens },
				stopReason: "stop",
				timestamp: 2,
			},
		];
		const sessionManager = SessionManager.inMemory();
		for (const message of messages) sessionManager.appendMessage(message);
		agent.replaceMessages(messages);
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});
		const inlineTokens = session.getContextUsage()?.tokens ?? 0;

		agent.setModel(deferredModel);

		expect(inlineTokens).toBeGreaterThanOrEqual(promptTokens);
		expect(session.getContextUsage()?.tokens).toBe(inlineTokens - schemaTokens);
	});
});
