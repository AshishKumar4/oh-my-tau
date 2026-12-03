import type { ToolCommandState } from "@oh-my-pi/pi-coding-agent/tools/tool-commands";
import { createModeTerminal } from "./helpers/mode-terminal";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { type Api, Effort, type Model } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { InteractiveMode } from "../src/modes/interactive-mode";

import { cfgStartupQuiet } from "@oh-my-pi/pi-coding-agent/modes/settings";

function makeTool(name: string): AgentTool {
	return {
		name,
		label: name,
		description: `Fake ${name}`,
		parameters: type({}),
		async execute() {
			return { content: [{ type: "text" as const, text: "ok" }] };
		},
	};
}

interface HarnessOptions {
	extraRegistryTools?: readonly AgentTool[];
	builtInToolNames?: Iterable<string>;
	/** Registry tools active from the first turn, alongside the built-in `read`. */
	initialActiveTools?: readonly AgentTool[];
	rebuildGate?: { fail: boolean; calls?: number };
	toolCommands?: ToolCommandState;
	/** Registers the built-in `write` only once plan mode asks for its transport, as a restricted tool set does. */
	/** Provider/id of the initial model; defaults to `anthropic/claude-sonnet-4-5`. */
	initialModel?: { provider: string; id: string };
}

describe("InteractiveMode plan.defaultOnStartup", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let mode: InteractiveMode | undefined;
	let session: AgentSession | undefined;

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-default-plan-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		cfgStartupQuiet.set(Settings.instance, true);
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		mode?.stop();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		mode = undefined;
		session = undefined;
		authStorage = undefined as unknown as AuthStorage;
		tempDir = undefined as unknown as TempDir;
		resetSettingsForTest();
	});

	function modelOrThrow(registry: ModelRegistry, id: string): Model<Api> {
		const model = registry.find("anthropic", id);
		if (!model) throw new Error(`Expected anthropic model ${id} to exist`);
		return model;
	}

	/** Build an InteractiveMode over a brand-new (never-persisted) session.
	 *  `extraRegistryTools` registers additional tools that are NOT initially
	 *  active — modeling tools hidden by `tools.discoveryMode === "all"` that
	 *  modes may force-activate on entry. `builtInToolNames` marks which registry
	 *  entries still have built-in provenance after extension shadowing. */
	function createHarness(settings: Settings, options: HarnessOptions = {}): InteractiveMode {
		const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), `models-${Bun.nanoseconds()}.yml`));
		const requested = options.initialModel;
		const initialModel = requested
			? (registry.find(requested.provider, requested.id) ??
				(() => {
					throw new Error(`Expected ${requested.provider}/${requested.id} to exist`);
				})())
			: modelOrThrow(registry, "claude-sonnet-4-5");
		const readTool = makeTool("read");
		// AgentSession requires a Map-typed tool registry; `read` is the initial
		// active tool. Plan approval is a `write` to xd://propose, so plan-mode
		// entry only augments the built-in `write` tool when present.
		const toolCommands = options.toolCommands;
		const toolRegistry = toolCommands?.tools ?? new Map<string, AgentTool>();
		toolRegistry.set(readTool.name, readTool);
		for (const tool of options.extraRegistryTools ?? []) {
			toolRegistry.set(tool.name, tool);
		}
		const manager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), `active-${Bun.nanoseconds()}`));
		const createdSession = new AgentSession({
			agent: new Agent({
				initialState: {
					model: initialModel,
					systemPrompt: ["Test"],
					tools: [readTool, ...(options.initialActiveTools ?? [])],
					messages: [],
					thinkingLevel: Effort.Medium,
				},
			}),
			sessionManager: manager,
			settings,
			modelRegistry: registry,
			toolRegistry,
			builtInToolNames: options.builtInToolNames ?? ["read"],
			rebuildSystemPrompt: options.rebuildGate
				? async () => {
						if (options.rebuildGate) options.rebuildGate.calls = (options.rebuildGate.calls ?? 0) + 1;
						if (options.rebuildGate?.fail) throw new Error("rebuild failed");
						return { systemPrompt: ["Test"] };
					}
				: undefined,
			toolCommands,
		});
		session = createdSession;
		// The reactive TUI drives a scripted terminal in tests.
		mode = new InteractiveMode(
			createdSession,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			createModeTerminal().frame,
		);
		return mode;
	}

	it("keeps plan approval behind `bash` when plan mode starts under Code Mode", async () => {
		// Plan approval is the `propose` command. Code Mode demotes every non-direct tool behind `eval`
		// and declares no host action of its own, so `bash` stays direct as the command transport while
		// plan mode needs it — plan mode state must be visible before the entry partition runs, or
		// approval strands inside an eval result.
		const evalTool = { ...makeTool("eval"), supportsCodeModeTransport: () => true };
		const bashTool = makeTool("bash");
		const toolRegistry = new Map<string, AgentTool>([[bashTool.name, bashTool]]);
		const created = createHarness(
			Settings.isolated({
				"plan.defaultOnStartup": true,
				"compaction.enabled": false,
				"providers.openai-codex.codeMode": "auto",
			}),
			{
				extraRegistryTools: [makeTool("write"), makeTool("propose"), evalTool],
				builtInToolNames: ["read", "write", "bash"],
				initialActiveTools: [evalTool, bashTool],
				initialModel: { provider: "openai-codex", id: "gpt-5.6-sol" },
				toolCommands: {
					tools: toolRegistry,
					mountedNames: new Set(),
					builtInNames: new Set(["bash"]),
					isActive: name => name === "bash",
				},
			},
		);

		await created.init({ suppressWelcomeIntro: true });

		expect(created.planModeEnabled).toBe(true);
		expect(session?.getCodeModeDirectToolNames()).toContain("bash");
		expect(session?.getActiveToolNames()).not.toContain("propose");
		expect(session?.getCodeModeDirectToolNames()).not.toContain("propose");
		expect(session?.getActiveToolNames()).toContain("eval");
	});
});
