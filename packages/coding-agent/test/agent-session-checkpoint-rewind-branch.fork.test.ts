import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModel, type MockResponseSource } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";

const checkpointSchema = type({ goal: type("string") });
const rewindSchema = type({ report: type("string") });

const checkpointTool: AgentTool<typeof checkpointSchema, { startedAt: string }> = {
	name: "checkpoint",
	label: "Checkpoint",
	description: "Create a checkpoint",
	parameters: checkpointSchema,
	async execute(_toolCallId, params) {
		return {
			content: [{ type: "text" as const, text: `checkpoint:${params.goal}` }],
			details: { startedAt: "2026-01-01T00:00:00.000Z" },
		};
	},
};

const rewindTool: AgentTool<typeof rewindSchema, { report: string; rewound: boolean }> = {
	name: "rewind",
	label: "Rewind",
	description: "Rewind to the checkpoint",
	parameters: rewindSchema,
	async execute(_toolCallId, params) {
		return {
			content: [{ type: "text" as const, text: "rewind requested" }],
			details: { report: params.report, rewound: true },
		};
	},
};

type Harness = {
	session: AgentSession;
	authStorage: AuthStorage;
	extraSessions: AgentSession[];
	tempDir: TempDir;
};

const activeHarnesses: Harness[] = [];

afterEach(async () => {
	while (activeHarnesses.length > 0) {
		const harness = activeHarnesses.pop();
		for (const extraSession of harness?.extraSessions ?? []) {
			await extraSession.dispose();
		}
		await harness?.session.dispose();
		harness?.authStorage.close();
		harness?.tempDir.removeSync();
	}
});

async function createHarness(
	responses: MockResponseSource,
	tools: AgentTool[] = [checkpointTool as AgentTool, rewindTool as AgentTool],
	options?: {
		onAgentEnd?: (willContinue: boolean | undefined) => void;
		resolveFallbackTool?: (name: string) => AgentTool | undefined;
	},
): Promise<Harness & { mock: MockModel }> {
	const tempDir = TempDir.createSync("@pi-checkpoint-rewind-branch-");
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("mock", "test-key");

	const mock = createMockModel({ responses });
	const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"todo.eager": "default",
		"todo.reminders": false,
	});
	settings.setModelRole("default", `${mock.provider}/${mock.id}`);
	const toolRegistry = new Map(tools.map(tool => [tool.name, tool]));
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: {
			model: mock,
			systemPrompt: ["Test"],
			tools,
			messages: [],
		},
		convertToLlm,
		streamFn: mock.stream,
		resolveFallbackTool: options?.resolveFallbackTool,
	});

	const sessionManager = SessionManager.inMemory(tempDir.path());
	let extensionRunner: ExtensionRunner | undefined;
	if (options?.onAgentEnd) {
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("agent_end", event => options.onAgentEnd?.(event.willContinue));
			},
			tempDir.path(),
			new EventBus(),
			runtime,
			"capture-agent-end",
		);
		extensionRunner = new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry);
	}

	const session = new AgentSession({
		agent,
		sessionManager,
		settings,
		modelRegistry,
		toolRegistry,
		extensionRunner,
	});
	const harness = { session, authStorage, tempDir, extraSessions: [] };
	activeHarnesses.push(harness);
	return { ...harness, mock };
}

describe("AgentSession checkpoint rewind branch context", () => {
	it("records the producing prompt before reparented sibling replies on the rewind branch", async () => {
		const taskTool: AgentTool = {
			name: "task",
			label: "Task",
			description: "Run a subagent",
			parameters: type({ goal: "string" }),
			async execute() {
				return { content: [{ type: "text", text: "<task-result>completed work</task-result>" }] };
			},
		};
		const promptChangingCheckpoint: AgentTool<typeof checkpointSchema, { startedAt: string }> = {
			...checkpointTool,
			async execute(toolCallId, params, signal, onUpdate, context) {
				session.agent.setSystemPrompt(["Changed"]);
				return checkpointTool.execute(toolCallId, params, signal, onUpdate, context);
			},
		};
		const { session } = await createHarness(
			[
				{
					content: [{ type: "toolCall", id: "checkpoint", name: "checkpoint", arguments: { goal: "inspect" } }],
					stopReason: "toolUse",
				},
				{
					content: [
						{ type: "toolCall", id: "rewind", name: "rewind", arguments: { report: "investigation complete" } },
						{ type: "toolCall", id: "task", name: "task", arguments: { goal: "complete work" } },
					],
					stopReason: "toolUse",
				},
				{ content: ["DONE"], stopReason: "stop" },
			],
			[promptChangingCheckpoint, rewindTool, taskTool],
		);
		const recordedPromptBefore = (entryId: string): string | undefined => {
			for (let entry = session.sessionManager.getEntry(entryId); entry;) {
				if (entry.type === "custom" && entry.customType === "system-prompt-digest") {
					return typeof entry.data === "string" ? entry.data : undefined;
				}
				entry = entry.parentId ? session.sessionManager.getEntry(entry.parentId) : undefined;
			}
			return undefined;
		};

		await session.prompt("investigate with a subagent");

		const replies = session.sessionManager
			.getEntries()
			.filter(entry => entry.type === "message" && entry.message.role === "assistant");
		const rewindReply = replies.find(
			entry =>
				entry.type === "message" &&
				entry.message.role === "assistant" &&
				entry.message.content.some(block => block.type === "toolCall" && block.id === "rewind"),
		);
		const reparentedReply = replies.find(
			entry =>
				entry !== rewindReply &&
				entry.type === "message" &&
				entry.message.role === "assistant" &&
				entry.message.content.some(block => block.type === "toolCall" && block.id === "task"),
		);
		const firstReply = replies[0];
		if (!rewindReply || !reparentedReply || !firstReply) throw new Error("Expected original and reparented replies");
		const explorationDigest = recordedPromptBefore(rewindReply.id);
		expect(explorationDigest).toBeDefined();
		expect(recordedPromptBefore(reparentedReply.id)).toBe(explorationDigest);
		expect(recordedPromptBefore(reparentedReply.id)).not.toBe(recordedPromptBefore(firstReply.id));
	});
});
