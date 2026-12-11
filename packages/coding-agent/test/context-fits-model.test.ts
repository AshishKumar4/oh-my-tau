/**
 * Contract: `SessionMaintenance.contextFitsModel(model)` judges the request
 * `model` itself would receive. Native Responses reasoning replays only to the
 * model that produced it, and only while its session replays native history,
 * so a different retry candidate is not charged the active model's replayed
 * reasoning, in the local floor or in the provider usage that carried it, while
 * the producing model still is.
 */
import { afterAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model, ProviderSessionState } from "@oh-my-pi/pi-ai";
import { convertCodexResponsesMessages } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ContextReader } from "@oh-my-pi/pi-coding-agent/session/session-stats";
import { TempDir } from "@oh-my-pi/pi-utils";

const tempDir = TempDir.createSync("@pi-context-fits-");
const authStorage = await AuthStorage.create(":memory:");
afterAll(() => {
	authStorage.close();
	tempDir.removeSync();
});

/** A registry whose catalog rows follow `settings`' window opt-ins. */
function registryFor(settings: Settings): ModelRegistry {
	return new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), { settings });
}

const active = getBundledModel<"openai-codex-responses">("openai-codex", "gpt-6.1-sol");
// Same encoding, another model: it gets the turns re-encoded without their reasoning.
const candidate: Model<"openai-codex-responses"> = {
	...getBundledModel<"openai-codex-responses">("openai-codex", "gpt-6-sol"),
	contextWindow: 2_000,
};
const reasoningItem = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "e".repeat(16_000) };

function responsesTurn(producer: Model, text: string, timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: producer.api,
		provider: producer.provider,
		model: producer.id,
		providerPayload: {
			type: "openaiResponsesHistory",
			provider: producer.provider,
			dt: true,
			items: [reasoningItem, { type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
		},
		usage: {
			input: 0,
			output: 6_000,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 6_000,
			reasoningTokens: 5_000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp,
	};
}

const codexTurn = (text: string, timestamp: number) => responsesTurn(active, text, timestamp);
const user = (content: string, timestamp = 0) => ({ role: "user" as const, content, timestamp });

/** The host members `contextFitsModel` reads; a missing session state replays native history. */
type ContextFitHost = Pick<
	SessionMaintenanceHost,
	| "agent"
	| "settings"
	| "sessionManager"
	| "model"
	| "messages"
	| "nonMessageTokenSource"
	| "getContextUsage"
	| "getContextBreakdown"
	| "convertToLlmForSideRequest"
	| "modelRegistry"
	| "buildDisplaySessionContext"
> & { providerSessionState?: SessionMaintenanceHost["providerSessionState"] };

/**
 * Maintenance over `messages`. Without `usageTokens` there is no provider usage,
 * so the local floor decides (rebuilt history); with it, provider usage anchored
 * to the active model's last request competes, as on the live retry path.
 */
function maintenance(
	messages: AgentMessage[],
	options: {
		usageTokens?: number;
		providerSessionState?: Map<string, ProviderSessionState>;
		/** A report by the reader of its own context: a live conversation it can resume. */
		readerReportTokens?: number;
		sessionManager?: SessionManager;
		settings?: Settings;
		modelRegistry?: ModelRegistry;
	} = {},
): SessionMaintenance {
	const agent = new Agent({ initialState: { model: active, systemPrompt: [], tools: [], messages } });
	const sessionManager = options.sessionManager ?? SessionManager.inMemory();
	const settings = options.settings ?? Settings.isolated({ "compaction.reserveTokens": 200 });
	const host: ContextFitHost = {
		agent,
		settings,
		modelRegistry: options.modelRegistry ?? registryFor(settings),
		model: () => active,
		messages: () => agent.state.messages,
		nonMessageTokenSource: () => ({}),
		providerSessionState: options.providerSessionState,
		sessionManager,
		buildDisplaySessionContext: (model: Model = active) => sessionManager.buildSessionContext({ model }),
		// The usage is the active model's report: another model (`reader`) has none of its own,
		// unless `readerReportTokens` gives it a live conversation of its own.
		getContextUsage: (usage?: { contextWindow?: number; reader?: ContextReader }) => {
			const contextWindow = usage?.contextWindow ?? 0;
			return options.usageTokens === undefined || usage?.reader !== undefined
				? undefined
				: { tokens: options.usageTokens, contextWindow, percent: (options.usageTokens / contextWindow) * 100 };
		},
		getContextBreakdown: (usage?: { contextWindow?: number; reader?: ContextReader }) => {
			const reported = usage?.reader === undefined ? options.usageTokens : options.readerReportTokens;
			if (reported === undefined) return undefined;
			return {
				contextWindow: usage?.contextWindow ?? 0,
				anchored: true,
				usedTokens: reported,
				systemPromptTokens: 0,
				systemToolsTokens: 0,
				systemContextTokens: 0,
				instructionFilesTokens: 0,
				skillsTokens: 0,
				messagesTokens: reported,
			};
		},
		convertToLlmForSideRequest: messages => convertToLlm(messages),
	};
	return new SessionMaintenance(host as SessionMaintenanceHost);
}

describe("SessionMaintenance.contextFitsModel", () => {
	it("fits a candidate whose request drops the active model's replayed reasoning", () => {
		const turn = codexTurn("Important conclusion.", 1);
		expect(convertCodexResponsesMessages(candidate, { messages: [turn] }).some(i => i.type === "reasoning")).toBe(
			false,
		);
		expect(maintenance([turn]).contextFitsModel(candidate)).toBe(true);
		// Control: the producing model replays the 5,000 reasoning tokens, so the same window cannot hold them.
		expect(maintenance([turn]).contextFitsModel({ ...active, contextWindow: 2_000 })).toBe(false);
	});

	it("moves provider usage off the reasoning the active model's request replayed", () => {
		const earlier = codexTurn("Important conclusion.", 1);
		const retained: AgentMessage[] = [
			{ role: "user", content: "Question?", timestamp: 0 },
			earlier,
			{ role: "user", content: "And then?", timestamp: 2 },
		];
		// The active model's last prompt replayed `earlier`'s 5,000 reasoning tokens.
		const usageTokens = 5_100;
		expect(maintenance(retained, { usageTokens }).contextFitsModel(candidate)).toBe(true);
		// Control: the producing model replays them again, so its 2,000 window still cannot hold them.
		expect(maintenance(retained, { usageTokens }).contextFitsModel({ ...active, contextWindow: 2_000 })).toBe(false);
	});

	it("moves provider usage off a replay with no reported reasoning tokens at its signature price", () => {
		const unreported: AssistantMessage = {
			...codexTurn("Important conclusion.", 1),
			content: [
				{ type: "thinking", thinking: "", thinkingSignature: JSON.stringify(reasoningItem) },
				{ type: "text", text: "Important conclusion." },
			],
		};
		delete unreported.usage.reasoningTokens;
		const retained: AgentMessage[] = [
			{ role: "user", content: "Question?", timestamp: 0 },
			unreported,
			{ role: "user", content: "And then?", timestamp: 2 },
		];
		// The active model's last prompt carried the replayed reasoning; locally only its ciphertext prices it.
		const usageTokens = 5_100;
		expect(maintenance(retained, { usageTokens }).contextFitsModel(candidate)).toBe(true);
		expect(maintenance(retained, { usageTokens }).contextFitsModel({ ...active, contextWindow: 2_000 })).toBe(false);
	});

	it("does not charge a candidate whose cold session rebuilds its own reasoning out of the request", () => {
		const copilot = { ...getBundledModel<"openai-responses">("github-copilot", "gpt-5.2"), contextWindow: 2_000 };
		const turn = responsesTurn(copilot, "Important conclusion.", 1);
		// A connection-bound host starts cold until its first response.
		expect(maintenance([turn], { providerSessionState: new Map() }).contextFitsModel(copilot)).toBe(true);
		// Control: a warm session replays the reasoning, which the window cannot hold.
		expect(maintenance([turn]).contextFitsModel(copilot)).toBe(false);
	});

	it("takes a failed turn off the candidate's floor at the candidate's own count", () => {
		// 1,900 tokens of retained text (test counts are bytes/4) overflow the
		// candidate's 1,800-token budget whether or not the failed turn is dropped.
		const retained: AgentMessage = { role: "user", content: "x".repeat(7_600), timestamp: 0 };
		const failed = codexTurn("Partial answer.", 1);
		expect(maintenance([retained, failed]).contextFitsModel(candidate, failed)).toBe(false);
	});

	it("judges a candidate that cannot replay a remote compaction on the history behind it", () => {
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage({ role: "user", content: "x".repeat(16_000), timestamp: 0 });
		const keptId = sessionManager.appendMessage(codexTurn("Compacted answer.", 1));
		const compactionItem = { type: "compaction", encrypted_content: "native-state" };
		sessionManager.appendCompaction("Remote compaction placeholder", undefined, keptId, 4_000, {
			preserveData: {
				openaiRemoteCompaction: { provider: active.provider, replacementHistory: [compactionItem], compactionItem },
			},
		});
		sessionManager.appendMessage({ role: "user", content: "After compaction.", timestamp: 2 });
		const live = sessionManager.buildSessionContext({ model: active }).messages;
		const claude = { ...getBundledModel("anthropic", "claude-sonnet-4-5"), contextWindow: 2_000 };

		// The codex candidate replays the payload: the small live context fits.
		expect(maintenance(live, { sessionManager }).contextFitsModel(candidate)).toBe(true);
		// Claude reads the ~4,000-token history behind it, which its window cannot hold.
		expect(maintenance(live, { sessionManager }).contextFitsModel(claude)).toBe(false);
	});

	it("drops only the failed turn from a candidate's rebuilt history, not an earlier reply sharing its millisecond", () => {
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage({ role: "user", content: "Question?", timestamp: 0 });
		// ~4,000 tokens of earlier reply behind the remote compaction, stamped the same millisecond as the failed turn.
		sessionManager.appendMessage(responsesTurn(active, "x".repeat(16_000), 5));
		const keptId = sessionManager.appendMessage({ role: "user", content: "And then?", timestamp: 6 });
		const compactionItem = { type: "compaction", encrypted_content: "native-state" };
		sessionManager.appendCompaction("Remote compaction placeholder", undefined, keptId, 4_000, {
			preserveData: {
				openaiRemoteCompaction: { provider: active.provider, replacementHistory: [compactionItem], compactionItem },
			},
		});
		const failed: AssistantMessage = { ...responsesTurn(active, "Partial answer.", 5), stopReason: "error" };
		sessionManager.appendMessage(failed);
		// The failed turn is live in the agent; the rebuilt context leaves a trailing error turn out.
		const live = [...sessionManager.buildSessionContext({ model: active }).messages, failed];
		const claude = { ...getBundledModel("anthropic", "claude-sonnet-4-5"), contextWindow: 2_000 };

		expect(maintenance(live, { sessionManager }).contextFitsModel(claude)).toBe(false);
		// Leaving the failed turn out still counts the earlier reply Claude would be sent.
		expect(maintenance(live, { sessionManager }).contextFitsModel(claude, failed)).toBe(false);
	});

	it("counts the snapcompact archive behind a remote compaction as the text a reader of text in place of frames gets", () => {
		// DeepSeek V4.1 Flash cannot replay the remote compaction, so it reads the older archive, as text
		// (catalog `snapcompact-text-archive`).
		const deepseek = { ...getBundledModel("opencode-go", "deepseek-v4.1-flash"), contextWindow: 60_000 };
		const sessionManager = SessionManager.inMemory();
		const archivedId = sessionManager.appendMessage(user("Archived turn."));
		// ~33,000 tokens of kept source behind one frame; the reader takes 60% of its threshold of it.
		const text = "archived history line\n".repeat(6_000);
		const frame = { data: "ZmFrZQ==", mimeType: "image/png", cols: 4, rows: 2, chars: 8 };
		sessionManager.appendCompaction("Archived onto frames.", undefined, archivedId, 40_000, {
			method: "snapcompact",
			preserveData: {
				snapcompact: {
					frames: [frame],
					text,
					textHead: text.slice(0, 100),
					textTail: text.slice(-100),
					totalChars: 216,
					truncatedChars: 0,
				},
			},
		});
		// ~25,000 tokens the remote compaction summarized and the archive's readers still read.
		sessionManager.appendMessage(user("y".repeat(100_000), 1));
		const keptId = sessionManager.appendMessage(user("Kept question.", 2));
		const compactionItem = { type: "compaction", encrypted_content: "native-state" };
		sessionManager.appendCompaction("Remote compaction placeholder", undefined, keptId, 4_000, {
			preserveData: {
				openaiRemoteCompaction: { provider: active.provider, replacementHistory: [compactionItem], compactionItem },
			},
		});
		const live = sessionManager.buildSessionContext({ model: active }).messages;
		expect(maintenance(live, { sessionManager }).contextFitsModel(deepseek)).toBe(false);
		// Control: a reader of the frames fits the same window.
		const claude = { ...getBundledModel("anthropic", "claude-sonnet-4-5"), contextWindow: 60_000 };
		expect(maintenance(live, { sessionManager }).contextFitsModel(claude)).toBe(true);
	});

	it("judges a candidate at the window this session's settings select, not the registry row's", () => {
		// The registry's settings opt the candidate into its extended tier; the
		// session's (a subagent with model thresholds off) keep it standard.
		const modelRegistry = registryFor(
			Settings.isolated({ "compaction.modelThresholds": { "openai/gpt-5.6-terra": 400_000 } }),
		);
		const row = modelRegistry.find("openai", "gpt-5.6-terra");
		const tiers = modelRegistry.contextWindowTiers({ provider: "openai", id: "gpt-5.6-terra" });
		if (!row || !tiers) throw new Error("Expected openai/gpt-5.6-terra with two window tiers");
		expect(row.contextWindow).toBe(tiers.extended);
		// A context between the tiers as the row counts it (test counts are bytes/4): past the
		// standard window, well inside the extended one.
		const contextTokens = Math.floor((tiers.standard + tiers.extended) / 2);
		const retained: AgentMessage[] = [{ role: "user", content: "x".repeat(contextTokens * 4), timestamp: 0 }];
		const fits = (settings: Settings) => maintenance(retained, { settings, modelRegistry }).contextFitsModel(row);

		expect(fits(Settings.isolated({ "compaction.modelThresholdsEnabled": false }))).toBe(false);
		// Control: a session whose own settings select the extended tier holds it.
		expect(fits(Settings.isolated({ extendedContext: true }))).toBe(true);
	});
});

// Contract: a user switch compacts with the current model first exactly when the target, counting
// the context it would read in its own tokenizer, lands over its own compaction point or window.
// Judging the current model's usage against the target's window let a switch land over the
// target's trigger and compact again right after, and let another model's figure (in its own
// units) trigger a compaction the target did not need.
describe("SessionMaintenance.switchCompaction", () => {
	// 10,000 tokens of retained text (test counts are bytes/4).
	const retained: AgentMessage[] = [{ role: "user", content: "x".repeat(40_000), timestamp: 0 }];
	const target = { ...candidate, contextWindow: 100_000 };
	const targetKey = `${target.provider}/${target.id}`;

	it("switches directly when the target holds the context under its compaction point", () => {
		expect(maintenance(retained).switchCompaction(target)).toBeUndefined();
	});

	it("compacts first when the context fits the target's window but crosses its compaction point", () => {
		const settings = Settings.isolated({
			"compaction.reserveTokens": 200,
			"compaction.modelThresholds": { [targetKey]: "f8000" },
		});
		expect(maintenance(retained, { settings }).switchCompaction(target)).toBe("preferred");
		// Control: the active model's own point does not decide for the target.
		const activeOnly = Settings.isolated({
			"compaction.reserveTokens": 200,
			"compaction.modelThresholds": { [`${active.provider}/${active.id}`]: "f8000" },
		});
		expect(maintenance(retained, { settings: activeOnly }).switchCompaction(target)).toBeUndefined();
	});

	it("keeps the current model on a failed pass when the target's window cannot hold the context", () => {
		expect(maintenance(retained).switchCompaction({ ...target, contextWindow: 9_000 })).toBe("required");
	});

	it("does not judge the target on the current model's usage figure", () => {
		// The current model reported 82,000 tokens in its own accounting; the target reads 10,000.
		const usageTokens = 82_000;
		const settings = Settings.isolated({ "compaction.reserveTokens": 200, "compaction.thresholdPercent": 80 });
		expect(maintenance(retained, { usageTokens, settings }).switchCompaction(target)).toBeUndefined();
		// Control: the current model itself is judged on its own figure, over its 80,000 compaction point.
		const self = { ...active, contextWindow: 100_000 };
		expect(maintenance(retained, { usageTokens, settings }).switchCompaction(self)).toBe("preferred");
	});

	it("keeps the current model on a failed pass when a pre-/clear native compaction puts no history behind the target", () => {
		const sessionManager = SessionManager.inMemory();
		const keptId = sessionManager.appendMessage(codexTurn("Compacted answer.", 1));
		const compactionItem = { type: "compaction", encrypted_content: "native-state" };
		sessionManager.appendCompaction("Remote compaction placeholder", undefined, keptId, 4_000, {
			preserveData: {
				openaiRemoteCompaction: { provider: active.provider, replacementHistory: [compactionItem], compactionItem },
			},
		});
		sessionManager.appendResetBoundary();
		sessionManager.appendMessage({ role: "user", content: "x".repeat(16_000), timestamp: 2 });
		const live = sessionManager.buildSessionContext({ model: active }).messages;
		const claude = { ...getBundledModel("anthropic", "claude-sonnet-4-5"), contextWindow: 2_000 };

		// Fresh history past Claude's window: no native boundary to hand off from, so a failed pass keeps the model.
		expect(maintenance(live, { sessionManager }).switchCompaction(claude)).toBe("required");
	});

	it("does not compact first for an agent client whose handoff keeps the history", () => {
		const sessionManager = SessionManager.inMemory();
		// ~2,000 tokens behind a remote compaction agy cannot read: one message its handoff carries whole.
		sessionManager.appendMessage({ role: "user", content: "x".repeat(7_500), timestamp: 0 });
		const keptId = sessionManager.appendMessage(codexTurn("Compacted answer.", 1));
		const compactionItem = { type: "compaction", encrypted_content: "native-state" };
		sessionManager.appendCompaction("Remote compaction placeholder", undefined, keptId, 4_000, {
			preserveData: {
				openaiRemoteCompaction: { provider: active.provider, replacementHistory: [compactionItem], compactionItem },
			},
		});

		const live = sessionManager.buildSessionContext({ model: active }).messages;
		const agy = { ...getBundledModel("antigravity-cli", "gemini-4-neon"), contextWindow: 2_000 };

		expect(maintenance(live, { sessionManager }).switchCompaction(agy)).toBeUndefined();
		// Control: an ordinary target that cannot replay the compaction hands off first.
		const claude = { ...getBundledModel("anthropic", "claude-sonnet-4-5"), contextWindow: 2_000 };
		expect(maintenance(live, { sessionManager }).switchCompaction(claude)).toBe("preferred");
	});
	// Contract: agy with no live conversation is briefed by a handoff of the context it reads. A
	// handoff over its byte budget drops the oldest messages, so the current model prefers to compact
	// first and a summary carries what the brief cannot; a pass that cannot run still switches, since
	// agy reads the rest from history://. A message over the per-message cap is cut, which compacting
	// cannot shorten, so it asks for no pass. A report of agy's own does not prove that conversation
	// is still live.
	describe("a switch onto agy", () => {
		const agy = getBundledModel("antigravity-cli", "gemini-4-neon");
		if (!agy) throw new Error("Expected bundled antigravity-cli/gemini-4-neon");

		/** A stored GPT conversation of `turns` exchanges whose user messages carry `bytes` each. */
		function stored(turns: number, bytes: number): SessionManager {
			const sessionManager = SessionManager.inMemory();
			for (let i = 0; i < turns; i++) {
				sessionManager.appendMessage({ role: "user", content: `${i}: ${"y".repeat(bytes)}`, timestamp: 2 * i });
				sessionManager.appendMessage(codexTurn(`ok ${i}`, 2 * i + 1));
			}
			return sessionManager;
		}
		const live = (sessionManager: SessionManager) => sessionManager.buildSessionContext({ model: active }).messages;

		it("prefers to compact first when the handoff would leave messages out, a report of its own or not", () => {
			const over = stored(40, 6_000);
			expect(maintenance(live(over), { sessionManager: over }).switchCompaction(agy)).toBe("preferred");
			expect(
				maintenance(live(over), { sessionManager: over, readerReportTokens: 60_000 }).switchCompaction(agy),
			).toBe("preferred");
			// Control: a conversation the handoff holds whole needs no pass.
			const fits = stored(6, 6_000);
			expect(maintenance(live(fits), { sessionManager: fits }).switchCompaction(agy)).toBeUndefined();
		});

		it("asks for no pass on a return to agy, which resumes its saved conversation and syncs what it missed", () => {
			const back = stored(40, 6_000);
			back.appendMessage({
				...codexTurn("agy's last turn", 200),
				api: "antigravity-acp",
				provider: "antigravity-cli",
				model: "gemini-4-neon",
				providerPayload: {
					type: "antigravityCli",
					conversationId: "agy-conversation",
					digest: "d",
					textBlocks: 41,
				},
			});
			back.appendMessage({ role: "user", content: "over to GPT", timestamp: 201 });
			back.appendMessage(codexTurn("GPT's turn", 202));
			expect(maintenance(live(back), { sessionManager: back }).switchCompaction(agy)).toBeUndefined();
		});

		it("asks for no pass when the handoff only cuts one long message, which compacting cannot shorten", () => {
			const cut = stored(1, 30_000);
			expect(maintenance(live(cut), { sessionManager: cut }).switchCompaction(agy)).toBeUndefined();
		});

		it("judges the history behind another model's native compaction, which agy reads", () => {
			const sessionManager = stored(40, 6_000);
			const keptId = sessionManager.appendMessage(codexTurn("Compacted answer.", 100));
			const compactionItem = { type: "compaction", encrypted_content: "native-state" };
			sessionManager.appendCompaction("Remote compaction placeholder", undefined, keptId, 4_000, {
				preserveData: {
					openaiRemoteCompaction: {
						provider: active.provider,
						replacementHistory: [compactionItem],
						compactionItem,
					},
				},
			});
			// GPT reads only the compaction; agy reads the 240 KB behind it, which a pass may summarize.
			expect(maintenance(live(sessionManager), { sessionManager }).switchCompaction(agy)).toBe("preferred");
		});
	});

	// Contract: with no report of the target's own, its context is sized as a request is billed —
	// the local count's margin plus per-message framing — so many short messages do not read as fit.
	it("sizes an unanchored context with per-message framing", () => {
		const short: AgentMessage[] = Array.from({ length: 2_000 }, (_, i) => ({
			role: "user",
			content: "ok",
			timestamp: i,
		}));
		const roomy = { ...target, contextWindow: 20_000 };
		// Content alone is ~2,000 tokens; 2,000 messages carry ~32,000 of framing.
		expect(maintenance(short).switchCompaction(roomy)).toBe("required");
		expect(maintenance(short.slice(0, 200)).switchCompaction(roomy)).toBeUndefined();
	});
});
