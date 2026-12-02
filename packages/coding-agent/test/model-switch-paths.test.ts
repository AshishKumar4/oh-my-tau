/**
 * Every user change of the active session's model runs `AgentSession.switchModel`: the session
 * decides from the context the target itself would read whether to compact with the current
 * model first, runs that pass with the target as its reader, and only then applies the model.
 *
 * Failure mode if this regresses: a switch path that applies the model directly lands the target
 * over its own compaction point (or window) and compacts again on its first request, re-reading
 * history the previous model had folded away.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { CompactionCancelledError, type CompactionOutcome } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { selectRpcModel } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import * as modelHubModule from "@oh-my-pi/pi-tui/overlays/model-hub";
import * as modelPickerModule from "@oh-my-pi/pi-tui/overlays/model-picker";
import { TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5") as Model;
const opus = getBundledModel("anthropic", "claude-opus-4-5") as Model;
const OPUS = `${opus.provider}/${opus.id}`;

/** One compact-first pass as it ran: its reader, and the model the session ran while it did. */
interface Pass {
	reader: string | undefined;
	activeDuring: string | undefined;
}

function reply(from: Model): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "Noted." }],
		api: from.api,
		provider: from.provider,
		model: from.id,
		usage: {
			input: 100,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 110,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 2,
	};
}

describe("user model switches run the session's one switch", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let state: SettingsTestState | undefined;
	let live: AgentSession | undefined;

	beforeEach(async () => {
		state = beginSettingsTest();
		tempDir = TempDir.createSync("@pi-model-switch-paths-");
		authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		restoreSettingsTestState(state);
		state = undefined;
		await live?.dispose();
		live = undefined;
		authStorage.close();
		AgentStorage.close();
		Bun.gc(true);
		tempDir.removeSync();
	});

	/**
	 * Sonnet runs ~10k tokens of context. Opus is the smol quick role, and its own compaction point
	 * (8k fixed) is below that context, so a switch onto it compacts with Sonnet first. The global
	 * settings carry the roles because the Ctrl+P cycle reads them.
	 */
	async function start(project?: Record<string, unknown>): Promise<AgentSession> {
		const config = {
			modelRoles: { default: `${sonnet.provider}/${sonnet.id}`, smol: OPUS },
			compaction: { modelThresholds: { [OPUS]: "f8000" } },
		};
		await Bun.write(tempDir.join("agent", "config.yml"), YAML.stringify(config));
		if (project) await Bun.write(tempDir.join(".omp", "config.yml"), YAML.stringify(project));
		const settings = await Settings.init({ agentDir: tempDir.join("agent"), cwd: tempDir.path() });
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage({ role: "user", content: "x".repeat(40_000), timestamp: 1 });
		sessionManager.appendMessage(reply(sonnet));
		const messages: AgentMessage[] = sessionManager.buildSessionContext().messages;
		const session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages } }),
			sessionManager,
			settings,
			modelRegistry: new ModelRegistry(authStorage),
			obfuscator: new SecretObfuscator([]),
		});
		live = session;
		return session;
	}

	/** An interactive context whose `/compact` records each pass and reports `outcome`. */
	function interactive(session: AgentSession, passes: Pass[], outcome: CompactionOutcome = "ok") {
		const showError = vi.fn();
		const ctx = createInteractiveModeContext({
			session,
			settings: session.settings,
			ui: { showOverlay: () => ({ hide: () => {}, setHidden: () => {}, isHidden: () => false }) },
			keybindings: { getKeys: () => [], getDisplayString: () => "" },
			showError,
			handleCompactCommand: async (_instructions, _mode, beforeFlush, options) => {
				passes.push({ reader: options?.readerModel?.id, activeDuring: session.model?.id });
				await beforeFlush?.(outcome);
				return outcome;
			},
		});
		return { ctx, showError };
	}

	/** The session's own compaction, recording each pass without a provider request. */
	function recordCompactions(session: AgentSession, passes: Pass[]): void {
		vi.spyOn(session, "compact").mockImplementation(async (_instructions, options) => {
			passes.push({ reader: options?.readerModel?.id, activeDuring: session.model?.id });
			return undefined;
		});
	}

	function openPicker(controller: SelectorController): modelPickerModule.ModelPickerCallbacks {
		let callbacks: modelPickerModule.ModelPickerCallbacks | undefined;
		vi.spyOn(modelPickerModule, "ModelPickerComponent").mockImplementation(function (...args: unknown[]) {
			callbacks = args[4] as modelPickerModule.ModelPickerCallbacks;
			return {};
		} as never);
		controller.showModelSelector({ temporaryOnly: true });
		if (!callbacks) throw new Error("model picker was not opened");
		return callbacks;
	}

	function openHub(controller: SelectorController): modelHubModule.ModelHubCallbacks {
		let callbacks: modelHubModule.ModelHubCallbacks | undefined;
		vi.spyOn(modelHubModule, "ModelHubComponent").mockImplementation(function (...args: unknown[]) {
			callbacks = args[4] as modelHubModule.ModelHubCallbacks;
			return { refreshAfterExternalMutation: () => {}, dispose: () => {} };
		} as never);
		controller.showModelSelector();
		if (!callbacks) throw new Error("model hub was not opened");
		return callbacks;
	}

	function slashRuntime(session: AgentSession, output: string[]): SlashCommandRuntime {
		return {
			session,
			sessionManager: session.sessionManager,
			settings: session.settings,
			cwd: tempDir.path(),
			output: text => {
				output.push(text);
			},
			refreshCommands: () => {},
			reloadPlugins: async () => {},
		} as SlashCommandRuntime;
	}

	const compactedFirst: Pass[] = [{ reader: opus.id, activeDuring: sonnet.id }];

	it.each<[string, (session: AgentSession, passes: Pass[]) => unknown]>([
		[
			"/switch in the TUI",
			(session, passes) => new SelectorController(interactive(session, passes).ctx).switchSessionModel(opus),
		],
		[
			"an Alt+P pick",
			(session, passes) =>
				openPicker(new SelectorController(interactive(session, passes).ctx)).onPick(opus, OPUS, {}),
		],
		[
			"an Alt+P quick-role pick",
			(session, passes) =>
				openPicker(new SelectorController(interactive(session, passes).ctx)).onPickRole?.({
					role: "smol",
					model: opus,
					explicitThinkingLevel: false,
				}),
		],
		[
			"a /model hub default assignment",
			(session, passes) =>
				openHub(new SelectorController(interactive(session, passes).ctx)).onAssign(
					opus,
					"default",
					undefined,
					OPUS,
				),
		],
		["Ctrl+P", (session, passes) => new InputController(interactive(session, passes).ctx).cycleRoleModel("backward")],
	])("%s compacts with the current model first, then switches", async (_path, run) => {
		const session = await start();
		const passes: Pass[] = [];

		await run(session, passes);

		expect(passes).toEqual(compactedFirst);
		expect(session.model?.id).toBe(opus.id);
	});

	it("a /model hub unassign that exposes another default compacts first, then switches", async () => {
		// The project default (Opus) shows once the global one is cleared.
		const session = await start({ modelRoles: { default: OPUS } });
		const passes: Pass[] = [];
		const hub = openHub(new SelectorController(interactive(session, passes).ctx));

		await hub.onUnassign("default");

		expect(passes).toEqual(compactedFirst);
		expect(session.model?.id).toBe(opus.id);
	});

	it.each(["/switch", "/model"])("%s outside the TUI compacts first, then switches", async command => {
		const session = await start();
		const passes: Pass[] = [];
		recordCompactions(session, passes);

		await executeAcpBuiltinSlashCommand(`${command} ${OPUS}`, slashRuntime(session, []));

		expect(passes).toEqual(compactedFirst);
		expect(session.model?.id).toBe(opus.id);
	});

	it.each<[string, (session: AgentSession) => Promise<unknown>]>([
		["RPC set_model", session => selectRpcModel(session, opus)],
		["the session's role cycle (RPC thread clients)", session => session.cycleRoleModels(["default", "smol"])],
	])("%s compacts first, then switches", async (_path, run) => {
		const session = await start();
		const passes: Pass[] = [];
		recordCompactions(session, passes);

		await run(session);

		expect(passes).toEqual(compactedFirst);
		expect(session.model?.id).toBe(opus.id);
	});

	it("the session's model cycle (RPC cycle_model) compacts first, then switches", async () => {
		const session = await start();
		const passes: Pass[] = [];
		recordCompactions(session, passes);
		session.setScopedModels([{ model: sonnet }, { model: opus }]);

		await session.cycleModel();

		expect(passes).toEqual(compactedFirst);
		expect(session.model?.id).toBe(opus.id);
	});

	it("a target that holds the context under its compaction point switches without a pass", async () => {
		const session = await start();
		const passes: Pass[] = [];
		const haiku = getBundledModel("anthropic", "claude-haiku-4-5") as Model;

		await new SelectorController(interactive(session, passes).ctx).switchSessionModel(haiku);

		expect(passes).toEqual([]);
		expect(session.model?.id).toBe(haiku.id);
	});

	// Contract: the one switch's outcomes. A cancelled pass keeps the current model; so does a failed
	// pass the target's window needed, or one that leaves the target still unable to hold the
	// context. Any other failed pass still switches. The switch lands before queued prompts run.
	describe("AgentSession.switchModel", () => {
		/** Opus with a window the ~10k-token context overflows. */
		const smallOpus: Model = { ...opus, contextWindow: 9_000, maxTokens: 1_000 };

		it.each<[CompactionOutcome, string]>([
			["failed", "compaction-failed"],
			["ok", "context-too-large"],
			["cancelled", "cancelled"],
		])("keeps the current model after a %s pass the target's window needs", async (outcome, reason) => {
			const session = await start();
			const apply = vi.fn(async () => {});

			const result = await session.switchModel({
				model: smallOpus,
				apply,
				compact: async (_reader, beforeFlush) => {
					await beforeFlush(outcome);
					return outcome;
				},
			});

			expect(result).toMatchObject({ switched: false, reason });
			expect(apply).not.toHaveBeenCalled();
			expect(session.model?.id).toBe(sonnet.id);
		});

		it("still switches when a pass the target only prefers fails, and reports the failure", async () => {
			const session = await start();
			const failure = new Error("summarizer down");
			vi.spyOn(session, "compact").mockRejectedValue(failure);

			const result = await session.switchModel({ model: opus, apply: () => session.setModelTemporary(opus) });

			expect(result).toMatchObject({ switched: true, compactionError: failure });
			expect(session.model?.id).toBe(opus.id);
		});

		it("keeps the current model when its own compaction is cancelled", async () => {
			const session = await start();
			vi.spyOn(session, "compact").mockRejectedValue(new CompactionCancelledError());

			const result = await session.switchModel({ model: opus, apply: () => session.setModelTemporary(opus) });

			expect(result).toMatchObject({ switched: false, reason: "cancelled" });
			expect(session.model?.id).toBe(sonnet.id);
		});

		it("lands the switch before the pass releases queued prompts, exactly once", async () => {
			const session = await start();
			const apply = vi.fn(() => session.setModelTemporary(opus));
			let modelWhenReleased: string | undefined;

			const result = await session.switchModel({
				model: opus,
				apply,
				compact: async (_reader, beforeFlush) => {
					await beforeFlush("ok");
					modelWhenReleased = session.model?.id;
					return "ok";
				},
			});

			expect(result.switched).toBe(true);
			expect(modelWhenReleased).toBe(opus.id);
			expect(apply).toHaveBeenCalledTimes(1);
		});
	});
});
