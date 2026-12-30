import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { liveSubagents } from "@oh-my-pi/pi-coding-agent/irc/mesh-link";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";

const ROOT = path.join("/sessions", "project", "2026-12-06T05-52-40-999Z_root.jsonl");
const transcript = (id: string, root = ROOT) => path.join(root.slice(0, -".jsonl".length), `${id}.jsonl`);

describe("the mesh state an instance advertises", () => {
	it("lists the root's live subagents, not the thousands a long session has parked", () => {
		const registry = new AgentRegistry();
		for (let index = 0; index < 5_000; index++) {
			registry.register({
				id: `Done-${index}`,
				displayName: `Done-${index}`,
				kind: "sub",
				session: null,
				sessionFile: transcript(`Done-${index}`),
				status: "parked",
			});
		}
		registry.register({
			id: "Aborted",
			displayName: "Aborted",
			kind: "sub",
			session: null,
			sessionFile: transcript("Aborted"),
			status: "aborted",
		});
		for (const [id, status] of [
			["Working", "running"],
			["Waiting", "idle"],
		] as const) {
			registry.register({ id, displayName: id, kind: "sub", session: null, sessionFile: transcript(id), status });
		}
		registry.register({
			id: "Elsewhere",
			displayName: "Elsewhere",
			kind: "sub",
			session: null,
			sessionFile: transcript("Elsewhere", path.join("/sessions", "project", "other.jsonl")),
			status: "running",
		});

		const agents = liveSubagents(registry.list(), ROOT);

		expect(agents.map(agent => [agent.id, agent.status])).toEqual([
			["Working", "running"],
			["Waiting", "idle"],
		]);
	});
});
