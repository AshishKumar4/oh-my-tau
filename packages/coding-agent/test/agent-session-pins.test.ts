/**
 * What the user pins stands word for word in front of the session's agent and of every subagent, through every
 * compaction, until they unpin it.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Context } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { userWordsOf } from "@oh-my-pi/pi-coding-agent/session/conversation";
import { PINS_FILE } from "@oh-my-pi/pi-coding-agent/session/artifacts-dir-entries";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { pinnedModel, stubSummary, useSnapcompactSessions } from "./helpers/t-agent-session-6";

const harness = useSnapcompactSessions();
const MODEL = pinnedModel("anthropic", "claude-opus-5-5", 1_000_000);
const TARGET = "TARGET: the whole monthly report, every region.\n\n1. Never a sample in its place.\n2. Times in UTC.";
const dirs: string[] = [];

/** A reply in which the provider compacted the conversation on its own, as agy's transport records it. */
const compacted = (response: MockResponse): MockResponse => ({
	...response,
	providerPayload: { type: "antigravityCli", conversationId: "agy-conversation", compacted: true },
});

async function saved(): Promise<SessionManager> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pins-test-"));
	dirs.push(dir);
	const manager = SessionManager.create(dir, dir);
	manager.appendMessage({ role: "user", content: "what is the plan?", timestamp: Date.now() });
	return manager;
}

function session(
	manager: SessionManager,
	responses: MockHandler[] = [],
	kind: "main" | "sub" = "main",
	agentId?: string,
) {
	const mock = createMockModel({ responses, handler: { content: ["done"] }, id: MODEL.id, provider: MODEL.provider });
	const agent: AgentSession = harness.create(
		MODEL,
		{ "compaction.methodOrder": ["soft"], "compaction.keepRecentTokens": 1 },
		{ sessionManager: manager, streamFn: mock.stream, convertToLlm, agentKind: kind, agentId },
	);
	return { mock, agent };
}

/** Runs a command as every host does, and returns what it told the user. */
async function command(agent: AgentSession, text: string): Promise<string> {
	const output: string[] = [];
	const result = await executeAcpBuiltinSlashCommand(text, {
		session: agent,
		sessionManager: agent.sessionManager,
		settings: agent.settings,
		cwd: process.cwd(),
		output: line => {
			output.push(line);
		},
		refreshCommands: () => {},
		reloadPlugins: async () => {},
	});
	expect(result).toMatchObject({ consumed: true });
	return output.join("\n");
}

async function ask(agent: AgentSession, text: string): Promise<void> {
	await agent.prompt(text);
	await agent.waitForIdle();
}

/** The pins a request carries, in the order it sends them. */
function pinned(context: Context | undefined): string[] {
	return (context?.messages ?? []).flatMap(message => {
		const text =
			typeof message.content === "string"
				? message.content
				: message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("");
		return text.includes("<pinned>") ? [text] : [];
	});
}

describe("what the user pins", () => {
	afterEach(async () => {
		for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
	});

	it("goes with the next request and comes back after every compaction, the session's and the provider's own", async () => {
		const manager = await saved();
		const { agent, mock } = session(manager, [
			{ content: ["one"] },
			{ content: ["two"] },
			{ content: ["three"] },
			compacted({ content: [{ type: "toolCall", name: "probe", arguments: {} }] }),
			{ content: ["four"] },
		]);
		await ask(agent, "go on");
		expect(pinned(mock.calls[0]?.context)).toEqual([]);

		expect(await command(agent, `/keep ${TARGET}`)).toContain("Kept: TARGET: the whole monthly report");
		// It starts no turn, goes once, and stays where it was sent.
		expect(mock.calls).toHaveLength(1);
		await ask(agent, "and now?");
		expect(pinned(mock.calls[1]?.context)).toHaveLength(1);
		expect(pinned(mock.calls[1]?.context)[0]).toContain(TARGET);

		stubSummary();
		await agent.compact();
		await ask(agent, "and after the compaction?");
		expect(pinned(mock.calls[2]?.context)).toHaveLength(1);
		expect(pinned(mock.calls[2]?.context)[0]).toContain(TARGET);

		// agy compacts in the middle of a run: the request after it carries the pins anew.
		await ask(agent, "run the probe");
		expect(pinned(mock.calls[3]?.context)).toHaveLength(1);
		expect(pinned(mock.calls[4]?.context)).toHaveLength(2);

		expect(await command(agent, "/kept")).toContain("1. ");
		await command(agent, "/kept drop 1");
		await ask(agent, "and without it?");
		const last = pinned(mock.calls[5]?.context).at(-1);
		expect(last).toContain("unpinned everything");
		expect(last).not.toContain("TARGET");
	});

	it("reaches every subagent, one that runs already and one a later process revives", async () => {
		const manager = await saved();
		const { agent } = session(manager);
		await ask(agent, "start the lanes");
		const file = manager.getSessionFile();
		if (!file) throw new Error("the session keeps a file");
		const tree = file.slice(0, -".jsonl".length);
		await fs.mkdir(path.join(tree, "Lane"), { recursive: true });
		const lane = await SessionManager.open(path.join(tree, "Lane.jsonl"));
		const running = session(lane, [{ content: ["checked"] }], "sub");
		await ask(running.agent, "check the report");
		expect(pinned(running.mock.calls[0]?.context)).toEqual([]);

		await command(agent, `/keep ${TARGET}`);
		await ask(running.agent, "check it again");
		expect(pinned(running.mock.calls[1]?.context)[0]).toContain(TARGET);

		// A subagent's own subagent finds the same pins.
		const nested = session(await SessionManager.open(path.join(tree, "Lane", "Helper.jsonl")), [], "sub");
		await ask(nested.agent, "check one region");
		expect(pinned(nested.mock.calls[0]?.context)[0]).toContain(TARGET);
	});

	it("follows the main session when a fork or a move gives it another file, for a lane that runs on", async () => {
		const before = await saved();
		const after = await saved();
		const tree = (before.getSessionFile() ?? "").slice(0, -".jsonl".length);
		await fs.mkdir(path.join(tree, "PinLane"), { recursive: true });
		const lane = session(await SessionManager.open(path.join(tree, "PinLane.jsonl")), [], "sub", "PinLane").agent;
		const registry = AgentRegistry.global();
		registry.register({ id: "PinLane", displayName: "PinLane", kind: "sub", session: lane });
		try {
			registry.setHistory("PinLane", { rootSessionFile: after.getSessionFile() });
			await command(session(after).agent, `/keep ${TARGET}`);
			expect(lane.pins.map(pin => pin.text)).toEqual([TARGET]);
			// A helper the lane starts now lies under the lane's old transcript.
			const helperFile = await SessionManager.open(path.join(tree, "PinLane", "PinHelper.jsonl"));
			const helper = session(helperFile, [], "sub", "PinHelper").agent;
			registry.register({ id: "PinHelper", displayName: "h", kind: "sub", parentId: "PinLane", session: helper });
			expect(helper.pins.map(pin => pin.text)).toEqual([TARGET]);
		} finally {
			registry.unregister("PinHelper");
			registry.unregister("PinLane");
		}
	});

	it("is taken back also where the provider compacted since, and stands while its file cannot be read", async () => {
		const manager = await saved();
		const { agent, mock } = session(manager, [
			{ content: ["one"] },
			compacted({ content: ["two"] }),
			{ content: ["three"] },
			{ content: ["four"] },
		]);
		await command(agent, `/keep ${TARGET}`);
		await ask(agent, "first");
		await ask(agent, "second");
		// agy compacted in its last reply, and the user drops the pin before the next request.
		await command(agent, "/kept drop all");
		await ask(agent, "third");
		expect(pinned(mock.calls[2]?.context).at(-1)).toContain("unpinned everything");
		await ask(agent, "fourth");
		expect(pinned(mock.calls[3]?.context)).toHaveLength(2);

		await command(agent, `/keep ${TARGET}`);
		expect(agent.pins).toHaveLength(1);
		const file = path.join((manager.getSessionFile() ?? "").slice(0, -".jsonl".length), PINS_FILE);
		await fs.writeFile(file, "{ cut off");
		expect(agent.pins.map(pin => pin.text)).toEqual([TARGET]);
	});

	it("stays with a branch of the session, which goes on with the same work", async () => {
		const manager = await saved();
		const { agent, mock } = session(manager, [{ content: ["one"] }, { content: ["two"] }]);
		await ask(agent, "first");
		await ask(agent, "second");
		await command(agent, `/keep ${TARGET}`);
		const second = manager
			.getBranch()
			.findLast(
				entry =>
					entry.type === "message" &&
					entry.message.role === "user" &&
					userWordsOf(entry.message)?.text === "second",
			);
		if (!second) throw new Error("the second message is in the journal");
		const before = manager.getSessionFile();
		await agent.branch(second.id);
		expect(manager.getSessionFile()).not.toBe(before);
		await ask(agent, "second, another way");
		expect(pinned(mock.calls.at(-1)?.context)[0]).toContain(TARGET);
	});

	it("pins the agent's last answer to the user when no text is given, and refuses what every agent cannot carry", async () => {
		const { agent } = session(await saved(), [{ content: [`PLAN: ${TARGET}`] }, { content: ["Job 7 is done."] }]);
		await ask(agent, "give me the plan");
		await agent.sendCustomMessage(
			{ customType: "async-result", content: "job 7 finished", display: false, attribution: "agent" },
			{ triggerTurn: true },
		);
		await agent.waitForIdle();
		await command(agent, "/keep");
		expect(agent.pins.map(pin => pin.text)).toEqual([`PLAN: ${TARGET}`]);

		expect(await command(agent, `/keep ${"word ".repeat(9_000)}`)).toContain("Too long to keep");
		expect(agent.pins).toHaveLength(1);
	});
});
