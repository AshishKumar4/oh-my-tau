/**
 * CONTRACT 3c from outside: a client numbers its messages (`submission`), a live terminal session takes each once,
 * tells what it took and has not written yet in `taken`, and writes the number on the entry. The real InteractiveMode
 * on an in-memory terminal, its real input loop, a scripted model, and an RPC client on the session's own socket.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as os from "node:os";
import { createConnection, type Socket } from "node:net";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { sessionEndpoint } from "@oh-my-pi/pi-coding-agent/remote/session-endpoint";
import { SessionServer } from "@oh-my-pi/pi-coding-agent/remote/session-server";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "../../src/ui/theme/service";
import { until } from "../home/lab";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { createModeTerminal, type ModeTerminal } from "../helpers/mode-terminal";
import { getTestModel } from "../helpers/model-fixtures";

type Frame = Record<string, unknown>;

/** A 1x1 PNG. */
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/** An RPC client on the session's socket, which keeps every frame in the order it came. */
class Client {
	readonly frames: Frame[] = [];
	readonly #socket: Socket;
	#wake = Promise.withResolvers<void>();
	#calls = 0;

	constructor() {
		this.#socket = createConnection(sessionEndpoint(process.pid));
		let buffered = "";
		this.#socket.on("data", chunk => {
			buffered += chunk.toString();
			const lines = buffered.split("\n");
			buffered = lines.pop()!;
			for (const line of lines) this.frames.push(JSON.parse(line));
			this.#wake.resolve();
			this.#wake = Promise.withResolvers<void>();
		});
	}

	send(frame: Frame): void {
		this.#socket.write(`${JSON.stringify(frame)}\n`);
	}

	async next(matches: (frame: Frame) => boolean, from = 0): Promise<Frame> {
		const deadline = Date.now() + 10_000;
		for (;;) {
			const found = this.frames.slice(from).find(matches);
			if (found) return found;
			if (Date.now() > deadline) throw new Error(`No such frame; got ${JSON.stringify(this.frames.slice(-6))}`);
			await Promise.race([this.#wake.promise, Bun.sleep(200)]);
		}
	}

	/** Sends `command` and waits for its answer; `at` is where the answer stands among the frames. */
	async call(command: Frame): Promise<{ answer: Frame; at: number }> {
		const id = `call-${++this.#calls}`;
		this.send({ id, ...command });
		const answer = await this.next(frame => frame.type === "response" && frame.id === id);
		return { answer, at: this.frames.indexOf(answer) };
	}

	/** Where the first frame after `from` that `matches` stands; -1 for none. */
	indexOf(matches: (frame: Frame) => boolean, from = 0): number {
		const at = this.frames.slice(from).findIndex(matches);
		return at === -1 ? -1 : from + at;
	}

	close(): void {
		this.#socket.destroy();
	}
}

/** The `taken` of a status frame, or undefined when it does not tell it. */
function takenOf(frame: Frame): { submission: string; text: string }[] | undefined {
	const status = frame.type === "status" ? frame.status : undefined;
	return isRecord(status) && Array.isArray(status.taken) ? status.taken : undefined;
}

const tells = (submission: string) => (frame: Frame) =>
	takenOf(frame)?.some(item => item.submission === submission) === true;
const dropped = (submission: string) => (frame: Frame) =>
	takenOf(frame) !== undefined && !takenOf(frame)!.some(item => item.submission === submission);
const entryOf = (submission: string) => (frame: Frame) =>
	frame.type === "entry" && isRecord(frame.entry) && submissionOfEntry(frame.entry) === submission;

function submissionOfEntry(entry: Frame): unknown {
	return isRecord(entry.message) && entry.message.submission !== undefined
		? entry.message.submission
		: entry.submission;
}

/** A scripted model: each call takes the next reply, or answers "Answer" when none waits. */
class Script {
	readonly replies: (() => MockResponse | Promise<MockResponse>)[] = [];

	/** The next call waits until the returned function is called. */
	gate(content = "Answer"): () => void {
		const { promise, resolve } = Promise.withResolvers<void>();
		this.replies.push(async () => {
			await promise;
			return { content: [content] };
		});
		return resolve;
	}
}

describe.skipIf(process.platform === "win32")("numbered messages of a live terminal session", () => {
	let home: TempDir;
	let homedir: { mockRestore(): void };
	let authStorage: AuthStorage;
	const running: { mode: InteractiveMode; session: AgentSession; terminal: ModeTerminal }[] = [];

	/** A terminal session on `sessionManager`, serving its socket, answered by `script`. */
	async function start(sessionManager: SessionManager, script: Script) {
		const skillFile = home.join("skills", "wave", "SKILL.md");
		await Bun.write(skillFile, "---\nname: wave\ndescription: Waves\n---\nWave at the user.\n");
		const skill = {
			name: "wave",
			description: "Waves",
			filePath: skillFile,
			baseDir: home.join("skills", "wave"),
			source: "(test)",
		};
		const model = getTestModel("anthropic", candidate => candidate.id === "claude-sonnet-4-5");
		const mock = createMockModel({
			id: model.id,
			provider: model.provider,
			handler: () => (script.replies.shift() ?? (() => ({ content: ["Answer"] })))(),
		});
		authStorage.keys.setRuntime(model.provider, "test-key");
		const session = new AgentSession({
			agent: new Agent({
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: mock.stream,
				// What a provider gets, as `sdk.ts` builds it.
				convertToLlm: (messages, reader) => convertToLlm(messages, reader),
			}),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage),
			promptTemplates: [{ name: "greet", description: "Greets", content: "Say hello to $1", source: "(test)" }],
			skills: [skill],
		});
		const terminal = createModeTerminal();
		const mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, terminal.frame);
		await mode.init();
		const server = new SessionServer(mode);
		mode.sessionServer = server;
		session.addDisposer(() => server.stop());
		await server.start();
		void (async () => {
			for (;;) await submitInteractiveInput(mode, session, await mode.getUserInput());
		})();
		running.push({ mode, session, terminal });
		return { mode, session, terminal, mock };
	}

	async function stop(): Promise<void> {
		for (const { mode, session, terminal } of running.splice(0)) {
			mode.stop();
			await session.dispose();
			terminal.dispose();
		}
	}

	/** A client that follows the session: its snapshot's `taken` is its first status. */
	async function follower(): Promise<{ client: Client; snapshot: Frame }> {
		const client = new Client();
		await client.next(frame => frame.type === "ready");
		const { answer } = await client.call({ type: "follow" });
		return { client, snapshot: answer.data as Frame };
	}

	async function setUp() {
		initTheme();
		resetSettingsForTest();
		home = TempDir.createSync("@pi-remote-submission-");
		homedir = spyOn(os, "homedir").mockReturnValue(home.path());
		await Settings.init({ inMemory: true, cwd: home.path() });
		authStorage = createInMemoryAuthStorage();
	}

	afterEach(async () => {
		await stop();
		authStorage.close();
		homedir.mockRestore();
		home.removeSync();
		resetSettingsForTest();
	});

	it("takes a message once, tells it before the answer, and drops it after its entry", async () => {
		await setUp();
		const script = new Script();
		const { session } = await start(SessionManager.create(home.path(), home.path()), script);
		const { client, snapshot } = await follower();
		expect(snapshot).toMatchObject({ status: { taken: [] } });

		// The agent is busy with another message: this one waits on the line, taken.
		const open = script.gate();
		await client.call({ type: "prompt", message: "First", submission: "s0" });
		await until(() => session.isStreaming, "the turn");
		const { answer, at } = await client.call({ type: "steer", message: "Hello", submission: "s1" });
		expect(answer).toMatchObject({ success: true });
		const told = client.indexOf(tells("s1"));
		expect(told).toBeGreaterThan(-1);
		expect(told).toBeLessThan(at);
		expect(takenOf(client.frames[told]!)).toEqual([{ submission: "s1", text: "Hello" }]);

		// Sent again, as after a lost answer: the same answer, and nothing more is taken.
		const again = await client.call({ type: "steer", message: "Hello", submission: "s1" });
		expect(again.answer).toMatchObject({ success: true });
		expect(client.frames.slice(again.at).some(tells("s1"))).toBe(false);

		open();
		const entry = await client.next(entryOf("s1"));
		const gone = await client.next(dropped("s1"), told + 1);
		expect(client.frames.indexOf(entry)).toBeLessThan(client.frames.indexOf(gone));
		await until(() => !session.isStreaming, "the end of the turn");

		// Once written, a resend is still known.
		const late = await client.call({ type: "prompt", message: "Hello", submission: "s1" });
		expect(late.answer).toMatchObject({ success: true });
		await Bun.sleep(200);
		const written = session.sessionManager
			.getEntries()
			.filter(each => each.type === "message" && each.message.role === "user" && each.message.submission === "s1");
		expect(written).toHaveLength(1);
		client.close();
	}, 30_000);

	it("tells apart the same text twice, a photo alone, and a template", async () => {
		await setUp();
		const script = new Script();
		const { session, mock } = await start(SessionManager.create(home.path(), home.path()), script);
		const { client } = await follower();
		const send = async (frame: Frame) => {
			const submission = String(frame.submission);
			const { at } = await client.call({ type: "prompt", ...frame });
			const told = client.indexOf(tells(submission));
			expect(told).toBeLessThan(at);
			const entry = client.frames.indexOf(await client.next(entryOf(submission)));
			expect(entry).toBeLessThan(client.frames.indexOf(await client.next(dropped(submission), told + 1)));
			await until(() => !session.isStreaming, "the end of the turn");
		};
		await send({ message: "Again", submission: "a" });
		await send({ message: "Again", submission: "b" });
		await send({ message: "", images: [{ type: "image", data: PIXEL, mimeType: "image/png" }], submission: "p" });
		await send({ message: "/greet Bob", submission: "t" });
		await send({ message: "/skill:wave now", submission: "k" });

		const users = session.sessionManager
			.getEntries()
			.flatMap(each => (each.type === "message" && each.message.role === "user" ? [each.message] : []));
		expect(users.map(user => user.submission)).toEqual(["a", "b", "p", "t"]);
		expect(JSON.stringify(users[3]!.content)).toContain("Say hello to Bob");
		// A skill is a custom message: its entry carries the number itself.
		const invoked = session.sessionManager.getEntries().find(each => each.type === "custom_message");
		expect(invoked).toMatchObject({ type: "custom_message", submission: "k" });
		// What was taken is what the client sent; a photo alone has no text.
		const items = client.frames.flatMap(frame => takenOf(frame) ?? []);
		expect(items).toContainEqual({ submission: "p", text: "" });
		expect(items).toContainEqual({ submission: "t", text: "/greet Bob" });
		expect(items).toContainEqual({ submission: "k", text: "/skill:wave now" });
		expect(client.frames.find(entryOf("k"))).toMatchObject({
			entry: { customType: "skill-prompt", submission: "k" },
		});
		// No provider sees the number.
		const sent = JSON.stringify(mock.calls.map(call => call.context.messages));
		expect(sent).toContain("Say hello to Bob");
		expect(sent).not.toContain('"submission"');
		client.close();
	}, 30_000);

	it("holds a message through a compaction before its turn", async () => {
		await setUp();
		const { session } = await start(SessionManager.create(home.path(), home.path()), new Script());
		const { client } = await follower();
		// Enough of a conversation that a compaction has something to do.
		for (const n of [0, 1, 2, 3]) {
			await client.call({ type: "prompt", message: `${n} ${"word ".repeat(20_000)}`, submission: `c0${n}` });
			await client.next(entryOf(`c0${n}`));
			await until(() => !session.isStreaming, "the end of the turn");
		}

		// The session compacts; a message comes meanwhile and waits for it.
		const compacting = session.compact();
		await until(() => session.isCompacting, "the compaction");
		const { at } = await client.call({ type: "prompt", message: "After the compaction", submission: "c1" });
		expect(client.indexOf(tells("c1"))).toBeLessThan(at);
		await compacting;
		const entry = await client.next(entryOf("c1"));
		const gone = await client.next(dropped("c1"), client.indexOf(tells("c1")) + 1);
		expect(client.frames.indexOf(entry)).toBeLessThan(client.frames.indexOf(gone));
		expect(session.sessionManager.getEntries().some(each => each.type === "compaction")).toBe(true);
		client.close();
	}, 30_000);

	it("keeps a taken message across a break of the client, until its entry", async () => {
		await setUp();
		const script = new Script();
		const { session } = await start(SessionManager.create(home.path(), home.path()), script);
		const first = await follower();
		const open = script.gate();
		await first.client.call({ type: "prompt", message: "Busy", submission: "b0" });
		await until(() => session.isStreaming, "the turn");
		await first.client.call({ type: "follow_up", message: "While away", submission: "b1" });

		// The client loses its connection and comes back: the message is taken, not written.
		first.client.close();
		const second = await follower();
		expect(second.snapshot).toMatchObject({ status: { taken: [{ submission: "b1", text: "While away" }] } });
		expect(JSON.stringify(second.snapshot.entries)).not.toContain("While away");
		// Sent again after the break: the same answer, taken once.
		expect(
			(await second.client.call({ type: "follow_up", message: "While away", submission: "b1" })).answer,
		).toMatchObject({
			success: true,
		});

		open();
		const entry = await second.client.next(entryOf("b1"));
		const gone = await second.client.next(dropped("b1"));
		expect(second.client.frames.indexOf(entry)).toBeLessThan(second.client.frames.indexOf(gone));
		await until(() => !session.isStreaming, "the end of the turn");
		const written = session.sessionManager
			.getEntries()
			.filter(each => each.type === "message" && each.message.role === "user" && each.message.submission === "b1");
		expect(written).toHaveLength(1);
		second.client.close();
	}, 30_000);

	it("lets a message go that the user takes back at the terminal, after its answer, and takes it again", async () => {
		await setUp();
		const script = new Script();
		const { session, mode, terminal } = await start(SessionManager.create(home.path(), home.path()), script);
		const { client } = await follower();
		script.gate();
		await client.call({ type: "prompt", message: "Working", submission: "w" });
		await until(() => session.isStreaming, "the turn");
		const { at } = await client.call({ type: "steer", message: "Never mind", submission: "e" });
		await until(() => session.getQueuedMessages().steering.length === 1, "the queued message");

		// Esc at the terminal: the turn stops and the queued message goes back to the terminal's editor.
		terminal.press("escape");
		const gone = await client.next(dropped("e"), client.indexOf(tells("e")) + 1);
		expect(client.frames.indexOf(gone)).toBeGreaterThan(at);
		await until(() => mode.composer.text().includes("Never mind"), "the message in the terminal's editor");
		await until(() => !session.isStreaming, "the end of the turn");
		expect(client.frames.some(entryOf("e"))).toBe(false);

		// Sent again with the same number, it is taken again: nothing has it.
		mode.composer.setText("");
		await client.call({ type: "prompt", message: "Never mind", submission: "e" });
		await client.next(entryOf("e"));
		client.close();
	}, 30_000);

	it("runs a command once, and knows a written message after the session started again", async () => {
		await setUp();
		const script = new Script();
		const manager = SessionManager.create(home.path(), home.path());
		const { session } = await start(manager, script);
		const { client } = await follower();

		// A command makes no entry and is never taken; sent again, it does not run again.
		const before = session.sessionManager.getSessionId();
		const command = await client.call({ type: "prompt", message: "/new", submission: "n" });
		expect(command.answer).toMatchObject({ success: true, data: { agentInvoked: false } });
		const after = session.sessionManager.getSessionId();
		expect(after).not.toBe(before);
		expect((await client.call({ type: "prompt", message: "/new", submission: "n" })).answer).toMatchObject({
			data: { agentInvoked: false },
		});
		expect(session.sessionManager.getSessionId()).toBe(after);
		expect(client.frames.some(tells("n"))).toBe(false);

		await client.call({ type: "prompt", message: "Written", submission: "r" });
		await client.next(entryOf("r"));
		await until(() => !session.isStreaming, "the end of the turn");
		const file = session.sessionManager.getSessionFile()!;
		client.close();
		await stop();

		// The same conversation in a session started again: what it has written is known, and not taken again.
		const restarted = await start(await SessionManager.open(file), new Script());
		const back = await follower();
		expect(back.snapshot).toMatchObject({ status: { taken: [] } });
		const resend = await back.client.call({ type: "prompt", message: "Written", submission: "r" });
		expect(resend.answer).toMatchObject({ success: true });
		await Bun.sleep(300);
		expect(back.client.frames.some(tells("r"))).toBe(false);
		const users = restarted.session.sessionManager
			.getEntries()
			.filter(each => each.type === "message" && each.message.role === "user");
		expect(users).toHaveLength(1);
		back.client.close();
	}, 30_000);
});
