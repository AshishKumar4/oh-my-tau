/**
 * Contracts: task.batch gating (batch spawning + shared context).
 *
 * 1. The wire schema is shape-swapped by `task.batch`: `{ context, tasks[] }`
 *    when on (per-spawn fields — including `model`, `isolated`, `outputSchema`, and
 *    `schemaMode` — live in the items), the flat form exposes those fields
 *    directly. The stale `schema` field is never accepted.
 * 2. Shape validation rejects stale `schema`, `tasks`/`context` while batch
 *    is disabled, top-level `task` in batch calls, empty/invalid items,
 *    duplicate names, and a missing shared `context`.
 * 3. With `async.enabled=true`, a batch call registers one background job per
 *    item; with `async.enabled=false`, it blocks and returns merged results.
 *    Both modes forward the shared `context`; the flat form stays accepted at
 *    runtime for internal callers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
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
import { isRecord } from "@oh-my-pi/pi-utils";

import { cfgTaskDisabledAgents, cfgTaskStructured } from "@oh-my-pi/pi-coding-agent/task/settings";

const taskAgent: AgentDefinition = {
	name: "task",
	description: "General-purpose task agent",
	systemPrompt: "You are a task agent.",
	source: "bundled",
};

function createSession(
	options: {
		manager?: AsyncJobManager;
		settings?: Record<string, unknown>;
		agentId?: string;
		planMode?: boolean;
		spawns?: string;
	} = {},
): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		settings: Settings.isolated(options.settings ?? {}),
		getSessionFile: () => null,
		getSessionSpawns: () => options.spawns ?? "*",
		getAgentId: () => options.agentId ?? null,
		getPlanModeState: options.planMode ? () => ({ enabled: true }) : undefined,
		asyncJobManager: options.manager,
	} as unknown as ToolSession;
}

function getSchemaProperties(tool: TaskTool): Record<string, unknown> {
	const properties = toolWireSchema(tool).properties;
	return isRecord(properties) ? properties : {};
}

function getBatchItemProperties(tool: TaskTool): Record<string, unknown> {
	const tasks = getSchemaProperties(tool).tasks;
	if (!isRecord(tasks) || !isRecord(tasks.items) || !isRecord(tasks.items.properties)) return {};
	return tasks.items.properties;
}

function makeResult(id: string, overrides: Partial<SingleResult> = {}): SingleResult {
	return {
		index: 0,
		id,
		agent: "task",
		agentSource: "bundled",
		task: "task prompt",
		assignment: "Do the thing.",
		exitCode: 0,
		output: "All done.",
		stderr: "",
		truncated: false,
		durationMs: 5,
		tokens: 0,
		requests: 1,
		...overrides,
	};
}

function mockDiscovery(agent: AgentDefinition | AgentDefinition[] = taskAgent): void {
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
		agents: Array.isArray(agent) ? agent : [agent],
		projectAgentsDir: null,
	});
}
describe("task.batch schema gating", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("keeps outputSchema and schemaMode on the wire shape and description with task.structured off", async () => {
		// A call that declares a schema gets a structured result whatever the
		// setting, so the fields stay advertised (and the wire schema static).
		mockDiscovery();

		const flat = await TaskTool.create(createSession({ settings: { "task.batch": false } }));
		expect(getSchemaProperties(flat).outputSchema).toBeDefined();
		expect(getSchemaProperties(flat).schemaMode).toBeDefined();
		expect(flat.description).toContain("`outputSchema` overrides agent/session schemas");

		const batch = await TaskTool.create(createSession({ settings: { "task.batch": true, "async.enabled": true } }));
		expect(getBatchItemProperties(batch).outputSchema).toBeDefined();
		expect(getBatchItemProperties(batch).schemaMode).toBeDefined();
		expect(batch.description).toContain("`outputSchema` overrides agent/session schemas");
	});

	it("marks agents that declare a result contract while task.structured is off", async () => {
		mockDiscovery([
			taskAgent,
			{ ...taskAgent, name: "reporter", description: "Reports a verdict", structured: true },
			{ ...taskAgent, name: "auditor", description: "Audits", output: { properties: { ok: { type: "boolean" } } } },
		]);
		const session = createSession({ settings: { "task.batch": true, "async.enabled": true } });
		const tool = await TaskTool.create(session);
		const navigation = "nested /reports/0/data";

		const optedIn = tool.description;
		expect(optedIn).toContain(navigation);
		expect(optedIn).toContain("`outputSchema` or STRUCTURED agent parsed payload, even invalid");
		expect(optedIn).toContain("- `reporter` (STRUCTURED; schema result): Reports a verdict");
		expect(optedIn).toContain("- `auditor` (STRUCTURED; schema result): Audits");
		expect(optedIn).toContain("- `task`: General-purpose task agent");

		cfgTaskDisabledAgents.override(session.settings, ["reporter", "auditor"]);
		const noneOptedIn = tool.description;
		expect(noneOptedIn).toContain("`outputSchema` parsed payload, even invalid");
		expect(noneOptedIn).not.toContain("STRUCTURED");

		cfgTaskDisabledAgents.override(session.settings, []);
		cfgTaskStructured.override(session.settings, true);
		const settingOn = tool.description;
		expect(settingOn).toContain("`outputSchema` parsed payload, even invalid");
		expect(settingOn).not.toContain("STRUCTURED");
	});
});

describe("task.batch spawning", () => {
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

	it("spawns schema-less, yield-less children by default when nothing declares a schema", async () => {
		mockDiscovery();
		let captured: { outputSchema?: unknown; outputSchemaSource?: string } | undefined;
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			captured = {
				outputSchema: options.outputSchema,
				outputSchemaSource: options.outputSchemaSource,
			};
			return makeResult(options.id ?? "?");
		});

		const manager = createManager();
		const tool = await TaskTool.create(
			createSession({ manager, settings: { "async.enabled": true, "task.batch": true } }),
		);
		const result = await tool.execute("tc-prose", {
			agent: "task",
			name: "Prose",
			task: "Do the thing.",
		} as TaskParams);

		await manager.getJob(result.details!.async!.jobId)!.promise;
		expect(captured).toEqual({ outputSchema: undefined, outputSchemaSource: undefined });
	});

	it.each([
		{
			declared: "a caller outputSchema",
			agent: taskAgent,
			outputSchema: { type: "object", properties: { caller: { type: "number" } } },
			source: "caller",
		},
		{
			declared: "an agent output",
			agent: { ...taskAgent, output: { type: "object", properties: { agent: { type: "string" } } } },
			outputSchema: undefined,
			source: "agent",
		},
	])("keeps the result contract with task.structured off for $declared", async ({ agent, outputSchema, source }) => {
		mockDiscovery(agent);
		let captured: { outputSchema?: unknown; outputSchemaSource?: string } | undefined;
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			captured = {
				outputSchema: options.outputSchema,
				outputSchemaSource: options.outputSchemaSource,
			};
			return makeResult(options.id ?? "?");
		});

		const manager = createManager();
		const tool = await TaskTool.create(
			createSession({ manager, settings: { "async.enabled": true, "task.batch": true } }),
		);
		const result = await tool.execute("tc-declared", {
			agent: "task",
			name: "Declared",
			task: "Do the thing.",
			...(outputSchema ? { outputSchema } : {}),
		} as TaskParams);

		await manager.getJob(result.details!.async!.jobId)!.promise;
		expect(captured).toEqual({ outputSchema: outputSchema ?? agent.output, outputSchemaSource: source });
	});
});
