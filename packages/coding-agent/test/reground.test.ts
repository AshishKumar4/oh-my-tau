import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { Context } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { userWordsOf } from "@oh-my-pi/pi-coding-agent/session/conversation";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { REGROUND_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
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
		// 3% of a 100k window: 3,000 tokens.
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
		expect(session.agent.tokenizer.countTokens(request)).toBeLessThan(4_000);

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
});
