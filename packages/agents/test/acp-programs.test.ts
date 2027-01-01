import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { Agent, AgentEvent, AgentSettings } from "../src/agent";
import { agentName, agentOffers, knownAgent } from "../src/known";

const ASK: AgentSettings = { mode: { approval: "ask", plan: false } };

/** An executable `name` in `dir` that runs the ACP stand-in with `args` first. */
async function acpStandin(dir: string, name: string, ...args: string[]): Promise<string> {
	const program = path.join(dir, name);
	const script = path.join(import.meta.dir, "standins", "agy.ts");
	await Bun.write(program, `#!/bin/sh\nexec "${process.execPath}" "${script}" ${args.join(" ")} "$@"\n`);
	await fs.chmod(program, 0o755);
	return program;
}

/** Starts the agent `kind` as the session process would, from the list read with `places`. */
async function started(
	kind: string,
	cwd: string,
	places: { acpFile: string; env: Record<string, string> },
): Promise<{ agent: Agent; events: AgentEvent[]; turnEnd(): Promise<AgentEvent[]> }> {
	const events: AgentEvent[] = [];
	let wake: (() => void) | undefined;
	const start = await knownAgent(kind, places).load();
	const agent = await start({
		cwd,
		onEvent: event => {
			events.push(event);
			wake?.();
		},
	});
	let from = 0;
	return {
		agent,
		events,
		async turnEnd() {
			while (!events.slice(from).some(event => event.type === "turn_end")) {
				const next = Promise.withResolvers<void>();
				wake = next.resolve;
				await next.promise;
			}
			const end = events.findIndex((event, at) => at >= from && event.type === "turn_end");
			const turn = events.slice(from, end + 1);
			from = end + 1;
			return turn;
		},
	};
}

describe("agents that speak ACP", () => {
	it("offers those Omoi knows only where installed, and the user's with what is wrong with each", async () => {
		await using dir = await TempDir.create("@acp-programs-");
		const bin = dir.join("bin");
		await fs.mkdir(bin);
		await acpStandin(bin, "opencode");
		const acpFile = dir.join("agents", "acp.json");
		await Bun.write(
			acpFile,
			JSON.stringify({
				mine: { name: "My agent", command: [await acpStandin(bin, "my-agent")] },
				nameless: { command: [] },
				"Bad Id": { name: "Bad", command: ["x"] },
				opencode: { name: "Another OpenCode", command: ["x"] },
				gone: { name: "Gone", command: [dir.join("nowhere")] },
			}),
		);
		const offers = await agentOffers({ acpFile, env: { PATH: bin } });
		const byId = new Map(offers.map(offer => [offer.id, offer]));
		// OpenCode is there; Cursor's agent and Gemini CLI are not, and are not offered.
		expect(byId.get("opencode")).toEqual({ id: "opencode", name: "OpenCode" });
		expect(byId.has("cursor")).toBe(false);
		expect(byId.has("gemini")).toBe(false);
		// Omoi's own are offered whether installed or not.
		expect(byId.get("claude")?.name).toBe("Claude Code");
		expect(byId.get("mine")).toEqual({ id: "mine", name: "My agent" });
		expect(byId.get("gone")?.problem).toContain("Gone is not at");
		expect(byId.get("nameless")?.problem).toContain("nameless in");
		expect(byId.get("Bad Id")?.problem).toContain("is no id");
		// One named like an agent Omoi knows does not hide it.
		expect(offers.filter(offer => offer.id === "opencode")).toHaveLength(1);
		expect(byId.get("acp.json:opencode")?.problem).toContain("an agent Omoi knows");
		expect(agentName("mine", { acpFile, env: { PATH: bin } })).toBe("My agent");

		// A file that is no JSON is one problem; the others stand.
		await Bun.write(acpFile, "{ not json");
		const broken = await agentOffers({ acpFile, env: { PATH: bin } });
		expect(broken.find(offer => offer.id === "acp.json")?.problem).toContain("is not JSON");
		expect(broken.find(offer => offer.id === "opencode")).toEqual({ id: "opencode", name: "OpenCode" });
	});

	it("runs one the user named on its own sign-in, with what it tells it can do, on omp's cards", async () => {
		await using dir = await TempDir.create("@acp-programs-");
		const bin = dir.join("bin");
		await fs.mkdir(bin);
		const acpFile = dir.join("agents", "acp.json");
		const home = dir.join("home");
		await Bun.write(
			acpFile,
			JSON.stringify({
				mine: { name: "My agent", command: [await acpStandin(bin, "my-agent"), "--gemini-dir", home] },
				once: { name: "Once", command: [await acpStandin(bin, "once"), "--gemini-dir", home, "--no-load"] },
			}),
		);
		await Bun.write(dir.join("a.txt"), "one\n");
		const places = { acpFile, env: { PATH: bin } };
		const run = await started("mine", dir.path(), places);
		expect(run.agent.capabilities).toMatchObject({ resume: true, fork: true, images: true, steer: false });
		const { id } = await run.agent.open(undefined, ASK);
		// Its models come with the conversation, as it tells them.
		expect(run.agent.capabilities.models).toBe(true);
		await run.agent.prompt({ id: "1", text: "work" });
		const permission = await (async () => {
			for (;;) {
				const asked = run.events.find(event => event.type === "permission");
				if (asked?.type === "permission") return asked;
				await Bun.sleep(10);
			}
		})();
		run.agent.answer(permission.request, { type: "allow", always: false });
		const turn = await run.turnEnd();
		const calls = turn.flatMap(event => (event.type === "tool_start" ? [[event.tool, event.args]] : []));
		expect(calls).toEqual([
			["bash", { command: "ls" }],
			["edit", { path: dir.join("a.txt") }],
		]);
		// Signed out, as ACP says it, with what the user does then.
		await expect(run.agent.prompt({ id: "2", text: "signout" })).rejects.toThrow();
		expect(run.events.at(-1)).toEqual({
			type: "signed_out",
			message: "My agent is not signed in: sign in with it in a terminal.",
		});
		await run.agent.close();

		// One that loads no conversation again cannot go on with one: it says so.
		const once = await started("once", dir.path(), places);
		expect(once.agent.capabilities.resume).toBe(false);
		await expect(once.agent.open(id, ASK)).rejects.toThrow("cannot go on with a conversation it had before");
		await once.agent.close();
	});

	it("counts a message it tells again without ids as the one it was, and none where it cannot tell", async () => {
		await using dir = await TempDir.create("@acp-programs-");
		const bin = dir.join("bin");
		await fs.mkdir(bin);
		const acpFile = dir.join("agents", "acp.json");
		const home = dir.join("home");
		const command = [await acpStandin(bin, "plain"), "--gemini-dir", home, "--no-message-ids"];
		await Bun.write(acpFile, JSON.stringify({ plain: { name: "Plain", command } }));
		const places = { acpFile, env: { PATH: bin } };
		const positions = (events: AgentEvent[]) =>
			events.flatMap(event => (event.type === "input" ? [event.position] : []));

		// A picture with its caption is one message, live and told again alike.
		const first = await started("plain", dir.path(), places);
		const { id } = await first.agent.open(undefined, ASK);
		await first.agent.prompt({
			id: "1",
			text: "look",
			images: [{ type: "image", data: "aGk=", mimeType: "image/png" }],
		});
		await first.turnEnd();
		await first.agent.prompt({ id: "2", text: "two" });
		await first.turnEnd();
		expect(positions(first.events)).toEqual([0, 1]);
		await first.agent.close();
		const second = await started("plain", dir.path(), places);
		const reopened = await second.agent.open(id, ASK);
		expect(reopened).toMatchObject({ inputs: [{ text: "look", images: 1 }, { text: "two" }], inputsFrom: 0 });
		// A turn it ends saying nothing: the next message follows the last with nothing between.
		await second.agent.prompt({ id: "3", text: "hush" });
		await second.turnEnd();
		await second.agent.prompt({ id: "4", text: "four" });
		await second.turnEnd();
		expect(positions(second.events)).toEqual([2, 3]);
		await second.agent.close();

		// Told again, the two might be one message or two: its inputs are not known, nor the places of new ones.
		const third = await started("plain", dir.path(), places);
		const unsure = await third.agent.open(id, ASK);
		expect(unsure.inputs).toBeUndefined();
		expect(unsure.inputsFrom).toBeUndefined();
		await third.agent.prompt({ id: "5", text: "five" });
		await third.turnEnd();
		expect(third.events.filter(event => event.type === "input")).toEqual([{ type: "input", id: "5" }]);
		await third.agent.close();
	});

	it("keeps a message's chunks together, told again with its id, whatever the agent tells between them", async () => {
		await using dir = await TempDir.create("@acp-programs-");
		const bin = dir.join("bin");
		await fs.mkdir(bin);
		const acpFile = dir.join("agents", "acp.json");
		const home = dir.join("home");
		const command = [await acpStandin(bin, "between"), "--gemini-dir", home, "--between"];
		await Bun.write(acpFile, JSON.stringify({ between: { name: "Between", command } }));
		const places = { acpFile, env: { PATH: bin } };

		const first = await started("between", dir.path(), places);
		const { id } = await first.agent.open(undefined, ASK);
		await first.agent.prompt({
			id: "1",
			text: "look",
			images: [{ type: "image", data: "aGk=", mimeType: "image/png" }],
		});
		await first.turnEnd();
		await first.agent.close();
		const second = await started("between", dir.path(), places);
		expect(await second.agent.open(id, ASK)).toMatchObject({ inputs: [{ text: "look", images: 1 }], inputsFrom: 0 });
		await second.agent.close();
	});
});
