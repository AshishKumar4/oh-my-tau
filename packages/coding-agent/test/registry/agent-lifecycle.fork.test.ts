import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type AgentLifecycleApi, AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";

interface SessionStub {
	session: AgentSession;
	disposeCalls: () => number;
}

/** Minimal session: the lifecycle manager only disposes it and asks whether background work is pending. */
function makeSessionStub(dispose?: () => Promise<void>, ircWakesPending = () => false): SessionStub {
	let calls = 0;
	const stub = {
		dispose: async () => {
			calls++;
			await dispose?.();
		},
		get ircWakesPending() {
			return ircWakesPending();
		},
	};
	return { session: stub as unknown as AgentSession, disposeCalls: () => calls };
}

/** Settle the async park chain (timer callback → park() → dispose → setStatus). */
async function flushAsync(): Promise<void> {
	for (let i = 0; i < 5; i++) await Promise.resolve();
}

const TTL = 20;

describe("AgentLifecycleManager", () => {
	let registry: AgentRegistryApi;
	let lifecycle: AgentLifecycleApi;

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		registry = AgentRegistry.global();
		lifecycle = AgentLifecycleManager.global();
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	function registerIdleSub(id: string, session: AgentSession | null, sessionFile: string | null = `/tmp/${id}.jsonl`) {
		return registry.register({ id, displayName: "task", kind: "sub", session, sessionFile, status: "idle" });
	}

	it("does not idle-park an agent whose open run waits on its own background jobs; parks once the run ends", async () => {
		vi.useFakeTimers();
		// A lane run holds its session's IRC wakes across the gaps it spends waiting on its jobs.
		let runOpen = true;
		const stub = makeSessionStub(undefined, () => runOpen);
		registerIdleSub("Busy-Sub", stub.session);
		lifecycle.adopt("Busy-Sub", { idleTtlMs: TTL });

		vi.advanceTimersByTime(TTL * 3);
		await flushAsync();
		expect(registry.get("Busy-Sub")?.status).toBe("idle");
		expect(registry.get("Busy-Sub")?.session).toBe(stub.session);
		expect(stub.disposeCalls()).toBe(0);

		runOpen = false;
		vi.advanceTimersByTime(TTL);
		await flushAsync();
		expect(registry.get("Busy-Sub")?.status).toBe("parked");
		expect(stub.disposeCalls()).toBe(1);
	});
});
