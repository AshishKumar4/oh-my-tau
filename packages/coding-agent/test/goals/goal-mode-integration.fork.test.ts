import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, Model } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { GoalTool } from "@oh-my-pi/pi-coding-agent/goals/tools/goal-tool";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import type { SubmittedUserInput } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createTools, type Tool, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";

function createToolSession(cwd: string, settings: Settings, overrides: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings,
		...overrides,
	};
}

type GoalHarness = {
	tempDir: TempDir;
	settings: Settings;
	session: AgentSession;
	mode: InteractiveMode;
	toolSession: ToolSession;
	toolRegistry: Map<string, Tool>;
	cleanup: () => Promise<void>;
};

// Immutable, expensive fixtures shared across every test. `new ModelRegistry`
// alone is ~110ms (loads + parses the bundled model catalog), which dominated
// this file's wall time when rebuilt per test. The registry, its auth storage,
// and the resolved model are never mutated by goal-mode flows, and
// AgentSession.dispose() never closes authStorage — so a single shared instance
// is safe and drops ~8×110ms of pure setup overhead.
type SharedFixture = {
	authStorage: AuthStorage;
	modelRegistry: ModelRegistry;
	model: Model;
	baseDir: TempDir;
};

async function createSharedFixture(): Promise<SharedFixture> {
	const baseDir = TempDir.createSync("@pi-goal-mode-shared-");
	const authStorage = await AuthStorage.create(path.join(baseDir.path(), "testauth.db"));
	// The real prompt path gates on a resolvable key; never rely on ambient env.
	authStorage.keys.setRuntime("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
	if (!model) {
		throw new Error("Expected claude-sonnet-4-5 to exist in registry");
	}
	return { authStorage, modelRegistry, model, baseDir };
}

async function createGoalHarness(shared: SharedFixture): Promise<GoalHarness> {
	resetSettingsForTest();
	const tempDir = TempDir.createSync("@pi-goal-mode-");
	await Settings.init({ inMemory: true, cwd: tempDir.path() });
	const { modelRegistry, model } = shared;

	const settings = Settings.isolated({
		"compaction.enabled": false,
		"goal.enabled": true,
		"plan.enabled": true,
	});
	const bootstrapToolSession = createToolSession(tempDir.path(), settings);
	const initialTools = await createTools(bootstrapToolSession, ["read"]);
	const toolRegistry = new Map<string, Tool>(initialTools.map(tool => [tool.name, tool] as const));

	const session = new AgentSession({
		agent: new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: initialTools,
				messages: [],
			},
		}),
		sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
		settings,
		modelRegistry,
		toolRegistry,
		rebuildSystemPrompt: async () => ({ systemPrompt: ["Test"] }),
	});
	const mode = new InteractiveMode(session, "test");
	const toolSession = createToolSession(tempDir.path(), settings, {
		getGoalModeState: () => session.getGoalModeState(),
		getGoalRuntime: () => session.goalRuntime,
		getTodoPhases: () => session.getTodoPhases(),
		setTodoPhases: phases => session.setTodoPhases(phases),
	});
	for (const tool of await createTools(toolSession, ["todo"])) {
		toolRegistry.set(tool.name, tool);
	}
	toolRegistry.set("goal", new GoalTool(toolSession) as unknown as Tool);

	return {
		tempDir,
		settings,
		session,
		mode,
		toolSession,
		toolRegistry,
		cleanup: async () => {
			mode.stop();
			await session.dispose();
			tempDir.removeSync();
			resetSettingsForTest();
		},
	};
}

async function toolNamesFor(harness: GoalHarness): Promise<string[]> {
	return (await createTools(harness.toolSession, harness.session.getActiveToolNames())).map(tool => tool.name);
}

async function waitForMicrotasks(): Promise<void> {
	// Pure microtask flush — deterministic and fake-timer-safe (no macrotask /
	// real-clock dependency). Lets queued `.then` callbacks settle so a fired
	// continuation tick would be observed before we assert it was dropped.
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
}

async function armInputWaiter(mode: InteractiveMode): Promise<{
	inputPromise: Promise<void>;
	getResolvedInput: () => SubmittedUserInput | undefined;
}> {
	let resolvedInput: SubmittedUserInput | undefined;
	const inputPromise = mode.getUserInput().then(input => {
		resolvedInput = input;
	});
	await waitForMicrotasks();
	return {
		inputPromise,
		getResolvedInput: () => resolvedInput,
	};
}

describe("InteractiveMode goal mode integration", () => {
	let harness: GoalHarness;
	let shared: SharedFixture;

	beforeAll(async () => {
		initTheme();
		shared = await createSharedFixture();
	});

	afterAll(() => {
		shared.authStorage.close();
		shared.baseDir.removeSync();
	});

	beforeEach(async () => {
		harness = await createGoalHarness(shared);
	});

	afterEach(async () => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		await harness.cleanup();
	});

	const attachmentCases: Array<{
		name: string;
		text: string;
		prepare?: (mode: InteractiveMode) => Promise<boolean | void>;
		submit: (mode: InteractiveMode, input: Pick<SubmittedUserInput, "images" | "imageLinks">) => Promise<boolean>;
	}> = [
		{
			name: "/goal",
			text: "[Image #1, 10x10] fix this",
			submit: (mode: InteractiveMode, input: Pick<SubmittedUserInput, "images" | "imageLinks">) =>
				mode.handleGoalModeCommand("[Image #1, 10x10] fix this", input),
		},
		{
			name: "/goal set",
			text: "[Image #1, 10x10] replace this",
			prepare: (mode: InteractiveMode) => mode.handleGoalModeCommand("Ship the release"),
			submit: (mode: InteractiveMode, input: Pick<SubmittedUserInput, "images" | "imageLinks">) =>
				mode.handleGoalModeCommand("set [Image #1, 10x10] replace this", input),
		},
		{
			name: "/plan",
			text: "[Image #1, 10x10] plan this",
			submit: (mode: InteractiveMode, input: Pick<SubmittedUserInput, "images" | "imageLinks">) =>
				mode.handlePlanModeCommand("[Image #1, 10x10] plan this", input),
		},
		{
			name: "/vibe",
			text: "[Image #1, 10x10] delegate this",
			prepare: async mode => {
				vi.spyOn(mode.session, "activateVibeTools").mockResolvedValue();
			},
			submit: (mode: InteractiveMode, input: Pick<SubmittedUserInput, "images" | "imageLinks">) =>
				mode.handleVibeModeCommand("[Image #1, 10x10] delegate this", input),
		},
	];

	for (const testCase of attachmentCases) {
		it(`carries the submitted attachment snapshot through ${testCase.name}`, async () => {
			await testCase.prepare?.(harness.mode);
			const images: ImageContent[] = [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }];
			const imageLinks = ["file:///shot.png"];
			const waiter = await armInputWaiter(harness.mode);

			await testCase.submit(harness.mode, { images, imageLinks });
			await waiter.inputPromise;

			const input = waiter.getResolvedInput();
			expect(input?.text).toBe(testCase.text);
			expect(input?.images).toBe(images);
			expect(input?.imageLinks).toBe(imageLinks);
		});
	}
	it("holds goal continuations while the run is paused awaiting background work", async () => {
		// A turn that yields on background subagents/jobs pauses the open run
		// (`agent_pause`): nothing streams, yet the result the goal needs has not
		// arrived. The continuation belongs after the run's terminal `agent_end`.
		await harness.mode.handleGoalModeCommand("Ship the release");

		vi.useFakeTimers();
		const waiter = await armInputWaiter(harness.mode);
		Object.defineProperty(harness.session, "isRunActive", { configurable: true, get: () => true });

		vi.advanceTimersByTime(800);
		await waitForMicrotasks();

		expect(waiter.getResolvedInput()).toBeUndefined();

		Reflect.deleteProperty(harness.session, "isRunActive");
		harness.mode.onInputCallback?.(harness.mode.startPendingSubmission({ text: "cleanup" }));
		await waiter.inputPromise;
	});

	const lateToolExitCases: Array<{
		name: string;
		exit: (mode: InteractiveMode, session: AgentSession, toolSession: ToolSession) => Promise<void>;
	}> = [
		{
			name: "completing the goal",
			exit: async (mode, session, toolSession) => {
				const goalTool = (await createTools(toolSession, session.getActiveToolNames())).find(
					tool => tool.name === "goal",
				);
				if (!goalTool) throw new Error("expected goal tool to be active");
				await goalTool.execute("call-1", { op: "complete" });
				const nextTurn = mode.getUserInput();
				// getUserInput awaits the completion exit before arming onInputCallback.
				for (let i = 0; i < 100 && session.getGoalModeState() !== undefined; i++) await waitForMicrotasks();
				mode.onInputCallback?.(mode.startPendingSubmission({ text: "next turn" }));
				await nextTurn;
			},
		},
		{
			name: "pausing the goal",
			exit: async mode => {
				vi.spyOn(mode, "showHookSelector").mockResolvedValue("Pause");
				await mode.handleGoalModeCommand();
			},
		},
		{
			name: "dropping the goal",
			exit: async mode => {
				vi.spyOn(mode, "showHookSelector").mockResolvedValue("Drop");
				vi.spyOn(mode, "showHookConfirm").mockResolvedValue(true);
				await mode.handleGoalModeCommand();
			},
		},
	];

	for (const testCase of lateToolExitCases) {
		it(`keeps a tool enabled after it registers when ${testCase.name}`, async () => {
			await harness.mode.handleGoalModeCommand("Ship the release");
			expect(await toolNamesFor(harness)).not.toContain("todo");

			// A deferred extension registers and enables its tool after goal entry.
			await harness.session.setActiveToolsByName([...harness.session.getEnabledToolNames(), "todo"]);
			expect(await toolNamesFor(harness)).toContain("todo");
			expect(await toolNamesFor(harness)).toContain("goal");

			await testCase.exit(harness.mode, harness.session, harness.toolSession);

			// Only `goal` goes away; the late tool stays enabled and dispatchable.
			expect(await toolNamesFor(harness)).toContain("todo");
			expect(await toolNamesFor(harness)).not.toContain("goal");
		});
	}
});
