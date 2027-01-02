/**
 * Copies of a session on Claude Code, made as the session process makes them (`forkConversation`), on Claude's
 * stand-in, which copies a conversation as Claude does: each record under a fresh uuid, naming the one it copies.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import type { AgentMode } from "../src/agent";
import { claudeAgent } from "../src/agents/claude";
import { claudeSaved } from "../src/saved";
import { forkConversation } from "../src/session/serve";
import { entryOf, home, run, type Running, stops, useHomes } from "./harness";
import { standinProgram } from "./standins/launch";

useHomes();

setDefaultTimeout(30_000);

const YOLO: AgentMode = { approval: "yolo", plan: false };

async function claudeHome(): Promise<string> {
	const folder = home.join("claude-home");
	await Bun.write(`${folder}/standin-account`, "ada@example.com");
	return folder;
}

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

async function closed(running: Running): Promise<string> {
	const file = running.session.sessionManager.getSessionFile();
	if (!file) throw new Error("The session keeps no file");
	await running.session.sessionManager.flush();
	for (const stop of stops.splice(0)) await stop();
	return file;
}

async function turn(running: Running, submission: string, text: string): Promise<void> {
	const from = running.client.frames.length;
	await running.client.call({ type: "prompt", message: text, submission });
	await running.client.next(entryOf(submission), from);
	await running.client.next(frame => frame.type === "live" && frame.phase === "end", from);
}

/** A copy of the saved session `file`, made by Claude: its transcript's file. */
async function copyOf(file: string): Promise<string> {
	const folder = await claudeHome();
	const binary = await standinProgram(home.path(), "claude");
	const copied = await forkConversation(
		file,
		async (from, _sessionId, cwd) => {
			const agent = claudeAgent({ cwd, home: folder, onEvent: () => {} }, binary);
			try {
				return await agent.fork(from.conversation);
			} finally {
				await agent.close();
			}
		},
		claudeSaved(folder),
	);
	const copy = copied.getSessionFile();
	if (!copy) throw new Error("The copy keeps no file");
	await copied.close();
	return copy;
}

function typed(running: Running): string[] {
	return running
		.messages()
		.filter(message => message.role === "user")
		.map(message => message.text);
}

describe("a copy of a session on Claude Code", () => {
	it("holds what it inherited once, a copy of a copy too, and goes on", async () => {
		const first = await session();
		await turn(first, "m1", "Start");
		const once = await copyOf(await closed(first));
		const twice = await copyOf(once);

		const opened = await session(twice);
		expect(typed(opened)).toEqual(["Start"]);
		await turn(opened, "m2", "Go on");
		const again = await session(await closed(opened));
		expect(typed(again)).toEqual(["Start", "Go on"]);
	});
});
