/**
 * An agent's session from outside: a stand-in agent, the session process's own parts, and a client on its socket that
 * speaks as the hub and the apps do. Numbered messages go to the agent once, in order, and land in the transcript where
 * the agent took them (CONTRACT 3c, 3e), also across crashes of the program and of the session process.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";
import * as fs from "node:fs";
import { createConnection, type Socket } from "node:net";
import * as os from "node:os";
import { ipcEndpoint } from "@oh-my-pi/pi-natives";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import type { AgentEvent, AgentMode } from "../src/agent";
import type { AgentSessionState } from "@oh-my-pi/pi-coding-agent/remote/agent-sessions";
import { SessionServer } from "../src/session/server";
import { Session } from "../src/session/session";
import { StandIn, type StandInOptions, StandInStore } from "./stand-in";

type Frame = Record<string, unknown>;

/** A client on the session's socket that keeps every frame in the order it came. */
class Client {
	readonly frames: Frame[] = [];
	readonly #socket: Socket;
	#wake = Promise.withResolvers<void>();
	#calls = 0;

	constructor(endpoint: string) {
		this.#socket = createConnection(endpoint);
		let buffered = "";
		this.#socket.on("data", chunk => {
			buffered += chunk.toString();
			const lines = buffered.split("\n");
			buffered = lines.pop() ?? "";
			for (const line of lines) if (line.trim()) this.frames.push(JSON.parse(line));
			this.#wake.resolve();
			this.#wake = Promise.withResolvers<void>();
		});
	}

	send(frame: Frame): void {
		this.#socket.write(`${JSON.stringify(frame)}\n`);
	}

	/** The first frame from `from` on that `matches`, once it came; fails when none comes within the deadline. */
	async next(matches: (frame: Frame) => boolean, from = 0): Promise<Frame> {
		const deadline = AbortSignal.timeout(5_000);
		for (;;) {
			const found = this.frames.slice(from).find(matches);
			if (found) return found;
			const gone = Promise.withResolvers<never>();
			const fail = () => gone.reject(new Error(`No such frame; got ${JSON.stringify(this.frames.slice(-6))}`));
			deadline.addEventListener("abort", fail, { once: true });
			try {
				await Promise.race([this.#wake.promise, gone.promise]);
			} finally {
				deadline.removeEventListener("abort", fail);
			}
		}
	}

	async call(command: Frame): Promise<{ answer: Frame; at: number }> {
		const id = `call-${++this.#calls}`;
		this.send({ id, ...command });
		const answer = await this.next(frame => frame.type === "response" && frame.id === id);
		return { answer, at: this.frames.indexOf(answer) };
	}

	indexOf(matches: (frame: Frame) => boolean, from = 0): number {
		const at = this.frames.slice(from).findIndex(matches);
		return at === -1 ? -1 : from + at;
	}

	close(): void {
		this.#socket.destroy();
	}
}

const takenOf = (frame: Frame): { submission: string }[] | undefined => {
	const status = frame.type === "status" ? frame.status : frame.type === "snapshot" ? undefined : undefined;
	return isRecord(status) && Array.isArray(status.taken) ? status.taken : undefined;
};
const tells = (submission: string) => (frame: Frame) =>
	takenOf(frame)?.some(item => item.submission === submission) === true;
const drops = (submission: string) => (frame: Frame) =>
	takenOf(frame) !== undefined && !takenOf(frame)?.some(item => item.submission === submission);
const entryOf = (submission: string) => (frame: Frame) =>
	frame.type === "entry" && isRecord(frame.entry) && isRecord(frame.entry.message)
		? frame.entry.message.submission === submission
		: false;

const ASK: AgentMode = { approval: "ask", plan: false };

interface Running {
	session: Session;
	server: SessionServer;
	client: Client;
	agents: StandIn[];
	store: StandInStore;
	states: AgentSessionState[];
	/** The first state written that `matches`, once it is. */
	state(matches: (state: AgentSessionState) => boolean): Promise<AgentSessionState>;
	/** The stand-in the session runs on now. */
	agent(): StandIn;
	/** The transcript's messages, as written. */
	messages(): { role: string; text: string; submission?: string; stopReason?: string }[];
}

let home: TempDir;
const stops: (() => Promise<void>)[] = [];

beforeEach(() => {
	home = TempDir.createSync("@agents-session-");
	spyOn(os, "homedir").mockReturnValue(home.path());
});

afterEach(async () => {
	for (const stop of stops.splice(0).reverse()) await stop();
	await home.remove();
});

async function run(
	options: {
		standIn?: StandInOptions;
		store?: StandInStore;
		file?: string;
		mode?: AgentMode;
		/** Starts that fail before one succeeds, with this reason. */
		failures?: string[];
	} = {},
): Promise<Running> {
	const cwd = home.join("project");
	fs.mkdirSync(cwd, { recursive: true });
	const sessionDir = home.join("sessions");
	const sessionManager = options.file
		? await SessionManager.open(options.file, sessionDir)
		: SessionManager.create(cwd, sessionDir);
	const store = options.store ?? new StandInStore();
	const agents: StandIn[] = [];
	const states: AgentSessionState[] = [];
	const stateWaiters = new Set<() => void>();
	const endpoint = ipcEndpoint(home.path(), `agent-${crypto.randomUUID().slice(0, 8)}`);
	const server = new SessionServer(
		"Stand-in",
		{
			endpoint,
			tell: async state => {
				states.push(state);
				for (const wake of stateWaiters) wake();
			},
			forget: async () => {},
		},
		cwd,
	);
	const session = new Session({
		kind: "stand-in",
		sessionManager,
		settings: { mode: options.mode ?? ASK },
		dialogs: server,
		start: async (onEvent: (event: AgentEvent) => void) => {
			const failure = options.failures?.shift();
			if (failure !== undefined) throw new Error(failure);
			const agent = new StandIn(store, onEvent, options.standIn);
			agents.push(agent);
			return agent;
		},
	});
	await server.start(session);
	await session.start();
	const client = new Client(endpoint);
	await client.next(frame => frame.type === "ready");
	await client.call({ type: "negotiate_protocol", protocolVersion: 2 });
	await client.call({ type: "set_form_dialog", format: "fields" });
	const followed = await client.call({ type: "follow" });
	expect(followed.answer.success).toBe(true);
	stops.push(async () => {
		client.close();
		await server.stop();
		await session.close();
		await sessionManager.close();
	});
	return {
		session,
		server,
		client,
		agents,
		store,
		states,
		state: async matches => {
			for (;;) {
				const found = states.find(matches);
				if (found) return found;
				const { promise, resolve } = Promise.withResolvers<void>();
				stateWaiters.add(resolve);
				await promise;
				stateWaiters.delete(resolve);
			}
		},
		agent: () => {
			const last = agents.at(-1);
			if (!last) throw new Error("No stand-in started");
			return last;
		},
		messages: () =>
			sessionManager.getBranch().flatMap(entry => {
				if (entry.type !== "message") return [];
				const { message } = entry;
				if (message.role !== "user" && message.role !== "assistant" && message.role !== "toolResult") return [];
				const text =
					typeof message.content === "string"
						? message.content
						: message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("");
				return [
					{
						role: message.role,
						text,
						...(message.role === "user" && message.submission !== undefined && { submission: message.submission }),
						...(message.role === "assistant" && { stopReason: message.stopReason }),
					},
				];
			}),
	};
}

setDefaultTimeout(20_000);

describe("an agent's session", () => {
	it("takes a numbered message once, tells it in order, and writes the turn as omp's steps", async () => {
		const running = await run();
		const { client } = running;
		const first = await client.call({ type: "prompt", message: "Fix the build", submission: "m1" });
		expect(first.answer.success).toBe(true);
		// The status that first holds it comes before the answer to its prompt.
		const told = client.indexOf(tells("m1"));
		expect(told).toBeGreaterThanOrEqual(0);
		expect(told).toBeLessThan(first.at);

		const agent = running.agent();
		await client.next(entryOf("m1"));
		agent.emit({ type: "thinking", delta: "The build fails in one place." });
		agent.emit({ type: "text", delta: "Running the tests." });
		agent.emit({ type: "tool_start", call: "c1", tool: "bash", args: { command: "bun test" } });
		agent.emit({ type: "tool_output", call: "c1", delta: "1 fail\n" });
		agent.emit({ type: "tool_end", call: "c1", output: "1 fail", isError: true, exitCode: 1 });
		agent.emit({ type: "tool_start", call: "c2", tool: "edit", args: { path: "src/a.ts" } });
		const diff = "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-broken\n+fixed";
		agent.emit({
			type: "tool_end",
			call: "c2",
			output: "Changed src/a.ts",
			isError: false,
			changes: [{ path: "src/a.ts", kind: "update", diff }],
		});
		agent.emit({ type: "text", delta: "Fixed." });
		agent.emit({ type: "usage", contextTokens: 50_000, contextWindow: 200_000 });
		// A resend of the same number while it runs: the same answer, and nothing more.
		const again = await client.call({ type: "prompt", message: "Fix the build", submission: "m1" });
		expect(again.answer.success).toBe(true);
		agent.end();
		await client.next(frame => frame.type === "live" && frame.phase === "end");

		// The entry comes before the status that drops its number.
		const entry = client.indexOf(entryOf("m1"));
		expect(entry).toBeGreaterThan(told);
		expect(client.indexOf(drops("m1"), told + 1)).toBeGreaterThan(entry);
		expect(agent.prompts.map(input => input.text)).toEqual(["Fix the build"]);
		expect(running.store.taken.map(input => input.id)).toEqual(["m1"]);
		expect(running.messages()).toEqual([
			{ role: "user", text: "Fix the build", submission: "m1" },
			{ role: "assistant", text: "Running the tests.", stopReason: "toolUse" },
			{ role: "toolResult", text: "1 fail" },
			{ role: "assistant", text: "", stopReason: "toolUse" },
			{ role: "toolResult", text: "Changed src/a.ts" },
			{ role: "assistant", text: "Fixed.", stopReason: "stop" },
		]);
		// The cards of omp's own tools: the command's exit, the file's diff.
		const results = running.session.sessionManager
			.getBranch()
			.flatMap(item => (item.type === "message" && item.message.role === "toolResult" ? [item.message.details] : []));
		expect(results).toEqual([{ exitCode: 1 }, { perFileResults: [{ path: "src/a.ts", diff }] }]);
		const status = await client.call({ type: "get_status" });
		expect(status.answer.data).toMatchObject({ isStreaming: false, agent: "stand-in" });
		await running.state(state => state.agent === "stand-in" && state.status === "idle" && state.pid === process.pid);
	});

	it("steers a running turn where the agent can, and puts the words between the steps they came between", async () => {
		const running = await run();
		const { client } = running;
		await client.call({ type: "prompt", message: "Build it", submission: "m1" });
		const agent = running.agent();
		await client.next(entryOf("m1"));
		agent.emit({ type: "text", delta: "Starting." });
		await client.call({ type: "steer", message: "Use the fast path", submission: "m2" });
		await client.next(entryOf("m2"));
		agent.emit({ type: "text", delta: "Fast path it is." });
		agent.end();
		await client.next(frame => frame.type === "live" && frame.phase === "end");
		expect(agent.steers.map(input => input.id)).toEqual(["m2"]);
		expect(running.messages()).toEqual([
			{ role: "user", text: "Build it", submission: "m1" },
			{ role: "assistant", text: "Starting.", stopReason: "stop" },
			{ role: "user", text: "Use the fast path", submission: "m2" },
			{ role: "assistant", text: "Fast path it is.", stopReason: "stop" },
		]);
	});

	it("keeps what waits in line where the agent cannot steer: it can be changed or taken back, and goes after the turn", async () => {
		const running = await run({ standIn: { capabilities: { steer: false } } });
		const { client } = running;
		await client.call({ type: "prompt", message: "First", submission: "m1" });
		const agent = running.agent();
		await client.next(entryOf("m1"));
		await client.call({ type: "prompt", message: "Second", submission: "m2" });
		await client.call({ type: "follow_up", message: "Third", submission: "m3" });
		const waiting = await client.next(
			frame => frame.type === "status" && isRecord(frame.status) && Array.isArray(frame.status.steering),
		);
		expect(waiting).toBeDefined();
		const edited = await client.call({ type: "edit_queued_message", submission: "m2", message: "Second, changed" });
		expect(edited.answer.data).toEqual({ edited: true });
		const removed = await client.call({ type: "remove_waiting_message", submission: "m3" });
		expect(removed.answer.data).toEqual({ removed: true });
		// Taken back: it leaves `taken` without an entry.
		await client.next(drops("m3"), client.indexOf(tells("m3")));
		agent.emit({ type: "text", delta: "One." });
		agent.end();
		await client.next(entryOf("m2"));
		expect(agent.prompts.map(input => input.text)).toEqual(["First", "Second, changed"]);
		// Once the agent has it, it is no longer in line.
		const late = await client.call({ type: "edit_queued_message", submission: "m2", message: "Too late" });
		expect(late.answer.data).toEqual({ edited: false });
		agent.end();
		await client.next(frame => frame.type === "live" && frame.phase === "end");
		expect(running.messages().filter(message => message.role === "user")).toEqual([
			{ role: "user", text: "First", submission: "m1" },
			{ role: "user", text: "Second, changed", submission: "m2" },
		]);
	});

	it("stops the turn on abort and sends what waits with the user's next message", async () => {
		const running = await run({ standIn: { capabilities: { steer: false } } });
		const { client } = running;
		await client.call({ type: "prompt", message: "Long job", submission: "m1" });
		const agent = running.agent();
		await client.next(entryOf("m1"));
		agent.emit({ type: "text", delta: "Working" });
		agent.emit({ type: "tool_start", call: "c1", tool: "bash", args: { command: "sleep 100" } });
		await client.call({ type: "follow_up", message: "Then this", submission: "m2" });
		await client.call({ type: "abort" });
		await client.next(frame => frame.type === "live" && frame.phase === "end");
		expect(agent.prompts).toHaveLength(1);
		await client.call({ type: "prompt", message: "Now this", submission: "m3" });
		await client.next(entryOf("m2"));
		expect(agent.prompts.map(input => input.id)).toEqual(["m1", "m2"]);
		agent.end();
		await client.next(entryOf("m3"));
		expect(agent.prompts.map(input => input.id)).toEqual(["m1", "m2", "m3"]);
		const messages = running.messages();
		expect(messages.slice(0, 3)).toEqual([
			{ role: "user", text: "Long job", submission: "m1" },
			{ role: "assistant", text: "Working", stopReason: "aborted" },
			{ role: "toolResult", text: "(interrupted before it finished)" },
		]);
	});

	it("writes a message the program took before it ended, and sends again one it never took", async () => {
		const running = await run();
		const { client } = running;
		running.agent().dropsNextTold = true;
		await client.call({ type: "prompt", message: "Taken, then gone", submission: "m1" });
		await client.next(frame => frame.type === "notice");
		// The next message starts the program again; the conversation tells that the first one arrived.
		await client.call({ type: "prompt", message: "Next", submission: "m2" });
		await client.next(entryOf("m2"));
		expect(running.agents).toHaveLength(2);
		const second = running.agent();
		second.end();
		second.diesBeforeTaking = true;
		await client.call({ type: "prompt", message: "Never taken", submission: "m3" });
		await client.next(entryOf("m3"));
		expect(running.store.taken.map(input => input.id)).toEqual(["m1", "m2", "m3"]);
		expect(running.messages().filter(message => message.role === "user")).toEqual([
			{ role: "user", text: "Taken, then gone", submission: "m1" },
			{ role: "user", text: "Next", submission: "m2" },
			{ role: "user", text: "Never taken", submission: "m3" },
		]);
	});

	it("after its own restart, writes what the conversation took unnoted and takes no resend of it", async () => {
		const store = new StandInStore();
		const first = await run({ store });
		first.agent().dropsNextTold = true;
		await first.client.call({ type: "prompt", message: "Lost in the crash", submission: "m1" });
		await first.client.next(frame => frame.type === "notice");
		const file = first.session.sessionManager.getSessionFile();
		if (!file) throw new Error("The session keeps no file");
		await first.session.sessionManager.flush();
		for (const stop of stops.splice(0)) await stop();

		const second = await run({ store, file });
		// The app sends it again: the conversation has it, so it is written once and not sent.
		const again = await second.client.call({ type: "prompt", message: "Lost in the crash", submission: "m1" });
		expect(again.answer.success).toBe(true);
		expect(store.taken.map(input => input.id)).toEqual(["m1"]);
		expect(second.messages().filter(message => message.role === "user")).toEqual([
			{ role: "user", text: "Lost in the crash", submission: "m1" },
		]);
		expect(second.agent().conversation).toBe(first.agent().conversation);
	});

	it("puts questions and permissions to the user, and allows without asking in yolo", async () => {
		const running = await run();
		const { client } = running;
		await client.call({ type: "prompt", message: "Go", submission: "m1" });
		const agent = running.agent();
		agent.emit({
			type: "question",
			request: "q1",
			questions: [
				{
					id: "db",
					question: "Which database?",
					options: [{ label: "Postgres" }, { label: "SQLite" }],
					multiple: false,
					other: true,
					secret: false,
				},
			],
		});
		const form = await client.next(frame => frame.type === "extension_ui_request" && frame.method === "form_fields");
		client.send({ type: "extension_ui_response", id: form.id, data: { db: "SQLite", "db.other": "" } });
		agent.emit({ type: "permission", request: "p1", action: "command", title: "rm -rf build" });
		const select = await client.next(frame => frame.type === "extension_ui_request" && frame.method === "select");
		client.send({ type: "extension_ui_response", id: select.id, value: "Allow for this session" });
		await agent.answered(2);
		expect(agent.answers).toEqual([
			{ request: "q1", reply: { type: "answers", answers: { db: ["SQLite"] } } },
			{ request: "p1", reply: { type: "allow", always: true } },
		]);
		for (const stop of stops.splice(0)) await stop();

		const yolo = await run({ mode: { approval: "yolo", plan: false } });
		await yolo.client.call({ type: "prompt", message: "Go", submission: "m1" });
		yolo.agent().emit({ type: "permission", request: "p2", action: "edit", title: "src/a.ts" });
		expect(yolo.agent().answers).toEqual([{ request: "p2", reply: { type: "allow", always: false } }]);
	});

	it("stays readable with the reason when its program cannot start, and starts it with the next message", async () => {
		const running = await run({ failures: ["Stand-in is not installed"] });
		const { client } = running;
		const followed = client.frames.find(frame => frame.type === "response" && frame.command === "follow");
		expect(isRecord(followed?.data) && followed.data.status).toMatchObject({
			problem: "Stand-in is not installed",
			can: [],
			mode: { approval: "ask", plan: false },
		});
		await running.state(state => state.problem === "Stand-in is not installed");
		await client.call({ type: "prompt", message: "Now start", submission: "m1" });
		await client.next(entryOf("m1"));
		await client.next(frame => frame.type === "status" && isRecord(frame.status) && frame.status.problem === null);
		expect(running.agents).toHaveLength(1);
		// What the program can do now, as the apps offer it.
		const status = await client.next(frame => frame.type === "status" && isRecord(frame.status) && Array.isArray(frame.status.can));
		expect(isRecord(status.status) && status.status.can).toEqual(["approval"]);
	});

	it("offers the agent's models, efforts, commands and controls, and names the session", async () => {
		const running = await run();
		const { client } = running;
		const picker = await client.call({ type: "get_model_picker" });
		expect(picker.answer.data).toEqual({
			rows: [
				{ provider: "stand-in", id: "fast", name: "Fast", thinking: ["low", "high"], thinkingLevel: "low", current: true },
				{ provider: "stand-in", id: "deep", name: "Deep", thinking: ["medium", "xhigh"], thinkingLevel: "medium" },
			],
			recent: 0,
			total: 2,
		});
		const commands = await client.call({ type: "get_available_commands" });
		expect(commands.answer.data).toEqual({
			commands: [{ name: "review", description: "Review the changes", source: "custom" }],
		});
		const mode = await client.call({ type: "set_agent_mode", plan: true });
		expect(mode.answer.data).toEqual({ approval: "ask", plan: true });
		expect(running.agent().configured.at(-1)?.mode).toEqual({ approval: "ask", plan: true });
		const set = await client.call({ type: "set_model", provider: "stand-in", modelId: "deep", thinkingLevel: "xhigh" });
		expect(set.answer.success).toBe(true);
		expect(running.agent().configured.at(-1)).toMatchObject({ model: "deep", effort: "xhigh" });
		const refused = await client.call({ type: "set_thinking_level", level: "low" });
		expect(refused.answer.success).toBe(false);
		const named = await client.call({ type: "name_session", name: "Build fixes" });
		expect(named.answer.success).toBe(true);
		const status = await client.next(
			frame => frame.type === "status" && isRecord(frame.status) && frame.status.title === "Build fixes",
		);
		expect(status).toBeDefined();
	});
});
