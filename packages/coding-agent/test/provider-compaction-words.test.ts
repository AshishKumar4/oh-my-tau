import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { USER_WORDS_MESSAGE_TYPE } from "@oh-my-pi/pi-agent-core/compaction";
import type { Context } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistant, pinnedModel, useSnapcompactSessions } from "./helpers/t-agent-session-6";

const harness = useSnapcompactSessions();
const MODEL = pinnedModel("anthropic", "claude-opus-5-5", 1_000_000);
const NOW = Date.parse("2026-12-30T12:00:00Z");

/** A reply in which the provider compacted the conversation on its own, as agy's transport records it. */
const compacted = (response: MockResponse): MockResponse => ({
	...response,
	providerPayload: { type: "antigravityCli", conversationId: "agy-conversation", compacted: true },
});

/** How many blocks of the user's words a request carries, and the text of the newest. */
function blocks(context: Context | undefined): { count: number; newest: string } {
	const texts = (context?.messages ?? [])
		.map(message => JSON.stringify(message.content))
		.filter(text => text.includes("<user-words>"));
	return { count: texts.length, newest: texts.at(-1) ?? "" };
}

function session(responses: MockHandler[], kind: "main" | "sub" = "main") {
	const manager = SessionManager.inMemory();
	setSystemTime(new Date(NOW - 86_400_000));
	manager.appendMessage({ role: "user", content: "RULE-ALPHA: never push to main", timestamp: Date.now() });
	manager.appendMessage({ ...assistant(MODEL, "CLAIM: pushes go through review"), timestamp: Date.now() + 1 });
	setSystemTime(new Date(NOW));
	const mock = createMockModel({ responses, handler: { content: ["done"] }, id: MODEL.id, provider: MODEL.provider });
	const created: AgentSession = harness.create(
		MODEL,
		{},
		{ sessionManager: manager, streamFn: mock.stream, convertToLlm, agentKind: kind },
	);
	return { manager, mock, session: created };
}

function recordedBlocks(manager: SessionManager) {
	return manager
		.getBranch()
		.filter(entry => entry.type === "custom_message" && entry.customType === USER_WORDS_MESSAGE_TYPE);
}

describe("the user's words after a provider's own compaction", () => {
	afterEach(() => setSystemTime());

	it("ride the run's next request, once, after the results of the step it compacted in", async () => {
		const {
			manager,
			mock,
			session: agent,
		} = session([
			compacted({ content: [{ type: "toolCall", name: "probe", arguments: {} }] }),
			{ content: [{ type: "toolCall", name: "probe", arguments: {} }] },
			{ content: ["done"] },
		]);

		await agent.prompt("go on with the release");
		await agent.waitForIdle();

		// No request of their own: the run makes the requests it makes anyway.
		expect(mock.calls).toHaveLength(3);
		expect(blocks(mock.calls[0]?.context).count).toBe(0);
		const next = blocks(mock.calls[1]?.context);
		expect(next.count).toBe(1);
		expect(next.newest).toContain("RULE-ALPHA");
		// What the agent told the user comes back with the user's words.
		expect(next.newest).toContain("CLAIM: pushes go through review");
		expect(next.newest).toContain("go on with the release");
		// Once: the step after carries the same block, and no other.
		expect(blocks(mock.calls[2]?.context).count).toBe(1);
		// In the journal right after the results of the step the provider compacted in.
		const branch = manager.getBranch();
		const recorded = recordedBlocks(manager);
		expect(recorded).toHaveLength(1);
		const at = branch.indexOf(recorded[0]!);
		expect(branch[at - 1]).toMatchObject({ type: "message", message: { role: "toolResult" } });
	});

	it("wait for the next request when the compacting step ended the run, which they do not extend", async () => {
		const { manager, mock, session: agent } = session([compacted({ content: ["first answer"] })]);

		await agent.prompt("first request");
		await agent.waitForIdle();
		expect(mock.calls).toHaveLength(1);
		expect(recordedBlocks(manager)).toHaveLength(1);

		await agent.prompt("second request");
		await agent.waitForIdle();
		const carried = blocks(mock.calls[1]?.context);
		expect(carried.count).toBe(1);
		expect(carried.newest).toContain("first request");
	});

	it("stay where each was recorded, the same for the live context, a rebuild and every later request", async () => {
		const {
			manager,
			mock,
			session: agent,
		} = session([compacted({ content: ["first answer"] }), compacted({ content: ["second answer"] })]);

		await agent.prompt("RULE-BETA: tag every release");
		await agent.waitForIdle();
		await agent.prompt("RULE-GAMMA: sign every tag");
		await agent.waitForIdle();
		await agent.prompt("third request");
		await agent.waitForIdle();

		// One per compaction, each right after the reply that compacted.
		const branch = manager.getBranch();
		const recorded = recordedBlocks(manager);
		expect(recorded).toHaveLength(2);
		for (const entry of recorded) {
			expect(branch[branch.indexOf(entry) - 1]).toMatchObject({ type: "message", message: { role: "assistant" } });
		}
		expect(blocks(mock.calls[2]?.context).count).toBe(2);
		expect(blocks(mock.calls[2]?.context).newest).toContain("RULE-GAMMA");
		const words = (messages: readonly AgentMessage[]) =>
			messages.filter(message => message.role === "custom" && message.customType === USER_WORDS_MESSAGE_TYPE);
		expect(words(buildSessionContext(manager.getBranch()).messages)).toEqual(words(agent.messages));
	});

	it("ride a follow-up that continues the run at once", async () => {
		const handle: { agent?: AgentSession } = {};
		const { mock, session: agent } = session([
			() => {
				handle.agent?.agent.followUp({ role: "user", content: "FOLLOW-UP: and the docs", timestamp: Date.now() });
				return compacted({ content: ["first answer"] });
			},
			{ content: ["docs done"] },
		]);
		handle.agent = agent;

		await agent.prompt("first request");
		await agent.waitForIdle();

		expect(mock.calls).toHaveLength(2);
		const sent = mock.calls[1]?.context.messages ?? [];
		expect(blocks(mock.calls[1]?.context).count).toBe(1);
		// Ahead of the follow-up, as the journal records the two.
		const at = (needle: string) => sent.findIndex(message => JSON.stringify(message.content).includes(needle));
		expect(at("<user-words>")).toBeLessThan(at("FOLLOW-UP"));
	});

	it("are owed to a resumed session whose last reply compacted", async () => {
		const manager = SessionManager.inMemory();
		setSystemTime(new Date(NOW - 3_600_000));
		manager.appendMessage({ role: "user", content: "RULE-DELTA: keep the changelog", timestamp: Date.now() });
		manager.appendMessage({
			...assistant(MODEL, "working"),
			providerPayload: { type: "antigravityCli", conversationId: "agy-conversation", compacted: true },
			timestamp: Date.now() + 1,
		});
		setSystemTime(new Date(NOW));
		const mock = createMockModel({ handler: { content: ["done"] }, id: MODEL.id, provider: MODEL.provider });
		const resumed = harness.create(
			MODEL,
			{},
			{
				sessionManager: manager,
				messages: buildSessionContext(manager.getBranch()).messages,
				streamFn: mock.stream,
				convertToLlm,
			},
		);

		await resumed.prompt("go on");
		await resumed.waitForIdle();

		const carried = blocks(mock.calls[0]?.context);
		expect(carried.count).toBe(1);
		expect(carried.newest).toContain("RULE-DELTA");
		expect(recordedBlocks(manager)).toHaveLength(1);
	});

	it("are not a subagent's", async () => {
		const { manager, mock, session: agent } = session([compacted({ content: ["first answer"] })], "sub");

		await agent.prompt("first request");
		await agent.waitForIdle();
		await agent.prompt("second request");
		await agent.waitForIdle();

		expect(recordedBlocks(manager)).toHaveLength(0);
		expect(blocks(mock.calls[1]?.context).count).toBe(0);
	});
});
