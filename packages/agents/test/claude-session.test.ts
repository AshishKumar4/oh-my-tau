/**
 * A session on Claude Code's stand-in, which keeps its conversations as Claude Code does, read back by the reader of
 * its files: the conversation goes on in Claude's own window and in the session, and each turn is in the transcript
 * once, whatever its words.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import type { AgentEvent, AgentMode } from "../src/agent";
import { claudeAgent } from "../src/agents/claude";
import { claudeSaved } from "../src/saved";
import { entryOf, home, run, type Running, stops, useHomes } from "./harness";
import { standinProgram } from "./standins/launch";

useHomes();

setDefaultTimeout(30_000);

const YOLO: AgentMode = { approval: "yolo", plan: false };

/** Claude Code's config folder, signed in as the stand-in keeps a sign-in. */
async function claudeHome(): Promise<string> {
	const folder = home.join("claude-home");
	await Bun.write(`${folder}/standin-account`, "ada@example.com");
	return folder;
}

/** A session on Claude Code, reading its files; `file`: a transcript to go on with. */
async function session(file?: string): Promise<Running> {
	const folder = await claudeHome();
	const binary = await standinProgram(home.path(), "claude");
	return run({
		kind: "claude",
		mode: YOLO,
		...(file !== undefined && { file }),
		start: async (onEvent, cwd) => claudeAgent({ cwd, home: folder, onEvent }, binary),
		saved: claudeSaved(folder),
	});
}

/** The session ends: its transcript's file. */
async function closed(running: Running): Promise<string> {
	const file = running.session.sessionManager.getSessionFile();
	if (!file) throw new Error("The session keeps no file");
	await running.session.sessionManager.flush();
	for (const stop of stops.splice(0)) await stop();
	return file;
}

/** Sends `text` from the app, and waits for its turn's end. */
async function turn(running: Running, submission: string, text: string): Promise<void> {
	const from = running.client.frames.length;
	await running.client.call({ type: "prompt", message: text, submission });
	await running.client.next(entryOf(submission), from);
	await running.client.next(frame => frame.type === "live" && frame.phase === "end", from);
}

/**
 * A turn in Claude Code's own window on `conversation`, as the user types it there; `back`: the user first goes back
 * to after the conversation's first turn.
 */
async function outside(conversation: string, text: string, back = false): Promise<void> {
	const folder = await claudeHome();
	const ended = Promise.withResolvers<void>();
	const agent = claudeAgent(
		{
			cwd: home.join("project"),
			home: folder,
			onEvent: (event: AgentEvent) => {
				if (event.type === "turn_end") ended.resolve();
			},
		},
		await standinProgram(home.path(), "claude"),
	);
	const opened = await agent.open(conversation, { mode: YOLO });
	const first = opened.inputs?.[0]?.entry;
	if (back) {
		if (first === undefined) throw new Error("The conversation holds no turn to go back to");
		await agent.rewind(first);
	}
	await agent.prompt({ id: crypto.randomUUID(), text });
	await ended.promise;
	await agent.close();
}

/** The user's words in the transcript, in order. */
function typed(running: Running): string[] {
	return running
		.messages()
		.filter(message => message.role === "user")
		.map(message => message.text);
}

describe("a session on Claude Code's conversation, which also goes on in Claude's own window", () => {
	it("brings in what the user did there once, when it opens again", async () => {
		const first = await session();
		await turn(first, "m1", "one");
		const conversation = first.session.conversation;
		if (conversation === undefined) throw new Error("No conversation");
		const file = await closed(first);
		await outside(conversation, "two");

		const second = await session(file);
		await turn(second, "m3", "three");
		const third = await session(await closed(second));
		expect(typed(third)).toEqual(["one", "two", "three"]);
		// Each turn's answer is there once.
		expect(third.messages().filter(message => message.role === "assistant" && message.text)).toHaveLength(3);
	});

	it("takes the same words typed after the user went back there as a new message", async () => {
		const first = await session();
		await turn(first, "m1", "Start");
		await turn(first, "m2", "Go on");
		const conversation = first.session.conversation;
		if (conversation === undefined) throw new Error("No conversation");
		const file = await closed(first);
		await outside(conversation, "Go on", true);

		const second = await session(file);
		expect(typed(second)).toEqual(["Start", "Go on", "Go on"]);
	});

	it("writes once, and sends no more, a message Claude kept before it ended without telling it", async () => {
		const running = await session();
		await turn(running, "m1", "one");
		await running.client.call({ type: "prompt", message: "vanish", submission: "m2" });
		// Claude started again reads its file: the message is there, so it arrived.
		await running.client.next(entryOf("m2"));
		const conversation = running.session.conversation;
		if (conversation === undefined) throw new Error("No conversation");
		const again = await session(await closed(running));
		expect(typed(again)).toEqual(["one", "vanish"]);
		// Claude holds it once: it went once.
		const held: string[] = [];
		for await (const { event } of claudeSaved(await claudeHome()).history(conversation, home.join("project")))
			if (event.type === "user_message") held.push(event.text);
		expect(held).toEqual(["one", "vanish"]);
	});
});
