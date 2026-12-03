/**
 * Contracts: history:// protocol handler (rework-contracts.md §6), resolved
 * through `InternalUrlRouter.instance().resolve(...)` like real callers.
 *
 * - Bare `history://` renders an index listing registered agent ids.
 * - `history://<id>` with a live ref renders the in-memory transcript.
 * - A parked ref (session null, sessionFile retained) renders read-only from
 *   the JSONL session file.
 * - An unknown id fails with an error listing the known ids.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { resetRegisteredArtifactDirsForTests } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";

describe("history:// protocol", () => {
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		InternalUrlRouter.resetForTests();
		resetRegisteredArtifactDirsForTests();
	});

	afterEach(() => {
		InternalUrlRouter.resetForTests();
		AgentRegistry.resetGlobalForTests();
		resetRegisteredArtifactDirsForTests();
	});

	it("history://?live lists only agents a message reaches without a revival", async () => {
		const registry = AgentRegistry.global();
		registry.register({ id: "LiveAgent", displayName: "task", kind: "sub", session: null, status: "running" });
		registry.register({ id: "IdleAgent", displayName: "task", kind: "sub", session: null, status: "idle" });
		registry.register({ id: "ParkedAgent", displayName: "task", kind: "sub", session: null, status: "parked" });
		registry.register({ id: "StoppedAgent", displayName: "task", kind: "sub", session: null, status: "aborted" });

		const live = await InternalUrlRouter.instance().resolve("history://?live");
		expect(live.content).toContain("| LiveAgent | running | sub |");
		expect(live.content).toContain("| IdleAgent | idle | sub |");
		expect(live.content).not.toContain("ParkedAgent");
		expect(live.content).not.toContain("StoppedAgent");
		expect(live.content).not.toContain("on disk");

		const all = await InternalUrlRouter.instance().resolve("history://");
		expect(all.content).toContain("| ParkedAgent | parked | sub |");
		expect(all.content).toContain("| StoppedAgent | aborted | sub |");
	});
});
