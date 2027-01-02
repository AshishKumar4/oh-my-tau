/**
 * A conversation that goes on in both places: in the program's own window and in a session of ours. Whatever the
 * program holds that the transcript lacks comes in whole, each turn once, at the time it happened, when the session
 * opens the conversation and before it sends a turn after it sat idle; a turn still running there comes later.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import type { AgentEvent } from "../src/agent";
import { forkConversation } from "../src/session/serve";
import { AGENT_REFUSED_ENTRY } from "../src/session/session";
import { entryOf, type Frame, run, type Running, stops, useHomes } from "./harness";
import { StandIn, StandInStore, type Step } from "./stand-in";

useHomes();

setDefaultTimeout(20_000);

/** The transcript's messages as role and words. */
function said(running: Running): [string, string][] {
	return running.messages().map(message => [message.role, message.text]);
}

/** The session ends: its transcript's file. */
async function closed(running: Running): Promise<string> {
	const file = running.session.sessionManager.getSessionFile();
	if (!file) throw new Error("The session keeps no file");
	await running.session.sessionManager.flush();
	for (const stop of stops.splice(0)) await stop();
	return file;
}

/** The session ends; another opens its transcript, reading the program's conversations back. */
async function reopen(store: StandInStore, running: Running): Promise<Running> {
	return run({ store, file: await closed(running), reads: true });
}

const isSelect = (frame: Frame) => frame.type === "extension_ui_request" && frame.method === "select";

/** Sends `text` from the app, and the program answers it with `answer`. */
async function turn(running: Running, submission: string, text: string, answer: string): Promise<void> {
	await running.client.call({ type: "prompt", message: text, submission });
	await running.client.next(entryOf(submission));
	const agent = running.agent();
	agent.emit({ type: "text", delta: answer });
	const from = running.client.frames.length;
	agent.end();
	await running.client.next(frame => frame.type === "live" && frame.phase === "end", from);
}

describe("a conversation that goes on in the program's own window", () => {
	it("comes in whole when the session opens it, and what came there since comes in once, at its time", async () => {
		const store = new StandInStore();
		const conversation = store.create();
		const planned = Date.parse("2026-01-02T10:00:00Z");
		store.outside(conversation, "Plan the trip", "Here is a plan", planned);

		const first = await run({ store, conversation, reads: true });
		await turn(first, "m1", "And the hotel?", "The hotel by the sea");
		store.outside(conversation, "Book it", "Booked", planned + 60_000);

		const second = await reopen(store, first);
		const third = await reopen(store, second);
		expect(said(third)).toEqual([
			["user", "Plan the trip"],
			["assistant", "Here is a plan"],
			["user", "And the hotel?"],
			["assistant", "The hotel by the sea"],
			["user", "Book it"],
			["assistant", "Booked"],
		]);
		// Each step read back keeps the time it happened.
		const times = third.session.sessionManager
			.getBranch()
			.flatMap(entry => (entry.type === "message" ? [entry.message.timestamp] : []));
		expect([times[0], times[4]]).toEqual([planned, planned + 60_000]);
		// Only the app's message went to the program; the rest was the program's already.
		expect(store.taken.map(input => input.id)).toEqual(["m1"]);
	});

	it("takes a turn still running there with the next opening, whole", async () => {
		const store = new StandInStore();
		const conversation = store.create();
		store.outside(conversation, "Long job");

		const first = await run({ store, conversation, reads: true });
		expect(said(first)).toEqual([]);
		store.answer(conversation, "Long job done");

		const second = await reopen(store, first);
		expect(said(second)).toEqual([
			["user", "Long job"],
			["assistant", "Long job done"],
		]);
	});

	it("before a turn after it sat idle, brings in what the user did there and starts the program on it", async () => {
		const store = new StandInStore();
		const running = await run({ store, reads: true });
		await turn(running, "m1", "Write the tests", "Written");
		const conversation = running.agent().conversation;
		if (conversation === undefined) throw new Error("No conversation is open");
		store.outside(conversation, "Run them in the terminal", "All pass");

		await running.client.call({ type: "prompt", message: "Now the docs", submission: "m2" });
		await running.client.next(entryOf("m2"));
		// The program that had the conversation before the terminal went on with it is left for one that reads it anew.
		expect(running.agents).toHaveLength(2);
		expect(running.agent().prompts.map(input => input.id)).toEqual(["m2"]);
		expect(said(running)).toEqual([
			["user", "Write the tests"],
			["assistant", "Written"],
			["user", "Run them in the terminal"],
			["assistant", "All pass"],
			["user", "Now the docs"],
		]);
	});

	it("does not start the program again where nothing happened there", async () => {
		const store = new StandInStore();
		const running = await run({ store, reads: true });
		await turn(running, "m1", "One", "First answer");
		await turn(running, "m2", "Two", "Second answer");
		expect(running.agents).toHaveLength(1);
		const reopened = await reopen(store, running);
		expect(said(reopened)).toEqual([
			["user", "One"],
			["assistant", "First answer"],
			["user", "Two"],
			["assistant", "Second answer"],
		]);
	});

	it("after a crash writes the answer to a message the program took and ran while the session was gone", async () => {
		const store = new StandInStore();
		const first = await run({ store, reads: true });
		first.agent().dropsNextTold = true;
		await first.client.call({ type: "prompt", message: "Take this", submission: "m1" });
		await first.client.next(frame => frame.type === "notice");
		const conversation = first.agent().conversation;
		if (conversation === undefined) throw new Error("No conversation is open");
		// The program ran the turn to its end by itself.
		store.answer(conversation, "Taken and done");

		const second = await reopen(store, first);
		// The step that tells the program ended stays where it came; the message and its answer follow it.
		expect(said(second).filter(([, text]) => text)).toEqual([
			["user", "Take this"],
			["assistant", "Taken and done"],
		]);
		expect(store.taken.map(input => input.id)).toEqual(["m1"]);
	});

	it("knows the session's own turn that a crash cut, where the program keeps no ids, and writes it once", async () => {
		const store = new StandInStore();
		const standIn = { keepsNoIds: true };
		const first = await run({ store, reads: true, standIn });
		await turn(first, "m1", "Before", "Answered");
		await first.client.call({ type: "prompt", message: "Cut off", submission: "m2" });
		await first.client.next(entryOf("m2"));
		first.agent().emit({ type: "text", delta: "Half of it" });
		// The session ends in the middle of the turn; the program finishes it by itself.
		const conversation = first.agent().conversation;
		if (conversation === undefined) throw new Error("No conversation is open");
		store.answer(conversation, "All of it");

		const second = await reopen(store, first);
		expect(said(second).filter(([role]) => role === "user")).toEqual([
			["user", "Before"],
			["user", "Cut off"],
		]);
	});

	it("where the user went back there, brings in what they did after, beside what the session holds", async () => {
		const store = new StandInStore();
		const first = await run({ store, reads: true });
		await turn(first, "m1", "Start", "Started");
		await turn(first, "m2", "Go on", "Went on");
		const conversation = first.agent().conversation;
		if (conversation === undefined) throw new Error("No conversation is open");
		store.rewind(conversation, 1);
		store.outside(conversation, "Another way", "Done another way");

		const second = await reopen(store, first);
		expect(said(second)).toEqual([
			["user", "Start"],
			["assistant", "Started"],
			["user", "Go on"],
			["assistant", "Went on"],
			["user", "Another way"],
			["assistant", "Done another way"],
		]);
		const third = await reopen(store, second);
		expect(said(third)).toHaveLength(6);
	});

	for (const keepsNoIds of [false, true]) {
		it(`where the user went back there and typed the same words again, takes them as new${keepsNoIds ? ", where the program keeps no ids" : ""}`, async () => {
			const store = new StandInStore();
			const standIn = { keepsNoIds };
			const first = await run({ store, reads: true, standIn });
			await turn(first, "m1", "Start", "Started");
			await turn(first, "m2", "Go on", "Went on");
			const conversation = first.agent().conversation;
			if (conversation === undefined) throw new Error("No conversation is open");
			store.rewind(conversation, 1);
			store.outside(conversation, "Go on", "Went on another way");

			const second = await run({ store, file: await closed(first), reads: true, standIn });
			expect(said(second)).toEqual([
				["user", "Start"],
				["assistant", "Started"],
				["user", "Go on"],
				["assistant", "Went on"],
				["user", "Go on"],
				["assistant", "Went on another way"],
			]);
		});
	}

	it("places a message the user said arrived once; the same words typed there later are a message of their own", async () => {
		const store = new StandInStore();
		const standIn = { keepsNoIds: true };
		let starts = 0;
		let fails = false;
		const agents: StandIn[] = [];
		const start = async (onEvent: (event: AgentEvent) => void) => {
			starts++;
			if (fails) throw new Error("The stand-in is not installed");
			const agent = new StandIn(store, onEvent, standIn);
			agents.push(agent);
			return agent;
		};
		const first = await run({ store, reads: true, standIn, start });
		const [program] = agents;
		if (!program) throw new Error("No stand-in started");
		program.dropsNextTold = true;
		fails = true;
		await first.client.call({ type: "prompt", message: "continue", submission: "m1" });
		// It took the message and ended; it does not start again, so the user is asked, and says it arrived.
		const question = await first.client.next(isSelect);
		const [, arrived] = Array.isArray(question.options) ? question.options : [];
		first.client.send({ type: "extension_ui_response", id: question.id, value: arrived });
		await first.client.next(entryOf("m1"));
		const conversation = program.conversation;
		if (conversation === undefined) throw new Error("No conversation is open");
		store.answer(conversation, "Continued");

		fails = false;
		const second = await run({ store, file: await closed(first), reads: true, standIn });
		store.outside(conversation, "continue", "Continued again");
		const third = await run({ store, file: await closed(second), reads: true, standIn });
		expect(said(third).filter(([, text]) => text)).toEqual([
			["user", "continue"],
			["assistant", "Continued"],
			["user", "continue"],
			["assistant", "Continued again"],
		]);
		expect(starts).toBeGreaterThan(1);
	});

	it("sends nothing while the program's file cannot be read, tells why, and goes on once it can", async () => {
		const store = new StandInStore();
		const running = await run({ store, reads: true });
		await turn(running, "m1", "First", "First done");
		const conversation = running.agent().conversation;
		if (conversation === undefined) throw new Error("No conversation is open");
		store.outside(conversation, "In the terminal", "Done there");
		store.unreadable = true;

		await running.client.call({ type: "prompt", message: "Next", submission: "m2" });
		await running.state(state => state.problem !== undefined);
		expect(running.agent().prompts.map(input => input.id)).toEqual(["m1"]);

		store.unreadable = false;
		await running.client.next(entryOf("m2"));
		expect(said(running)).toEqual([
			["user", "First"],
			["assistant", "First done"],
			["user", "In the terminal"],
			["assistant", "Done there"],
			["user", "Next"],
		]);
		expect(running.agent().prompts.map(input => input.id)).toEqual(["m2"]);
	});

	describe("completes the session's own turn a crash cut, from what the program finished of it", () => {
		/** Sends `text`, lets the program tell `live` of its turn, and the session ends then; the program finishes it. */
		async function cut(live: (agent: StandIn) => void, steps: readonly Step[]): Promise<Running> {
			const store = new StandInStore();
			const first = await run({ store, reads: true });
			await first.client.call({ type: "prompt", message: "Count the files", submission: "m1" });
			await first.client.next(entryOf("m1"));
			const agent = first.agent();
			live(agent);
			const conversation = agent.conversation;
			if (conversation === undefined) throw new Error("No conversation is open");
			const file = await closed(first);
			store.answer(conversation, steps);
			const second = await run({ store, file, reads: true });
			// Once: a later opening brings nothing again.
			return run({ store, file: await closed(second), reads: true });
		}

		const steps: readonly Step[] = [
			{ text: "Looking." },
			{ call: "c1", tool: "bash", output: "a.txt" },
			{ text: "One more." },
			{ call: "c2", tool: "bash", output: "b.txt" },
			{ text: "Two files." },
		];
		const whole: [string, string][] = [
			["user", "Count the files"],
			["assistant", "Looking."],
			["toolResult", "a.txt"],
			["assistant", "One more."],
			["toolResult", "b.txt"],
			["assistant", "Two files."],
		];

		it("before its first step", async () => {
			expect(said(await cut(() => {}, steps))).toEqual(whole);
		});

		it("between two calls", async () => {
			const after = await cut(agent => {
				agent.emit({ type: "text", delta: "Looking." });
				agent.emit({ type: "tool_start", call: "c1", tool: "bash", args: {} });
				agent.emit({ type: "tool_end", call: "c1", output: "a.txt", isError: false });
				// Told, but not yet kept when the session ended.
				agent.emit({ type: "text", delta: "One more." });
			}, steps);
			expect(said(after)).toEqual(whole);
		});

		it("in the middle of a call the program then finished", async () => {
			const after = await cut(agent => {
				agent.emit({ type: "text", delta: "Looking." });
				agent.emit({ type: "tool_start", call: "c1", tool: "bash", args: {} });
			}, steps);
			expect(said(after)).toEqual(whole);
			// The call's card has the end it came to.
			const results = after.session.sessionManager
				.getBranch()
				.flatMap(entry =>
					entry.type === "message" && entry.message.role === "toolResult" ? [entry.message.toolCallId] : [],
				);
			expect(results).toEqual(["c1", "c2"]);
		});
	});

	it("takes into a copy of the session what the user did in the program's window since the session last read it", async () => {
		const store = new StandInStore();
		const first = await run({ store, reads: true });
		await turn(first, "m1", "Start", "Started");
		const conversation = first.agent().conversation;
		if (conversation === undefined) throw new Error("No conversation is open");
		const file = await closed(first);
		store.outside(conversation, "In the terminal", "Done there");

		const copied = await forkConversation(
			file,
			async from => new StandIn(store, () => {}, { capabilities: { fork: true } }).fork(from.conversation),
			store.source(),
		);
		const copy = copied.getSessionFile();
		if (!copy) throw new Error("The copy keeps no file");
		await copied.close();
		const opened = await run({ store, file: copy, reads: true });
		expect(said(opened)).toEqual([
			["user", "Start"],
			["assistant", "Started"],
			["user", "In the terminal"],
			["assistant", "Done there"],
		]);
		expect(opened.agent().conversation).not.toBe(conversation);
		// Once: the copy's next opening brings nothing again.
		const again = await run({ store, file: await closed(opened), reads: true });
		expect(said(again)).toHaveLength(4);
	});

	it("settles a message that was on its way by a reading that holds nothing, after one that failed", async () => {
		const store = new StandInStore();
		const first = await run({ store, reads: true });
		first.agent().mishaps.push("hangsBefore");
		await first.client.call({ type: "prompt", message: "Only once", submission: "m1" });
		// On its way: the program has not taken it when the session ends.
		await first.state(state => state.status === "running");
		const file = await closed(first);

		store.unreadable = true;
		const second = await run({ store, file, reads: true });
		await second.state(state => state.problem !== undefined);
		store.unreadable = false;
		// The next reading holds nothing of it: it goes again, once.
		await second.client.next(entryOf("m1"));
		expect(store.taken.map(input => input.id)).toEqual(["m1"]);
	});

	it("knows what a copy of a copy inherited, where each copy names its records anew", async () => {
		const store = new StandInStore();
		const first = await run({ store, reads: true });
		await turn(first, "m1", "Start", "Started");
		const copyOf = async (file: string): Promise<string> => {
			const copied = await forkConversation(
				file,
				async from =>
					new StandIn(store, () => {}, { capabilities: { fork: true }, copiesAnew: true }).fork(from.conversation),
				store.source(),
			);
			const copy = copied.getSessionFile();
			if (!copy) throw new Error("The copy keeps no file");
			await copied.close();
			return copy;
		};
		const once = await copyOf(await closed(first));
		const twice = await copyOf(once);
		const opened = await run({ store, file: twice, reads: true });
		expect(said(opened)).toEqual([
			["user", "Start"],
			["assistant", "Started"],
		]);
	});

	it("shows a message the program answered it does not take, with its words, and goes on with the next", async () => {
		const store = new StandInStore();
		const first = await run({ store, reads: true });
		await turn(first, "m1", "One", "First answer");
		first.agent().mishaps.push("declines");
		await first.client.call({ type: "prompt", message: "Too much", submission: "m2" });
		await first.client.next(entryOf("m2"));
		// Nothing holds the line: the next message goes, as the user sends it.
		await turn(first, "m3", "Three", "Third answer");
		expect(store.taken.map(input => input.id)).toEqual(["m1", "m3"]);
		expect(first.session.problem).toBeUndefined();
		const words = first.session.sessionManager
			.getBranch()
			.flatMap(entry =>
				entry.type === "custom_message" && entry.customType === AGENT_REFUSED_ENTRY ? [entry.content] : [],
			);
		expect(words).toEqual(["Free usage limit reached"]);

		// The program's conversation lacks it, and no reading expects it there: each message once, nothing asked.
		const again = await run({ store, file: await closed(first), reads: true });
		expect(said(again).filter(([role]) => role === "user")).toEqual([
			["user", "One"],
			["user", "Too much"],
			["user", "Three"],
		]);
		expect(again.client.frames.some(frame => frame.type === "extension_ui_request")).toBe(false);
	});
});
