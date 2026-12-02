/**
 * Every user change of the active session's model runs `AgentSession.selectModel`: the session
 * decides from the context the target itself would read whether to compact with the current
 * model first, runs that pass with the target as its reader, and applies the model inside it.
 *
 * Failure mode if this regresses: a switch path that applies the model directly lands the target
 * over its own compaction point (or window) and compacts again on its first request, re-reading
 * history the previous model had folded away.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { CompactionCancelledError, type CompactionOutcome } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { selectRpcModel } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import type { Component } from "@oh-my-pi/pi-tui";
import { ModelHubComponent } from "@oh-my-pi/pi-tui/overlays/model-hub";
import { ModelPickerComponent } from "@oh-my-pi/pi-tui/overlays/model-picker";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

const ENTER = "\n";
const UP = "\x1b[A";
const RIGHT = "\x1b[C";

function anthropic(id: string): Model {
	const model = getBundledModel("anthropic", id);
	if (!model) throw new Error(`Expected bundled anthropic/${id}`);
	return model;
}

const sonnet = anthropic("claude-sonnet-4-5");
const opus = anthropic("claude-opus-4-5");
const OPUS = `${opus.provider}/${opus.id}`;

/** One compact-first pass as it ran: its reader, and the model the session ran while it did. */
interface Pass {
	reader: string | undefined;
	activeDuring: string | undefined;
}

function reply(from: Model, text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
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

	beforeAll(async () => {
		await initTheme();
	});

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
	 * settings carry the roles because the Ctrl+P cycle reads them; `defaultModel` overrides the
	 * configured default. Every compact-first pass is recorded, then runs for real (the summarizer
	 * finds nothing to cut from one large message, so it settles without a provider request).
	 */
	async function start(
		options: { defaultModel?: string; project?: Record<string, unknown>; roles?: Record<string, string> } = {},
	) {
		const config = {
			modelRoles: {
				default: options.defaultModel ?? `${sonnet.provider}/${sonnet.id}`,
				smol: OPUS,
				...options.roles,
			},
			compaction: { modelThresholds: { [OPUS]: "f8000" } },
		};
		await Bun.write(tempDir.join("agent", "config.yml"), YAML.stringify(config));
		if (options.project) await Bun.write(tempDir.join(".omp", "config.yml"), YAML.stringify(options.project));
		const settings = await Settings.init({ agentDir: tempDir.join("agent"), cwd: tempDir.path() });
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage({ role: "user", content: "x".repeat(40_000), timestamp: 1 });
		sessionManager.appendMessage(reply(sonnet, "Noted."));
		const messages: AgentMessage[] = sessionManager.buildSessionContext().messages;
		const mock = createMockModel({ handler: { content: ["ok"] } });
		const session = new AgentSession({
			agent: new Agent({
				initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages },
				streamFn: mock.stream,
			}),
			sessionManager,
			settings,
			modelRegistry: new ModelRegistry(authStorage),
			obfuscator: new SecretObfuscator([]),
		});
		session.setScopedModels([{ model: sonnet }, { model: opus }]);
		live = session;
		const passes: Pass[] = [];
		const compact = session.compact.bind(session);
		vi.spyOn(session, "compact").mockImplementation(async (instructions, compactOptions) => {
			passes.push({ reader: compactOptions?.readerModel?.id, activeDuring: session.model?.id });
			return compact(instructions, compactOptions);
		});
		return { session, passes };
	}

	/** An interactive context over `session` whose `/compact` runs the session's compaction, and the overlays it opens. */
	function interactive(session: AgentSession): { ctx: InteractiveModeContext; overlays: Component[] } {
		const overlays: Component[] = [];
		const ctx = createInteractiveModeContext({
			session,
			settings: session.settings,
			ui: {
				showOverlay: (component: Component) => {
					overlays.push(component);
					return { hide: () => {}, setHidden: () => {}, isHidden: () => false };
				},
				terminal: { rows: 40, columns: 160 },
			},
			keybindings: { getKeys: () => [], getDisplayString: () => "" },
			handleCompactCommand: async (_instructions, mode, _beforeFlush, options) => {
				try {
					await session.compact(undefined, { ...options, mode });
					return "ok";
				} catch (error) {
					return error instanceof CompactionCancelledError ? "cancelled" : "failed";
				}
			},
		});
		return { ctx, overlays };
	}

	function opened<T extends Component>(overlays: Component[], kind: abstract new (...args: never[]) => T): T {
		const overlay = overlays.findLast((component): component is T => component instanceof kind);
		if (!overlay) throw new Error(`Expected an open ${kind.name}`);
		return overlay;
	}

	/** Opens the session-only picker (Alt+P) and types `keys`. */
	function pickInPicker(session: AgentSession, keys: string[]): void {
		const { ctx, overlays } = interactive(session);
		new SelectorController(ctx).showModelSelector({ temporaryOnly: true });
		const picker = opened(overlays, ModelPickerComponent);
		picker.render(160);
		for (const key of keys) picker.handleInput(key);
	}

	/** Opens the model hub (`/model`) and types `keys` on its role rows. */
	function editInHub(session: AgentSession, keys: string[]): void {
		const { ctx, overlays } = interactive(session);
		new SelectorController(ctx).showModelSelector();
		const hub = opened(overlays, ModelHubComponent);
		hub.render(160);
		for (const key of keys) hub.handleInput(key);
	}

	/** Waits for the switch a key press started (overlay callbacks run unawaited) to land on `model`. */
	async function landedOn(session: AgentSession, model: Model): Promise<void> {
		const deadline = Date.now() + 5_000;
		while (session.model?.id !== model.id) {
			if (Date.now() > deadline) throw new Error(`Expected the session to switch to ${model.id}`);
			await Bun.sleep(5);
		}
	}

	function slashRuntime(session: AgentSession) {
		return {
			session,
			sessionManager: session.sessionManager,
			settings: session.settings,
			cwd: tempDir.path(),
			output: () => {},
			refreshCommands: () => {},
			reloadPlugins: async () => {},
		};
	}

	const compactedFirst: Pass[] = [{ reader: opus.id, activeDuring: sonnet.id }];

	it("/switch in the TUI compacts with the current model first, then switches", async () => {
		const { session, passes } = await start();
		await new SelectorController(interactive(session).ctx).switchSessionModel(opus);
		expect(passes).toEqual(compactedFirst);
		expect(session.model?.id).toBe(opus.id);
	});

	it("an Alt+P pick compacts first, then switches", async () => {
		const { session, passes } = await start();
		pickInPicker(session, ["opus", ENTER]);
		await landedOn(session, opus);
		expect(passes).toEqual(compactedFirst);
		expect(session.model?.id).toBe(opus.id);
	});

	it("an Alt+P quick-role pick compacts first, then switches", async () => {
		const { session, passes } = await start();
		pickInPicker(session, ["@smol", ENTER]);
		await landedOn(session, opus);
		expect(passes).toEqual(compactedFirst);
		expect(session.model?.id).toBe(opus.id);
	});

	it("a /model hub default assignment compacts first, then switches", async () => {
		// The configured default is Opus while the session runs Sonnet (an earlier in-session pick).
		const { session, passes } = await start({ defaultModel: OPUS });
		// Roles → the DEFAULT row → change its thinking level → assign.
		editInHub(session, [UP, ENTER, "t", RIGHT, ENTER]);
		await landedOn(session, opus);
		expect(passes).toEqual(compactedFirst);
		expect(session.model?.id).toBe(opus.id);
	});

	it("a /model hub unassign that exposes another default compacts first, then switches", async () => {
		// The project default (Opus) shows once the global one is cleared.
		const { session, passes } = await start({ project: { modelRoles: { default: OPUS } } });
		editInHub(session, [UP, ENTER, "x"]);
		await landedOn(session, opus);
		expect(passes).toEqual(compactedFirst);
		expect(session.model?.id).toBe(opus.id);
	});

	it("Ctrl+P compacts first, then switches", async () => {
		const { session, passes } = await start();
		await new InputController(interactive(session).ctx).cycleRoleModel("backward");
		expect(passes).toEqual(compactedFirst);
		expect(session.model?.id).toBe(opus.id);
	});

	// Ctrl+P's role step is taken when its switch's turn comes: pressed while an earlier switch is
	// still applying, it steps from the role that switch lands on, not the one current at the press.
	it("Ctrl+P pressed during another switch steps from the model that switch lands on", async () => {
		const haiku = anthropic("claude-haiku-4-5");
		// Cycle order smol → default → slow: Opus, Sonnet, Haiku.
		const { session } = await start({ roles: { slow: `${haiku.provider}/${haiku.id}` } });
		session.setScopedModels([{ model: sonnet }, { model: opus }, { model: haiku }]);
		const controller = new InputController(interactive(session).ctx);
		const refresh = session.modelRegistry.refreshSelectedModelMetadata.bind(session.modelRegistry);
		let pressed: Promise<void> | undefined;
		vi.spyOn(session.modelRegistry, "refreshSelectedModelMetadata").mockImplementation(async model => {
			// Pressed while the switch to Haiku applies, which takes a while to land.
			pressed ??= controller.cycleRoleModel("forward");
			await Bun.sleep(50);
			return refresh(model);
		});

		expect(await session.selectModel({ kind: "session", model: haiku })).toEqual({ switched: true });
		await pressed;

		// From Haiku (slow) forward wraps to Opus (smol); from Sonnet it would have stepped to Haiku.
		expect(session.model?.id).toBe(opus.id);
	});

	it.each(["/switch", "/model"])("%s outside the TUI compacts first, then switches", async command => {
		const { session, passes } = await start();
		await executeAcpBuiltinSlashCommand(`${command} ${OPUS}`, slashRuntime(session));
		expect(passes).toEqual(compactedFirst);
		expect(session.model?.id).toBe(opus.id);
	});

	it.each<[string, (session: AgentSession) => Promise<unknown>]>([
		["the session's role cycle (RPC thread clients)", session => session.cycleRoleModels(["default", "smol"])],
		["the session's model cycle", session => session.cycleModel()],
	])("%s compacts first, then switches", async (_path, run) => {
		const { session, passes } = await start();
		await run(session);
		expect(passes).toEqual(compactedFirst);
		expect(session.model?.id).toBe(opus.id);
	});

	// RPC model changes switch directly; the target's own maintenance handles the context.
	it.each<[string, (session: AgentSession) => Promise<unknown>]>([
		["RPC set_model", session => selectRpcModel(session, opus)],
		["RPC cycle_model", session => session.cycleModel("forward", { compact: false })],
	])("%s switches with no compact-first pass", async (_path, run) => {
		const { session, passes } = await start();
		await run(session);
		expect(passes).toEqual([]);
		expect(session.model?.id).toBe(opus.id);
	});

	it("a target that holds the context under its compaction point switches without a pass", async () => {
		const { session, passes } = await start();
		const haiku = anthropic("claude-haiku-4-5");
		await new SelectorController(interactive(session).ctx).switchSessionModel(haiku);
		expect(passes).toEqual([]);
		expect(session.model?.id).toBe(haiku.id);
	});

	// Contract: the one switch's outcomes. A cancelled pass keeps the current model; so does a failed
	// pass the target's window needed, or one that leaves the target still unable to hold the
	// context. Any other failed pass still switches.
	describe("AgentSession.selectModel", () => {
		/** Opus with a window the ~10k-token context overflows. */
		const smallOpus: Model = { ...opus, contextWindow: 9_000, maxTokens: 1_000 };

		it.each<[CompactionOutcome, string]>([
			["failed", "compaction-failed"],
			["ok", "context-too-large"],
			["cancelled", "cancelled"],
		])("keeps the current model after a %s pass the target's window needs", async (outcome, reason) => {
			const { session } = await start();

			const result = await session.selectModel({ kind: "session", model: smallOpus }, async (_reader, release) => {
				await release(outcome);
				return outcome;
			});

			expect(result).toMatchObject({ switched: false, reason });
			expect(session.model?.id).toBe(sonnet.id);
		});

		it("keeps the current model when a role step has no other role model to step to", async () => {
			const { session, passes } = await start();

			const result = await session.selectModel({ kind: "role-cycle", roleOrder: ["default"], direction: "forward" });

			expect(result).toEqual({ switched: false, reason: "no-alternative" });
			expect(session.model?.id).toBe(sonnet.id);
			expect(passes).toEqual([]);
		});

		it("still switches when a pass the target only prefers fails, and reports the failure", async () => {
			const { session } = await start();
			vi.spyOn(session, "compact").mockRejectedValue(new Error("summarizer down"));

			const result = await session.selectModel({ kind: "session", model: opus });

			expect(result).toEqual({ switched: true, compactionError: "summarizer down" });
			expect(session.model?.id).toBe(opus.id);
		});

		it("keeps the current model when its own compaction is cancelled", async () => {
			const { session } = await start();
			vi.spyOn(session, "compact").mockRejectedValue(new CompactionCancelledError());

			const result = await session.selectModel({ kind: "session", model: opus });

			expect(result).toMatchObject({ switched: false, reason: "cancelled" });
			expect(session.model?.id).toBe(sonnet.id);
		});
	});
});
