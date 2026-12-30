import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Context } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { Snowflake } from "@oh-my-pi/pi-utils";

const LEGACY_MOUNT_NOTICE = "<system-notice>xd:// device inventory changed: mounted xd://ast_edit</system-notice>";
const ROSTER_NOTICE = "<system-notice>Tools added: ast_edit</system-notice>";
const MOUNT_NOTICE = "<system-notice>Tool commands mounted in bash: ast_edit</system-notice>";

describe("host notices on a client-owned wire", () => {
	const sessions: AgentSession[] = [];
	const dirs: string[] = [];

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose().catch(() => {});
		for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	});

	async function sessionOn(provider: string, id: string): Promise<{ session: AgentSession; contexts: Context[] }> {
		const dir = path.join(os.tmpdir(), `host-notices-${Snowflake.next()}`);
		fs.mkdirSync(dir, { recursive: true });
		dirs.push(dir);
		const authStorage = await AuthStorage.create(path.join(dir, "auth.db"));
		authStorage.keys.setRuntime(provider, "test-key");
		const model = getBundledModel(provider, id);
		if (!model) throw new Error(`Expected bundled ${provider}/${id}`);
		// A resumed conversation: a user turn, the host notices older and current builds saved, a tool round.
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage({ role: "user", content: "first question", timestamp: 1 });
		sessionManager.appendCustomMessageEntry("xdev-mount-notice", LEGACY_MOUNT_NOTICE, false);
		sessionManager.appendCustomMessageEntry("tool-roster-notice", ROSTER_NOTICE, false);
		sessionManager.appendCustomMessageEntry("tool-command-mount-notice", MOUNT_NOTICE, false);
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "README.md" } }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 2,
		});
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "call_1",
			toolName: "read",
			content: [{ type: "text", text: "readme contents" }],
			isError: false,
			timestamp: 3,
		});
		const { session } = await createAgentSession({
			cwd: dir,
			agentDir: dir,
			modelRegistry: new ModelRegistry(authStorage, path.join(dir, "models.yml")),
			sessionManager,
			settings: Settings.isolated(),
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
		const contexts: Context[] = [];
		const mock = createMockModel({ responses: [{ content: ["ok"] }] });
		session.agent.streamFn = (requestModel, context, options) => {
			contexts.push(context);
			return mock.stream(requestModel, context, options);
		};
		return { session, contexts };
	}

	test("agy reads the user turns and tool results without omp's legacy or current host notices", async () => {
		const { session, contexts } = await sessionOn("antigravity-cli", "gemini-4-neon");
		await session.prompt("next question");

		expect(contexts).toHaveLength(1);
		// What agy holds reaches it too, read where it needs it.
		const wire = JSON.stringify([...(contexts[0].held ?? []), ...contexts[0].messages]);
		expect(wire).not.toContain("xd:// device inventory changed");
		expect(wire).not.toContain(ROSTER_NOTICE);
		expect(wire).not.toContain(MOUNT_NOTICE);
		expect(wire).toContain("first question");
		expect(wire).toContain("readme contents");
		expect(wire).toContain("next question");
	});

	test("a model omp serves keeps the notices", async () => {
		const { session, contexts } = await sessionOn("anthropic", "claude-sonnet-4-5");
		await session.prompt("next question");

		const wire = JSON.stringify(contexts[0].messages);
		expect(wire).toContain(ROSTER_NOTICE);
		expect(wire).toContain(MOUNT_NOTICE);
	});
});
