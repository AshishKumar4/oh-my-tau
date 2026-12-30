/**
 * Every compaction keeps the user's own words it ends: chosen from the branch when it commits, sent with the summary
 * until the next compaction replaces them, never added to.
 */
import { describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { convertMessageToLlm, createCompactionSummaryMessage } from "@oh-my-pi/pi-agent-core/compaction";
import type { Message, Model } from "@oh-my-pi/pi-ai";
import { buildResponsesInput } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { localMinute } from "@oh-my-pi/pi-coding-agent/session/time-window";
import { USER_WORDS_VERDICT_TYPE } from "@oh-my-pi/pi-coding-agent/session/user-words";
import * as snapcompact from "@oh-my-pi/snapcompact";
import {
	archiveResult,
	assistant,
	compactions,
	pinnedModel,
	stubSummary,
	useSnapcompactSessions,
} from "./helpers/t-agent-session-6";

const harness = useSnapcompactSessions();
const OPUS = pinnedModel("anthropic", "claude-opus-5-5", 1_000_000);
const PASTE = `PASTE-HEAD ${"x".repeat(5000)} PASTE-TAIL`;

function sessionWith(
	model: Model,
	settings: Record<string, unknown>,
	build: (manager: SessionManager) => void,
	agentKind: "main" | "sub" = "main",
) {
	const sessionManager = SessionManager.inMemory();
	build(sessionManager);
	return harness.create(
		model,
		{ "compaction.methodOrder": ["soft"], "compaction.keepRecentTokens": 1, ...settings },
		{ sessionManager, agentKind },
	);
}

function say(manager: SessionManager, model: Model, text: string, extra: object = {}): string {
	const id = manager.appendMessage({ role: "user", content: text, timestamp: Date.now(), ...extra });
	manager.appendMessage(assistant(model, `noted: ${text.slice(0, 20)}`));
	return id;
}

/** The text the model reads of the session's compaction summary. */
function summaryText(session: AgentSession): string {
	const summary = session.buildDisplaySessionContext().messages.find(message => message.role === "compactionSummary");
	return JSON.stringify(convertToLlm(summary ? [summary] : []));
}

function entryTime(manager: SessionManager, id: string): string {
	const entry = manager.getEntries().find((candidate: SessionEntry) => candidate.id === id);
	if (!entry) throw new Error(`no entry ${id}`);
	return localMinute(Date.parse(entry.timestamp));
}

describe("the user's own words a compaction keeps", () => {
	it("keeps what the user wrote before the kept tail, word for word and dated, and nothing else", async () => {
		const ids: Record<string, string> = {};
		const session = sessionWith(OPUS, { "compaction.keepRecentTokens": 40 }, manager => {
			say(manager, OPUS, "FORGOTTEN-BEFORE-CLEAR");
			manager.appendResetBoundary();
			ids.rule = say(manager, OPUS, "RULE: deploy only on fridays");
			say(manager, OPUS, "PARENT-STEER", { attribution: "agent" });
			say(manager, OPUS, "AUTO-CONTINUE", { synthetic: true });
			say(manager, OPUS, "SUPERVISOR-VOICE", { sentBy: "supervisor-session" });
			manager.appendCustomMessageEntry("irc:incoming", "IRC-NOTE", true, undefined, "agent");
			ids.status = say(manager, OPUS, "STATUS? how are things going");
			manager.appendCustomEntry(USER_WORDS_VERDICT_TYPE, { entry: ids.status, keep: false });
			ids.paste = say(manager, OPUS, PASTE);
			say(manager, OPUS, "KEPT-TAIL-REQUEST");
		});
		stubSummary();

		await session.compact();

		const text = summaryText(session);
		expect(text).toContain(`[${entryTime(session.sessionManager, ids.rule)}]\\nRULE: deploy only on fridays`);
		for (const absent of [
			"FORGOTTEN-BEFORE-CLEAR",
			"PARENT-STEER",
			"AUTO-CONTINUE",
			"SUPERVISOR-VOICE",
			"IRC-NOTE",
			"STATUS?",
		]) {
			expect(text).not.toContain(absent);
		}
		// What the kept tail still sends is not repeated.
		const [compaction] = compactions(session);
		const branch = session.sessionManager.getBranch();
		const keptWords = branch
			.slice(branch.findIndex(entry => entry.id === compaction?.firstKeptEntryId))
			.flatMap(entry => (entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : []));
		expect(keptWords).toContain("KEPT-TAIL-REQUEST");
		for (const words of keptWords) expect(text).not.toContain(JSON.stringify(words).slice(1, -1));
		// The status request is left out and counted; a long paste keeps both ends and points to the whole message.
		expect(text).toContain("left out (1)");
		expect(text).toContain("PASTE-HEAD");
		expect(text).toContain("PASTE-TAIL");
		expect(text).not.toContain("x".repeat(3000));
		expect(text).toContain(`conversation?entry=${ids.paste}`);
		expect(text.indexOf("RULE:")).toBeLessThan(text.indexOf("PASTE-HEAD"));
	});

	it("sends the same block until the next compaction, which chooses it anew in its place", async () => {
		const ids: Record<string, string> = {};
		const session = sessionWith(OPUS, {}, manager => {
			ids.rule = say(manager, OPUS, "RULE-ONE: keep the public API");
			say(manager, OPUS, "FILLER-ONE");
		});
		stubSummary();
		await session.compact();
		const first = summaryText(session);
		expect(first).toContain("RULE-ONE");

		// A verdict written after the compaction changes nothing it sends.
		session.sessionManager.appendCustomEntry(USER_WORDS_VERDICT_TYPE, { entry: ids.rule, keep: false });
		say(session.sessionManager, OPUS, "RULE-TWO: no new dependencies");
		expect(summaryText(session)).toBe(first);

		say(session.sessionManager, OPUS, "FILLER-TWO");
		await session.compact();
		const second = summaryText(session);
		const context = JSON.stringify(convertToLlm(session.buildDisplaySessionContext().messages));
		expect(compactions(session)).toHaveLength(2);
		expect(second).toContain("RULE-TWO");
		// The verdict counts from the next compaction on; the earlier block is gone, not appended to.
		expect(context).not.toContain("RULE-ONE");
		expect(context.split("<user-words>")).toHaveLength(2);
	});

	it("holds the newest words within its budget and points to the older ones", async () => {
		const model = pinnedModel("anthropic", "claude-opus-5-5", 200_000);
		const session = sessionWith(model, { "compaction.userWordsTokens": 1_000 }, manager => {
			for (let i = 0; i < 60; i++) say(manager, model, `WORDS-${String(i).padStart(2, "0")} ${"y".repeat(200)}`);
		});
		stubSummary();

		await session.compact();

		const block = compactions(session).at(-1)?.userWords ?? "";
		expect(block).toContain("WORDS-58");
		expect(block).not.toContain("WORDS-00");
		// About four characters a token: the whole block stays within the budget, the next older message not fitting.
		expect(block.length).toBeLessThanOrEqual(4_000);
		expect(block.length).toBeGreaterThan(3_500);
		expect(block).toMatch(/conversation\?until=\d{4}-\d\d-\d\dT/);
	});

	it("keeps the words beside a snapcompact archive whatever frames the reader gets", async () => {
		const session = sessionWith(OPUS, { "compaction.methodOrder": ["snapcompact"] }, manager => {
			say(manager, OPUS, "SNAP-RULE: never force-push main");
			// Long replies the archive replaces, so it reduces the context.
			for (let i = 0; i < 20; i++) manager.appendMessage(assistant(OPUS, `work ${i} ${"z".repeat(4000)}`));
			say(manager, OPUS, "SNAP-FILLER");
		});
		vi.spyOn(snapcompact, "compact").mockImplementation(async preparation =>
			archiveResult(preparation.firstKeptEntryId, 3),
		);

		await session.compact(undefined, { mode: "snapcompact" });

		// One frame fits the reader's budget; the words do not depend on frames.
		const context = session.sessionManager.buildSessionContext({ maxFrameDataBytes: 8 });
		expect(JSON.stringify(convertToLlm(context.messages))).toContain("SNAP-RULE: never force-push main");
		const textOnly: Model = { ...OPUS, input: ["text"] };
		const read = await session.convertMessagesToLlm(context.messages, undefined, textOnly);
		expect(JSON.stringify(read)).toContain("SNAP-RULE: never force-push main");
	});

	it("is not kept by a subagent, whose requests come from its parent", async () => {
		const session = sessionWith(
			OPUS,
			{},
			manager => {
				say(manager, OPUS, "SUBAGENT-ASSIGNMENT");
				say(manager, OPUS, "SUBAGENT-FILLER");
			},
			"sub",
		);
		stubSummary();

		await session.compact();

		expect(compactions(session)).toHaveLength(1);
		expect(compactions(session)[0]?.userWords).toBeUndefined();
		expect(summaryText(session)).not.toContain("<user-words>");
	});

	it("rides after OpenAI's replacement history, which keeps no user message of its own", () => {
		const gpt = getBundledModel("openai", "gpt-5.4");
		if (!gpt) throw new Error("Expected bundled openai/gpt-5.4");
		const compactionItem = { type: "compaction", encrypted_content: "opaque" };
		const summary: AgentMessage = createCompactionSummaryMessage("placeholder", 1000, new Date(0).toISOString(), {
			providerPayload: { type: "openaiResponsesHistory", provider: gpt.provider, items: [compactionItem] },
			retainedPrompts: [{ type: "text", text: "<user-words>OPENAI-RULE</user-words>" }],
		});
		const converted = convertMessageToLlm(summary);
		if (!converted) throw new Error("Expected the summary to reach the model");
		const next: Message = { role: "user", content: "next question", timestamp: 1 };
		const input = buildResponsesInput({
			model: gpt,
			context: { messages: [converted, next] },
			strictResponsesPairing: true,
			supportsImageDetailOriginal: true,
			nativeHistory: { replay: true, filterReasoning: false },
		});
		const text = JSON.stringify(input);
		expect(text.indexOf("opaque")).toBeLessThan(text.indexOf("OPENAI-RULE"));
		expect(text.indexOf("OPENAI-RULE")).toBeLessThan(text.indexOf("next question"));
		expect(text).not.toContain("placeholder");
	});
});
