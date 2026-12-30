import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { USER_WORDS_MESSAGE_TYPE } from "@oh-my-pi/pi-agent-core/compaction";
import type { Context } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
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

function session(responses: MockResponse[], kind: "main" | "sub" = "main") {
	const manager = SessionManager.inMemory();
	setSystemTime(new Date(NOW - 86_400_000));
	manager.appendMessage({ role: "user", content: "RULE-ALPHA: never push to main", timestamp: Date.now() });
	manager.appendMessage({ ...assistant(MODEL, "noted"), timestamp: Date.now() + 1 });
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

	it("replace the block before them, in the live context and in a rebuilt one", async () => {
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

		expect(recordedBlocks(manager)).toHaveLength(2);
		const third = blocks(mock.calls[2]?.context);
		expect(third.count).toBe(1);
		expect(third.newest).toContain("RULE-GAMMA");
		const rebuilt = buildSessionContext(manager.getBranch()).messages.filter(
			message => message.role === "custom" && message.customType === USER_WORDS_MESSAGE_TYPE,
		);
		expect(rebuilt).toHaveLength(1);
		expect(JSON.stringify(rebuilt[0])).toContain("RULE-GAMMA");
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
