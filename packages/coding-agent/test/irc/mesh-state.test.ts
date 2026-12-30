import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { advertisedSubagents } from "@oh-my-pi/pi-coding-agent/irc/mesh-link";
import { MESH_ENDED_AGENTS } from "@oh-my-pi/pi-coding-agent/irc/mesh-protocol";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentStatus } from "@oh-my-pi/pi-coding-agent/registry/agent-hub-types";

const ROOT = path.join("/sessions", "project", "2026-12-06T05-52-40-999Z_root.jsonl");
const OTHER_ROOT = path.join("/sessions", "project", "other.jsonl");
const transcript = (id: string, root = ROOT) => path.join(root.slice(0, -".jsonl".length), `${id}.jsonl`);

describe("the subagents an instance tells the mesh of", () => {
	it("are the root's live ones and the last that ended, not the thousands a long session ended", () => {
		const registry = new AgentRegistry();
		const add = (id: string, status: AgentStatus, root = ROOT) =>
			registry.register({
				id,
				displayName: id,
				kind: "sub",
				session: null,
				sessionFile: transcript(id, root),
				status,
			});
		for (let index = 0; index < 5_000; index++) add(`Done-${index}`, "parked");
		add("Working", "running");
		add("Aborted", "aborted");
		add("Waiting", "idle");
		add("Elsewhere", "running", OTHER_ROOT);
		add("EndedElsewhere", "parked", OTHER_ROOT);

		const agents = advertisedSubagents(registry.list(), ROOT);

		const lastDone = Array.from({ length: MESH_ENDED_AGENTS - 1 }, (_, index) => [
			`Done-${5_000 - MESH_ENDED_AGENTS + 1 + index}`,
			"parked",
		]);
		expect(agents.map(agent => [agent.id, agent.status])).toEqual([
			...lastDone,
			["Working", "running"],
			["Aborted", "aborted"],
			["Waiting", "idle"],
		]);
	});
});
