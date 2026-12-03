import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildTransformedCodexRequestBody } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SPECIAL_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/tools/special-tools";
import { isRecord, Snowflake } from "@oh-my-pi/pi-utils";

/** Direct declarations Codex 0.154 sends in Code Mode (`codex exec`, captured). */
const CAPTURED_CODEX_CODE_MODE: ReadonlySet<string> = new Set([
	"exec",
	"wait",
	"request_user_input",
	"followup_task",
	"interrupt_agent",
	"list_agents",
	"send_message",
	"spawn_agent",
	"wait_agent",
]);

/** Declaration names in the request's `additional_tools` item, namespaces flattened. */
function additionalToolNames(body: { input?: unknown }): string[] {
	const input = Array.isArray(body.input) ? body.input : [];
	const item = input.find(entry => isRecord(entry) && entry.type === "additional_tools");
	const names: string[] = [];
	const walk = (tools: unknown): void => {
		if (!Array.isArray(tools)) return;
		for (const tool of tools) {
			if (!isRecord(tool)) continue;
			if (tool.type === "namespace") walk(tool.tools);
			else if (typeof tool.name === "string") names.push(tool.name);
		}
	};
	walk(isRecord(item) ? item.tools : undefined);
	return names;
}

describe("Codex Code Mode surface on the wire", () => {
	const sessions: AgentSession[] = [];
	const dirs: string[] = [];

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose().catch(() => {});
		for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	});

	test("declares only the captured Code Mode set, keeping host actions behind `bash`", async () => {
		const dir = path.join(os.tmpdir(), `code-mode-wire-${Snowflake.next()}`);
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
			// Auto-QA registers `report_issue`; `ast_edit` stages previews `resolve`/`reject` act on.
			settings: Settings.isolated({ "providers.openai-codex.codeMode": "auto", "dev.autoqa": true }),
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
		if (!session.getEnabledToolNames().includes("ast_edit")) {
			await session.setActiveToolsByName([...session.getEnabledToolNames(), "ast_edit"]);
		}
		// Plan mode needs `propose`.
		session.setPlanModeState({ enabled: true, planFilePath: path.join(dir, "plan.md"), workflow: "parallel" });
		await session.setActiveToolsByName(session.getEnabledToolNames());

		const bodies: Array<{ input?: unknown }> = [];
		const mock = createMockModel({ responses: [{ content: ["ok"] }] });
		session.agent.streamFn = async (requestModel, context, options) => {
			// The session's own model: the request is built as the Codex provider builds it.
			bodies.push(await buildTransformedCodexRequestBody(model, context, undefined));
			return mock.stream(requestModel, context, options);
		};
		await session.prompt("hi");

		expect(bodies).toHaveLength(1);
		const declared = additionalToolNames(bodies[0]);
		// The special tools are host actions: none is declared. They run as `bash` commands, so while
		// plan mode or a staged preview needs them `bash` is declared as their transport. Beside it only
		// the captured Codex Code Mode tools and omp's state-machine `todo` are declared.
		expect(declared.filter(name => SPECIAL_TOOL_NAMES.has(name))).toEqual([]);
		expect(declared.filter(name => !CAPTURED_CODEX_CODE_MODE.has(name))).toEqual(["bash", "todo"]);
		expect(declared.toSorted()).toEqual(
			[
				"bash",
				"exec",
				"followup_task",
				"interrupt_agent",
				"list_agents",
				"send_message",
				"spawn_agent",
				"todo",
				"wait",
				"wait_agent",
			].toSorted(),
		);
	});
});
