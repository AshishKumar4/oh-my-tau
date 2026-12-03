import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";

function session(
	manager?: AsyncJobManager,
	agentId = "Main",
	launch = false,
	extra: Partial<ToolSession> = {},
): ToolSession {
	return {
		cwd: process.cwd(),
		// A fixed idle window: upstream's cache-aware ladder (`wait.idleTimeout: ladder`) owns the default.
		settings: Settings.isolated({ "launch.enabled": launch, "wait.idleTimeout": "25m" }),
		agentRegistry: AgentRegistry.global(),
		asyncJobManager: manager,
		getAgentId: () => agentId,
		...extra,
	} as unknown as ToolSession;
}

// Lets every pending continuation run, so the wait reaches its next block before the test acts.
async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 100; i++) await Promise.resolve();
}

/** Runs one wait that elapses with nothing new, asserting it blocks exactly `windowMs` under fake timers. */
async function elapse(tool: WaitTool, windowMs: number) {
	let settled = false;
	const waiting = tool.execute("idle-wait", {}).finally(() => {
		settled = true;
	});
	await flushMicrotasks();
	vi.advanceTimersByTime(windowMs - 1);
	await flushMicrotasks();
	expect(settled).toBe(false);
	vi.advanceTimersByTime(1);
	return waiting;
}

describe("wait", () => {
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});

	describe("a caller with open items", () => {
		function startEntry(id: string, toolName: string) {
			return {
				type: "custom",
				customType: "tool_execution_start",
				id,
				parentId: null,
				timestamp: new Date().toISOString(),
				data: { toolCallId: `call-${id}`, toolName },
			};
		}

		function caller(branch: Array<Record<string, unknown>>, manager: AsyncJobManager) {
			return new WaitTool({
				...session(manager),
				getTodoPhases: () => [
					{
						name: "Work",
						tasks: [
							{ content: "Write the parser", status: "in_progress" },
							{ content: "Ship it", status: "completed" },
						],
					},
				],
				sessionManager: { getBranch: () => branch },
			} as unknown as ToolSession);
		}

		const offered = (result: { details?: { jobs?: unknown[] } }) => result.details?.jobs?.length === 0;

		test("gets them back once, and blocks on every wait after it until it does other work", async () => {
			vi.useFakeTimers();
			const manager = new AsyncJobManager({ onJobComplete: () => {} });
			const build = Promise.withResolvers<string>();
			const id = manager.register("bash", "build", async () => build.promise, { ownerId: "Main" });
			const branch = [startEntry("w1", "wait")];
			const tool = caller(branch, manager);

			const first = await tool.execute("wait-1", {});
			const text = first.content.map(block => (block.type === "text" ? block.text : "")).join("");
			expect(text).toContain(`\`${id}\``);
			expect(text).toContain("- Write the parser");
			expect(text).not.toContain("Ship it");

			// Straight back to wait, twice: everything left needs the result, so both block.
			branch.push(startEntry("w2", "wait"));
			expect(offered(await elapse(tool, 1_500_000))).toBe(false);
			branch.push(startEntry("w3", "wait"));
			expect(offered(await elapse(tool, 1_500_000))).toBe(false);

			// Other work in between: the items come back.
			branch.push(startEntry("b1", "bash"), startEntry("w4", "wait"));
			expect(offered(await tool.execute("wait-4", {}))).toBe(true);
			build.resolve("done");
		});

		test("does not count a tool started before the offer, however close in time", async () => {
			vi.useFakeTimers();
			const manager = new AsyncJobManager({ onJobComplete: () => {} });
			const build = Promise.withResolvers<string>();
			manager.register("bash", "build", async () => build.promise, { ownerId: "Main" });
			// A sibling started in the same batch, the same millisecond, just before the wait.
			const branch = [startEntry("b1", "bash"), startEntry("w1", "wait")];
			const tool = caller(branch, manager);
			expect(offered(await tool.execute("wait-1", {}))).toBe(true);
			branch.push(startEntry("w2", "wait"));
			expect(offered(await elapse(tool, 1_500_000))).toBe(false);
			build.resolve("done");
		});
	});
	describe("a reply wait", () => {});
});
