/**
 * A Codex session from outside: the session process on a stand-in `codex app-server` that speaks Codex's protocol, and
 * a client on the session's socket as the hub and the apps are. Each test runs whole turns and reads what reached
 * Codex from the stand-in's log.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import { CodexAgent } from "../src/agents/codex";
import { mcpToolName } from "../src/mcp";
import { Steps } from "../src/session/steps";
import type { AgentMode } from "../src/agent";
import { entryOf, home, run, stops, useHomes } from "./harness";
import { standinLog, standinProgram } from "./standins/launch";

useHomes();
setDefaultTimeout(20_000);

const ASK: AgentMode = { approval: "ask", plan: false };

async function codexSession(options: { file?: string; mode?: AgentMode } = {}) {
	const binary = await standinProgram(home.path(), "codex");
	const codexHome = home.join("codex-home");
	const running = await run({
		...options,
		kind: "codex",
		start: (onEvent, cwd) => CodexAgent.start(binary, { cwd, home: codexHome, onEvent }),
	});
	return {
		...running,
		/** What the stand-in read, requests and answers, in order. */
		log: () => standinLog(path.join(codexHome, "standin.log")),
	};
}

const requestsOf = (log: Record<string, unknown>[], method: string) =>
	log.flatMap(message => (message.method === method && isRecord(message.params) ? [message.params] : []));

const liveEnd = (frame: Record<string, unknown>) => frame.type === "live" && frame.phase === "end";

/** Sets variables of this process for one test, as they were after it. */
function setEnvironment(values: Record<string, string>): void {
	const before = Object.keys(values).map((name): [string, string | undefined] => [name, Bun.env[name]]);
	Object.assign(Bun.env, values);
	stops.push(async () => {
		for (const [name, value] of before) {
			if (value === undefined) delete Bun.env[name];
			else Bun.env[name] = value;
		}
	});
}

/** The names of the variables the stand-in Codex started with. */
async function startedWith(log: () => Promise<Record<string, unknown>[]>): Promise<unknown[]> {
	const started = (await log()).find(line => Array.isArray(line.environment));
	return Array.isArray(started?.environment) ? started.environment : [];
}

describe("a Codex session", () => {
	it("asks before a command, shows its output as it runs, and writes omp's cards", async () => {
		const running = await codexSession({ mode: ASK });
		const { client } = running;
		await client.call({ type: "prompt", message: "run ls", submission: "m1" });
		const asked = await client.next(frame => frame.type === "extension_ui_request" && frame.method === "select");
		expect(String(asked.title)).toContain("ls");
		client.send({ type: "extension_ui_response", id: asked.id, value: "Allow" });
		await client.next(frame => frame.type === "tool" && frame.done === true);
		await client.next(liveEnd);

		const log = await running.log();
		expect(requestsOf(log, "turn/start").map(params => params.clientUserMessageId)).toEqual(["m1"]);
		expect(log.some(message => isRecord(message.result) && message.result.decision === "accept")).toBe(true);
		expect(running.messages()).toEqual([
			{ role: "user", text: "run ls", submission: "m1" },
			{ role: "assistant", text: "", stopReason: "toolUse" },
			{ role: "toolResult", text: "a.txt\nb.txt\n" },
			{ role: "assistant", text: "Two files.", stopReason: "stop" },
		]);
		const call = running.session.sessionManager
			.getBranch()
			.flatMap(entry =>
				entry.type === "message" && entry.message.role === "assistant" ? entry.message.content : [],
			)
			.find(block => block.type === "toolCall");
		expect(call).toMatchObject({ name: "bash", arguments: { command: "ls" } });
		const usage = running.session.status();
		expect(usage.contextWindow).toBe(272_000);
	});

	it("steers the running turn with the user's words and answers Codex's questions", async () => {
		const running = await codexSession({ mode: { approval: "yolo", plan: false } });
		const { client } = running;
		// Codex's tries to reach its model: one line of the status that goes away, not a notice each.
		await client.call({ type: "prompt", message: "flaky", submission: "m0" });
		const retried = (attempt: number) => (frame: Record<string, unknown>) =>
			frame.type === "status" &&
			isRecord(frame.status) &&
			isRecord(frame.status.retry) &&
			frame.status.retry.attempt === attempt;
		const first = await client.next(retried(1));
		const second = await client.next(retried(2));
		expect(isRecord(first.status) && first.status.retry).toMatchObject({ of: 5, error: "Reconnecting... 1/5" });
		expect(isRecord(second.status) && second.status.retry).toMatchObject({ of: 5, error: "Reconnecting... 2/5" });
		await client.next(frame => frame.type === "status" && isRecord(frame.status) && frame.status.retry === null);
		await client.next(liveEnd);
		expect(client.frames.some(frame => frame.type === "notice")).toBe(false);
		await client.call({ type: "prompt", message: "wait", submission: "m1" });
		await client.next(frame => frame.type === "live" && frame.text === "Waiti");
		await client.call({ type: "steer", message: "go left", submission: "m2" });
		await client.next(entryOf("m2"));
		await client.next(liveEnd);
		await client.call({ type: "prompt", message: "ask", submission: "m3" });
		const form = await client.next(frame => frame.type === "extension_ui_request" && frame.method === "form_fields");
		client.send({ type: "extension_ui_response", id: form.id, data: { color: "Blue" } });
		await client.next(frame => frame.type === "entry" && JSON.stringify(frame.entry).includes("You chose Blue."));

		const log = await running.log();
		const steer = requestsOf(log, "turn/steer");
		expect(steer).toHaveLength(1);
		expect(steer[0]).toMatchObject({ clientUserMessageId: "m2" });
		expect(running.messages().filter(message => message.role !== "toolResult")).toEqual([
			{ role: "user", text: "flaky", submission: "m0" },
			{ role: "assistant", text: "Back again.", stopReason: "stop" },
			{ role: "user", text: "wait", submission: "m1" },
			{ role: "assistant", text: "Waiting.", stopReason: "stop" },
			{ role: "user", text: "go left", submission: "m2" },
			{ role: "assistant", text: "Steered: go left", stopReason: "stop" },
			{ role: "user", text: "ask", submission: "m3" },
			{ role: "assistant", text: "You chose Blue.", stopReason: "stop" },
		]);
	});

	it("goes on with its thread after the session process starts again, and tells a reached limit", async () => {
		const first = await codexSession();
		// A turn that ends before Codex answers its start, then the next one.
		await first.client.call({ type: "prompt", message: "fast", submission: "m0" });
		await first.client.next(liveEnd);
		await first.client.call({ type: "prompt", message: "hello", submission: "m1" });
		await first.client.next(entry => entry.type === "entry" && JSON.stringify(entry.entry).includes("Done: hello"));
		const thread = first.session.conversation;
		const file = first.session.sessionManager.getSessionFile();
		if (!file) throw new Error("The session keeps no file");
		await first.session.sessionManager.flush();
		for (const stop of stops.splice(0)) await stop();

		const second = await codexSession({ file });
		expect(second.session.conversation).toBe(thread);
		// The app sends the first message again: Codex's thread has it, so it is neither taken nor sent again.
		await second.client.call({ type: "prompt", message: "hello", submission: "m1" });
		await second.client.call({ type: "prompt", message: "limit", submission: "m2" });
		const notice = await second.client.next(frame => frame.type === "notice" && frame.level === "warning");
		expect(String(notice.message)).toContain("usage limit");
		await second.client.next(liveEnd);

		const log = await second.log();
		expect(requestsOf(log, "thread/resume").map(params => params.threadId)).toEqual([thread]);
		expect(requestsOf(log, "turn/start").map(params => params.clientUserMessageId)).toEqual(["m0", "m1", "m2"]);
		expect(second.messages().filter(message => message.role === "user")).toEqual([
			{ role: "user", text: "fast", submission: "m0" },
			{ role: "user", text: "hello", submission: "m1" },
			{ role: "user", text: "limit", submission: "m2" },
		]);
		// The reason stays in the chat, as a step of its own.
		expect(second.messages().at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
	});

	it("keeps its thread when Codex cannot read it for a moment", async () => {
		const first = await codexSession();
		await first.client.call({ type: "prompt", message: "hello", submission: "m1" });
		await first.client.next(entry => entry.type === "entry" && JSON.stringify(entry.entry).includes("Done: hello"));
		const thread = first.session.conversation;
		const file = first.session.sessionManager.getSessionFile();
		if (!file) throw new Error("The session keeps no file");
		for (const stop of stops.splice(0)) await stop();

		const busy = home.join("codex-home", "standin-resume-fails");
		fs.writeFileSync(busy, "");
		const second = await codexSession({ file });
		// It does not start over: it tells why it cannot go on, and the next message tries the same thread again.
		expect(second.session.problem).toBeDefined();
		fs.rmSync(busy);
		await second.client.call({ type: "prompt", message: "again", submission: "m2" });
		await second.client.next(entry => entry.type === "entry" && JSON.stringify(entry.entry).includes("Done: again"));
		expect(second.session.conversation).toBe(thread);
		const log = await second.log();
		expect(requestsOf(log, "thread/start")).toHaveLength(1);
		expect(requestsOf(log, "turn/start").map(params => params.threadId)).toEqual([thread, thread]);
	});

	it("starts Codex on its own sign-in with its own key alone, and tells its end without what it printed", async () => {
		const secret = `secret-${crypto.randomUUID()}`;
		setEnvironment({
			CLAUDE_CODE_OAUTH_TOKEN: `claude-${secret}`,
			CODEX_API_KEY: secret,
			CODEX_HOME: home.join("codex-home"),
		});
		const running = await codexSession();
		const names = await startedWith(running.log);
		expect(names).toContain("CODEX_API_KEY");
		expect(names).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");

		await running.client.call({ type: "prompt", message: "crash", submission: "m1" });
		const ended = await running.state(state => state.problem !== undefined);
		expect(ended.problem).not.toContain(secret);
		expect(JSON.stringify(running.client.frames)).not.toContain(secret);
	});

	it("starts Codex on an account of Omoi Agent's with no sign-in of the user's shell", async () => {
		setEnvironment({
			CODEX_API_KEY: `codex-${crypto.randomUUID()}`,
			OPENAI_API_KEY: `openai-${crypto.randomUUID()}`,
		});
		const running = await codexSession();
		const names = await startedWith(running.log);
		expect(names).not.toContain("CODEX_API_KEY");
		expect(names).not.toContain("OPENAI_API_KEY");
		expect(names).toContain("CODEX_SQLITE_HOME");
	});

	it("shows a message Codex answers it starts no turn with, and goes on with the next", async () => {
		const { client, session, messages } = await codexSession({ mode: { approval: "yolo", plan: false } });
		await client.call({ type: "prompt", message: "refuse this", submission: "m1" });
		await client.next(
			frame => frame.type === "entry" && isRecord(frame.entry) && frame.entry.type === "custom_message",
		);
		const from = client.frames.length;
		await client.call({ type: "prompt", message: "hello", submission: "m2" });
		await client.next(liveEnd, from);
		expect(session.problem).toBeUndefined();
		expect(
			messages()
				.filter(message => message.role === "user")
				.map(message => message.text),
		).toEqual(["refuse this", "hello"]);
	});

	it("tells a thread it saved as it told it live, so that it is written the same way", async () => {
		const live = await codexSession({ mode: { approval: "yolo", plan: false } });
		for (const [message, submission] of [
			["hello", "m1"],
			["run ls", "m2"],
			["edit a.txt", "m3"],
			["mcp the docs", "m4"],
			["picture", "m5"],
		]) {
			const from = live.client.frames.length;
			await live.client.call({ type: "prompt", message, submission });
			await live.client.next(liveEnd, from);
		}
		const thread = live.session.conversation;
		if (thread === undefined) throw new Error("No thread");
		const shown = live.messages().map(({ role, text }) => ({ role, text }));
		// An MCP call gets the card of Omoi Agent's own calls to that server's tool.
		const calls = live.session.sessionManager
			.getBranch()
			.flatMap(entry =>
				entry.type === "message" && entry.message.role === "assistant"
					? entry.message.content.flatMap(part => (part.type === "toolCall" ? [part.name] : []))
					: [],
			);
		expect(calls).toContain(mcpToolName("team_docs", "lookup"));
		// A picture Codex looked at and one it made: its calls' results carry them, as Omoi Agent's own carry theirs.
		const pictures = live.session.sessionManager
			.getBranch()
			.flatMap(entry =>
				entry.type === "message" && entry.message.role === "toolResult"
					? [
							[
								entry.message.toolName,
								entry.message.content.flatMap(part =>
									part.type === "image" ? [part.mimeType, part.data] : [],
								),
							],
						]
					: [],
			)
			.filter(([, images]) => images.length > 0);
		expect(pictures).toEqual([
			["read", ["image/png", "aGk="]],
			["generate_image", ["image/png", "Zm94"]],
		]);
		for (const stop of stops.splice(0)) await stop();

		const binary = await standinProgram(home.path(), "codex");
		const codex = await CodexAgent.start(binary, {
			cwd: home.join("project"),
			home: home.join("codex-home"),
			onEvent: () => {},
		});
		const told = await codex.history(thread);
		await codex.close();
		expect(told.flatMap(({ event }) => (event.type === "tool_end" ? (event.images ?? []) : []))).toHaveLength(2);
		const written: { role: string; text: string }[] = [];
		let now = 0;
		const steps = new Steps(
			{
				append: message => {
					const { content } = message;
					const text =
						typeof content === "string"
							? content
							: content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("");
					written.push({ role: message.role, text });
				},
				emit: () => {},
				streaming: () => {},
			},
			() => ({ provider: "codex", model: "gpt-5.5" }),
			() => now,
		);
		for (const { at, event } of told) {
			now = at;
			steps.write(event);
		}
		expect(written).toEqual(shown);
	});

	it("offers Codex's models and skills, compacts, and shows a file change with its diff", async () => {
		const running = await codexSession({ mode: { approval: "yolo", plan: false } });
		const { client } = running;
		const picker = await client.call({ type: "get_model_picker" });
		expect(isRecord(picker.answer.data) && picker.answer.data.rows).toEqual([
			{
				provider: "codex",
				id: "gpt-5.5",
				name: "GPT-5.5",
				thinking: ["low", "medium", "high"],
				thinkingLevel: "medium",
				current: true,
			},
			{ provider: "codex", id: "gpt-5.5-mini", name: "GPT-5.5 mini", thinking: ["low"], thinkingLevel: "low" },
		]);
		const commands = await client.call({ type: "get_available_commands" });
		expect(commands.answer.data).toEqual({
			commands: [{ name: "release", description: "Cut a release", source: "skill" }],
		});
		// Codex tells its skills changed: the clients hear the list anew.
		await client.call({ type: "prompt", message: "skills" });
		const update = await client.next(frame => frame.type === "available_commands_update");
		expect(update.commands).toEqual([{ name: "release", description: "Cut a release", source: "skill" }]);
		await client.call({ type: "prompt", message: "/release now" });
		await client.next(liveEnd);
		await client.call({ type: "prompt", message: "edit a.txt", submission: "m2" });
		await client.next(frame => frame.type === "entry" && JSON.stringify(frame.entry).includes("Edited."));
		// Compacting shows as it runs, and when done leaves the mark Omoi Agent's compactions leave.
		const from = client.frames.length;
		const compacted = await client.call({ type: "compact" });
		expect(compacted.answer.success).toBe(true);
		expect(isRecord(compacted.answer.data) && compacted.answer.data.firstKeptEntryId).toBeDefined();
		expect(client.indexOf(frame => isRecord(frame.status) && frame.status.compacting === true, from)).toBeGreaterThan(
			-1,
		);
		expect(client.indexOf(frame => isRecord(frame.entry) && frame.entry.type === "compaction", from)).toBeGreaterThan(
			-1,
		);

		const log = await running.log();
		expect(requestsOf(log, "thread/compact/start")).toEqual([{ threadId: running.session.conversation }]);
		const [, release] = requestsOf(log, "turn/start");
		expect(release?.input).toEqual([
			{ type: "skill", name: "release", path: "/skills/release/SKILL.md" },
			{ type: "text", text: "now", text_elements: [] },
		]);
		const details = running.session.sessionManager
			.getBranch()
			.flatMap(entry =>
				entry.type === "message" && entry.message.role === "toolResult" ? [entry.message.details] : [],
			);
		expect(details).toContainEqual({
			perFileResults: [
				{ path: "a.txt", diff: "--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new" },
				{ path: "new.txt", diff: "--- a/new.txt\n+++ b/new.txt\n@@ -0,0 +1,1 @@\n+hello" },
			],
		});
		const status = running.session.status();
		expect(status.can).toEqual(["compact", "fork", "mode"]);
	});

	it("shows Codex's own agents as subagents, and its plan as todos", async () => {
		const running = await codexSession({ mode: { approval: "yolo", plan: false } });
		const { client } = running;
		await client.call({ type: "prompt", message: "plan", submission: "m1" });
		const todos = await client.next(
			frame => frame.type === "status" && isRecord(frame.status) && Array.isArray(frame.status.todos),
		);
		expect(isRecord(todos.status) && todos.status.todos).toEqual([
			{
				name: "Plan",
				tasks: [
					{ content: "Read the code", status: "completed" },
					{ content: "Fix the bug", status: "in_progress" },
					{ content: "Run the tests", status: "pending" },
				],
			},
		]);
		await client.next(liveEnd);
		await client.call({ type: "prompt", message: "helper", submission: "m2" });
		const agents = await client.next(
			frame => frame.type === "status" && isRecord(frame.status) && Array.isArray(frame.status.agents),
		);
		expect(isRecord(agents.status) && agents.status.agents).toEqual([
			expect.objectContaining({ name: "Codex", task: "Look at the tests", call: "collab-1" }),
		]);
		await client.next(frame => frame.type === "entry" && JSON.stringify(frame.entry).includes("The helper is done."));
		expect(running.session.subagents.rows()).toEqual([expect.objectContaining({ status: "completed", tools: 1 })]);
	});
});
