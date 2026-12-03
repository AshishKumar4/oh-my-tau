/**
 * Contracts: per-item blocking split in `task` spawns.
 *
 * An item whose agent type declares `blocking: true` runs inline (the call
 * waits on its result); non-blocking items in the same call still spawn as
 * background jobs. Previously blocking was all-or-nothing per call: one scout
 * in a batch silently dragged every sibling down the sync path — no job ids
 * despite the tool description promising them, the whole turn blocked on the
 * slowest worker, and every spawn died with the turn signal.
 *
 * 1. A mixed batch splits: the blocking item's result returns inline, the
 *    non-blocking item registers a job that keeps running past the return.
 * 2. Returned details reflect settled jobs (async.state converges), and
 *    post-return job updates keep the inline results — they never regress to
 *    an empty-results skeleton.
 * 3. An all-blocking batch stays fully synchronous (no jobs).
 * 4. Async schedule failure in a mixed call still returns the inline results
 *    and reports the failed spawn.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { TaskParams } from "@oh-my-pi/pi-coding-agent/task";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { type RecordedAwaitHold, recordAwaitHolds } from "../helpers/await-holds";

const taskAgent: AgentDefinition = {
	name: "task",
	description: "General-purpose task agent",
	systemPrompt: "You are a task agent.",
	source: "bundled",
};

const scoutAgent: AgentDefinition = {
	name: "scout",
	description: "Read-only scout",
	systemPrompt: "You are a scout.",
	source: "bundled",
	blocking: true,
};

function createSession(options: { manager?: AsyncJobManager; settings?: Record<string, unknown> } = {}): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		settings: Settings.isolated(options.settings ?? { "async.enabled": true, "task.batch": true }),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getAgentId: () => null,
		asyncJobManager: options.manager,
	} as unknown as ToolSession;
}

function makeResult(id: string, agent: string, overrides: Partial<SingleResult> = {}): SingleResult {
	return {
		index: 0,
		id,
		agent,
		agentSource: "bundled",
		task: "task prompt",
		assignment: "Do the thing.",
		exitCode: 0,
		output: `${id} output.`,
		stderr: "",
		truncated: false,
		durationMs: 5,
		tokens: 0,
		requests: 1,
		...overrides,
	};
}

function mockDiscovery(): void {
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
		agents: [taskAgent, scoutAgent],
		projectAgentsDir: null,
	});
}

function firstText(result: { content: Array<{ type: string; text?: string }> }): string {
	const content = result.content.find(part => part.type === "text");
	return content?.type === "text" ? (content.text ?? "") : "";
}

describe("task per-item blocking split", () => {
	const managers: AsyncJobManager[] = [];

	function createManager(): AsyncJobManager {
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		managers.push(manager);
		return manager;
	}

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const manager of managers.splice(0)) {
			await manager.dispose({ timeoutMs: 1000 });
		}
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	it("never holds the turn on an inline spawn its spawn hook refuses", async () => {
		mockDiscovery();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options =>
			makeResult(options.id ?? "?", options.agent.name),
		);
		const registry = AgentRegistry.global();
		const manager = createManager();
		const session = createSession({ manager });
		session.agentRegistry = registry;
		const mainHolds = recordAwaitHolds(registry, "Main");
		const heldAtRefusal: RecordedAwaitHold[][] = [];
		session.emitBeforeSubagentSpawn = async event => {
			if (event.agent !== "scout") return undefined;
			heldAtRefusal.push(mainHolds());
			return { block: true, reason: "scout pool exhausted" };
		};
		const tool = await TaskTool.create(session);

		const result = await tool.execute("tc-mixed-refused", {
			context: "ctx",
			tasks: [
				{ name: "ScoutFour", agent: "scout", task: "Research." },
				{ name: "WorkerFour", agent: "task", task: "Build." },
			],
		} as TaskParams);

		// The hold starts with the child's run, after the hook allowed it: a refused spawn never had one.
		expect(heldAtRefusal).toEqual([[]]);
		expect(firstText(result)).toContain("scout pool exhausted");
		expect(mainHolds()).toEqual([]);
		await manager.getJob("WorkerFour")?.promise;
	});
});
