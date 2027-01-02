import { describe, expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { Agent, AgentEvent, AgentSettings } from "../src/agent";
import { agyAgent, findAgy } from "../src/agents/agy";
import { standinProgram } from "./standins/launch";

const ASK: AgentSettings = { mode: { approval: "ask", plan: false } };

function is<K extends AgentEvent["type"]>(kind: K) {
	return (event: AgentEvent): event is Extract<AgentEvent, { type: K }> => event.type === kind;
}

interface Run {
	agent: Agent;
	events: AgentEvent[];
	next<T extends AgentEvent>(test: (event: AgentEvent) => event is T): Promise<T>;
	turn(): Promise<AgentEvent[]>;
}

async function start(dir: TempDir, home = dir.join("home")): Promise<Run> {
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
	const agent = await agyAgent(
		{
			cwd: dir.path(),
			home,
			onEvent: event => {
				events.push(event);
				wake?.();
			},
		},
		await standinProgram(dir.path(), "agy"),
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

describe("agy as an agent over ACP", () => {
	it("runs a turn on omp's cards: a command asked for, its output as it grows, an edit's diff, the plan, usage", async () => {
		await using dir = await TempDir.create("@agy-agent-");
		const run = await start(dir);
		expect(run.agent.capabilities).toMatchObject({
			steer: true,
			resume: true,
			fork: true,
			images: true,
			rewind: false,
		});
		const opened = await run.agent.open(undefined, { ...ASK, model: "gemini-standin-flash", effort: "high" });
		expect(opened).toMatchObject({ model: "gemini-standin-flash", effort: "high" });
		expect(run.agent.capabilities.plan).toBe(true);
		expect((await run.agent.models()).map(model => [model.id, model.efforts])).toEqual([
			["gemini-standin-pro", ["low", "medium", "high"]],
			["gemini-standin-flash", ["low", "medium", "high"]],
		]);

		await run.agent.prompt({ id: "1", text: "work" });
		const permission = await run.next(is("permission"));
		expect(permission).toMatchObject({ action: "command", title: "ls", call: "call-1" });
		run.agent.answer(permission.request, { type: "allow", always: false });
		const turn = await run.turn();
		expect(turn.slice(0, 2)).toEqual([
			{ type: "turn_start", turn: expect.any(String) },
			{ type: "input", id: "1", position: 0 },
		]);
		expect(text(turn)).toBe("Working on gemini-standin-flash at high.Done.");
		expect(turn.find(event => event.type === "tool_start" && event.call === "call-1")).toMatchObject({
			tool: "bash",
			args: { command: "ls" },
		});
		expect(
			turn.filter(event => event.type === "tool_output").map(event => event.type === "tool_output" && event.delta),
		).toEqual(["a.txt\n", "b.txt\n"]);
		expect(turn.find(event => event.type === "tool_end" && event.call === "call-2")).toMatchObject({
			isError: false,
			changes: [{ path: "a.txt", kind: "update", diff: "--- a/a.txt\n+++ b/a.txt\n@@ -1,1 +1,1 @@\n-one\n+two" }],
		});
		expect(turn.find(event => event.type === "plan")).toEqual({
			type: "plan",
			todos: [
				{ text: "List files", status: "completed" },
				{ text: "Edit a.txt", status: "in_progress" },
			],
		});
		expect(turn.filter(event => event.type === "usage")).toEqual([
			{ type: "usage", contextTokens: 1200, contextWindow: 200000 },
			{ type: "usage", spent: { input: 120, output: 40, cacheRead: 1000, cacheWrite: 0 } },
		]);
		expect(turn.at(-1)).toMatchObject({ type: "turn_end", reason: "done" });
		await run.agent.close();
	});

	it("steers, stops, asks its question, and tells a quota line and a sign-out as such", async () => {
		await using dir = await TempDir.create("@agy-agent-");
		const run = await start(dir);
		const opened = await run.agent.open(undefined, { mode: { approval: "yolo", plan: false } });

		await run.agent.prompt({ id: "1", text: "wait" });
		expect(await run.agent.steer({ id: "2", text: "also this" })).toBe(true);
		const steered = await run.turn();
		expect(steered.filter(event => event.type === "input")).toEqual([
			{ type: "input", id: "1", position: 0 },
			{ type: "input", id: "2", position: 1 },
		]);
		expect(text(steered)).toBe("Waiting.Heard: also this");
		expect(steered.filter(event => event.type === "turn_end")).toHaveLength(1);

		await run.agent.prompt({ id: "3", text: "wait" });
		await run.agent.stop();
		expect((await run.turn()).at(-1)).toMatchObject({ type: "turn_end", reason: "stopped" });

		await run.agent.prompt({ id: "4", text: "ask" });
		const question = await run.next(is("question"));
		expect(question.questions).toEqual([
			{
				id: "color",
				header: "Color",
				question: "Which color?",
				options: [{ label: "Red" }, { label: "Blue" }],
				multiple: false,
				other: false,
				secret: false,
			},
		]);
		run.agent.answer(question.request, { type: "answers", answers: { color: ["Blue"] } });
		expect(text(await run.turn())).toBe("You chose Blue.");

		await run.agent.prompt({ id: "5", text: "limit" });
		const limited = await run.turn();
		expect(limited.find(event => event.type === "rate_limited")).toMatchObject({
			message: "Individual quota reached. Resets in 1h0m0s.",
			until: expect.any(Number),
		});
		expect(limited.at(-1)).toMatchObject({ type: "turn_end", reason: "limit" });

		// agy refuses it before it takes it: a refused prompt, no turn, and the conversation does not hold it.
		const before = run.events.length;
		await expect(run.agent.prompt({ id: "6", text: "signout" })).rejects.toThrow();
		const refused = run.events.slice(before);
		expect(refused.map(event => event.type)).toEqual(["signed_out"]);
		await run.agent.close();
		const again = await start(dir);
		const held = await again.agent.open(opened.id, { mode: { approval: "yolo", plan: false } });
		expect(held.inputs?.map(input => input.text)).toEqual(["wait", "also this", "wait", "ask", "limit"]);
		// agy tells the whole conversation as it loads it.
		expect(held.inputsFrom).toBe(0);

		// It ends before it tells anything of a prompt: the prompt is refused at once, and no turn began.
		const told = again.events.length;
		await expect(again.agent.prompt({ id: "7", text: "die" })).rejects.toThrow();
		await again.next(is("exit"));
		expect(again.events.slice(told).map(event => event.type)).toEqual(["exit"]);
		await again.agent.close();
	});

	it("gives a call's picture with its end, and one it says as a step of its own", async () => {
		await using dir = await TempDir.create("@agy-agent-");
		const run = await start(dir);
		await run.agent.open(undefined, ASK);
		await run.agent.prompt({ id: "1", text: "picture" });
		const turn = await run.turn();
		const picture = { type: "image" as const, data: "aGk=", mimeType: "image/png" };
		const ends = turn.filter(event => event.type === "tool_end");
		expect(ends).toEqual([
			{ type: "tool_end", call: "call-3", output: "", isError: false, images: [picture] },
			{ type: "tool_end", call: expect.stringMatching(/^image-/), output: "", isError: false, images: [picture] },
		]);
		expect(turn.find(event => event.type === "tool_start" && event.call === ends[1]?.call)).toMatchObject({
			tool: "image",
		});
		await run.agent.close();
	});

	it("resumes a conversation in another process on the same home, with the words it holds, and copies it", async () => {
		await using dir = await TempDir.create("@agy-agent-");
		const first = await start(dir);
		const { id } = await first.agent.open(undefined, ASK);
		await first.agent.prompt({ id: "1", text: "one" });
		await first.turn();
		await first.agent.prompt({ id: "2", text: "two" });
		await first.turn();
		const copy = await first.agent.fork(id);
		await first.agent.close();

		const again = await start(dir);
		const resumed = await again.agent.open(id, ASK);
		expect(resumed.inputs).toEqual([{ text: "one" }, { text: "two" }]);
		expect(again.events.some(event => event.type === "text")).toBe(false);
		// Its commands and title, told while it loaded, stand.
		expect(again.events).toContainEqual({ type: "commands" });
		expect(again.events).toContainEqual({ type: "title", title: "A stand-in's conversation" });
		expect(await again.agent.commands()).toEqual([{ name: "review", description: "Review the changes" }]);
		await again.agent.prompt({ id: "3", text: "three" });
		expect(text(await again.turn())).toBe("Echo: three");
		expect((await again.agent.open(copy, ASK)).inputs).toEqual([{ text: "one" }, { text: "two" }]);
		await again.agent.close();

		await using other = await TempDir.create("@agy-agent-");
		const elsewhere = await start(dir, other.path());
		await expect(elsewhere.agent.open(id, ASK)).rejects.toThrow();
		await elsewhere.agent.close();
	});

	it("is found where Omoi Agent finds agy, and missing otherwise", async () => {
		await using dir = await TempDir.create("@agy-agent-");
		await Bun.write(dir.join("agy"), "#!/bin/sh\necho 1.6.6\n");
		await Bun.$`chmod 755 ${dir.join("agy")}`;
		expect(await findAgy({ PATH: dir.path() })).toEqual({ found: true, path: dir.join("agy"), version: "1.6.6" });
		expect(await findAgy({ PI_AGY_PATH: dir.join("agy"), PATH: "" })).toMatchObject({ found: true });
		await Bun.write(dir.join("old", "agy"), "#!/bin/sh\necho 1.5.2\n");
		await Bun.$`chmod 755 ${dir.join("old", "agy")}`;
		expect(await findAgy({ PATH: dir.join("old") })).toMatchObject({ found: false, reason: "too_old" });
	});
});
