import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import path from "node:path";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentCompactionThresholdOverride } from "@oh-my-pi/pi-coding-agent/config/compaction-threshold";
import { resetRegisteredArtifactDirsForTests } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";

import { fingerprintForkMessage, FORK_REQUEST_CONTEXT_TYPE } from "@oh-my-pi/pi-coding-agent/session/fork-context";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import { forkMessages } from "@oh-my-pi/pi-coding-agent/task/fork";
import {
	resolveEffectiveSubagentPolicy,
	runStructuredSubagent,
	type StructuredSubagentRequest,
} from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { __resetDirsFromEnvForTests, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const AGENT: AgentDefinition = {
	name: "worker",
	description: "Test worker",
	systemPrompt: "Do the assigned work.",
	source: "bundled",
	tools: ["read", "write", "ast_grep"],
	output: { type: "object", properties: { agent: { type: "boolean" } } },
};

function session(
	options: {
		cwd?: string;
		settings?: Settings;
		planMode?: boolean;
		outputSchema?: unknown;
		maxDepth?: number;
		taskDepth?: number;
		spawns?: string;
		isolationEnabled?: boolean;
		isolationApply?: boolean;
		modelRoles?: Record<string, string>;
		agentServiceTierOverrides?: Record<string, string>;
		agentCompactionThresholdOverrides?: Record<string, AgentCompactionThresholdOverride>;
		sessionAgents?: readonly AgentDefinition[];
	} = {},
): ToolSession {
	return {
		cwd: options.cwd ?? "/tmp",
		hasUI: false,
		outputSchema: options.outputSchema,
		settings:
			options.settings ??
			Settings.isolated({
				"task.maxRecursionDepth": options.maxDepth ?? 2,
				"task.isolation.enabled": options.isolationEnabled ?? false,
				"isolation.backend": "rcopy",
				"task.enableLsp": true,
				...(options.modelRoles ? { modelRoles: options.modelRoles } : {}),
				...(options.isolationApply !== undefined ? { "task.isolation.apply": options.isolationApply } : {}),
				...(options.agentServiceTierOverrides
					? { "task.agentServiceTierOverrides": options.agentServiceTierOverrides }
					: {}),
				...(options.agentCompactionThresholdOverrides
					? { "task.agentCompactionThresholdOverrides": options.agentCompactionThresholdOverrides }
					: {}),
			}),
		getSessionFile: () => null,
		getSessionSpawns: () => options.spawns ?? "*",
		getSessionAgents: () => options.sessionAgents ?? [],
		getPlanModeState: () => (options.planMode ? { enabled: true } : undefined),
		taskDepth: options.taskDepth,
	} as unknown as ToolSession;
}

function request(overrides: Partial<StructuredSubagentRequest> = {}): StructuredSubagentRequest {
	return {
		session: session(),
		invocationKind: "task",
		assignment: "Inspect the target.",
		agent: "worker",
		...overrides,
	};
}

function mockDiscovery(agent: AgentDefinition = AGENT): void {
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [agent], projectAgentsDir: null });
}

afterEach(() => {
	vi.restoreAllMocks();
	resetRegisteredArtifactDirsForTests();
});

describe("structured subagent primitive", () => {
	it("lets a caller-supplied definition past the spawns allow-list but not past the recursion depth", async () => {
		mockDiscovery();
		// A subagent lead with no `spawns` (task spawning disabled) still dispatches its own sidekick.
		const explicit = await resolveEffectiveSubagentPolicy(
			request({ agent: undefined, agentDefinition: AGENT, session: session({ spawns: "", taskDepth: 1 }) }),
		);
		expect(explicit.effectiveAgent.name).toBe("worker");
		// `task` spawning itself is not loosened by the same session policy.
		await expect(resolveEffectiveSubagentPolicy(request({ session: session({ spawns: "" }) }))).rejects.toThrow(
			"Cannot spawn 'worker'. Allowed: none (spawns disabled for this agent)",
		);
		// The explicit definition occupies a recursion level like any child.
		await expect(
			resolveEffectiveSubagentPolicy(
				request({ agent: undefined, agentDefinition: AGENT, session: session({ maxDepth: 1, taskDepth: 1 }) }),
			),
		).rejects.toThrow("Cannot spawn another agent at task depth 1; maximum depth is 1.");
	});

	it("seeds a forked child's journal with the inherited history before the brief", async () => {
		mockDiscovery({ ...AGENT, output: undefined });
		using tempDir = TempDir.createSync("@omp-forked-subagent-");
		const parentFile = path.join(tempDir.path(), "parent.jsonl");

		// A real createAgentSession with a mock model: the child session is built
		// on the executor's seeded journal and its first provider request carries
		// the inherited history ahead of the brief.
		registerMockApi();
		// The agent declares no output schema, so the child has no `yield`: its reply is the result.
		const mockModel = createMockModel({
			provider: "mock",
			handler: () => ({ content: ["BLUE-HERON-42"], stopReason: "stop" }),
		});
		const authStorage = createInMemoryAuthStorage();
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		authStorage.keys.setRuntime("mock", "test-key");
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([mockModel]);
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		vi.spyOn(modelRegistry, "hasConfiguredAuth").mockReturnValue(true);

		const parentManager = SessionManager.inMemory();
		parentManager.appendMessage({ role: "user", content: "remember BLUE-HERON-42", timestamp: 1 } as never);
		parentManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "Noted." }],
			api: "openai-responses",
			provider: "openai",
			model: "mock",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 2,
		} as never);

		const forkedSession = {
			...session(),
			cwd: tempDir.path(),
			authStorage,
			modelRegistry,
			sessionManager: parentManager,
			eventBus: new EventBus(),
			getSessionFile: () => parentFile,
			enableMCP: false,
			enableLsp: false,
			extensionPaths: [] as string[],
			preparedExtensions: [],
			customToolPaths: [],
			effectiveExtensionRoots: () => ({
				explicit: [] as string[],
				mode: "explicit-only" as const,
				configured: [] as string[],
				configuredLevel: "project" as const,
			}),
		} as unknown as ToolSession;
		const inherited = forkMessages(forkedSession, "all", undefined);

		let childManager: SessionManager | undefined;
		let contextAtCreate: unknown[] | undefined;
		const realCreateAgentSession = sdkModule.createAgentSession;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			childManager = options?.sessionManager as SessionManager | undefined;
			contextAtCreate = childManager?.buildSessionContext().messages;
			return realCreateAgentSession(options);
		});

		const settled = await runStructuredSubagent(
			request({
				session: forkedSession,
				model: "mock/mock-model",
				assignment: "Reply with the phrase only.",
				fork: {
					messages: inherited,
					request: {
						request: {
							provider: "openai-codex-responses",
							model: "gpt-5",
							baseUrl: "https://api.openai.com/v1",
							accountId: "acct-parent",
							sessionId: "sess-parent",
							threadId: "thread-parent",
							input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "seed" }] }],
						},
						messageFingerprints: inherited.map(fingerprintForkMessage),
					},
				},
			}),
		);

		expect(settled.result.exitCode).toBe(0);
		// The session was built on top of the inherited history…
		expect(contextAtCreate).toEqual(inherited);
		// …and the first provider request saw that history ahead of the brief.
		expect(mockModel.calls).toHaveLength(1);
		const firstContext = mockModel.calls[0]!.context.messages;
		expect(JSON.stringify(firstContext[0])).toContain("remember BLUE-HERON-42");
		expect(firstContext[1]?.role).toBe("assistant");
		expect(JSON.stringify(firstContext[1])).toContain("Noted.");
		expect(JSON.stringify(firstContext[inherited.length])).toContain("Reply with the phrase only.");
		// The child journal is its own file under the parent's artifacts dir,
		// with the inherited turns persisted ahead of the brief.
		const journalFile = path.join(tempDir.path(), "parent", `${settled.result.id}.jsonl`);
		const journal = (await fs.readFile(journalFile, "utf8"))
			.trim()
			.split("\n")
			.map(
				line =>
					JSON.parse(line) as {
						type?: string;
						customType?: string;
						data?: { request?: { sessionId?: string } };
						message?: { role?: string; content?: unknown };
					},
			);
		const messageEntries = journal.filter(entry => entry.type === "message");
		const roles = messageEntries.map(entry => entry.message?.role);
		expect(roles.slice(0, 3)).toEqual(["user", "assistant", "user"]);
		expect(messageEntries[0]?.message?.content).toBe("remember BLUE-HERON-42");
		expect(JSON.stringify(messageEntries[2]?.message?.content)).toContain("Reply with the phrase only.");
		// The inherited provider-native request is persisted as a custom marker
		// so restarts and nested forks keep the shared prompt-cache lineage.
		const forkMarker = journal.find(
			entry => entry.type === "custom" && entry.customType === FORK_REQUEST_CONTEXT_TYPE,
		);
		expect(forkMarker?.data?.request?.sessionId).toBe("sess-parent");
	});
});
