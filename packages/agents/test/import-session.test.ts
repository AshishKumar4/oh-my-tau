/**
 * A conversation begun in the program's own window, brought in as a session of ours, that goes on in the program's
 * window after it came in: the user goes back there and types the same words again, and the session, opened again,
 * takes them as a new message. Read from the stand-ins' files, which keep Claude Code's and pi's formats.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Agent, AgentEvent, AgentMode } from "../src/agent";
import { claudeAgent } from "../src/agents/claude";
import { type PiFolders, piAgent } from "../src/agents/pi";
import { claudeSaved, importConversation, piSaved, type SavedSource } from "../src/saved";
import { childEnvironment, home, run, type Running, stops, useHomes } from "./harness";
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

/** pi's folders, in the test's home. */
function piFolders(): PiFolders {
	return {
		own: home.join("pi-own"),
		homes: home.join("pi-homes"),
		models: home.join("models.db"),
		sessions: home.join("project", ".pi-sessions"),
	};
}

/** The program as the user runs it in its own window; `onEvent` hears it. */
type Window = (onEvent: (event: AgentEvent) => void) => Promise<Agent>;

const claudeWindow: Window = async onEvent =>
	claudeAgent(
		{ cwd: home.join("project"), home: await claudeHome(), onEvent },
		await standinProgram(home.path(), "claude"),
	);

const piWindow: Window = async onEvent =>
	piAgent({ cwd: home.join("project"), onEvent }, await standinProgram(home.path(), "pi"), piFolders());

/** A conversation begun in the program's window, with a turn for each of `texts`: its id. */
async function begunThere(window: Window, texts: readonly string[]): Promise<string> {
	await fs.mkdir(home.join("project"), { recursive: true });
	let ended = Promise.withResolvers<void>();
	const agent = await window(event => {
		if (event.type === "turn_end") ended.resolve();
	});
	const { id } = await agent.open(undefined, { mode: YOLO });
	for (const text of texts) {
		ended = Promise.withResolvers<void>();
		await agent.prompt({ id: crypto.randomUUID(), text });
		await ended.promise;
	}
	await agent.close();
	return id;
}

/** The conversation brought in as a session of ours: its transcript's file. */
async function imported(source: SavedSource, conversation: string): Promise<string> {
	const saved = await source.find(conversation);
	if (!saved) throw new Error("The program keeps no such conversation");
	const root = home.join("imported");
	const sessionId = await importConversation(saved, { root, sources: [source] });
	const [name] = await Array.fromAsync(new Bun.Glob(`*/*_${sessionId}.jsonl`).scan(root));
	if (!name) throw new Error("No transcript");
	return path.join(root, name);
}

/** A session on the imported transcript `file`. */
async function session(kind: "claude" | "pi", file: string): Promise<Running> {
	const claude = kind === "claude";
	const window = claude ? claudeWindow : piWindow;
	return run({
		kind,
		mode: YOLO,
		file,
		start: async onEvent => window(onEvent),
		saved: claude ? claudeSaved(await claudeHome()) : piSaved(piFolders().sessions),
	});
}

async function closed(running: Running): Promise<void> {
	await running.session.sessionManager.flush();
	for (const stop of stops.splice(0)) await stop();
}

function typed(running: Running): string[] {
	return running
		.messages()
		.filter(message => message.role === "user")
		.map(message => message.text);
}

/** In Claude's window, the user goes back to after the conversation's first turn and types `text`. */
async function claudeBackThere(conversation: string, text: string): Promise<void> {
	const ended = Promise.withResolvers<void>();
	const agent = await claudeWindow(event => {
		if (event.type === "turn_end") ended.resolve();
	});
	const opened = await agent.open(conversation, { mode: YOLO });
	const first = opened.inputs?.[0]?.entry;
	if (first === undefined) throw new Error("The conversation holds no turn to go back to");
	await agent.rewind(first);
	await agent.prompt({ id: crypto.randomUUID(), text });
	await ended.promise;
	await agent.close();
}

/**
 * In pi's window, the user goes back to the conversation's second message (pi's `/tree`; pi's RPC has no way back) and
 * types `text`.
 */
async function piBackThere(conversation: string, text: string): Promise<void> {
	const pi = Bun.spawn([await standinProgram(home.path(), "pi"), "--mode", "rpc", "--session-id", conversation], {
		cwd: home.join("project"),
		env: childEnvironment(),
		stdin: "pipe",
		stdout: "pipe",
	});
	const lines = pi.stdout.pipeThrough(new TextDecoderStream()).getReader();
	let buffered = "";
	const frame = async (matches: (frame: Record<string, unknown>) => boolean) => {
		for (;;) {
			const newline = buffered.indexOf("\n");
			if (newline >= 0) {
				const line = buffered.slice(0, newline);
				buffered = buffered.slice(newline + 1);
				const parsed: Record<string, unknown> = JSON.parse(line);
				if (matches(parsed)) return parsed;
				continue;
			}
			const { value, done } = await lines.read();
			if (done) throw new Error("pi ended");
			buffered += value;
		}
	};
	const send = (command: object) => pi.stdin.write(`${JSON.stringify(command)}\n`);
	const entries: string[] = [];
	for await (const { event } of piSaved(piFolders().sessions).history(conversation, home.join("project"))) {
		if (event.type === "user_message" && event.entry !== undefined) entries.push(event.entry);
	}
	send({ id: "b", type: "navigate_tree", entryId: entries[1] });
	await frame(told => told.type === "response" && told.id === "b");
	send({ id: "p", type: "prompt", message: text });
	await frame(told => told.type === "agent_settled");
	pi.stdin.end();
	await pi.exited;
}

describe("a conversation brought in from the program's window, where it goes on", () => {
	it("of Claude Code: the same words typed there after going back are a new message", async () => {
		const conversation = await begunThere(claudeWindow, ["Start", "Go on"]);
		const file = await imported(claudeSaved(await claudeHome()), conversation);
		const first = await session("claude", file);
		expect(typed(first)).toEqual(["Start", "Go on"]);
		await closed(first);

		await claudeBackThere(conversation, "Go on");
		const again = await session("claude", file);
		expect(typed(again)).toEqual(["Start", "Go on", "Go on"]);
	});

	it("of pi: the same words typed there after going back are a new message", async () => {
		const conversation = await begunThere(piWindow, ["Start", "Go on"]);
		const file = await imported(piSaved(piFolders().sessions), conversation);
		const first = await session("pi", file);
		expect(typed(first)).toEqual(["Start", "Go on"]);
		await closed(first);

		await piBackThere(conversation, "Go on");
		const again = await session("pi", file);
		expect(typed(again)).toEqual(["Start", "Go on", "Go on"]);
	});
});
