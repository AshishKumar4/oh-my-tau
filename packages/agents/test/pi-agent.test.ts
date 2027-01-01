import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { Agent, AgentEvent, AgentSettings } from "../src/agent";
import { piAgent } from "../src/agents/pi";
import { findPi } from "../src/wire/pi/program";
import { standinProgram } from "./standins/launch";

const SETTINGS: AgentSettings = { mode: { approval: "ask", plan: false } };

function is<K extends AgentEvent["type"]>(kind: K) {
	return (event: AgentEvent): event is Extract<AgentEvent, { type: K }> => event.type === kind;
}

interface Run {
	agent: Agent;
	events: AgentEvent[];
	next<T extends AgentEvent>(test: (event: AgentEvent) => event is T): Promise<T>;
	turn(): Promise<AgentEvent[]>;
}

async function start(dir: TempDir): Promise<Run> {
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
	const agent = piAgent(
		{
			cwd: dir.path(),
			onEvent: event => {
				events.push(event);
				wake?.();
			},
		},
		await standinProgram(dir.path(), "pi"),
	);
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
		expect(await run.agent.commands()).toEqual([{ name: "skill:review", description: "Review" }]);

		await run.agent.prompt({ id: "1", text: "work" });
		const turn = await run.turn();
		expect(turn.slice(0, 2)).toEqual([
			{ type: "turn_start", turn: "1" },
			{ type: "input", id: "1" },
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
		expect(turn.filter(event => event.type === "usage").at(-1)).toEqual({
			type: "usage",
			contextTokens: 4200,
			contextWindow: 128000,
		});
		expect(turn.at(-1)).toEqual({ type: "turn_end", turn: "1", reason: "done" });

		await run.agent.compact();
		expect(await run.next(is("compaction"))).toEqual({ type: "compaction", phase: "start" });
		await run.agent.close();
	});

	it("steers, stops, asks an extension's question, and fails a turn on the provider's error", async () => {
		await using dir = await TempDir.create("@pi-agent-");
		const run = await start(dir);
		await run.agent.open(undefined, SETTINGS);

		await run.agent.prompt({ id: "1", text: "wait" });
		expect(await run.agent.steer({ id: "2", text: "also this" })).toBe(true);
		const steered = await run.turn();
		expect(steered.filter(event => event.type === "input")).toEqual([
			{ type: "input", id: "1" },
			{ type: "input", id: "2" },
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
		run.agent.answer(question.request, { type: "answers", answers: { [question.request]: ["Blue"] } });
		expect(text(await run.turn())).toBe("You chose Blue.");

		await run.agent.prompt({ id: "5", text: "fail" });
		expect((await run.turn()).at(-1)).toMatchObject({
			type: "turn_end",
			reason: "failed",
			error: "429 Too Many Requests",
		});
		await run.agent.close();
	});

	it("resumes a conversation with the words it holds, and copies it up to a turn", async () => {
		await using dir = await TempDir.create("@pi-agent-");
		const first = await start(dir);
		const { id } = await first.agent.open(undefined, SETTINGS);
		for (const [number, words] of [
			["1", "one"],
			["2", "two"],
			["3", "three"],
		]) {
			await first.agent.prompt({ id: number, text: words });
			await first.turn();
		}
		const copy = await first.agent.fork("2");
		await first.agent.close();

		const again = await start(dir);
		expect((await again.agent.open(id, SETTINGS)).inputs).toEqual([
			{ text: "one" },
			{ text: "two" },
			{ text: "three" },
		]);
		await again.agent.prompt({ id: "4", text: "four" });
		expect((await again.turn())[0]).toEqual({ type: "turn_start", turn: "4" });
		expect((await again.agent.open(copy, SETTINGS)).inputs).toEqual([{ text: "one" }, { text: "two" }]);
		// A conversation pi does not hold yet begins under its id.
		expect(await again.agent.open("a-new-one", SETTINGS)).toMatchObject({ id: "a-new-one", inputs: [] });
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
