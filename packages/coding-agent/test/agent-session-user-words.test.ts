/**
 * Every compaction keeps the user's own words it ends: chosen from the branch when it commits, sent as a message of its
 * own where the compaction stands, until the next compaction replaces it, never added to.
 */
import { describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import {
	convertMessageToLlm,
	createCompactionSummaryMessage,
	createUserWordsMessage,
	USER_WORDS_MESSAGE_TYPE,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildResponsesInput } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { userWordsOf } from "@oh-my-pi/pi-coding-agent/session/conversation";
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
	manager.appendMessage(assistant(model, "noted"));
	return id;
}

/** The context the session sends, as its messages. */
function context(session: AgentSession): AgentMessage[] {
	return session.buildDisplaySessionContext().messages;
}

/** Where the block of the user's words stands in the session's context; -1 when it holds none. */
function blockAt(session: AgentSession): number {
	return context(session).findIndex(
		message => message.role === "custom" && message.customType === USER_WORDS_MESSAGE_TYPE,
	);
}

/** The block as the model reads it. */
function blockText(session: AgentSession): string {
	const block = context(session)[blockAt(session)];
	return block ? JSON.stringify(convertToLlm([block])) : "";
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
			say(manager, OPUS, "TEMPLATE-EXPANSION of /review", { authored: "/review auth" });
			manager.appendCustomMessageEntry("irc:incoming", "IRC-NOTE", true, undefined, "agent");
			ids.status = say(manager, OPUS, "STATUS? how are things going");
			manager.appendCustomEntry(USER_WORDS_VERDICT_TYPE, { entry: ids.status, keep: false });
			ids.paste = say(manager, OPUS, PASTE);
			say(manager, OPUS, "KEPT-TAIL-REQUEST");
		});
		stubSummary();

		await session.compact();

		const text = blockText(session);
		expect(text).toContain(`[${entryTime(session.sessionManager, ids.rule)}]\\nRULE: deploy only on fridays`);
		// What the user typed, not what a template made of it.
		expect(text).toContain("/review auth");
		for (const absent of [
			"FORGOTTEN-BEFORE-CLEAR",
			"PARENT-STEER",
			"AUTO-CONTINUE",
			"SUPERVISOR-VOICE",
			"TEMPLATE-EXPANSION",
			"IRC-NOTE",
			"STATUS?",
		]) {
			expect(text).not.toContain(absent);
		}
		// The status request is left out and counted; a long paste keeps both ends and points to the whole message.
		expect(text).toContain("left out (1)");
		expect(text).toContain("PASTE-HEAD");
		expect(text).toContain("PASTE-TAIL");
		expect(text).not.toContain("x".repeat(3000));
		expect(text).toContain(`session://${session.sessionManager.getSessionId()}/conversation?entry=${ids.paste}`);
		expect(text.indexOf("RULE:")).toBeLessThan(text.indexOf("PASTE-HEAD"));
		// What the kept tail still sends is not repeated, and the block stands after it.
		const [compaction] = compactions(session);
		const branch = session.sessionManager.getBranch();
		const keptWords = branch
			.slice(branch.findIndex(entry => entry.id === compaction?.firstKeptEntryId))
			.flatMap(entry => (entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : []));
		expect(keptWords).toContain("KEPT-TAIL-REQUEST");
		for (const words of keptWords) expect(text).not.toContain(JSON.stringify(words).slice(1, -1));
		const sent = context(session);
		expect(blockAt(session)).toBe(sent.length - 1);
		expect(JSON.stringify(sent.slice(0, blockAt(session)))).toContain("KEPT-TAIL-REQUEST");
	});

	it("brings the agent's own newest answers to the user, dated, and only counts its answers to notices", async () => {
		const ids: Record<string, string> = {};
		const session = sessionWith(OPUS, {}, manager => {
			manager.appendMessage({ role: "user", content: "RULE-A: stage first", timestamp: Date.now() });
			ids.claimA = manager.appendMessage(assistant(OPUS, "CLAIM-A: staging is deployed"));
			manager.appendCustomMessageEntry("async-result", "job 7 finished", false, undefined, "agent");
			manager.appendMessage(assistant(OPUS, "NOTICE-REPLY: job 7 is done"));
			manager.appendMessage({ role: "user", content: "RULE-B: run the tests", timestamp: Date.now() });
			ids.claimB = manager.appendMessage(assistant(OPUS, "CLAIM-B: all tests pass"));
			say(manager, OPUS, "KEPT-TAIL-REQUEST");
		});
		stubSummary();

		await session.compact();

		const block = compactions(session).at(-1)?.userWords ?? "";
		expect(block).toContain(`[${entryTime(session.sessionManager, ids.claimA)}] your answer`);
		expect(block).toContain("CLAIM-A: staging is deployed");
		expect(block).toContain("CLAIM-B: all tests pass");
		expect(block).not.toContain("NOTICE-REPLY");
		// Oldest first, each answer after the words it answered.
		const order = ["RULE-A", "CLAIM-A", "RULE-B", "CLAIM-B"].map(text => block.indexOf(text));
		expect(order).toEqual(order.toSorted((a, b) => a - b));
	});

	it("keeps the user's words first: the answers take what the words leave, and a floor of their own", async () => {
		const model = pinnedModel("anthropic", "claude-opus-5-5", 200_000);
		const build = (manager: SessionManager, exchanges: number) => {
			for (let i = 0; i < exchanges; i++) {
				const n = String(i).padStart(2, "0");
				manager.appendMessage({
					role: "user",
					content: `WORDS-${n} ${"keep it ".repeat(10)}`,
					timestamp: Date.now(),
				});
				manager.appendMessage(assistant(model, `ANSWER-${n} ${"did it ".repeat(300)}`));
			}
			say(manager, model, "KEPT-TAIL-REQUEST");
		};
		const many = sessionWith(model, { "compaction.userWordsTokens": 2_000 }, manager => build(manager, 60));
		const few = sessionWith(model, { "compaction.userWordsTokens": 2_000 }, manager => build(manager, 3));
		stubSummary();

		await many.compact();
		await few.compact();

		const crowded = compactions(many).at(-1)?.userWords ?? "";
		const answered = [...crowded.matchAll(/ANSWER-(\d\d)/g)].map(match => Number(match[1]));
		const words = [...crowded.matchAll(/WORDS-(\d\d)/g)].map(match => Number(match[1]));
		// The newest answers hold their floor; the user's words reach further back than they do.
		expect(answered).toContain(59);
		expect(answered.length).toBeGreaterThan(0);
		expect(Math.min(...words)).toBeLessThan(Math.min(...answered));
		expect(many.agent.tokenizer.countTokens(crowded)).toBeLessThanOrEqual(2_000);
		// With room left by the words, every answer comes.
		const roomy = compactions(few).at(-1)?.userWords ?? "";
		for (const n of ["00", "01", "02"]) expect(roomy).toContain(`ANSWER-${n}`);
	});

	it("cuts a quote to its start and end and keeps the words after it, a fence ending only at a mark as long", async () => {
		const own = `OWN-START ${"because the deploy broke twice ".repeat(40)}OWN-END`;
		// A four-backtick quote holding a three-backtick one: the inner marks do not end it.
		const doc = `DOC-HEAD\n\`\`\`ts\n${"const inner = 1;\n".repeat(200)}\`\`\`\n${"more of the file\n".repeat(200)}DOC-TAIL`;
		const ids: Record<string, string> = {};
		const session = sessionWith(OPUS, {}, manager => {
			ids.quoted = say(manager, OPUS, `look at this:\n\`\`\`\`md\n${doc}\n\`\`\`\`\n${own}`);
			say(manager, OPUS, "FILLER");
		});
		stubSummary();

		await session.compact();

		const block = compactions(session).at(-1)?.userWords ?? "";
		expect(block).toContain(own);
		expect(block).toContain("look at this:");
		expect(block).toContain("DOC-HEAD");
		expect(block).toContain("DOC-TAIL");
		expect(block).not.toContain("const inner = 1;\n".repeat(80));
		expect(block).not.toContain("more of the file\n".repeat(80));
		expect(block).toContain(`conversation?entry=${ids.quoted}`);
	});

	it("keeps the user's answer to a long question, cutting the question first", async () => {
		const question = `QUESTION-HEAD ${"which of the listed options should the migration take, given the constraints above? ".repeat(80)}QUESTION-TAIL`;
		const session = sessionWith(OPUS, { "compaction.userWordsTokens": 1_000 }, manager => {
			say(manager, OPUS, "RULE-ONE: run the tests before each commit");
			manager.appendMessage({
				...assistant(OPUS, "Asking."),
				content: [{ type: "toolCall", id: "ask-1", name: "ask", arguments: { questions: [{ question }] } }],
				stopReason: "toolUse",
			});
			manager.appendMessage({
				role: "toolResult",
				toolCallId: "ask-1",
				toolName: "ask",
				content: [{ type: "text", text: "ANSWER-TEXT: take the second option" }],
				details: { answers: [{ question, answer: "ANSWER-TEXT: take the second option" }] },
				isError: false,
				timestamp: Date.now(),
			});
			say(manager, OPUS, "FILLER");
		});
		stubSummary();

		await session.compact();

		const block = compactions(session).at(-1)?.userWords ?? "";
		expect(block).toContain("ANSWER-TEXT: take the second option");
		expect(block).toContain("QUESTION-HEAD");
		expect(block).not.toContain(question);
		expect(block).toContain("RULE-ONE");
	});

	it("keeps the answers to several long questions apart from the questions, which are cut first", async () => {
		const long = (tag: string) =>
			`${tag}-HEAD ${"which of the listed options fits best, given all the constraints? ".repeat(60)}${tag}-TAIL`;
		const session = sessionWith(OPUS, { "compaction.userWordsTokens": 1_000 }, manager => {
			manager.appendMessage({
				...assistant(OPUS, "Asking."),
				content: [
					{
						type: "toolCall",
						id: "ask-2",
						name: "ask",
						arguments: { questions: [{ question: long("FIRST") }, { question: long("SECOND") }] },
					},
				],
				stopReason: "toolUse",
			});
			manager.appendMessage({
				role: "toolResult",
				toolCallId: "ask-2",
				toolName: "ask",
				content: [{ type: "text", text: "answered" }],
				details: {
					answers: [
						{ question: long("FIRST"), answer: "ANSWER-ONE: the second option" },
						{ question: long("SECOND"), answer: "ANSWER-TWO: none of them" },
					],
				},
				isError: false,
				timestamp: Date.now(),
			});
			say(manager, OPUS, "FILLER");
		});
		stubSummary();

		await session.compact();

		const block = compactions(session).at(-1)?.userWords ?? "";
		expect(block).toContain("1. ANSWER-ONE: the second option\n2. ANSWER-TWO: none of them");
		expect(block).toContain("FIRST-HEAD");
		expect(block).not.toContain(long("FIRST"));
		expect(block).not.toContain(long("SECOND"));
	});

	it.each([1_000, 20_000])(
		"keeps the rules around a pasted file whose fences leave most of it outside them, at a budget of %d",
		async budget => {
			const sections = Array.from(
				{ length: 18 },
				(_, i) =>
					`## Section ${i}\n${"The service reads its queue and writes the result back. ".repeat(100)}\n\`\`\`ts\n${"await queue.read();\n".repeat(40)}\`\`\`\n`,
			);
			const file = `# DESIGN-NOTES\n${sections.join("")}FILE-END`;
			expect(file.length).toBeGreaterThan(100_000);
			const session = sessionWith(OPUS, { "compaction.userWordsTokens": budget }, manager => {
				say(manager, OPUS, "RULE-ONE: run the tests before each commit");
				say(manager, OPUS, file);
				say(manager, OPUS, "RULE-TWO: never push to main");
				say(manager, OPUS, "FILLER");
			});
			stubSummary();

			await session.compact();

			const block = compactions(session).at(-1)?.userWords ?? "";
			expect(block).toContain("RULE-ONE");
			expect(block).toContain("RULE-TWO");
			expect(block).toContain("DESIGN-NOTES");
			expect(session.agent.tokenizer.countTokens(block)).toBeLessThanOrEqual(budget);
		},
	);

	it("quotes the rest of a message after a ``` mark left open, as markdown does", async () => {
		const ids: Record<string, string> = {};
		const session = sessionWith(OPUS, {}, manager => {
			ids.open = say(manager, OPUS, `why does this fail?\n\`\`\`\nTRACE-HEAD ${"at frame\n".repeat(900)}TRACE-TAIL`);
			say(manager, OPUS, "FILLER");
		});
		stubSummary();

		await session.compact();

		const block = compactions(session).at(-1)?.userWords ?? "";
		expect(block).toContain("why does this fail?");
		expect(block).toContain("TRACE-HEAD");
		expect(block).toContain("TRACE-TAIL");
		expect(block).not.toContain("at frame\n".repeat(200));
		expect(block).toContain(`conversation?entry=${ids.open}`);
	});

	it("stands where its compaction stands: after the results that answer the kept calls, before what came later", async () => {
		const session = sessionWith(OPUS, {}, manager => {
			say(manager, OPUS, "RULE-POSITION");
			say(manager, OPUS, "FILLER");
			// A call the compaction keeps; its result lands after it.
			manager.appendMessage({
				...assistant(OPUS, ""),
				content: [{ type: "toolCall", id: "late", name: "read", arguments: { path: "a" } }],
				stopReason: "toolUse",
			});
		});
		stubSummary();
		await session.compact();
		const manager = session.sessionManager;
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "late",
			toolName: "read",
			content: [{ type: "text", text: "LATE-RESULT" }],
			isError: false,
			timestamp: Date.now(),
		});
		// Typed while the compaction ran: older than it, after it in the journal.
		manager.appendMessage({ role: "user", content: "QUEUED-EARLIER", timestamp: 1 });

		const sent = context(session).map(message => JSON.stringify(message));
		const block = blockAt(session);
		expect(sent[block]).toContain("RULE-POSITION");
		expect(sent.findIndex(message => message.includes("LATE-RESULT"))).toBe(block - 1);
		expect(sent.findIndex(message => message.includes("QUEUED-EARLIER"))).toBe(block + 1);
	});

	it("sends the same block until the next compaction, which chooses it anew in its place", async () => {
		const ids: Record<string, string> = {};
		const session = sessionWith(OPUS, {}, manager => {
			ids.rule = say(manager, OPUS, "RULE-ONE: keep the public API");
			say(manager, OPUS, "FILLER-ONE");
		});
		stubSummary();
		await session.compact();
		const first = blockText(session);
		expect(first).toContain("RULE-ONE");

		// A verdict written after the compaction changes nothing it sends.
		session.sessionManager.appendCustomEntry(USER_WORDS_VERDICT_TYPE, { entry: ids.rule, keep: false });
		say(session.sessionManager, OPUS, "RULE-TWO: no new dependencies");
		expect(blockText(session)).toBe(first);

		say(session.sessionManager, OPUS, "FILLER-TWO");
		await session.compact();
		const second = blockText(session);
		const sent = JSON.stringify(convertToLlm(context(session)));
		expect(compactions(session)).toHaveLength(2);
		expect(second).toContain("RULE-TWO");
		// The verdict counts from the next compaction on; the earlier block is gone, not appended to.
		expect(sent).not.toContain("RULE-ONE");
		expect(sent.split("<user-words>")).toHaveLength(2);
	});

	it("holds the newest words within its budget, as the model's tokenizer counts them, and points to the older ones", async () => {
		const model = pinnedModel("anthropic", "claude-opus-5-5", 200_000);
		// Dense text: a character is about a token, so a budget of four characters a token would be four times over.
		const session = sessionWith(model, { "compaction.userWordsTokens": 600 }, manager => {
			for (let i = 0; i < 60; i++)
				say(manager, model, `WORDS-${String(i).padStart(2, "0")} ${"漢字の文".repeat(15)}`);
		});
		stubSummary();

		await session.compact();

		const block = compactions(session).at(-1)?.userWords ?? "";
		expect(block).toContain("WORDS-58");
		expect(block).not.toContain("WORDS-00");
		expect(session.agent.tokenizer.countTokens(block)).toBeLessThanOrEqual(600);
		expect(session.agent.tokenizer.countTokens(block)).toBeGreaterThan(400);
		expect(block).toMatch(/conversation\?until=\d{4}-\d\d-\d\dT/);
	});

	it("fits the model a switch compacts for, which reads the block", async () => {
		// 2% of a 100k window: 2,000 tokens, where the active 1M window allows the whole setting.
		const reader = pinnedModel("anthropic", "claude-opus-5-5", 100_000);
		const session = sessionWith(OPUS, {}, manager => {
			for (let i = 0; i < 60; i++) say(manager, OPUS, `WORDS-${String(i).padStart(2, "0")} ${"rule ".repeat(60)}`);
		});
		stubSummary();

		await session.compact(undefined, { readerModel: reader });

		const block = compactions(session).at(-1)?.userWords ?? "";
		expect(block).toContain("WORDS-59");
		expect(block).not.toContain("WORDS-00");
		expect(session.agent.tokenizer.countTokens(block)).toBeLessThanOrEqual(2_000);
	});

	it("takes only the room a compaction leaves: it shrinks rather than turn a small one away", async () => {
		const session = sessionWith(OPUS, { "compaction.methodOrder": ["soft"] }, manager => {
			for (let i = 0; i < 40; i++) {
				manager.appendMessage({ role: "user", content: `SMALL-${i} ${"note ".repeat(40)}`, timestamp: Date.now() });
			}
			manager.appendMessage(assistant(OPUS, "done"));
			say(manager, OPUS, "LAST");
		});
		stubSummary();

		await session.runIdleCompaction();

		const [compaction] = compactions(session);
		expect(compaction).toBeDefined();
		expect(compaction?.userWords).toContain("SMALL-39");
		expect(compaction?.tokensAfter ?? Number.POSITIVE_INFINITY).toBeLessThan(compaction?.tokensBefore ?? 0);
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
		const rebuilt = session.sessionManager.buildSessionContext({ maxFrameDataBytes: 8 });
		expect(JSON.stringify(convertToLlm(rebuilt.messages))).toContain("SNAP-RULE: never force-push main");
		const textOnly: Model = { ...OPUS, input: ["text"] };
		const read = await session.convertMessagesToLlm(rebuilt.messages, undefined, textOnly);
		expect(JSON.stringify(read)).toContain("SNAP-RULE: never force-push main");
	});

	it("points to the session's journal, whatever id its provider requests carry", async () => {
		const session = sessionWith(OPUS, {}, manager => {
			say(manager, OPUS, "BEFORE-CLEAR");
		});
		await session.resetSessionContext();
		const paste = say(session.sessionManager, OPUS, `POINTER ${"p".repeat(3000)}`);
		say(session.sessionManager, OPUS, "FILLER");
		stubSummary();

		await session.compact();

		const block = compactions(session).at(-1)?.userWords ?? "";
		expect(session.sessionId).not.toBe(session.sessionManager.getSessionId());
		expect(block).toContain(`session://${session.sessionManager.getSessionId()}/conversation?entry=${paste}`);
	});

	it("reads what the user typed when a template wrote the message, and never sends it", async () => {
		const mock = createMockModel({ handler: { content: ["done"] }, id: OPUS.id, provider: OPUS.provider });
		const session = harness.create(
			OPUS,
			{},
			{
				streamFn: mock.stream,
				promptTemplates: [
					{ name: "review", description: "", content: "TEMPLATE-BODY review $@", source: "(user)" },
				],
			},
		);

		await session.prompt("/review auth");
		// An input hook wrote this one before the session took it: the terminal and RPC hand over what was typed.
		await session.prompt("REWRITTEN BY A HOOK", { typed: "typed before the hook" });
		await session.followUp("/review db");
		await session.followUp("REWRITTEN AGAIN", undefined, { typed: "typed again" });

		const sent = session.sessionManager
			.getBranch()
			.flatMap(entry => (entry.type === "message" && entry.message.role === "user" ? [entry.message] : []));
		expect(JSON.stringify(sent)).toContain("TEMPLATE-BODY review auth");
		expect(sent.map(message => userWordsOf(message)?.text)).toEqual(["/review auth", "typed before the hook"]);
		const queued = session.agent.peekFollowUpQueue().flatMap(message => (message.role === "user" ? [message] : []));
		expect(queued.map(message => userWordsOf(message)?.text)).toEqual(["/review db", "typed again"]);
		// The session's converter, which every provider request goes through, leaves it out.
		expect(JSON.stringify(convertToLlm(sent))).toContain("TEMPLATE-BODY review auth");
		expect(JSON.stringify(convertToLlm(sent))).not.toContain("authored");
	});

	it("keeps a numbered message's number and what the user typed when a template wrote it, queued or not", async () => {
		const mock = createMockModel({ handler: { content: ["done"] }, id: OPUS.id, provider: OPUS.provider });
		const session = harness.create(
			OPUS,
			{},
			{
				streamFn: mock.stream,
				promptTemplates: [
					{ name: "review", description: "", content: "TEMPLATE-BODY review $@", source: "(user)" },
				],
			},
		);

		const running = session.prompt("start");
		await session.prompt("/review queued", { submission: "n-2", streamingBehavior: "followUp" });
		// Taken onto the running turn's queue.
		expect(session.agent.peekFollowUpQueue()).toHaveLength(1);
		await running;
		await session.prompt("/review idle", { submission: "n-3" });
		await session.waitForIdle();

		const numbered = session.sessionManager
			.getBranch()
			.flatMap(entry => (entry.type === "message" && entry.message.role === "user" ? [entry.message] : []))
			.filter(message => message.submission !== undefined)
			.map(({ submission, authored, content }) => ({ submission, authored, content: JSON.stringify(content) }));
		expect(numbered).toEqual([
			{
				submission: "n-2",
				authored: "/review queued",
				content: expect.stringContaining("TEMPLATE-BODY review queued"),
			},
			{ submission: "n-3", authored: "/review idle", content: expect.stringContaining("TEMPLATE-BODY review idle") },
		]);
		// Neither reaches a model.
		expect(JSON.stringify(convertToLlm(session.agent.state.messages))).not.toMatch(/"(authored|submission)"/);
	});

	it("keeps two queued invocations a template renders alike as two messages, each with what the user typed", async () => {
		const mock = createMockModel({ handler: { content: ["done"] }, id: OPUS.id, provider: OPUS.provider });
		const session = harness.create(
			OPUS,
			{},
			{
				streamFn: mock.stream,
				promptTemplates: [{ name: "rev", description: "", content: "REVIEW $1", source: "(user)" }],
			},
		);

		await session.prompt("start", { followUps: ["/rev auth look at the tokens", "/rev auth look at the cookies"] });
		await session.waitForIdle();

		const typed = session.sessionManager
			.getBranch()
			.flatMap(entry => (entry.type === "message" && entry.message.role === "user" ? [entry.message] : []))
			.map(message => userWordsOf(message)?.text);
		expect(typed).toEqual(["start", "/rev auth look at the tokens", "/rev auth look at the cookies"]);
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
		// A new entry says it keeps none; one without the field is older than the block.
		expect(compactions(session)[0]?.userWords).toBe("");
		expect(blockAt(session)).toBe(-1);
	});

	it("keeps no block beside an OpenAI V1 replacement history, whose server keeps the user's messages", async () => {
		const gpt = getBundledModel("openai", "gpt-5.4");
		if (!gpt) throw new Error("Expected bundled openai/gpt-5.4");
		const session = sessionWith(OPUS, {}, manager => {
			say(manager, OPUS, "V1-KEPT-BY-SERVER");
			say(manager, OPUS, "FILLER");
		});
		const remote = (replacementHistory: Record<string, unknown>[], version?: string) =>
			vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
				summary: "remote",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				preserveData: { openaiRemoteCompaction: { provider: gpt.provider, replacementHistory, version } },
			}));
		const items = [
			{ type: "message", role: "user", content: [{ type: "input_text", text: "V1-KEPT-BY-SERVER" }] },
			{ type: "compaction", encrypted_content: "opaque" },
		];

		remote(items);
		await session.compact();
		expect(compactions(session).at(-1)?.userWords).toBe("");

		// A V2 history keeps none of them: the block holds them.
		vi.restoreAllMocks();
		say(session.sessionManager, OPUS, "AFTER-V1");
		say(session.sessionManager, OPUS, "FILLER");
		remote(items.slice(1), "v2");
		await session.compact();
		expect(compactions(session).at(-1)?.userWords).toContain("AFTER-V1");
	});

	it("rides after OpenAI's replacement history as a user turn of its own", () => {
		const gpt = getBundledModel("openai", "gpt-5.4");
		if (!gpt) throw new Error("Expected bundled openai/gpt-5.4");
		const compactionItem = { type: "compaction", encrypted_content: "opaque" };
		const at = new Date(0).toISOString();
		const summary: AgentMessage = createCompactionSummaryMessage("placeholder", 1000, at, {
			providerPayload: { type: "openaiResponsesHistory", provider: gpt.provider, items: [compactionItem] },
		});
		const converted = [summary, createUserWordsMessage("<user-words>OPENAI-RULE</user-words>", at)].map(message => {
			const llm = convertMessageToLlm(message);
			if (!llm) throw new Error("Expected the message to reach the model");
			return llm;
		});
		const next: Message = { role: "user", content: "next question", timestamp: 1 };
		const input = buildResponsesInput({
			model: gpt,
			context: { messages: [...converted, next] },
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
