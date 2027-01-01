import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { Context } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { userWordsOf } from "@oh-my-pi/pi-coding-agent/session/conversation";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-history";
import { buildReground, parseRegroundRequest } from "@oh-my-pi/pi-coding-agent/session/reground";
import { REGROUND_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { USER_WORDS_VERDICT_TYPE, UserWordsCollector } from "@oh-my-pi/pi-coding-agent/session/user-words";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistant, pinnedModel, useSnapcompactSessions } from "./helpers/t-agent-session-6";

const harness = useSnapcompactSessions();
const OPUS = pinnedModel("anthropic", "claude-opus-5-5", 1_000_000);
const DAY = 86_400_000;
const NOW = Date.parse("2026-12-30T12:00:00Z");

/**
 * Runs `/reground <args>` as every host does (the terminal adapts the same handler); its output lines. The command
 * returns once the session took its message; with `turn`, this waits for the turn it starts to end too.
 */
async function reground(session: AgentSession, args = "", turn = true): Promise<string[]> {
	const ended = Promise.withResolvers<void>();
	const unsubscribe = session.subscribe(event => {
		if (event.type === "agent_end") ended.resolve();
	});
	const output: string[] = [];
	try {
		const result = await executeAcpBuiltinSlashCommand(`/reground${args ? ` ${args}` : ""}`, {
			session,
			sessionManager: session.sessionManager,
			settings: session.settings,
			cwd: process.cwd(),
			output: text => {
				output.push(text);
			},
			refreshCommands: () => {},
			reloadPlugins: async () => {},
		});
		expect(result).toMatchObject({ consumed: true, agentInvoked: true });
		if (turn) await ended.promise;
	} finally {
		unsubscribe();
	}
	if (turn) await session.waitForIdle();
	return output;
}

/** A conversation the user had with the agent, each exchange at `at`. */
function conversation(manager: SessionManager, exchanges: { at: number; user: string; answer: string }[]): void {
	for (const { at, user, answer } of exchanges) {
		setSystemTime(new Date(at));
		manager.appendMessage({ role: "user", content: user, timestamp: at });
		manager.appendMessage({ ...assistant(OPUS, answer), timestamp: at + 1 });
	}
	setSystemTime(new Date(NOW));
}

function sent(context: Context | undefined): string {
	return JSON.stringify(context?.messages ?? []);
}

describe("/reground", () => {
	afterEach(() => setSystemTime());

	it("in an idle session starts a turn on the user's words and the answers, which no compaction keeps", async () => {
		const manager = SessionManager.inMemory();
		conversation(manager, [
			{ at: NOW - 3 * DAY, user: "RULE-ONE: never push to main", answer: "ANSWER-ONE: noted, branches only" },
			{ at: NOW - DAY, user: "RULE-TWO: run the tests first", answer: "ANSWER-TWO: will do" },
		]);
		const mock = createMockModel({
			handler: { content: ["Nothing had drifted."] },
			id: OPUS.id,
			provider: OPUS.provider,
		});
		const session = harness.create(
			OPUS,
			{ "compaction.methodOrder": ["soft"], "compaction.keepRecentTokens": 1 },
			{ sessionManager: manager, streamFn: mock.stream, convertToLlm },
		);

		const output = await reground(session);
		await session.waitForIdle();

		expect(output.join("\n")).toContain("Regrounding on 4 messages");
		expect(mock.calls).toHaveLength(1);
		const request = sent(mock.calls[0]?.context);
		for (const text of ["<reground>", "RULE-ONE", "ANSWER-ONE", "RULE-TWO", "ANSWER-TWO"])
			expect(request).toContain(text);
		const message = manager
			.getBranch()
			.flatMap(entry => (entry.type === "custom_message" ? [entry] : []))
			.find(entry => entry.customType === REGROUND_MESSAGE_TYPE);
		expect(message).toBeDefined();

		// No word of the user's for the block or the judge, and no summary keeps what it brought in.
		const regrounded = session.agent.state.messages.find(
			item => item.role === "custom" && item.customType === REGROUND_MESSAGE_TYPE,
		);
		expect(regrounded && userWordsOf(regrounded)).toBeUndefined();
		const compact = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "summarized",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		}));
		manager.appendMessage({ role: "user", content: "go on", timestamp: NOW });
		manager.appendMessage(assistant(OPUS, "going on"));
		await session.compact();
		const [preparation, , , , , options] = compact.mock.calls[0] ?? [];
		const summarized = [...(preparation?.messagesToSummarize ?? []), ...(preparation?.turnPrefixMessages ?? [])];
		expect(JSON.stringify(summarized)).toContain("<reground>");
		expect(JSON.stringify(options?.convertToLlm?.(summarized))).not.toContain("<reground>");
	});

	it("in a working session steers the running turn", async () => {
		const manager = SessionManager.inMemory();
		conversation(manager, [{ at: NOW - DAY, user: "RULE-ONE: never push to main", answer: "ANSWER-ONE: noted" }]);
		const release = Promise.withResolvers<void>();
		const mock = createMockModel({
			responses: (async function* () {
				await release.promise;
				yield { content: ["working"] };
			})(),
			handler: { content: ["Nothing had drifted."] },
			id: OPUS.id,
			provider: OPUS.provider,
		});
		const session = harness.create(OPUS, {}, { sessionManager: manager, streamFn: mock.stream, convertToLlm });
		const running = session.prompt("do the work");
		await Bun.sleep(0);
		expect(session.isStreaming).toBe(true);

		await reground(session, "", false);

		expect(session.agent.peekSteeringQueue()).toMatchObject([{ role: "custom", customType: REGROUND_MESSAGE_TYPE }]);
		release.resolve();
		await running;
		await session.waitForIdle();
		expect(sent(mock.calls.at(-1)?.context)).toContain("RULE-ONE");
	});

	it("reads a time frame, names what did not fit by its link, and keeps the user's word on what to look at", async () => {
		// 5% of a 100k window: 5,000 tokens.
		const model = pinnedModel("anthropic", "claude-opus-5-5", 100_000);
		const manager = SessionManager.inMemory();
		conversation(manager, [
			{ at: NOW - 5 * DAY, user: "OLD-RULE: out of the frame", answer: "OLD-ANSWER" },
			...Array.from({ length: 40 }, (_, i) => ({
				at: NOW - DAY + i * 60_000,
				user: `RECENT-${String(i).padStart(2, "0")} ${"keep the logs and the tests in order ".repeat(20)}`,
				answer: `ANSWER-${String(i).padStart(2, "0")}`,
			})),
		]);
		const mock = createMockModel({
			handler: { content: ["Nothing had drifted."] },
			id: model.id,
			provider: model.provider,
		});
		const session = harness.create(model, {}, { sessionManager: manager, streamFn: mock.stream, convertToLlm });

		const output = await reground(session, "2d");
		await session.waitForIdle();
		const request = sent(mock.calls[0]?.context);
		expect(request).toContain("RECENT-39");
		expect(request).not.toContain("RECENT-00");
		expect(request).not.toContain("OLD-RULE");
		expect(request).toMatch(/conversation\?until=\d{4}-\d\d-\d\dT/);
		expect(output.join("\n")).toContain("Regrounding on");
		expect(session.agent.tokenizer.countTokens(request)).toBeLessThan(6_000);

		await reground(session, "since monday");
		await reground(session, "check the release notes against my rules");
		await session.waitForIdle();
		expect(sent(mock.calls.at(-1)?.context)).toContain("check the release notes against my rules");
	});

	it("quotes the history at the user's level, expands none of it, and redacts it", async () => {
		using dir = TempDir.createSync("@omp-reground-");
		await Bun.write(dir.join("notes.md"), "FILE-CONTENT-SENTINEL\n");
		const manager = SessionManager.inMemory(dir.path());
		conversation(manager, [
			{
				at: NOW - DAY,
				user: "keep the key sk-REGROUND-SECRET-1234 out of logs",
				answer: "Noted; see @notes.md for the plan.",
			},
		]);
		const mock = createMockModel({
			handler: { content: ["Nothing had drifted."] },
			id: OPUS.id,
			provider: OPUS.provider,
		});
		const session = harness.create(
			OPUS,
			{},
			{
				sessionManager: manager,
				streamFn: mock.stream,
				convertToLlm,
				obfuscator: new SecretObfuscator([{ type: "plain", content: "sk-REGROUND-SECRET-1234" }]),
			},
		);

		await reground(session, "check @notes.md");
		await session.waitForIdle();

		const messages = mock.calls[0]?.context.messages ?? [];
		const quoted = messages.find(message => JSON.stringify(message).includes("<reground>"));
		expect(quoted?.role).toBe("user");
		// An old answer's `@notes.md`, and the focus's, attach nothing.
		expect(JSON.stringify(messages)).not.toContain("FILE-CONTENT-SENTINEL");
		// Neither the request nor the journal holds the secret the conversation once carried.
		const stored = manager
			.getBranch()
			.find(entry => entry.type === "custom_message" && entry.customType === REGROUND_MESSAGE_TYPE);
		expect(JSON.stringify(stored)).not.toContain("sk-REGROUND-SECRET-1234");
		expect(JSON.stringify(stored)).toContain("Noted; see @notes.md");
	});

	it("reads the branch the live leaf selects at the call, not the one its file selects", async () => {
		using dir = TempDir.createSync("@omp-reground-branch-");
		const manager = SessionManager.create(dir.path(), dir.join("sessions"));
		conversation(manager, [{ at: NOW - 2 * DAY, user: "RULE-KEPT: deploy on fridays", answer: "noted" }]);
		const fork = manager.getLeafId();
		conversation(manager, [{ at: NOW - DAY, user: "RULE-ABANDONED: never deploy", answer: "noted again" }]);
		await manager.flush();
		if (!fork) throw new Error("Expected a leaf");
		const mock = createMockModel({
			handler: { content: ["Nothing had drifted."] },
			id: OPUS.id,
			provider: OPUS.provider,
		});
		const session = harness.create(OPUS, {}, { sessionManager: manager, streamFn: mock.stream, convertToLlm });
		// A step back in the tree moves only the live leaf; the abandoned turn stays in the journal.
		manager.branch(fork);

		await reground(session);
		await session.waitForIdle();

		const request = sent(mock.calls[0]?.context);
		expect(request).toContain("RULE-KEPT");
		expect(request).not.toContain("RULE-ABANDONED");
	});

	it("reads what a compaction left on disk without bringing it back into memory", async () => {
		await using dir = await TempDir.create("@omp-reground-cold-");
		const writer = SessionManager.create(dir.path(), dir.join("sessions"));
		const users: string[] = [];
		for (let turn = 0; turn < 30; turn++) {
			setSystemTime(new Date(NOW - (30 - turn) * 3_600_000));
			users.push(writer.appendMessage({ role: "user", content: `RULE-${turn}: keep it`, timestamp: Date.now() }));
			writer.appendCustomEntry(USER_WORDS_VERDICT_TYPE, { entry: users[turn], keep: true });
			const call = `ask-${turn}`;
			writer.appendMessage({
				...assistant(OPUS, `working on ${turn}`),
				content: [
					{ type: "toolCall", id: call, name: "ask", arguments: { questions: [{ question: `Which ${turn}?` }] } },
				],
				stopReason: "toolUse",
			});
			writer.appendMessage({
				role: "toolResult",
				toolCallId: call,
				toolName: "ask",
				content: [{ type: "text", text: `the second ${turn}` }],
				details: { answers: [{ question: `Which ${turn}?`, answer: `PICKED-${turn}` }] },
				isError: false,
				timestamp: Date.now(),
			});
			writer.appendMessage({
				role: "toolResult",
				toolCallId: `bash-${turn}`,
				toolName: "bash",
				content: [{ type: "text", text: "o".repeat(4000) }],
				details: { output: "o".repeat(4000) },
				isError: false,
				timestamp: Date.now(),
			});
			writer.appendMessage({
				...assistant(OPUS, `ANSWER-${turn}: done ${"a".repeat(2000)}`),
				timestamp: Date.now(),
			});
			if (turn === 25) writer.appendCompaction("summary of turns 0-19", undefined, users[20], 1000);
		}
		setSystemTime(new Date(NOW));
		const file = writer.getSessionFile();
		await writer.close();
		if (!file) throw new Error("Expected a session file");
		const reader = await SessionManager.open(file);
		const coldCount = () => reader.getEntriesView().filter(isColdEntry).length;
		const cold = coldCount();
		expect(cold).toBeGreaterThan(60);
		const count = (text: string) => Math.ceil(text.length / 4);

		const reground = buildReground(
			{ branch: reader.getBranch(), sessionId: "s", model: OPUS, count, redact: text => text },
			parseRegroundRequest(""),
		);
		const block = new UserWordsCollector({ tokens: 20_000, count, sessionId: "s" });
		const branch = reader.getBranch();
		for (let index = branch.length - 1; index >= 0 && block.add(branch[index], false); index--);

		// What lay on disk was read: the old answers, the user's answers to the agent's questions, the verdicts.
		expect(reground.kind === "message" && reground.message.content).toContain("ANSWER-3: done");
		expect(reground.kind === "message" && reground.message.content).toContain("PICKED-3");
		expect(block.render()).toContain("PICKED-3");
		// And none of it stayed in memory.
		expect(coldCount()).toBe(cold);
	});

	it("fits what agy reads of one prompt, so its newest messages and its instructions are never cut off", async () => {
		const model = { ...OPUS, api: "antigravity-acp" } as const;
		const manager = SessionManager.inMemory();
		// Words of few tokens and many bytes: the token budget alone would let twice as many through.
		conversation(
			manager,
			Array.from({ length: 200 }, (_, index) => ({
				at: NOW - DAY + index * 60_000,
				user: `REQUEST-${index}: ${"internationalization ".repeat(100)}`,
				answer: "noted",
			})),
		);
		const mock = createMockModel({ handler: { content: ["regrounded"] }, id: model.id, provider: model.provider });
		const session = harness.create(model, {}, { sessionManager: manager, streamFn: mock.stream, convertToLlm });
		await reground(session);
		const message = mock.calls[0]?.context.messages.find(candidate =>
			JSON.stringify(candidate).includes("<reground>"),
		);
		if (typeof message?.content === "string" || message?.content === undefined)
			throw new Error("no reground was sent");
		const text = message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("");
		expect(Buffer.byteLength(text)).toBeLessThan(180_000);
		expect(Buffer.byteLength(text)).toBeGreaterThan(130_000);
		expect(text).toContain("REQUEST-199");
		expect(text.trimEnd().endsWith("</reground>")).toBe(true);
	});

	it("refuses a focus longer than one message of the block may be, and sends nothing", async () => {
		const manager = SessionManager.inMemory();
		conversation(manager, [{ at: NOW - DAY, user: "RULE-ONE: never push to main", answer: "noted" }]);
		const mock = createMockModel({ handler: { content: ["unused"] }, id: OPUS.id, provider: OPUS.provider });
		const session = harness.create(OPUS, {}, { sessionManager: manager, streamFn: mock.stream, convertToLlm });
		const output: string[] = [];
		await executeAcpBuiltinSlashCommand(`/reground ${"look at every detail of the plan again ".repeat(2_000)}`, {
			session,
			sessionManager: manager,
			settings: session.settings,
			cwd: process.cwd(),
			output: text => {
				output.push(text);
			},
			refreshCommands: () => {},
			reloadPlugins: async () => {},
		});

		await session.waitForIdle();
		// One line says so; nothing reaches the model or the journal.
		expect(output).toHaveLength(1);
		expect(mock.calls).toHaveLength(0);
		expect(manager.getBranch().some(entry => entry.type === "custom_message")).toBe(false);
	});
});
