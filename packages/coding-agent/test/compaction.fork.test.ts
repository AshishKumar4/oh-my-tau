import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	calculateContextTokens,
	compact,
	DEFAULT_COMPACTION_SETTINGS,
	findCutPoint,
	getLastAssistantUsage,
	hasContextTokenUsage,
	prepareCompaction,
} from "@oh-my-pi/pi-agent-core/compaction/compaction";
import type { AssistantMessage, Model, Usage } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type {
	CompactionEntry,
	SessionEntry,
	SessionMessageEntry,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { parseSessionEntries } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { migrateSessionEntries } from "@oh-my-pi/pi-coding-agent/session/session-migrations";
import { e2eApiKey } from "./utilities";

const tokenizer = new Tokenizer();

// ============================================================================
// Test fixtures
// ============================================================================

async function loadLargeSessionEntries(): Promise<SessionEntry[]> {
	const sessionPath = path.join(import.meta.dirname, "fixtures/large-session.jsonl");
	const content = await Bun.file(sessionPath).text();
	const entries = parseSessionEntries(content);
	migrateSessionEntries(entries); // Add id/parentId for v1 fixtures
	return entries.filter((e): e is SessionEntry => e.type !== "session");
}

function createMockUsage(input: number, output: number, cacheRead = 0, cacheWrite = 0): Usage {
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function createUserMessage(text: string): AgentMessage {
	return { role: "user", content: text, timestamp: Date.now() };
}

function createAssistantMessage(text: string, usage?: Usage): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		usage: usage || createMockUsage(100, 50),
		stopReason: "stop",
		timestamp: Date.now(),
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
	};
}

let entryCounter = 0;
let lastId: string | null = null;

function resetEntryCounter() {
	entryCounter = 0;
	lastId = null;
}

// Reset counter before each test to get predictable IDs
beforeEach(() => {
	resetEntryCounter();
});

afterEach(() => {
	vi.restoreAllMocks();
});

function createMessageEntry(message: AgentMessage): SessionMessageEntry {
	const id = `test-id-${entryCounter++}`;
	const entry: SessionMessageEntry = {
		type: "message",
		id,
		parentId: lastId,
		timestamp: new Date().toISOString(),
		message,
	};
	lastId = id;
	return entry;
}

// ============================================================================
// Unit tests
// ============================================================================

describe("Token calculation", () => {
	it("should calculate total context tokens from usage", () => {
		const usage = createMockUsage(1000, 500, 200, 100);
		expect(calculateContextTokens(usage)).toBe(1800);
	});

	it("prefers positive provider context occupancy without accepting an explicit zero", () => {
		const usage = { ...createMockUsage(0, 0, 0, 0), contextTokens: 120_000 };
		expect(calculateContextTokens(usage)).toBe(120_000);
		expect(hasContextTokenUsage(usage)).toBe(true);
		expect(hasContextTokenUsage({ ...usage, contextTokens: 0 })).toBe(false);
	});

	it("preserves total-only provider context without accepting response-only totals", () => {
		const responseOnly = createMockUsage(0, 29, 0, 0);
		expect(hasContextTokenUsage(responseOnly)).toBe(false);
		expect(hasContextTokenUsage({ ...responseOnly, totalTokens: 120_000 })).toBe(true);
	});
});

describe("getLastAssistantUsage", () => {
	// Another model's figure is in its own tokenizer's units: compaction must not size the kept tail
	// or report the context it compacted from in them.
	it("leaves out a newest usage reported by another model than the reader", () => {
		const claude = getBundledModel("anthropic", "claude-opus-5-5");
		const gpt = getBundledModel("openai", "gpt-5.4");
		const turn = (model: Model, input: number): AssistantMessage => ({
			...createAssistantMessage("reply", createMockUsage(input, 50)),
			api: model.api,
			provider: model.provider,
			model: model.id,
		});
		const entries: SessionEntry[] = [
			createMessageEntry(turn(claude, 100)),
			createMessageEntry(createUserMessage("switched")),
			createMessageEntry(turn(gpt, 200)),
		];
		expect(getLastAssistantUsage(entries, new Tokenizer(claude))).toBeUndefined();
		expect(getLastAssistantUsage(entries, new Tokenizer(gpt))?.input).toBe(200);
	});
});

// ============================================================================
// Integration tests with real session data
// ============================================================================

describe("Large session fixture", () => {
	it("should find cut point in large session", async () => {
		const entries = await loadLargeSessionEntries();
		const result = findCutPoint(entries, tokenizer, 0, entries.length, DEFAULT_COMPACTION_SETTINGS.keepRecentTokens);

		// Cut point should be at a message entry (user or assistant)
		expect(entries[result.firstKeptEntryIndex].type).toBe("message");
		const role = (entries[result.firstKeptEntryIndex] as SessionMessageEntry).message.role;
		expect(role === "user" || role === "assistant").toBe(true);
	});
});

// ============================================================================
// LLM integration tests (skipped without API key)
// ============================================================================

describe.skipIf(!e2eApiKey("ANTHROPIC_API_KEY"))("LLM summarization", () => {
	it("should produce valid session after compaction", async () => {
		const entries = await loadLargeSessionEntries();
		const loaded = buildSessionContext(entries);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;

		const preparation = prepareCompaction(entries, DEFAULT_COMPACTION_SETTINGS);

		const compactionResult = await compact(preparation!, model, e2eApiKey("ANTHROPIC_API_KEY")!);

		// Simulate appending compaction to entries by creating a proper entry
		const lastEntry = entries[entries.length - 1];
		const parentId = lastEntry.id;
		const compactionEntry: CompactionEntry = {
			type: "compaction",
			id: "compaction-test-id",
			parentId,
			timestamp: new Date().toISOString(),
			...compactionResult,
		};
		const newEntries = [...entries, compactionEntry];
		const reloaded = buildSessionContext(newEntries);

		// Should have summary + kept messages
		expect(reloaded.messages.length).toBeLessThan(loaded.messages.length);
		expect(reloaded.messages[0].role).toBe("compactionSummary");
		expect((reloaded.messages[0] as any).summary).toContain(compactionResult.summary);

		console.log("Original messages:", loaded.messages.length);
		console.log("After compaction:", reloaded.messages.length);
	}, 60000);
});
