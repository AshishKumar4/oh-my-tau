import { describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Judge, JudgmentRequest, JudgmentResult, Questions } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as judgment from "@oh-my-pi/pi-coding-agent/judgment";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	isUserWordsVerdict,
	USER_WORDS_VERDICT_TYPE,
	UserWordsCollector,
	type UserWordsVerdict,
} from "@oh-my-pi/pi-coding-agent/session/user-words";
import { UserWordsJudge } from "@oh-my-pi/pi-coding-agent/session/user-words-judge";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistant, pinnedModel, useSnapcompactSessions } from "../helpers/t-agent-session-6";

const MODEL = pinnedModel("anthropic", "claude-opus-5-5", 1_000_000);
const harness = useSnapcompactSessions();
const count = (text: string) => Math.ceil(text.length / 4);

/** A judge's answer: the chance that `message` holds something to keep. */
type Answer = (message: string) => number | Promise<number>;

/** STATUS holds nothing; everything else something. */
const BY_STATUS: Answer = message => (message.includes("STATUS") ? 0 : 1);

function fakeJudge(lead: string, answer: Answer, asked: string[], failing: readonly string[]): Judge {
	return {
		label: `fake ${lead}`,
		async judge<Q extends Questions>(request: JudgmentRequest<Q>): Promise<JudgmentResult<Q>> {
			const message = JSON.stringify(request.state);
			asked.push(`${lead} ${message}`);
			if (failing.includes(lead)) throw new Error(`${lead} is unavailable`);
			const noul = await answer(message);
			return { answers: { keep: { type: "noul", noul } } } as unknown as JudgmentResult<Q>;
		},
	};
}

function verdicts(manager: SessionManager): UserWordsVerdict[] {
	return manager
		.getBranch()
		.flatMap((entry: SessionEntry) =>
			entry.type === "custom" && entry.customType === USER_WORDS_VERDICT_TYPE && isUserWordsVerdict(entry.data)
				? [entry.data]
				: [],
		);
}

function judgeOver(manager: SessionManager, options: { answer?: Answer; failing?: readonly string[] } = {}) {
	const asked: string[] = [];
	let transitioning = false;
	const judge = new UserWordsJudge({
		session: () => (transitioning ? undefined : manager.getSessionId()),
		branch: () => manager.getBranch(),
		tokens: () => 10_000,
		count,
		judge: lead => fakeJudge(lead, options.answer ?? BY_STATUS, asked, options.failing ?? []),
		redact: text => text.replaceAll("SECRET", "[redacted]"),
		redacting: run => run(),
		record: verdict => {
			manager.appendCustomEntry(USER_WORDS_VERDICT_TYPE, verdict);
		},
	});
	// As the session does: a move of the leaf ends the pass.
	manager.onBranchNavigation(() => judge.cancel());
	return {
		judge,
		asked,
		transition: () => {
			transitioning = true;
		},
	};
}

describe("verdicts on the user's messages", () => {
	it("judges each message the block could hold once, through the small model, and the block leaves out a no", async () => {
		const manager = SessionManager.inMemory();
		const keep = manager.appendMessage({ role: "user", content: "use postgres 17 SECRET", timestamp: 1 });
		const status = manager.appendMessage({ role: "user", content: "STATUS?", timestamp: 2 });
		manager.appendMessage({ role: "user", content: `paste ${"p".repeat(3000)}`, timestamp: 3 });
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "c1",
			toolName: "ask",
			content: [{ type: "text", text: "db: yes" }],
			details: { answers: [{ name: "db", question: "Ship it?", answer: "yes" }] },
			isError: false,
			timestamp: 4,
		});
		const { judge, asked } = judgeOver(manager);

		await judge.judgeUnjudged();
		await judge.judgeUnjudged();

		// A long paste and an answer to a question are not judged; each other message once, redacted.
		expect(asked).toEqual(['@smol {"message":"STATUS?"}', '@smol {"message":"use postgres 17 [redacted]"}']);
		expect(verdicts(manager)).toEqual([
			{ entry: status, keep: false },
			{ entry: keep, keep: true },
		]);
		const collector = new UserWordsCollector({ tokens: 10_000, count, sessionId: "s" });
		const branch = manager.getBranch();
		for (let index = branch.length - 1; index >= 0 && collector.add(branch[index], false); index--);
		const block = collector.render();
		expect(block).toContain("use postgres 17");
		expect(block).not.toContain("STATUS?");
	});

	it("leaves a message out only on a clear no", async () => {
		const manager = SessionManager.inMemory();
		const unsure = manager.appendMessage({ role: "user", content: "UNSURE maybe later", timestamp: 1 });
		const clear = manager.appendMessage({ role: "user", content: "CLEAR status?", timestamp: 2 });
		const { judge } = judgeOver(manager, { answer: message => (message.includes("UNSURE") ? 0.49 : 0.05) });

		await judge.judgeUnjudged();

		expect(verdicts(manager)).toEqual([
			{ entry: clear, keep: false },
			{ entry: unsure, keep: true },
		]);
	});

	it("asks the next role when one fails, and records nothing while none answers", async () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "keep the logs", timestamp: 1 });
		const fallback = judgeOver(manager, { failing: ["@smol"] });
		await fallback.judge.judgeUnjudged();
		expect(fallback.asked.map(line => line.split(" ")[0])).toEqual(["@smol", "@tiny"]);
		expect(verdicts(manager)).toHaveLength(1);

		const other = SessionManager.inMemory();
		other.appendMessage({ role: "user", content: "keep the logs", timestamp: 1 });
		const none = judgeOver(other, { failing: ["@smol", "@tiny"] });
		await none.judge.judgeUnjudged();
		expect(verdicts(other)).toHaveLength(0);
		await none.judge.judgeUnjudged();
		expect(none.asked).toHaveLength(4);
	});

	it("sends and records nothing more of a conversation the session left while a model was asked", async () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "first message", timestamp: 1 });
		manager.appendMessage({ role: "user", content: "second message", timestamp: 2 });
		const answered = Promise.withResolvers<number>();
		const { judge, asked, transition } = judgeOver(manager, { answer: () => answered.promise });

		const pass = judge.judgeUnjudged();
		// The first message is out with the small model when the session moves on.
		transition();
		answered.resolve(0);
		await pass;

		expect(asked).toHaveLength(1);
		expect(verdicts(manager)).toEqual([]);
	});

	it("starts no pass while the session changes", async () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "first message", timestamp: 1 });
		const { judge, asked, transition } = judgeOver(manager);

		transition();
		await judge.judgeUnjudged();

		expect(asked).toEqual([]);
		expect(verdicts(manager)).toEqual([]);
	});

	it("sends and records nothing more of a branch a rewind left while a model was asked", async () => {
		const manager = SessionManager.inMemory();
		const first = manager.appendMessage({ role: "user", content: "first message", timestamp: 1 });
		manager.appendMessage({ role: "user", content: "second message", timestamp: 2 });
		const answered = Promise.withResolvers<number>();
		const { judge, asked } = judgeOver(manager, { answer: () => answered.promise });

		const pass = judge.judgeUnjudged();
		manager.branch(first);
		answered.resolve(0);
		await pass;

		expect(asked).toHaveLength(1);
		expect(verdicts(manager)).toEqual([]);
	});

	it("judges after a turn of a session that keeps a file, never of one that keeps none or has no user at it", async () => {
		using dir = TempDir.createSync("@omp-user-words-judge-");
		const leads: (string | undefined)[] = [];
		vi.spyOn(judgment, "resolveJudge").mockImplementation(deps => {
			leads.push(deps.leadModel);
			// The session's own model never stands in for the small one.
			expect(deps.sessionModel).toBeUndefined();
			return fakeJudge(deps.leadModel ?? "", BY_STATUS, [], []) as judgment.ChainJudge;
		});
		const run = async (manager: SessionManager, judgeUserWords = true) => {
			manager.appendMessage({ role: "user", content: "keep the logs", timestamp: Date.now() });
			const recorded = Promise.withResolvers<void>();
			const append = manager.appendCustomEntry.bind(manager);
			vi.spyOn(manager, "appendCustomEntry").mockImplementation((customType, data) => {
				const id = append(customType, data);
				if (customType === USER_WORDS_VERDICT_TYPE) recorded.resolve();
				return id;
			});
			const session = new AgentSession({
				agent: new Agent({ initialState: { model: MODEL, systemPrompt: ["Test"], tools: [], messages: [] } }),
				sessionManager: manager,
				settings: Settings.isolated(),
				modelRegistry: harness.modelRegistry,
				judgeUserWords,
			});
			const reply = assistant(MODEL, "done");
			session.agent.emitExternalEvent({ type: "message_end", message: reply });
			session.agent.emitExternalEvent({ type: "agent_end", messages: [reply] });
			await session.waitForIdle();
			// The pass starts with the turn's end; a session that keeps a file records its verdict.
			if (leads.length > 0) await recorded.promise;
			const recordedVerdicts = verdicts(manager);
			await session.dispose();
			return recordedVerdicts;
		};

		expect(await run(SessionManager.inMemory())).toEqual([]);
		expect(await run(SessionManager.create(dir.path(), dir.join("sessions")), false)).toEqual([]);
		expect(leads).toEqual([]);
		expect(await run(SessionManager.create(dir.path(), dir.join("sessions")))).toHaveLength(1);
		expect(leads).toEqual(["@smol"]);
	});

	it.each([
		["`/clear`", (session: AgentSession) => session.resetSessionContext()],
		// A checkpoint rewind moves the leaf without a transition.
		[
			"a move of the leaf",
			(session: AgentSession) => session.sessionManager.branch(session.sessionManager.getBranch()[0]!.id),
		],
	])("ends a session's pass with %s, its model request and the next role included", async (_, leave) => {
		using dir = TempDir.createSync("@omp-user-words-judge-");
		const answered = Promise.withResolvers<void>();
		const ended = Promise.withResolvers<void>();
		const asked: string[] = [];
		vi.spyOn(judgment, "resolveJudge").mockImplementation(
			deps =>
				({
					label: "slow",
					async judge(_request: unknown, options?: { signal?: AbortSignal }) {
						asked.push(deps.leadModel ?? "");
						const aborted = Promise.withResolvers<never>();
						options?.signal?.addEventListener(
							"abort",
							() => {
								ended.resolve();
								aborted.reject(options.signal?.reason);
							},
							{ once: true },
						);
						answered.resolve();
						await aborted.promise;
					},
				}) as unknown as judgment.ChainJudge,
		);
		const manager = SessionManager.create(dir.path(), dir.join("sessions"));
		manager.appendMessage({ role: "user", content: "keep the logs", timestamp: Date.now() });
		const session = new AgentSession({
			agent: new Agent({ initialState: { model: MODEL, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: manager,
			settings: Settings.isolated(),
			modelRegistry: harness.modelRegistry,
			judgeUserWords: true,
		});
		const reply = assistant(MODEL, "done");
		session.agent.emitExternalEvent({ type: "message_end", message: reply });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [reply] });
		await session.waitForIdle();
		await answered.promise;

		await leave(session);
		await ended.promise;

		expect(asked).toEqual(["@smol"]);
		expect(verdicts(manager)).toEqual([]);
		await session.dispose();
	});
});
