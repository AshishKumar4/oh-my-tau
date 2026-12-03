import { describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { startCompletionProbe } from "@oh-my-pi/pi-coding-agent/task/completion-probe";
import { TempDir } from "@oh-my-pi/pi-utils";

async function flushMicrotasks(): Promise<void> {
	for (let index = 0; index < 8; index++) await Promise.resolve();
}

describe("completion probe behind an agent client", () => {
	it("sends no probe to a run whose model keeps its own conversation", async () => {
		const agentClient = getBundledModel("antigravity-cli", "gemini-4-neon");
		if (!agentClient) throw new Error("Expected antigravity-cli/gemini-4-neon to be bundled");
		const authStorage = await AuthStorage.create(":memory:");
		using tempDir = TempDir.createSync("@omp-completion-probe-agent-client-");
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const session = new AgentSession({
			agent: new Agent({ initialState: { model: agentClient, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage),
		});
		const controller = new AbortController();
		vi.useFakeTimers();
		try {
			session.agent.state.isStreaming = true;
			// A probe would answer in a separate cold client conversation with the run's whole history.
			const probeRequest = vi.spyOn(session, "runEphemeralTurn");
			startCompletionProbe({ session: () => session, signal: controller.signal, onEstimate: () => {} });
			vi.advanceTimersByTime(7 * 60_000);
			await flushMicrotasks();
			expect(probeRequest).not.toHaveBeenCalled();
		} finally {
			controller.abort();
			vi.useRealTimers();
			session.agent.state.isStreaming = false;
			await session.dispose();
			authStorage.close();
		}
	});
});
