import { asGlobalFetch } from "./helpers/fetch-mock";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context, Model, UserMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { type CompactionMethod } from "@oh-my-pi/pi-coding-agent/session/compaction-methods";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

import { cfgCompactionRemoteEndpoint } from "@oh-my-pi/pi-coding-agent/session/context-settings";

const CONTEXT_WINDOW = 100_000;
const THRESHOLD = 50_000;

function userMessage(text: string): UserMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

function assistantMessage(text: string, model: Model): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: {
			input: 10_000,
			output: 100,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 10_100,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

describe("async speculative compaction", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let model: Model;
	let defaultModel: Model;
	let sessionManager: SessionManager;
	let maintenance: SessionMaintenance;
	let agent: Agent;
	let events: string[];

	function appendSummarizableConversation(): void {
		const text = "conversation ".repeat(8_000);
		sessionManager.appendMessage(userMessage(text));
		sessionManager.appendMessage(assistantMessage("response ".repeat(8_000), model));
		sessionManager.appendMessage(userMessage(text));
		sessionManager.appendMessage(assistantMessage("final response", model));
	}

	let maintenanceSettings: Settings;

	function createMaintenance(
		options: {
			asyncEnabled?: boolean;
			methodOrder?: CompactionMethod[];
			experimental?: boolean;
			recoveryTools?: boolean;
			obfuscateTextForProvider?: (text: string | undefined) => string | undefined;
			obfuscatePreparationForProvider?: <T>(preparation: T) => T;
			convertToLlmForSideRequest?: (messages: AgentMessage[]) => never;
			buildLiveProviderContext?: (summarized: AgentMessage[], retained: AgentMessage[]) => Promise<Context>;
			persistTurnMessagesForMidRunCompaction?: () => Promise<boolean>;
			generateHandoffDocument?: SessionMaintenanceHost["generateHandoffDocument"];
			extensionRunner?: Pick<NonNullable<SessionMaintenanceHost["extensionRunner"]>, "hasHandlers">;
		} = {},
	): SessionMaintenance {
		agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		});
		const settings = Settings.isolated({
			"compaction.enabled": true,
			"compaction.asyncEnabled": options.asyncEnabled ?? true,
			"compaction.methodOrder": options.methodOrder ?? ["soft"],
			"compaction.thresholdPercent": 50,
			"compaction.keepRecentTokens": 1,
			"compaction.autoContinue": false,
			"compaction.experimentalContextManagement": options.experimental ?? false,
		});
		maintenanceSettings = settings;
		const host = {
			agent,
			sessionManager,
			settings,
			modelRegistry,
			extensionRunner: options.extensionRunner,
			sideStreamFn: async () => {
				throw new Error("The compact seam should be used instead of the side stream");
			},
			providerSessionState: new Map(),
			preferWebsockets: () => undefined,
			model: () => model,
			thinkingLevel: () => undefined,
			isDisposed: () => false,
			agentKind: () => "main",
			isStreaming: () => false,
			isGeneratingHandoff: () => false,
			promptGeneration: () => 0,
			hasExperimentalContextRolloverTools: () => options.recoveryTools ?? true,
			queueExperimentalContextNotesReminder: () => events.push("notes-reminder"),
			sessionId: () => sessionManager.getSessionId(),
			messages: () => agent.state.messages,
			baseSystemPrompt: () => ["Test"],
			goalModeState: () => undefined,
			planReferencePath: () => "",
			nonMessageTokenSource: () => ({}),
			memoryBackendSession: () => undefined,
			emitSessionEvent: async (event: { type: string }) => {
				events.push(event.type);
			},
			emitNotice: () => {},
			scheduleAgentContinue: () => {},
			scheduleCompactionContinuation: () => false,
			persistTurnMessagesForMidRunCompaction: options.persistTurnMessagesForMidRunCompaction ?? (async () => false),
			findLastAssistantMessage: () => undefined,
			disconnectFromAgent: () => {},
			reconnectToAgent: () => {},
			drainStrandedQueuedMessages: () => {},
			buildDisplaySessionContext: () => sessionManager.buildSessionContext(),
			replaceMessagesFromSessionContext: (messages: AgentMessage[]) => agent.replaceMessages(messages),
			persistEvalStateContext: () => {},
			convertToLlmForSideRequest:
				options.convertToLlmForSideRequest ?? ((messages: AgentMessage[]) => messages as never),
			buildLiveProviderContext:
				options.buildLiveProviderContext ?? (async (): Promise<Context> => ({ messages: [] })),
			obfuscateTextForProvider: options.obfuscateTextForProvider ?? ((text: string | undefined) => text),
			obfuscatePreparationForProvider:
				options.obfuscatePreparationForProvider ?? (<T>(preparation: T) => preparation),
			getPromptCacheKeyForModel: () => undefined,
			closeCodexProviderSessionsForHistoryRewrite: () => {},
			resetCodexProviderAfterCompaction: () => {},
			resetPlanReference: () => {},
			syncTodoPhasesFromBranch: () => {},
			resetAdvisorRuntimes: () => {},
			rebaseAfterCompaction: () => {},
			recordAnchoredHistoryRewrite: () => {},
			getContextBreakdown: () => undefined,
			getContextUsage: () => undefined,
			shake: async () => ({ modified: false, tokensRemoved: 0 }),
			dropImages: async () => ({ removed: 0 }),
			generateHandoffDocument: options.generateHandoffDocument ?? (async () => undefined),
			removeAssistantMessageFromActiveContext: () => {},
			dropPersistedAssistantTurn: async () => undefined,
			runRecoveryCompactionWithRollback: async () => ({ continuationScheduled: false }),
			parseRetryAfterMsFromError: () => undefined,
			setModelTemporary: async () => {},
			abort: async () => {},
			imageDescriptionModel: () => undefined,
		} as unknown as SessionMaintenanceHost;
		return new SessionMaintenance(host);
	}

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected built-in model");
		defaultModel = { ...bundled, contextWindow: CONTEXT_WINDOW };
		model = defaultModel;
	});

	beforeEach(() => {
		model = defaultModel;
		sessionManager = SessionManager.inMemory();
		events = [];
		appendSummarizableConversation();
		maintenance = createMaintenance();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
	});

	it("continues a retained tool turn after compaction without compacting its old billed context again", async () => {
		sessionManager = SessionManager.inMemory();
		const retained = sessionManager.appendMessage(userMessage("Retained request"));
		const boundary = assistantMessage("Tool result delivered", model);
		boundary.timestamp -= 1_000;
		boundary.usage.input = THRESHOLD + 5_000;
		boundary.usage.totalTokens = boundary.usage.input + boundary.usage.output;
		sessionManager.appendMessage(boundary);
		sessionManager.appendCompaction("Earlier history summarized", undefined, retained, THRESHOLD + 5_000);
		maintenance = createMaintenance({
			asyncEnabled: false,
			persistTurnMessagesForMidRunCompaction: async () => true,
		});
		agent.replaceMessages(sessionManager.buildSessionContext().messages);
		const spy = vi.spyOn(maintenance, "runAutoCompaction");
		await maintenance.maintainContextMidRun(agent.state.messages, undefined, {
			message: boundary,
			toolResults: [],
			willContinue: true,
		});
		expect(spy).not.toHaveBeenCalled();
		expect(agent.state.messages.at(-1)).toEqual(boundary);
	});

	const REMOTE_ENDPOINT = "https://compaction.example.test/openai/v1/chat/completions";

	/** Answers every request to the remote endpoint with `status`; returns the count of those requests. */
	function stubRemoteEndpoint(status: number): () => number {
		// Speculation passes no fetch override, so requestRemoteCompaction uses the global fetch.
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(input => {
				if (String(input) !== REMOTE_ENDPOINT) throw new Error(`Unexpected request to ${String(input)}`);
				return new Response(JSON.stringify({ error: { message: "rejected" } }), {
					status,
					headers: { "content-type": "application/json" },
				});
			}),
		);
		return () => fetchSpy.mock.calls.filter(([input]) => String(input) === REMOTE_ENDPOINT).length;
	}

	function useRemoteEndpoint(generateHandoffDocument: SessionMaintenanceHost["generateHandoffDocument"]): void {
		maintenance = createMaintenance({ methodOrder: ["remote", "handoff"], generateHandoffDocument });
		cfgCompactionRemoteEndpoint.override(maintenanceSettings, REMOTE_ENDPOINT);
		// End on a turn start: a split turn summarizes its prefix through the side stream, which this host rejects.
		sessionManager.appendMessage(userMessage("Continue the task."));
	}

	it.each([404, 400, 403])(
		"drops the remote method for the cycle after the endpoint rejects it with %d",
		async status => {
			const generateHandoffDocument = vi.fn(async () => "## Goal\nContinue from the handoff.\n");
			useRemoteEndpoint(generateHandoffDocument);
			const endpointCalls = stubRemoteEndpoint(status);

			expect(maintenance.deferThresholdCompactionToSpeculation(THRESHOLD + 1_000, CONTEXT_WINDOW)).toBe(true);
			await maintenance.speculationCompletion();
			const rejected = endpointCalls();
			expect(rejected).toBeGreaterThan(0);
			expect(maintenance.speculationState).toBe("idle");

			// The next deferral speculates the next configured method instead of re-sending the request.
			expect(maintenance.deferThresholdCompactionToSpeculation(THRESHOLD + 2_000, CONTEXT_WINDOW)).toBe(true);
			await maintenance.speculationCompletion();
			expect(endpointCalls()).toBe(rejected);
			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			expect(maintenance.speculationState).toBe("armed");

			// The threshold pass commits the handoff without trying the endpoint again.
			await maintenance.runAutoCompaction("threshold", false, { triggerContextTokens: THRESHOLD + 2_000 });
			const entry = sessionManager.getEntries().findLast(item => item.type === "compaction");
			expect(entry?.type === "compaction" ? entry.summary : undefined).toContain("Continue from the handoff.");
			expect(endpointCalls()).toBe(rejected);
		},
	);
});
