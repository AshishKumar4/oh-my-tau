import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { queueResolveHandler } from "@oh-my-pi/pi-coding-agent/tools/resolve";
import { Snowflake } from "@oh-my-pi/pi-utils";
import { buildNamedToolChoice } from "../src/utils/tool-choice";

// Contract: under Codex Code Mode a staged preview always has one working way to be settled. Where
// `bash` runs tool commands, `resolve`/`reject` are its commands; without that transport they are
// declared directly, so the model's `resolve` call reaches the pending action.
describe("Code Mode special tools without the command transport", () => {
	const sessions: AgentSession[] = [];
	const dirs: string[] = [];

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose().catch(() => {});
		for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	});

	test.each([
		["tool commands off", { "tools.commands": false }],
		["no bash in the roster", { "tools.disabled": ["bash"] }],
	] as const)("settles a staged ast_edit preview with %s", async (_label, overrides) => {
		const dir = path.join(os.tmpdir(), `code-mode-transport-${Snowflake.next()}`);
		fs.mkdirSync(dir, { recursive: true });
		dirs.push(dir);
		const authStorage = await AuthStorage.create(path.join(dir, "auth.db"));
		authStorage.keys.setRuntime("openai-codex", "test-key");
		const model = getBundledModel<"openai-codex-responses">("openai-codex", "gpt-6-astra");
		if (!model) throw new Error("Expected bundled openai-codex/gpt-6-astra");
		const { session } = await createAgentSession({
			cwd: dir,
			agentDir: dir,
			modelRegistry: new ModelRegistry(authStorage, path.join(dir, "models.yml")),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "providers.openai-codex.codeMode": "auto", ...overrides }),
			model,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});
		sessions.push(session);
		expect(session.getCodeModeDirectToolNames()).toContain("eval");
		expect(session.getActiveToolNames()).not.toContain("bash");

		// The preview `ast_edit` stages through the eval bridge.
		let applied = 0;
		const toolSession = {
			settings: session.settings,
			getToolChoiceQueue: () => session.toolChoiceQueue,
			buildToolChoice: (name: string) => buildNamedToolChoice(name, model),
			peekQueueInvoker: () => session.peekQueueInvoker(),
			peekPendingInvoker: () => session.peekPendingInvoker(),
			clearPendingInvokers: () => session.clearPendingInvokers(),
			peekPlanProposalHandler: () => session.peekPlanProposalHandler(),
		} as unknown as ToolSession;
		queueResolveHandler(toolSession, {
			label: "AST Edit: 1 replacement in 1 file",
			sourceToolName: "ast_edit",
			apply: async () => {
				applied++;
				return { content: [{ type: "text", text: "Applied" }] };
			},
		});

		session.agent.streamFn = createMockModel({
			id: model.id,
			provider: model.provider,
			responses: [
				{
					content: [
						{
							type: "toolCall",
							id: "call_resolve",
							name: "resolve",
							arguments: { reason: "The rename is right." },
						},
					],
					stopReason: "toolUse",
				},
				{ content: ["Applied the rename."], stopReason: "stop" },
			],
		}).stream;
		await session.prompt("Apply the staged rename.");

		const result = session.messages.find(
			(message): message is ToolResultMessage =>
				message.role === "toolResult" && message.toolCallId === "call_resolve",
		);
		expect(result?.isError).toBe(false);
		expect(applied).toBe(1);
		expect(session.getCodeModeDirectToolNames()).toContain("resolve");
	});
});
