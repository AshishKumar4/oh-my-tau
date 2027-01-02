import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { Agent, AgentEvent, AgentSettings } from "../src/agent";
import { claudeAgent } from "../src/agents/claude";
import { inputUuid } from "../src/agents/claude-transcript";
import { ompTool } from "../src/agents/claude-translate";
import { claudeSaved } from "../src/saved";
import { findClaude } from "../src/wire/claude/program";
import { standinProgram } from "./standins/launch";

const ASK: AgentSettings = { mode: { approval: "ask", plan: false } };

interface Run {
	agent: Agent;
	events: AgentEvent[];
	/** The next event, after the last one `next` gave, that `test` accepts. */
	next<T extends AgentEvent>(test: (event: AgentEvent) => event is T): Promise<T>;
	/** The events told since the last `turn()`, up to the turn's end. */
	turn(): Promise<AgentEvent[]>;
}

async function start(
	dir: TempDir,
	options: { account?: string; home?: string; token?: () => Promise<string | undefined> } = {},
): Promise<Run> {
	const home = options.home ?? dir.join("home");
	await Bun.write(path.join(home, ".keep"), "");
	if (options.account) await Bun.write(path.join(home, "standin-account"), options.account);
	const events: AgentEvent[] = [];
	let read = 0;
	let turnFrom = 0;
	let wake: (() => void) | undefined;
	const agent = claudeAgent(
		{
			cwd: dir.path(),
			home,
			...(options.token && {
				credentials: {
					oauthToken: async (provider: string) => (provider === "anthropic" ? options.token?.() : undefined),
					apiKey: async () => undefined,
				},
			}),
			onEvent: event => {
				events.push(event);
				wake?.();
			},
		},
		await standinProgram(dir.path(), "claude"),
	);
	const until = async (test: (event: AgentEvent) => boolean, from: number): Promise<number> => {
		while (true) {
			const at = events.findIndex((event, index) => index >= from && test(event));
			if (at >= 0) return at;
			const { promise, resolve } = Promise.withResolvers<void>();
			wake = resolve;
			await promise;
		}
	};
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

function is<K extends AgentEvent["type"]>(kind: K) {
	return (event: AgentEvent): event is Extract<AgentEvent, { type: K }> => event.type === kind;
}

const kinds = (events: AgentEvent[]) => events.map(event => event.type);
const text = (events: AgentEvent[], subagent?: string) =>
	events.map(event => (event.type === "text" && event.subagent === subagent ? event.delta : "")).join("");

describe("Claude Code as an agent", () => {
	it("runs a turn as omp shows one: thinking, text, calls on omp's cards, a permission, a diff, the plan, usage", async () => {
		await using dir = await TempDir.create("@claude-agent-");
		const run = await start(dir, { account: "ada@example.com" });
		const conversation = await run.agent.open(undefined, ASK);
		// The model Claude runs without one chosen: its default, first of its models.
		// Its default, held as the model it stands for: the account store is asked about that one.
		expect(conversation).toMatchObject({ model: "claude-standin-1", inputs: [], inputsFrom: 0 });

		const prompted = run.agent.prompt({ id: "1", text: "work" });
		const permission = await run.next(is("permission"));
		expect(permission).toMatchObject({ action: "command", title: "ls" });
		run.agent.answer(permission.request, { type: "allow", always: false });
		await prompted;
		const turn = await run.turn();

		expect(kinds(turn).slice(0, 2)).toEqual(["turn_start", "input"]);
		// The input's place among the conversation's inputs, as Claude counts them.
		// Its record in Claude's transcript is the uuid it went with.
		expect(turn[1]).toEqual({ type: "input", id: "1", position: 0, entry: inputUuid("1") });
		expect(turn.flatMap(event => (event.type === "thinking" ? [event.delta] : [])).join("")).toBe(
			"Let me look at the files.",
		);
		expect(text(turn)).toBe("Working with claude-standin-1 at medium.Done.");
		const starts = turn.flatMap(event => (event.type === "tool_start" ? [event] : []));
		expect(starts.map(call => [call.tool, call.args])).toEqual([
			["bash", { command: "ls" }],
			["edit", { path: path.join(dir.path(), "a.txt") }],
		]);
		const ends = turn.flatMap(event => (event.type === "tool_end" ? [event] : []));
		expect(ends[0]).toMatchObject({ output: "a.txt\nb.txt", isError: false });
		expect(ends[1]?.changes).toEqual([
			// A file in the session's folder is named relative to it.
			{ path: "a.txt", kind: "update", diff: "--- a/a.txt\n+++ b/a.txt\n@@ -1,1 +1,1 @@\n-one\n+two" },
		]);
		expect(turn.find(event => event.type === "plan")).toEqual({
			type: "plan",
			todos: [
				{ text: "List files", status: "completed" },
				{ text: "Edit a.txt", status: "in_progress" },
			],
		});
		const usage = turn.filter(event => event.type === "usage");
		expect(usage[0]).toEqual({ type: "usage", contextTokens: 1120 });
		expect(usage.at(-1)).toEqual({
			type: "usage",
			contextWindow: 200000,
			spent: { input: 120, output: 40, cacheRead: 1000, cacheWrite: 0 },
			cost: 0.0125,
		});
		expect(turn.at(-1)).toMatchObject({ type: "turn_end", reason: "done" });

		// Model and effort change for the next turn; yolo lets Bash run without asking.
		await run.agent.configure({ model: "claude-standin-2", effort: "high", mode: { approval: "yolo", plan: false } });
		await run.agent.prompt({ id: "2", text: "work" });
		const second = await run.turn();
		expect(text(second)).toStartWith("Working with claude-standin-2 at high.");
		expect(second.some(event => event.type === "permission")).toBe(false);
		// Named as the apps show them: the default as the model it stands for.
		expect((await run.agent.models()).map(model => [model.id, model.name, model.efforts, model.isDefault])).toEqual([
			// Its default and that model's alias are one model.
			["claude-standin-1", "Standin 1", ["low", "medium", "high"], true],
			["claude-standin-2", "Standin 2", [], false],
		]);
		expect(run.events.filter(event => event.type === "title")).toEqual([
			{ type: "title", title: "A stand-in's work" },
		]);
		await run.agent.close();
		expect(run.events.some(event => event.type === "exit")).toBe(false);
	});

	it("steers a running turn, stops one, asks the user's question and leaves plan mode on the user's word", async () => {
		await using dir = await TempDir.create("@claude-agent-");
		const run = await start(dir, { account: "ada@example.com" });
		await run.agent.open(undefined, { mode: { approval: "ask", plan: true } });

		await run.agent.prompt({ id: "1", text: "wait" });
		expect(await run.agent.steer({ id: "2", text: "also this" })).toBe(true);
		const steered = await run.turn();
		expect(steered.filter(event => event.type === "input")).toEqual([
			{ type: "input", id: "1", position: 0, entry: inputUuid("1") },
			{ type: "input", id: "2", position: 1, entry: inputUuid("2") },
		]);
		expect(text(steered)).toBe("Waiting.Heard: also this");

		await run.agent.prompt({ id: "3", text: "wait" });
		await run.agent.stop();
		expect((await run.turn()).at(-1)).toMatchObject({ type: "turn_end", reason: "stopped" });
		expect(await run.agent.steer({ id: "4", text: "too late" })).toBe(false);

		const asked = run.agent.prompt({ id: "5", text: "ask" });
		const question = await run.next(is("question"));
		expect(question.questions).toEqual([
			{
				id: "Which color?",
				header: "Color",
				question: "Which color?",
				options: [
					{ label: "Red", description: "Warm" },
					{ label: "Blue", description: "Cool" },
				],
				multiple: false,
				other: true,
				secret: false,
			},
		]);
		run.agent.answer(question.request, { type: "answers", answers: { "Which color?": ["Blue"] } });
		await asked;
		const answered = await run.turn();
		expect(text(answered)).toBe("You chose Blue.");
		expect(answered.some(event => event.type === "tool_start")).toBe(false);

		await run.agent.prompt({ id: "6", text: "plan" });
		const plan = await run.next(is("permission"));
		expect(plan).toMatchObject({ action: "plan", plan: "# Plan\n\n1. Edit a.txt\n2. Run the tests" });
		run.agent.answer(plan.request, { type: "allow", always: false });
		expect(text(await run.turn())).toBe("Starting.");
		await run.agent.close();
	});

	it("tells its commands, a skill among them, and that they changed", async () => {
		await using dir = await TempDir.create("@claude-agent-");
		const run = await start(dir, { account: "ada@example.com" });
		await run.agent.open(undefined, ASK);
		await run.agent.prompt({ id: "1", text: "learn" });
		await run.turn();
		expect(run.events.some(event => event.type === "commands")).toBe(false);
		await run.agent.prompt({ id: "2", text: "hello" });
		await run.turn();
		expect(run.events.filter(event => event.type === "commands")).toEqual([{ type: "commands" }]);
		expect(await run.agent.commands()).toEqual([
			{ name: "compact", description: "Compact the conversation" },
			{ name: "review", description: "Review the changes" },
			{ name: "tidy", kind: "skill" },
		]);
		await run.agent.close();
	});

	it("tells a subagent's work under it, the account's limit, its compaction, and being signed out", async () => {
		await using dir = await TempDir.create("@claude-agent-");
		const run = await start(dir, { account: "ada@example.com" });
		await run.agent.open(undefined, { mode: { approval: "yolo", plan: false } });

		await run.agent.prompt({ id: "1", text: "subagent" });
		const sub = await run.turn();
		const subagent = sub.find(event => event.type === "subagent_start");
		expect(subagent).toEqual({
			type: "subagent_start",
			id: "toolu_agent",
			name: "general-purpose",
			task: "Read notes.md and sum it up",
			call: "toolu_agent",
		});
		expect(sub.find(event => event.type === "tool_start" && event.subagent === "toolu_agent")).toMatchObject({
			tool: "read",
			args: { path: path.join(dir.path(), "notes.md") },
		});
		expect(sub.find(event => event.type === "subagent_progress")).toEqual({
			type: "subagent_progress",
			id: "toolu_agent",
			summary: "Reading notes.md",
			tool: "Read",
			tokens: 900,
			toolUses: 1,
		});
		expect(sub.find(event => event.type === "subagent_end")).toEqual({
			type: "subagent_end",
			id: "toolu_agent",
			status: "done",
			output: "The notes say hello.",
		});
		expect(sub.find(event => event.type === "tool_end" && event.call === "toolu_agent")).toMatchObject({
			output: "The notes say hello.",
		});

		await run.agent.prompt({ id: "2", text: "limit" });
		const limited = await run.turn();
		expect(limited.find(event => event.type === "rate_limited")).toMatchObject({ until: 1_900_000_000_000 });
		expect(limited.find(event => event.type === "limits")).toEqual({
			type: "limits",
			limits: [{ label: "five_hour", usedPercent: 100, resetsAt: 1_900_000_000_000 }],
		});
		expect(limited.at(-1)).toMatchObject({ type: "turn_end", reason: "limit" });

		await run.agent.prompt({ id: "3", text: "compact" });
		const compacted = await run.turn();
		expect(
			compacted.filter(
				event => event.type === "compaction" || (event.type === "usage" && event.contextTokens === 9000),
			),
		).toEqual([
			{ type: "compaction", phase: "start" },
			// Claude tells the context it held before.
			{ type: "compaction", phase: "end", tokensBefore: 150000 },
			{ type: "usage", contextTokens: 9000 },
		]);
		await run.agent.close();

		// Nothing to compact: the compaction asked for ends all the same, failed.
		const empty = await start(dir, { account: "ada@example.com" });
		await empty.agent.open(undefined, ASK);
		await empty.agent.compact();
		await empty.next(
			(event): event is Extract<AgentEvent, { type: "compaction" }> =>
				event.type === "compaction" && event.phase === "end",
		);
		expect(empty.events.filter(event => event.type === "compaction")).toEqual([
			{ type: "compaction", phase: "start" },
			{ type: "compaction", phase: "end", failed: "Not enough messages to compact." },
		]);
		await empty.agent.close();

		await using signedOutDir = await TempDir.create("@claude-agent-");
		const signedOut = await start(signedOutDir);
		await signedOut.agent.open(undefined, ASK);
		await signedOut.agent.prompt({ id: "1", text: "hello" });
		const out = await signedOut.turn();
		expect(out.find(event => event.type === "signed_out")).toMatchObject({
			message: "Not logged in · Please run /login",
		});
		expect(out.at(-1)).toMatchObject({ type: "turn_end", reason: "signed_out" });
		await signedOut.agent.close();
	});

	it("resumes a conversation with the inputs it holds, rewinds it to a turn and forks a copy", async () => {
		await using dir = await TempDir.create("@claude-agent-");
		const first = await start(dir, { account: "ada@example.com" });
		const { id } = await first.agent.open(undefined, ASK);
		// The apps' ids are UUIDs; a short one of another kind comes back as well.
		const one = crypto.randomUUID();
		const three = crypto.randomUUID();
		await first.agent.prompt({ id: one, text: "one" });
		await first.turn();
		await first.agent.prompt({ id: "2", text: "two" });
		await first.turn();
		await first.agent.prompt({
			id: three,
			text: "",
			images: [{ type: "image", data: "aGk=", mimeType: "image/png" }],
		});
		await first.turn();
		await first.agent.close();

		const again = await start(dir, { account: "ada@example.com" });
		const resumed = await again.agent.open(id, ASK);
		expect(resumed.inputs).toEqual([
			{ id: one, entry: one, text: "one" },
			{ id: "2", entry: inputUuid("2"), text: "two" },
			{ id: three, entry: three, text: "", images: 1 },
		]);
		expect(resumed.inputsFrom).toBe(0);

		// A copy up to the first turn; the conversation itself goes back to it.
		const firstTurn = first.events.find(event => event.type === "turn_start");
		if (firstTurn?.type !== "turn_start") throw new Error("No first turn");
		const copy = await again.agent.fork(id, firstTurn.turn);
		// A turn the conversation does not hold is no place to copy or go back to.
		await expect(again.agent.fork(id, crypto.randomUUID())).rejects.toThrow("holds no turn");
		await expect(again.agent.rewind(crypto.randomUUID())).rejects.toThrow("holds no turn");
		await again.agent.rewind(firstTurn.turn);
		await again.agent.prompt({ id: "4", text: "four" });
		await again.turn();
		await again.agent.close();

		const reopened = await start(dir, { account: "ada@example.com" });
		expect((await reopened.agent.open(id, ASK)).inputs).toEqual([
			{ id: one, entry: one, text: "one" },
			{ id: "4", entry: inputUuid("4"), text: "four" },
		]);
		await reopened.agent.close();
		const forked = await start(dir, { account: "ada@example.com" });
		const opened = await forked.agent.open(copy, ASK);
		expect(opened.id).toBe(copy);
		// Claude copies each record under a fresh uuid, naming the one it copies: the input went with the original's id.
		expect(opened.inputs).toEqual([{ id: one, entry: expect.any(String), origin: one, text: "one" }]);
		const entry = opened.inputs?.[0]?.entry;
		expect(entry).not.toBe(one);
		await forked.agent.close();
		const copied = await Array.fromAsync(claudeSaved(dir.join("home")).history(copy, dir.path()));
		expect(
			copied.flatMap(({ event }) => (event.type === "user_message" ? [[event.id, event.entry, event.origin]] : [])),
		).toEqual([[one, entry, one]]);
	});

	it("reads back a message Claude kept before it ended, as a turn that did not end", async () => {
		await using dir = await TempDir.create("@claude-agent-");
		const run = await start(dir, { account: "ada@example.com" });
		const { id } = await run.agent.open(undefined, ASK);
		await run.agent.prompt({ id: "1", text: "hello" });
		await run.turn();
		// It ended before it told it took the message: the prompt is refused.
		await expect(run.agent.prompt({ id: "2", text: "vanish" })).rejects.toThrow("did not take");
		await run.next(is("exit"));
		const told = await Array.fromAsync(claudeSaved(dir.join("home")).history(id, dir.path()));
		const typed = told.flatMap(({ event }) => (event.type === "user_message" ? [event] : []));
		expect(typed.map(event => [event.text, event.id, event.entry])).toEqual([
			["hello", "1", inputUuid("1")],
			["vanish", "2", inputUuid("2")],
		]);
		expect(told.filter(({ event }) => event.type === "turn_end")).toHaveLength(1);
	});

	it("copies a conversation on the account the session picked before anything else, and none when none serves", async () => {
		await using dir = await TempDir.create("@claude-agent-");
		const first = await start(dir, { account: "ada@example.com" });
		const { id } = await first.agent.open(undefined, ASK);
		await first.agent.prompt({ id: "1", text: "one" });
		await first.turn();
		await first.agent.close();

		let asked = 0;
		const picked = await start(dir, {
			token: async () => {
				asked++;
				return "token-1";
			},
		});
		const copy = await picked.agent.fork(id);
		expect(asked).toBe(1);
		expect((await picked.agent.open(copy, ASK)).inputs?.map(input => input.text)).toEqual(["one"]);
		await picked.agent.close();

		const held = await start(dir, {
			token: async () => {
				throw new Error("Every account is held");
			},
		});
		await expect(held.agent.fork(id)).rejects.toThrow("Every account is held");
		await held.agent.close();
	});

	it("copies a conversation up to a turn with the steer that went into it", async () => {
		await using dir = await TempDir.create("@claude-agent-");
		const run = await start(dir, { account: "ada@example.com" });
		const { id } = await run.agent.open(undefined, ASK);
		await run.agent.prompt({ id: "1", text: "wait" });
		expect(await run.agent.steer({ id: "2", text: "also this" })).toBe(true);
		await run.turn();
		await run.agent.prompt({ id: "3", text: "three" });
		await run.turn();
		const first = run.events.find(event => event.type === "turn_start");
		if (first?.type !== "turn_start") throw new Error("No first turn");
		const copy = await run.agent.fork(id, first.turn);
		await run.agent.close();

		const forked = await start(dir, { account: "ada@example.com" });
		expect((await forked.agent.open(copy, ASK)).inputs?.map(input => input.text)).toEqual(["wait", "also this"]);
		await forked.agent.close();
	});

	it("runs on the session's account token, renewed between turns and when Claude asks, and never in its environment", async () => {
		await using dir = await TempDir.create("@claude-agent-");
		let token = "token-1";
		let held = false;
		let asks = 0;
		let hold: PromiseWithResolvers<void> | undefined;
		// Claude Code's own sign-in is there too: it serves when Omoi Agent gives no account.
		const run = await start(dir, {
			account: "ada@example.com",
			token: async () => {
				asks++;
				await hold?.promise;
				return held ? undefined : token;
			},
		});
		const { id } = await run.agent.open(undefined, ASK);
		await run.agent.prompt({ id: "1", text: "token" });
		expect(text(await run.turn())).toBe("Token 1");
		// The session's pick, asked once as the conversation opened and once before the turn.
		expect(asks).toBe(2);

		// Stopped while the account is asked for: nothing goes to Claude, and the prompt is refused.
		hold = Promise.withResolvers<void>();
		const stopped = run.agent.prompt({ id: "1b", text: "token" });
		await run.agent.stop();
		hold.resolve();
		hold = undefined;
		await expect(stopped).rejects.toThrow();

		// A renewed token starts a new process on the same conversation before the next turn.
		token = "token-2";
		await run.agent.prompt({ id: "2", text: "token" });
		expect(text(await run.turn())).toBe("Token 2");
		const resumed = run.events.filter(event => event.type === "turn_start");
		expect(resumed).toHaveLength(2);

		// Claude asks for a fresh one within a turn.
		token = "token-3";
		await run.agent.prompt({ id: "3", text: "refresh" });
		expect(text(await run.turn())).toBe("Token 3");

		// An account Omoi Agent no longer gives (held) does not serve the next turn: Claude's own sign-in does.
		held = true;
		await run.agent.prompt({ id: "4", text: "token" });
		expect(text(await run.turn())).toBe("Token none");
		held = false;
		await run.agent.close();

		const again = await start(dir, { account: "ada@example.com", token: async () => token });
		expect((await again.agent.open(id, ASK)).inputs?.map(input => input.id)).toEqual(["1", "2", "3", "4"]);
		await again.agent.close();
	});

	it("is found on PATH, and says what to do when the program is missing or too old", async () => {
		await using dir = await TempDir.create("@claude-agent-");
		await standinProgram(dir.path(), "claude");
		const found = await findClaude({ env: { PATH: dir.path() } });
		expect(found).toEqual({ found: true, path: dir.join("claude"), version: "2.1.354" });

		const missing = await findClaude({ env: { PATH: dir.join("nowhere") } });
		expect(missing).toMatchObject({ found: false, reason: "missing" });

		await using old = await TempDir.create("@claude-agent-");
		await Bun.write(old.join("claude"), "#!/bin/sh\necho '2.0.1 (Claude Code)'\n");
		await Bun.$`chmod 755 ${old.join("claude")}`;
		expect(await findClaude({ env: { PATH: old.path() } })).toMatchObject({
			found: false,
			reason: "too_old",
			version: "2.0.1",
		});
	});

	it("gives a picture a call read back with the call's end", async () => {
		await using dir = await TempDir.create("@claude-agent-");
		const run = await start(dir, { account: "ada@example.com" });
		await run.agent.open(undefined, ASK);
		await run.agent.prompt({ id: "1", text: "picture" });
		const end = (await run.turn()).find(event => event.type === "tool_end");
		expect(end).toMatchObject({ output: "", images: [{ type: "image", data: "aGk=", mimeType: "image/png" }] });
		await run.agent.close();
	});

	it("names an MCP server's tool as Omoi Agent's card reads it: the server whole, then the tool", () => {
		expect(ompTool("mcp__github_tools__create_issue", { title: "x" })).toEqual({
			tool: "mcp__github-tools_create_issue",
			args: { title: "x" },
		});
	});
});
