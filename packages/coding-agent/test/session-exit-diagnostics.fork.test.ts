import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { EVAL_STATE_CONTEXT_TYPE } from "@oh-my-pi/pi-coding-agent/eval/state";
import {
	createInterruptedTurnAbortMessage,
	hasRestorableTurn,
	INTERRUPTED_TURN_ERROR,
	SESSION_EXIT_CUSTOM_TYPE,
	SESSION_OPEN_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

const pendingAssistant: AssistantMessage = {
	role: "assistant",
	content: [
		{
			type: "toolCall",
			id: "toolu_repro",
			name: "bash",
			arguments: { command: "bun run check:ts" },
		},
	],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "mock",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "toolUse",
	timestamp: Date.now(),
};

describe("session exit diagnostics", () => {
	let session: AgentSession | undefined;
	let authStorage: AuthStorage | undefined;
	let tempDir: TempDir | undefined;

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		authStorage?.close();
		authStorage = undefined;
		tempDir?.removeSync();
		tempDir = undefined;
	});

	it("marks where a live session takes over a file with history", async () => {
		tempDir = TempDir.createSync("@pi-session-open-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model to exist");
		const dir = tempDir.path();
		const live = (sessionManager: SessionManager): AgentSession =>
			new AgentSession({
				agent: new Agent({
					initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
					convertToLlm,
				}),
				sessionManager,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry,
			});
		const openMarkers = (sessionManager: SessionManager) =>
			sessionManager
				.getEntries()
				.flatMap(entry =>
					entry.type === "custom" && entry.customType === SESSION_OPEN_CUSTOM_TYPE ? [entry.data] : [],
				);
		const withHistory = async (): Promise<string> => {
			const manager = SessionManager.create(dir, dir);
			manager.appendMessage({ ...pendingAssistant, content: [{ type: "text", text: "done" }], stopReason: "stop" });
			await manager.flush();
			const file = manager.getSessionFile();
			await manager.close();
			if (!file) throw new Error("Expected persistent session file path");
			return file;
		};
		const thisProcess = { pid: process.pid, processStartedAt: performance.timeOrigin };

		const empty = SessionManager.create(dir, dir);
		session = live(empty);
		expect(openMarkers(empty)).toEqual([]);

		// The history's fixture model is not restorable here, and a switch refuses an
		// unrestorable model; the takeover marker is what this checks.
		expect(await session.switchSession(await withHistory(), { keepModel: true })).toBe(true);
		expect(openMarkers(session.sessionManager)).toEqual([expect.objectContaining(thisProcess)]);
		await session.dispose();

		const resumed = await SessionManager.open(await withHistory(), dir);
		session = live(resumed);
		expect(openMarkers(resumed)).toEqual([expect.objectContaining(thisProcess)]);
	});

	it("does not restore a finished turn after an idle snapshot or an older recovery abort", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "Finish this task", timestamp: Date.now() });
		manager.appendMessage({ ...pendingAssistant, stopReason: "stop", content: [{ type: "text", text: "Done" }] });
		manager.appendMessage({
			role: "custom",
			customType: EVAL_STATE_CONTEXT_TYPE,
			content: "snapshot",
			display: false,
			timestamp: Date.now(),
		});
		const exit = { reason: "sighup", kind: "signal", recordedAt: new Date().toISOString() };
		manager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, exit);
		expect(createInterruptedTurnAbortMessage(manager.getBranch())).toBeUndefined();
		manager.appendMessage({
			...pendingAssistant,
			completedAt: undefined,
			content: [],
			stopReason: "aborted",
			errorMessage: INTERRUPTED_TURN_ERROR,
		});
		manager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, exit);
		expect(hasRestorableTurn(manager.getBranch())).toBe(false);
		manager.appendMessage({ role: "user", content: "New unanswered request", timestamp: Date.now() });
		expect(hasRestorableTurn(manager.getBranch())).toBe(true);
	});
});
