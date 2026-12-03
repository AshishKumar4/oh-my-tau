/**
 * Pre-prompt maintenance with no provider report of the active model's own sizes the context
 * locally: the reader-aware count (the reasoning this model replays included), plus the
 * chat-template framing of each message the request sends.
 *
 * Failure modes if this regresses: a thinking-heavy context goes out over the trigger because the
 * replayed reasoning was not counted; a session full of `!!` runs no request carries compacts
 * because their framing was charged.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { BashExecutionMessage } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { TempDir } from "@oh-my-pi/pi-utils";

function bundled(provider: string, id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected bundled ${provider}/${id}`);
	return model;
}

/** 100k window, 50k trigger. */
const claude: Model = { ...bundled("anthropic", "claude-sonnet-4-5"), contextWindow: 100_000, maxTokens: 8_000 };
const gpt = bundled("openai", "gpt-5.4");

/** A message the session stores. */
type Stored = Parameters<SessionManager["appendMessage"]>[0];

const usage = (output: number): AssistantMessage["usage"] => ({
	input: 100,
	output,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 100 + output,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

/** A Claude turn whose signed reasoning Claude replays natively, billed at its 20k output. */
function claudeThinking(index: number): AssistantMessage {
	return {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: `plan ${index}`, thinkingSignature: `sig-${index}` },
			{ type: "text", text: `answer ${index}` },
		],
		api: claude.api,
		provider: claude.provider,
		model: claude.id,
		usage: usage(20_000),
		stopReason: "stop",
		timestamp: index,
	};
}

describe("pre-prompt sizing without a report of the active model's own", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let live: AgentSession | undefined;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-pre-prompt-sizing-");
		authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await live?.dispose();
		live = undefined;
		authStorage.close();
		AgentStorage.close();
		tempDir.removeSync();
	});

	/** Prompts a Claude session over `history` and reports whether pre-prompt maintenance compacted. */
	async function compactsBeforePrompt(history: Stored[]): Promise<boolean> {
		const sessionManager = SessionManager.inMemory();
		for (const message of history) sessionManager.appendMessage(message);
		const settings = Settings.isolated({ "compaction.methodOrder": ["soft"], "compaction.thresholdPercent": 50 });
		const mock = createMockModel({ handler: { content: ["ok"] } });
		const session = new AgentSession({
			agent: new Agent({
				initialState: {
					model: claude,
					systemPrompt: ["Test"],
					tools: [],
					messages: sessionManager.buildSessionContext().messages,
				},
				convertToLlm,
				streamFn: mock.stream,
			}),
			sessionManager,
			settings,
			modelRegistry: new ModelRegistry(authStorage),
		});
		live = session;
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "summary",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		}));
		const events: AgentSessionEvent["type"][] = [];
		session.subscribe(event => {
			events.push(event.type);
		});
		await session.prompt("next");
		await session.waitForIdle();
		return events.includes("auto_compaction_start");
	}

	it("counts the reasoning Claude replays from its own earlier turns", async () => {
		const history: Stored[] = [{ role: "user", content: "start", timestamp: 0 }];
		for (let i = 1; i <= 3; i++) {
			history.push(claudeThinking(i), { role: "user", content: `more ${i}`, timestamp: i });
		}
		// The newest report is GPT's: no report of Claude's own anchors the context.
		history.push({
			role: "assistant",
			content: [{ type: "text", text: "gpt answer" }],
			api: gpt.api,
			provider: gpt.provider,
			model: gpt.id,
			usage: usage(10),
			stopReason: "stop",
			timestamp: 10,
		});

		expect(await compactsBeforePrompt(history)).toBe(true);
	});

	it("charges no framing for runs no request carries", async () => {
		// 4,000 `!!` runs: their framing alone would read as 64k tokens, over the 50k trigger.
		const runs: BashExecutionMessage[] = Array.from({ length: 4_000 }, (_, i) => ({
			role: "bashExecution",
			command: "true",
			output: "",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			timestamp: i,
			excludeFromContext: true,
		}));

		expect(await compactsBeforePrompt([{ role: "user", content: "start", timestamp: 0 }, ...runs])).toBe(false);
	});
});
