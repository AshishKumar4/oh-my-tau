/**
 * A conversation that goes on in both places: in the program's own window and in a session of ours. Whatever the
 * program holds that the transcript lacks comes in whole, each turn once, at the time it happened, when the session
 * opens the conversation and before it sends a turn after it sat idle; a turn still running there comes later.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { entryOf, run, type Running, stops, useHomes } from "./harness";
import { StandInStore } from "./stand-in";

useHomes();

setDefaultTimeout(20_000);

/** The transcript's messages as role and words. */
function said(running: Running): [string, string][] {
	return running.messages().map(message => [message.role, message.text]);
}

/** The session ends; another opens its transcript, reading the program's conversations back. */
async function reopen(store: StandInStore, running: Running): Promise<Running> {
	const file = running.session.sessionManager.getSessionFile();
	if (!file) throw new Error("The session keeps no file");
	await running.session.sessionManager.flush();
	for (const stop of stops.splice(0)) await stop();
	return run({ store, file, reads: true });
}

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
});
