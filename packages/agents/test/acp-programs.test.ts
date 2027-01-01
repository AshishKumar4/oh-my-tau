import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type Agent, type AgentEvent, type AgentSettings, Refused } from "../src/agent";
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

	it("counts the messages of a conversation told again only where it can tell them apart", async () => {
		await using dir = await TempDir.create("@acp-programs-");
		const bin = dir.join("bin");
		await fs.mkdir(bin);
		const acpFile = dir.join("agents", "acp.json");
		const home = dir.join("home");
		const standin = await acpStandin(bin, "agent");
		await Bun.write(
			acpFile,
			JSON.stringify({
				named: { name: "Named", command: [standin, "--gemini-dir", dir.join("named")] },
				plain: { name: "Plain", command: [standin, "--gemini-dir", home, "--no-message-ids"] },
				between: { name: "Between", command: [standin, "--gemini-dir", home, "--no-message-ids", "--between"] },
			}),
		);
		const places = { acpFile, env: { PATH: bin } };
		const positions = (events: AgentEvent[]) =>
			events.flatMap(event => (event.type === "input" ? [event.position] : []));
		const picture = [{ type: "image" as const, data: "aGk=", mimeType: "image/png" }];
		const reopened = async (kind: string, id: string) => {
			const run = await started(kind, dir.path(), places);
			const opened = await run.agent.open(id, ASK);
			return { run, opened };
		};

		// Each chunk names its message: a picture with its caption is one, and two said with nothing of the agent
		// between (a turn it ended saying nothing) are two.
		const first = await started("named", dir.path(), places);
		const { id: named } = await first.agent.open(undefined, ASK);
		for (const [id, text, images] of [
			["1", "look", picture],
			["2", "hush", []],
			["3", "four", []],
		] as const) {
			await first.agent.prompt({ id, text, images: [...images] });
			await first.turnEnd();
		}
		expect(positions(first.events)).toEqual([0, 1, 2]);
		await first.agent.close();
		const again = await reopened("named", named);
		expect(again.opened).toMatchObject({
			inputs: [{ text: "look", images: 1 }, { text: "hush" }, { text: "four" }],
			inputsFrom: 0,
		});
		await again.run.agent.prompt({ id: "4", text: "five" });
		await again.run.turnEnd();
		expect(positions(again.run.events)).toEqual([3]);
		await again.run.agent.close();

		// Without ids one chunk is one message; more could be one message or several, whatever stands between them.
		const plain = await started("plain", dir.path(), places);
		const { id } = await plain.agent.open(undefined, ASK);
		await plain.agent.prompt({ id: "1", text: "one" });
		await plain.turnEnd();
		await plain.agent.close();
		const one = await reopened("plain", id);
		expect(one.opened).toMatchObject({ inputs: [{ text: "one" }], inputsFrom: 0 });
		await one.run.agent.prompt({ id: "2", text: "look", images: picture });
		await one.run.turnEnd();
		expect(positions(one.run.events)).toEqual([1]);
		await one.run.agent.close();
		for (const kind of ["plain", "between"]) {
			const unsure = await reopened(kind, id);
			expect(unsure.opened.inputs).toBeUndefined();
			expect(unsure.opened.inputsFrom).toBeUndefined();
			// Nor are the places of new ones known.
			await unsure.run.agent.prompt({ id: "3", text: "three" });
			await unsure.run.turnEnd();
			expect(unsure.run.events.filter(event => event.type === "input")).toEqual([{ type: "input", id: "3" }]);
			await unsure.run.agent.close();
		}
	});

	it("tells a prompt the agent answers with an error in its words: a failed turn where it kept it, refused where not", async () => {
		await using dir = await TempDir.create("@acp-programs-");
		const bin = dir.join("bin");
		await fs.mkdir(bin);
		const acpFile = dir.join("agents", "acp.json");
		const standin = await acpStandin(bin, "agent");
		await Bun.write(
			acpFile,
			JSON.stringify({
				keeps: { name: "Keeps", command: [standin, "--gemini-dir", dir.join("keeps"), "--keeps-refused"] },
				drops: { name: "Drops", command: [standin, "--gemini-dir", dir.join("drops")] },
			}),
		);
		const places = { acpFile, env: { PATH: bin } };
		const inputs = (events: AgentEvent[]) => events.filter(event => event.type === "input");

		// As OpenCode at its free limit: it keeps the message and answers no. The turn the message began failed.
		const keeps = await started("keeps", dir.path(), places);
		await keeps.agent.open(undefined, ASK);
		await keeps.agent.prompt({ id: "1", text: "refuse" });
		const failed = await keeps.turnEnd();
		expect(inputs(failed)).toEqual([{ type: "input", id: "1", position: 0 }]);
		expect(failed.at(-1)).toMatchObject({
			type: "turn_end",
			reason: "failed",
			error: "Internal error: Free usage limit reached.",
		});
		await keeps.agent.prompt({ id: "2", text: "two" });
		expect(inputs(await keeps.turnEnd())).toEqual([{ type: "input", id: "2", position: 1 }]);
		await keeps.agent.close();

		// One that keeps nothing of it: refused, in its words, and the next message goes in its place.
		const drops = await started("drops", dir.path(), places);
		await drops.agent.open(undefined, ASK);
		const refusal = drops.agent.prompt({ id: "1", text: "refuse" });
		await expect(refusal).rejects.toBeInstanceOf(Refused);
		await expect(refusal).rejects.toThrow("Internal error: Free usage limit reached.");
		expect(drops.events.some(event => event.type === "turn_start" || event.type === "input")).toBe(false);
		await drops.agent.prompt({ id: "2", text: "two" });
		expect(inputs(await drops.turnEnd())).toEqual([{ type: "input", id: "2", position: 0 }]);
		await drops.agent.close();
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
