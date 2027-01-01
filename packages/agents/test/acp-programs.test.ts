import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type Agent, type AgentCredentials, type AgentEvent, type AgentSettings, Refused } from "../src/agent";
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

/** Starts the agent `kind` as the session process would, from the list read with `places`, on `credentials`. */
async function started(
	kind: string,
	cwd: string,
	places: { acpFile: string; env: Record<string, string> },
	credentials?: AgentCredentials,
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
		...(credentials && { credentials }),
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

	it("starts Gemini CLI as its version takes ACP, and tells one too old, and what one that ends as it starts said", async () => {
		await using dir = await TempDir.create("@acp-programs-");
		const bin = dir.join("bin");
		await fs.mkdir(bin);
		const standin = await acpStandin(dir.path(), "standin", "--gemini-dir", dir.join("home"));
		// As Gemini CLI of `version`: `--acp` came in 0.33.0; an older one prints its usage and ends on it.
		const gemini = async (version: string) => {
			const program = path.join(bin, "gemini");
			await Bun.write(
				program,
				[
					"#!/bin/sh",
					`[ "$1" = --version ] && { echo ${version}; exit 0; }`,
					`[ "$1" = --acp ] && [ "$(printf '%s\\n' ${version} 0.33.0 | sort -V | head -1)" != 0.33.0 ] && { echo "Usage: gemini [options]" >&2; echo "Unknown argument: acp" >&2; exit 1; }`,
					`exec "${standin}" "$@"`,
					"",
				].join("\n"),
			);
			await fs.chmod(program, 0o755);
		};
		const places = { acpFile: dir.join("agents", "acp.json"), env: { PATH: bin } };

		for (const version of ["0.18.4", "0.33.0"]) {
			await gemini(version);
			const run = await started("gemini", dir.path(), places);
			await run.agent.open(undefined, ASK);
			await run.agent.prompt({ id: "1", text: "hello" });
			expect((await run.turnEnd()).at(-1)).toMatchObject({ type: "turn_end", reason: "done" });
			await run.agent.close();
		}

		await gemini("0.1.20");
		expect((await agentOffers(places)).find(offer => offer.id === "gemini")?.problem).toBe(
			"Gemini CLI 0.1.20 is too old for Omoi, which needs 0.1.21 or newer: update it with `npm install -g @google/gemini-cli@latest`, or `brew upgrade gemini-cli` where Homebrew installed it.",
		);

		// One that ends before it speaks ACP: what it printed last says why.
		const ends = path.join(bin, "ends");
		await Bun.write(ends, '#!/bin/sh\necho "Usage: ends [options]" >&2\necho "Unknown argument: acp" >&2\nexit 1\n');
		await fs.chmod(ends, 0o755);
		await Bun.write(places.acpFile, JSON.stringify({ ends: { name: "Ends", command: [ends] } }));
		await expect(started("ends", dir.path(), places)).rejects.toThrow(
			"The agent exited with code 1 as it started: Unknown argument: acp",
		);
	});

	it("runs OpenCode and Gemini CLI on the store's key of the model's provider, and on their own sign-in without", async () => {
		await using dir = await TempDir.create("@acp-programs-");
		const bin = dir.join("bin");
		await fs.mkdir(bin);
		const standin = await acpStandin(dir.path(), "standin", "--gemini-dir", dir.join("home"));
		for (const [name, version] of [
			["opencode", "2.3.2"],
			["gemini", "0.40.0"],
		]) {
			await Bun.write(
				path.join(bin, name),
				`#!/bin/sh\n[ "$1" = --version ] && { echo ${version}; exit 0; }\nexec "${standin}" "$@"\n`,
			);
			await fs.chmod(path.join(bin, name), 0o755);
		}
		const places = { acpFile: dir.join("agents", "acp.json"), env: { PATH: bin } };
		// The store keeps a key of OpenCode Go and of Google; of OpenCode Zen, one it serves none of now.
		const asked: string[] = [];
		const credentials: AgentCredentials = {
			oauthToken: async () => undefined,
			apiKey: async provider => {
				asked.push(provider);
				if (provider === "opencode-zen") throw new Error("No account of Omoi Agent serves opencode-zen now");
				return { "opencode-go": "go-key", google: "google-key" }[provider];
			},
		};
		const said = async (run: Awaited<ReturnType<typeof started>>, id: string) => {
			await run.agent.prompt({ id, text: "key" });
			return (await run.turnEnd()).flatMap(event => (event.type === "text" ? [event.delta] : [])).join("");
		};

		const opencode = await started("opencode", dir.path(), places, credentials);
		const { id } = await opencode.agent.open(undefined, { ...ASK, model: "opencode-go/kimi-k3" });
		expect(await said(opencode, "1")).toBe("Key: go-key");
		// A model of a provider it takes no key of runs on its own sign-in: started again, on the same conversation.
		await opencode.agent.configure({ ...ASK, model: "anthropic/claude-sonnet-5" });
		expect(await said(opencode, "2")).toBe("Key: own");
		// One the store keeps keys of and serves none of now: nothing runs.
		await expect(opencode.agent.configure({ ...ASK, model: "opencode/big-pickle" })).rejects.toThrow(
			"No account of Omoi Agent serves opencode-zen now",
		);
		await opencode.agent.close();
		expect(asked).toEqual(["opencode-go", "opencode-zen"]);
		const again = await started("opencode", dir.path(), places, credentials);
		expect((await again.agent.open(id, { ...ASK, model: "opencode-go/kimi-k3" })).inputs).toHaveLength(2);
		await again.agent.close();

		// Gemini CLI takes Google's key with its settings' choice of it, from a file of Omoi's beside acp.json that
		// holds what the system's settings hold beside it; no file of the user's or the system's changes.
		const system = dir.join("system", "settings.json");
		const systemText =
			'{\n\t// The machine\'s own.\n\t"general": { "vimMode": true },\n\t"security": { "auth": { "selectedType": "oauth-personal" } }\n}\n';
		await Bun.write(system, systemText);
		const before = Bun.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
		Bun.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH = system;
		try {
			const gemini = await started("gemini", dir.path(), places, credentials);
			await gemini.agent.open(undefined, { ...ASK, model: "gemini-standin-pro" });
			expect(await said(gemini, "1")).toBe("Key: google-key, gemini-api-key");
			await gemini.agent.close();
		} finally {
			if (before === undefined) delete Bun.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
			else Bun.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH = before;
		}
		expect(await Bun.file(dir.join("agents", "gemini", "system-settings.json")).json()).toEqual({
			general: { vimMode: true },
			security: { auth: { selectedType: "gemini-api-key" } },
		});
		expect(await Bun.file(system).text()).toBe(systemText);
		// Without an account of Omoi Agent, its own sign-in.
		const own = await started("gemini", dir.path(), places);
		await own.agent.open(undefined, ASK);
		expect(await said(own, "1")).toBe("Key: own");
		await own.agent.close();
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
