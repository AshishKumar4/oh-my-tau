import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models/cache-provider-id";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as fs from "node:fs/promises";
import {
	type Agent,
	type AgentCredentials,
	type AgentEvent,
	type AgentSettings,
	type AgentStart,
	Refused,
} from "../src/agent";
import { findOmp, ompAgent } from "../src/agents/omp";
import { type PiFolders, piAgent, piSessionFile } from "../src/agents/pi";
import { piSaved } from "../src/saved";
import { findPi } from "../src/wire/pi/program";
import { standinProgram } from "./standins/launch";

const SETTINGS: AgentSettings = { mode: { approval: "ask", plan: false } };
/** pi's own folder and Omoi's folders for it, in the test's. */
const FOLDERS = (dir: TempDir): PiFolders => ({
	own: dir.join("pi-own"),
	homes: dir.join("pi-homes"),
	models: dir.join("models.db"),
	// Where the stand-in keeps pi's files, as pi keeps them in its folder.
	sessions: dir.join(".pi-sessions"),
});

function is<K extends AgentEvent["type"]>(kind: K) {
	return (event: AgentEvent): event is Extract<AgentEvent, { type: K }> => event.type === kind;
}

interface Run {
	agent: Agent;
	events: AgentEvent[];
	next<T extends AgentEvent>(test: (event: AgentEvent) => event is T): Promise<T>;
	turn(): Promise<AgentEvent[]>;
}

interface StartOptions {
	/** The stand-in to run, in its dialect. */
	program?: "pi" | "omp";
	credentials?: AgentCredentials;
	folders?: PiFolders;
}

async function start(dir: TempDir, options: StartOptions = {}): Promise<Run> {
	const events: AgentEvent[] = [];
	let read = 0;
	let turnFrom = 0;
	let wake: (() => void) | undefined;
	const until = async (test: (event: AgentEvent) => boolean, from: number): Promise<number> => {
		while (true) {
			const at = events.findIndex((event, index) => index >= from && test(event));
			if (at >= 0) return at;
			const { promise, resolve } = Promise.withResolvers<void>();
			wake = resolve;
			await promise;
		}
	};
	const begin: AgentStart = {
		cwd: dir.path(),
		onEvent: event => {
			events.push(event);
			wake?.();
		},
		...(options.credentials && { credentials: options.credentials }),
	};
	const program = await standinProgram(dir.path(), options.program ?? "pi");
	const agent =
		options.program === "omp" ? ompAgent(begin, program) : piAgent(begin, program, options.folders ?? FOLDERS(dir));
	return {
		agent,
		events,
		async next(test) {
			const at = await until(test, read);
			read = at + 1;
			const event = events[at];
			if (!event || !test(event)) throw new Error("The event went missing");
			return event;
		},
		async turn() {
			const end = await until(event => event.type === "turn_end", turnFrom);
			const turn = events.slice(turnFrom, end + 1);
			turnFrom = end + 1;
			read = Math.max(read, turnFrom);
			return turn;
		},
	};
}

const text = (events: AgentEvent[]) => events.map(event => (event.type === "text" ? event.delta : "")).join("");

describe("pi as an agent over its RPC", () => {
	it("runs a turn: text as it streams, a command's output as it grows, an edit's patch, usage and the context", async () => {
		await using dir = await TempDir.create("@pi-agent-");
		const run = await start(dir);
		const opened = await run.agent.open(undefined, { ...SETTINGS, model: "standin/model-b", effort: "high" });
		expect(opened).toMatchObject({ model: "standin/model-b", effort: "high", inputs: [] });
		expect((await run.agent.models()).map(model => [model.id, model.efforts, model.images])).toEqual([
			["standin/model-a", ["minimal", "low", "medium", "high"], true],
			["standin/model-b", ["low", "medium", "high", "xhigh"], false],
		]);
		// A skill, a prompt of the user's, and pi's own command (an extension's).
		expect(await run.agent.commands()).toEqual([
			{ name: "skill:review", description: "Review", kind: "skill" },
			{ name: "fix", description: "Fix it", kind: "prompt" },
			{ name: "plan" },
		]);

		await run.agent.prompt({ id: "1", text: "work" });
		const turn = await run.turn();
		// The input's place among the conversation's inputs, as pi counts them.
		expect(turn.slice(0, 2)).toEqual([
			{ type: "turn_start", turn: "1" },
			{ type: "input", id: "1", position: 0 },
		]);
		expect(turn.find(event => event.type === "thinking")).toEqual({ type: "thinking", delta: "Hmm." });
		expect(text(turn)).toBe("Working on standin/model-b at high.Done.");
		expect(turn.find(event => event.type === "tool_start" && event.call === "t1")).toMatchObject({
			tool: "bash",
			args: { command: "ls" },
		});
		expect(turn.flatMap(event => (event.type === "tool_output" ? [event.delta] : []))).toEqual(["a.txt\n"]);
		expect(turn.find(event => event.type === "tool_end" && event.call === "t1")).toMatchObject({
			output: "a.txt\nb.txt\n",
		});
		const file = path.join(dir.path(), "a.txt");
		expect(turn.find(event => event.type === "tool_end" && event.call === "t2")).toMatchObject({
			changes: [{ path: "a.txt", kind: "update", diff: `--- ${file}\n+++ ${file}\n@@ -1 +1 @@\n-one\n+two\n` }],
		});
		// A picture a call read comes with its end.
		expect(turn.find(event => event.type === "tool_end" && event.call === "t6")).toMatchObject({
			output: "Read picture.png",
			images: [{ type: "image", data: "aGk=", mimeType: "image/png" }],
		});
		expect(turn.filter(event => event.type === "usage").at(-1)).toEqual({
			type: "usage",
			contextTokens: 4200,
			contextWindow: 128000,
		});
		expect(turn.at(-1)).toEqual({ type: "turn_end", turn: "1", reason: "done", cursor: expect.any(String) });
		// Once the turn ended, the entry pi keeps its input under.
		const typed = (await Bun.file((await piSessionFile(dir.join(".pi-sessions"), opened.id)) ?? "").text())
			.trim()
			.split("\n")
			.map(line => JSON.parse(line))
			.filter(record => record.message?.role === "user");
		expect(turn.filter(event => event.type === "input_entry")).toEqual([
			{ type: "input_entry", id: "1", entry: typed[0]?.id },
		]);

		await run.agent.compact();
		expect(await run.next(is("compaction"))).toEqual({ type: "compaction", phase: "start" });
		expect(await run.next(is("compaction"))).toEqual({
			type: "compaction",
			phase: "end",
			summary: "short",
			tokensBefore: 4200,
		});
		await run.agent.close();

		// Nothing to compact: the compaction asked for ends all the same, failed.
		const empty = await start(dir);
		await empty.agent.open(undefined, SETTINGS);
		await empty.agent.compact();
		expect(empty.events.filter(is("compaction"))).toEqual([
			{ type: "compaction", phase: "start" },
			{ type: "compaction", phase: "end", failed: "Nothing to compact" },
		]);
		await empty.agent.close();
	});

	it("steers, stops, asks an extension's question, and fails a turn on the provider's error", async () => {
		await using dir = await TempDir.create("@pi-agent-");
		const run = await start(dir);
		await run.agent.open(undefined, SETTINGS);

		await run.agent.prompt({ id: "1", text: "wait" });
		expect(await run.agent.steer({ id: "2", text: "also this" })).toBe(true);
		const steered = await run.turn();
		expect(steered.filter(event => event.type === "input")).toEqual([
			{ type: "input", id: "1", position: 0 },
			{ type: "input", id: "2", position: 1 },
		]);
		expect(text(steered)).toBe("Waiting.Heard: also this");

		await run.agent.prompt({ id: "3", text: "wait" });
		await run.agent.stop();
		expect((await run.turn()).at(-1)).toMatchObject({ type: "turn_end", turn: "3", reason: "stopped" });

		await run.agent.prompt({ id: "4", text: "ask" });
		const question = await run.next(is("question"));
		expect(question.questions[0]).toMatchObject({
			header: "Pick a color",
			options: [{ label: "Red" }, { label: "Blue" }],
		});
		// A steer while the dialog is open, which the run ends without taking: it answers no.
		const meanwhile = run.agent.steer({ id: "4b", text: "meanwhile" });
		run.agent.answer(question.request, { type: "answers", answers: { [question.request]: ["Blue"] } });
		const asked = await run.turn();
		expect(text(asked)).toBe("You chose Blue.");
		expect(await meanwhile).toBe(false);
		expect(asked.filter(event => event.type === "input")).toEqual([{ type: "input", id: "4", position: 3 }]);

		// Stats that fail leave no turn open.
		await run.agent.prompt({ id: "4c", text: "nostats" });
		expect((await run.turn()).at(-1)).toMatchObject({ type: "turn_end", reason: "done" });

		await run.agent.prompt({ id: "5", text: "fail" });
		expect((await run.turn()).at(-1)).toMatchObject({
			type: "turn_end",
			reason: "failed",
			error: "429 Too Many Requests",
		});

		// Its own sign-in ran out: signed out, with the provider's sentence, and what to do.
		await run.agent.prompt({ id: "6", text: "signout" });
		const out = await run.turn();
		expect(out.find(event => event.type === "signed_out")).toMatchObject({
			message: expect.stringContaining("Your refresh token has expired."),
		});
		expect(out.at(-1)).toMatchObject({ type: "turn_end", reason: "signed_out" });
		expect(JSON.stringify(out)).not.toContain('{"error"');

		// A prompt pi answers no to, before it takes it: its words, no turn, and the next one goes.
		const before = run.events.length;
		const refusal = run.agent.prompt({ id: "7", text: "refuse" });
		await expect(refusal).rejects.toBeInstanceOf(Refused);
		await expect(refusal).rejects.toThrow("No API key found for standin.");
		expect(run.events.slice(before).some(event => event.type === "turn_start" || event.type === "input")).toBe(false);
		await run.agent.prompt({ id: "8", text: "hello" });
		expect((await run.turn()).filter(event => event.type === "input")).toEqual([
			{ type: "input", id: "8", position: 7 },
		]);
		await run.agent.close();
	});

	it("tells an end in its own words: nothing pi printed reaches an event, and pi gets no other agent's sign-in", async () => {
		await using dir = await TempDir.create("@pi-agent-");
		const previous = Bun.env.CLAUDE_CODE_OAUTH_TOKEN;
		Bun.env.CLAUDE_CODE_OAUTH_TOKEN = "synthetic-claude-sign-in";
		try {
			const run = await start(dir);
			await run.agent.open(undefined, SETTINGS);
			await run.agent.prompt({ id: "1", text: "key" });
			expect(text(await run.turn())).toBe("Key: own");

			await run.agent.prompt({ id: "2", text: "crash" });
			const ended = await run.turn();
			expect(ended.at(-1)).toMatchObject({ type: "turn_end", reason: "failed" });
			expect(await run.next(is("exit"))).toEqual({ type: "exit", error: "pi exited with code 3" });
			expect(JSON.stringify(run.events)).not.toContain("crash-marker");
		} finally {
			if (previous === undefined) delete Bun.env.CLAUDE_CODE_OAUTH_TOKEN;
			else Bun.env.CLAUDE_CODE_OAUTH_TOKEN = previous;
		}
	});

	it("resumes a conversation with the words it holds, and copies it up to a turn", async () => {
		await using dir = await TempDir.create("@pi-agent-");
		const first = await start(dir);
		const { id } = await first.agent.open(undefined, SETTINGS);
		const sessionFile = async () => {
			const found = await piSessionFile(dir.join(".pi-sessions"), id);
			if (!found) throw new Error("pi kept no file");
			return found;
		};
		for (const [number, words] of [
			["1", "one"],
			["2", "two"],
			["3", "three"],
		]) {
			await first.agent.prompt({ id: number, text: words });
			// Each turn's end tells where pi's file stands: its answer, the file's last entry.
			const end = (await first.turn()).at(-1);
			const last = (await Bun.file(await sessionFile()).text()).trim().split("\n").at(-1);
			expect(end).toMatchObject({ type: "turn_end", cursor: JSON.parse(last ?? "{}").id });
		}
		const copy = await first.agent.fork(id, "2");
		await first.agent.close();

		// Each input with its entry in pi's file.
		const typed = (await Bun.file(await sessionFile()).text())
			.trim()
			.split("\n")
			.map(line => JSON.parse(line))
			.filter(record => record.message?.role === "user")
			.map(record => record.id);
		const again = await start(dir);
		expect((await again.agent.open(id, SETTINGS)).inputs).toEqual([
			{ entry: typed[0], text: "one" },
			{ entry: typed[1], text: "two" },
			{ entry: typed[2], text: "three" },
		]);
		await again.agent.prompt({ id: "4", text: "four" });
		expect((await again.turn())[0]).toEqual({ type: "turn_start", turn: "4" });
		expect((await again.agent.open(copy, SETTINGS)).inputs).toEqual([
			{ entry: typed[0], text: "one" },
			{ entry: typed[1], text: "two" },
		]);
		// A conversation pi does not hold yet begins under its id.
		expect(await again.agent.open("a-new-one", SETTINGS)).toMatchObject({ id: "a-new-one", inputs: [] });
		await again.agent.close();
	});

	it("keeps a message it ended on only once the conversation had an answer, as pi writes its file", async () => {
		await using dir = await TempDir.create("@pi-agent-");
		const sessions = dir.join(".pi-sessions");
		const first = await start(dir);
		const fresh = await first.agent.open(undefined, SETTINGS);
		await expect(first.agent.prompt({ id: "1", text: "vanish" })).rejects.toThrow("exited");
		await first.next(is("exit"));
		// Nothing answered yet: pi wrote nothing of it.
		expect(await piSessionFile(sessions, fresh.id)).toBeUndefined();

		const second = await start(dir);
		const { id } = await second.agent.open(undefined, SETTINGS);
		await second.agent.prompt({ id: "1", text: "hello" });
		await second.turn();
		await expect(second.agent.prompt({ id: "2", text: "vanish" })).rejects.toThrow("exited");
		await second.next(is("exit"));
		const told = await Array.fromAsync(piSaved(sessions).history(id, dir.path()));
		expect(told.flatMap(({ event }) => (event.type === "user_message" ? [event.text] : []))).toEqual([
			"hello",
			"vanish",
		]);
		expect(told.filter(({ event }) => event.type === "turn_end")).toHaveLength(1);

		// A pi started with STANDIN_VANISH=0 takes the same words as any.
		const previous = Bun.env.STANDIN_VANISH;
		Bun.env.STANDIN_VANISH = "0";
		try {
			const third = await start(dir);
			await third.agent.open(id, SETTINGS);
			await third.agent.prompt({ id: "3", text: "vanish" });
			expect(text(await third.turn())).toBe("Echo: vanish");
			await third.agent.close();
		} finally {
			if (previous === undefined) delete Bun.env.STANDIN_VANISH;
			else Bun.env.STANDIN_VANISH = previous;
		}
		const again = await Array.fromAsync(piSaved(sessions).history(id, dir.path()));
		expect(again.flatMap(({ event }) => (event.type === "user_message" ? [event.text] : []))).toEqual([
			"hello",
			"vanish",
			"vanish",
		]);
	});

	it("copies a conversation on the account of its model's provider before anything else, and none when none serves", async () => {
		await using dir = await TempDir.create("@pi-agent-");
		const folders = FOLDERS(dir);
		await fs.mkdir(path.join(folders.own, "sessions"), { recursive: true });
		await Bun.write(path.join(folders.own, "settings.json"), "{}");
		await Bun.write(path.join(folders.own, "auth.json"), "{}");
		const asked: string[] = [];
		let serves = true;
		const credentials: AgentCredentials = {
			apiKey: async () => undefined,
			oauthToken: async provider => {
				asked.push(provider);
				if (!serves) throw new Error("Every account is held");
				return `token of ${provider}`;
			},
		};
		const run = await start(dir, { credentials, folders });
		const { id } = await run.agent.open(undefined, { ...SETTINGS, model: "anthropic/claude-a" });
		await run.agent.prompt({ id: "1", text: "hello" });
		await run.turn();
		await run.agent.close();

		asked.length = 0;
		const forking = await start(dir, { credentials, folders });
		const copy = await forking.agent.fork(id);
		expect(asked).toEqual(["anthropic"]);
		// The copy's process took its folder of tokens with it.
		expect(await fs.readdir(folders.homes)).toEqual([]);
		expect((await forking.agent.open(copy, SETTINGS)).inputs?.map(input => input.text)).toEqual(["hello"]);
		await forking.agent.close();

		// A conversation pi saved nothing of yet: the copy runs on the account of the session's model; with no model
		// known, there is no copy.
		const fresh = await start(dir, { credentials, folders });
		const { id: unsaved } = await fresh.agent.open(undefined, SETTINGS);
		await fresh.agent.close();
		asked.length = 0;
		const early = await start(dir, { credentials, folders });
		await early.agent.fork(unsaved, undefined, "openai-codex/gpt-6.1-sol");
		expect(asked).toEqual(["openai-codex"]);
		await expect(early.agent.fork(unsaved)).rejects.toThrow("cannot tell which account");
		await expect(early.agent.fork(unsaved, undefined, "gpt-6.1-sol")).rejects.toThrow("named provider/model");
		await early.agent.close();

		serves = false;
		const refused = await start(dir, { credentials, folders });
		await expect(refused.agent.fork(id)).rejects.toThrow("Every account is held");
		await refused.agent.close();
	});

	it("runs on Omoi Agent's token for the model's provider, in a folder of links to pi's own, and on its own sign-in otherwise", async () => {
		await using dir = await TempDir.create("@pi-agent-");
		const folders = FOLDERS(dir);
		await fs.mkdir(path.join(folders.own, "sessions"), { recursive: true });
		await Bun.write(path.join(folders.own, "settings.json"), "{}");
		await Bun.write(path.join(folders.own, "auth.json"), "{}");
		let token = "token-1";
		const asked: string[] = [];
		const credentials: AgentCredentials = {
			oauthToken: async provider => {
				asked.push(provider);
				return provider === "anthropic" || provider === "openai-codex" ? `${token} of ${provider}` : undefined;
			},
			apiKey: async () => undefined,
		};
		const run = await start(dir, { credentials, folders });
		const { id } = await run.agent.open(undefined, { ...SETTINGS, model: "anthropic/claude-a" });
		await run.agent.prompt({ id: "1", text: "key" });
		expect(text(await run.turn())).toBe("Key: token-1 of anthropic, links sessions settings.json");
		// Only the provider it runs is asked, once as the conversation opens and once before the turn: the session's
		// pick, and a renewal is of that account.
		expect(asked).toEqual(["anthropic", "anthropic"]);

		// Renewed between turns: a new process on the same conversation.
		token = "token-2";
		await run.agent.prompt({ id: "2", text: "key" });
		expect(text(await run.turn())).toBe("Key: token-2 of anthropic, links sessions settings.json");

		// The provider refused the account's token: signed out, for Omoi Agent to renew it.
		await run.agent.prompt({ id: "3", text: "refused" });
		const refused = await run.turn();
		expect(refused.some(event => event.type === "signed_out")).toBe(true);
		expect(refused.at(-1)).toMatchObject({ type: "turn_end", reason: "signed_out" });

		// Another provider asked for during a turn waits for the next one; one Omoi Agent has no account of runs on
		// pi's own sign-in.
		await run.agent.prompt({ id: "4", text: "wait" });
		await run.agent.configure({ ...SETTINGS, model: "standin/model-a" });
		expect(await run.agent.steer({ id: "5", text: "go on" })).toBe(true);
		expect(text(await run.turn())).toBe("Waiting.Heard: go on");
		await run.agent.prompt({ id: "6", text: "key" });
		const own = await run.turn();
		expect(text(own)).toBe("Key: own");
		expect(own[0]).toEqual({ type: "turn_start", turn: "6" });

		// Back on an account; a process that ends by itself takes its folder of tokens with it.
		await run.agent.configure({ ...SETTINGS, model: "anthropic/claude-a" });
		await run.agent.prompt({ id: "7", text: "crash" });
		await run.next(is("exit"));
		await run.agent.close();
		expect(await fs.readdir(folders.homes)).toEqual([]);

		const again = await start(dir, { credentials, folders });
		const held = await again.agent.open(id, SETTINGS);
		expect(held.inputs?.map(input => input.text)).toEqual(["key", "key", "refused", "wait", "go on", "key", "crash"]);
		await again.agent.close();
		expect(await fs.readdir(folders.homes)).toEqual([]);
	});

	it("runs with no model chosen on Omoi Agent's account of pi's default model's provider, pi's own sign-in to it run out", async () => {
		await using dir = await TempDir.create("@pi-agent-");
		const folders = FOLDERS(dir);
		await fs.mkdir(path.join(folders.own, "sessions"), { recursive: true });
		await Bun.write(
			path.join(folders.own, "settings.json"),
			JSON.stringify({ defaultProvider: "openai-codex", defaultModel: "gpt-5.5" }),
		);
		await Bun.write(
			path.join(folders.own, "auth.json"),
			JSON.stringify({
				"openai-codex": { type: "oauth", access: "own-access", refresh: "own-refresh", expires: 1 },
			}),
		);
		const previous = Bun.env.PI_CODING_AGENT_DIR;
		Bun.env.PI_CODING_AGENT_DIR = folders.own;
		try {
			// No account of Omoi Agent: pi's own sign-in, run out. One failure, one error, the model pi runs named.
			const own = await start(dir, { folders });
			expect((await own.agent.open(undefined, SETTINGS)).model).toBe("openai-codex/gpt-5.5");
			await own.agent.prompt({ id: "1", text: "key" });
			const out = await own.turn();
			expect(out.filter(event => event.type === "signed_out")).toHaveLength(1);
			expect(out.some(event => event.type === "notice")).toBe(false);
			expect(out.at(-1)).toMatchObject({ type: "turn_end", reason: "signed_out" });
			await own.agent.close();

			// An account of that provider: its token from the first turn, on pi's default model.
			const credentials: AgentCredentials = {
				oauthToken: async provider => (provider === "openai-codex" ? "token-1" : undefined),
				apiKey: async () => undefined,
			};
			const run = await start(dir, { credentials, folders });
			expect((await run.agent.open(undefined, SETTINGS)).model).toBe("openai-codex/gpt-5.5");
			await run.agent.prompt({ id: "1", text: "key" });
			expect(text(await run.turn())).toBe("Key: token-1, links sessions settings.json");
			await run.agent.close();

			// Omoi Agent found its Codex accounts serve other models, not that one: pi runs on the first of them it
			// offers, as if it were its default. One the user chose stays.
			const served = (id: string, priority: number) => ({ ...getBundledModels("openai-codex")[0]!, id, priority });
			writeModelCache(
				resolveModelCacheProviderId("openai-codex"),
				Date.now(),
				[served("gpt-6.1-sol", 2), served("gpt-7-nova", 1)],
				true,
				"test",
				folders.models,
			);
			const moved = await start(dir, { credentials, folders });
			expect((await moved.agent.open(undefined, SETTINGS)).model).toBe("openai-codex/gpt-6.1-sol");
			await moved.agent.prompt({ id: "1", text: "work" });
			expect(text(await moved.turn())).toStartWith("Working on openai-codex/gpt-6.1-sol");
			await moved.agent.close();
			const chosen = await start(dir, { credentials, folders });
			const kept = await chosen.agent.open(undefined, { ...SETTINGS, model: "openai-codex/gpt-5.5" });
			expect(kept.model).toBe("openai-codex/gpt-5.5");
			await chosen.agent.close();
		} finally {
			if (previous === undefined) delete Bun.env.PI_CODING_AGENT_DIR;
			else Bun.env.PI_CODING_AGENT_DIR = previous;
		}
	});

	it("sends nothing of a prompt stopped while its account is asked for, and tells an end before its tokens go", async () => {
		await using dir = await TempDir.create("@pi-agent-");
		const folders = FOLDERS(dir);
		await fs.mkdir(path.join(folders.own, "sessions"), { recursive: true });
		let hold: PromiseWithResolvers<void> | undefined;
		const credentials: AgentCredentials = {
			oauthToken: async provider => {
				await hold?.promise;
				return provider === "anthropic" ? "token-1" : undefined;
			},
			apiKey: async () => undefined,
		};
		const run = await start(dir, { credentials, folders });
		const { id } = await run.agent.open(undefined, { ...SETTINGS, model: "anthropic/claude-a" });
		hold = Promise.withResolvers<void>();
		const prompted = run.agent.prompt({ id: "1", text: "hello" });
		await run.agent.stop();
		hold.resolve();
		await expect(prompted).rejects.toThrow();
		expect(run.events.some(event => event.type === "turn_start")).toBe(false);
		hold = undefined;

		// Its folder cannot go: the end is told all the same, and the folder goes with the next one.
		await fs.chmod(folders.homes, 0o500);
		try {
			await run.agent.prompt({ id: "2", text: "crash" });
			expect(await run.next(is("exit"))).toEqual({ type: "exit", error: "pi exited with code 3" });
		} finally {
			await fs.chmod(folders.homes, 0o700);
		}
		expect(await fs.readdir(folders.homes)).toHaveLength(1);
		const again = await start(dir, { credentials, folders });
		const held = await again.agent.open(id, SETTINGS);
		expect(held.inputs?.map(input => input.text)).toEqual(["crash"]);
		expect(await fs.readdir(folders.homes)).toHaveLength(1);
		await again.agent.close();
		expect(await fs.readdir(folders.homes)).toEqual([]);
	});

	it("holds the pictures of its messages, and messages of pictures alone", async () => {
		await using dir = await TempDir.create("@pi-agent-");
		const run = await start(dir);
		const { id } = await run.agent.open(undefined, SETTINGS);
		const picture = { type: "image" as const, data: "aGk=", mimeType: "image/png" };
		await run.agent.prompt({ id: "1", text: "look", images: [picture] });
		await run.turn();
		await run.agent.prompt({ id: "2", text: "", images: [picture, picture] });
		await run.turn();
		await run.agent.close();

		const again = await start(dir);
		expect(await again.agent.open(id, SETTINGS)).toMatchObject({
			inputs: [
				{ text: "look", images: 1 },
				{ text: "", images: 2 },
			],
			inputsFrom: 0,
		});
		await again.agent.close();
	});

	it("is found on PATH and tells when it is too old", async () => {
		await using dir = await TempDir.create("@pi-agent-");
		await standinProgram(dir.path(), "pi");
		expect(await findPi({ env: { PATH: dir.path() } })).toEqual({
			found: true,
			path: dir.join("pi"),
			version: "0.85.1",
		});
		await using old = await TempDir.create("@pi-agent-");
		await Bun.write(old.join("pi"), "#!/bin/sh\necho 0.52.0\n");
		await Bun.$`chmod 755 ${old.join("pi")}`;
		expect(await findPi({ env: { PATH: old.path() } })).toMatchObject({ found: false, reason: "too_old" });
	});
});

describe("an omp that is not Omoi, over the same RPC", () => {
	it("runs a turn to its prompt's result with its subagent, and ends one on the provider's limit", async () => {
		await using dir = await TempDir.create("@omp-agent-");
		const run = await start(dir, { program: "omp" });
		await run.agent.open(undefined, SETTINGS);
		expect(await run.agent.commands()).toEqual([{ name: "review", description: "Review" }]);
		expect(await run.next(is("commands"))).toEqual({ type: "commands" });

		await run.agent.prompt({ id: "1", text: "work" });
		const turn = await run.turn();
		expect(turn.filter(event => event.type.startsWith("subagent_"))).toEqual([
			{ type: "subagent_start", id: "s1", name: "explore", task: "Look around", call: "t3" },
			{ type: "subagent_progress", id: "s1", summary: "Reading", tool: "read", tokens: 900, toolUses: 2 },
			{ type: "subagent_end", id: "s1", status: "done" },
		]);
		expect(turn.find(event => event.type === "tool_start" && event.call === "t1")).toMatchObject({
			tool: "bash",
			args: { command: "ls" },
		});
		// Its to-dos are the plan (a task given up is none of it), its search tells what it found, and the name it gave
		// the conversation is its title.
		expect(turn.filter(event => event.type === "plan")).toEqual([
			{
				type: "plan",
				todos: [
					{ text: "Read the code", status: "completed" },
					{ text: "Fix the bug", status: "in_progress" },
					{ text: "Run the tests", status: "pending" },
				],
			},
		]);
		expect(turn.find(event => event.type === "tool_end" && event.call === "t5")).toMatchObject({
			sources: [{ title: "Bun", url: "https://bun.sh" }],
		});
		expect(turn.filter(event => event.type === "title")).toEqual([{ type: "title", title: "Fix the bug" }]);
		expect(turn.at(-1)).toEqual({ type: "turn_end", turn: "1", reason: "done" });

		await run.agent.prompt({ id: "2", text: "fail" });
		const limited = await run.turn();
		expect(limited.some(event => event.type === "rate_limited")).toBe(true);
		expect(limited.at(-1)).toMatchObject({ type: "turn_end", turn: "2", reason: "limit" });
		await run.agent.close();
	});

	it("steers and stops a turn, copies the conversation up to a turn, and goes back to one in place", async () => {
		await using dir = await TempDir.create("@omp-agent-");
		const run = await start(dir, { program: "omp" });
		const { id } = await run.agent.open(undefined, SETTINGS);
		await run.agent.prompt({ id: "1", text: "wait" });
		expect(await run.agent.steer({ id: "2", text: "also this" })).toBe(true);
		expect(text(await run.turn())).toBe("Waiting.Heard: also this");
		await run.agent.prompt({ id: "3", text: "wait" });
		await run.agent.stop();
		expect((await run.turn()).at(-1)).toMatchObject({ type: "turn_end", turn: "3", reason: "stopped" });

		// Its own command runs at once: a turn with no message.
		await run.agent.prompt({ id: "3b", text: "/session" });
		const local = await run.turn();
		expect(local.map(event => event.type)).toEqual(["turn_start", "input", "turn_end"]);
		// Taken, and no input omp holds: it has no position among them.
		expect(local[1]).toEqual({ type: "input", id: "3b" });
		expect(local.at(-1)).toMatchObject({ reason: "done" });

		// Turn 1 holds "wait" and its steer; turn 3 the second "wait".
		const whole = await run.agent.fork(id);
		const copy = await run.agent.fork(id, "1");
		await run.agent.rewind("1");
		await run.agent.prompt({ id: "4", text: "four" });
		expect((await run.turn())[0]).toEqual({ type: "turn_start", turn: "3" });
		await run.agent.close();

		const again = await start(dir, { program: "omp" });
		expect((await again.agent.open(id, SETTINGS)).inputs?.map(input => input.text)).toEqual([
			"wait",
			"also this",
			"four",
		]);
		expect((await again.agent.open(copy, SETTINGS)).inputs?.map(input => input.text)).toEqual(["wait", "also this"]);
		expect((await again.agent.open(whole, SETTINGS)).inputs?.map(input => input.text)).toEqual([
			"wait",
			"also this",
			"wait",
		]);
		await again.agent.close();
	});

	it("is found on PATH past Omoi's own omp", async () => {
		await using omoi = await TempDir.create("@omp-agent-");
		await standinProgram(omoi.path(), "omp");
		await fs.symlink(omoi.join("omp"), omoi.join("omoi"));
		await using other = await TempDir.create("@omp-agent-");
		await standinProgram(other.path(), "omp");
		expect(await findOmp({ env: { PATH: `${omoi.path()}:${other.path()}` } })).toEqual({
			found: true,
			path: other.join("omp"),
			version: "19.4.5",
		});
		expect(await findOmp({ env: { PATH: omoi.path() } })).toMatchObject({ found: false, reason: "missing" });
	});
});
