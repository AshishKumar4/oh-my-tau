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
import {
	FileSessionStorage,
	type SessionStorageWriteOptions,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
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

	/** Sends `frames` in one write, as a client's backlog after a break goes out. */
	send(...frames: Frame[]): void {
		this.#socket.write(frames.map(frame => `${JSON.stringify(frame)}\n`).join(""));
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

/** A disk that takes nothing while `failing`, as a full one does: no line added, no file written whole. */
class FlakyDisk extends FileSessionStorage {
	failing = false;

	#check(): void {
		if (this.failing) throw new Error("No space left on device");
	}

	override writeLinesSync(path: string, lines: readonly string[], options?: SessionStorageWriteOptions): void {
		this.#check();
		super.writeLinesSync(path, lines, options);
	}

	override async writeTextAtomic(path: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		this.#check();
		await super.writeTextAtomic(path, content, options);
	}

	override async writeLinesAtomic(
		path: string,
		lines: readonly string[],
		options?: WriteTextAtomicOptions,
	): Promise<void> {
		this.#check();
		await super.writeLinesAtomic(path, lines, options);
	}

	override openWriter(path: string, options?: { flags?: "a" | "w"; onError?: (err: Error) => void }) {
		const writer = super.openWriter(path, options);
		const disk = this;
		return new Proxy(writer, {
			get(target, key) {
				if (key === "appendSync")
					return (line: string) => {
						disk.#check();
						target.appendSync!(line);
					};
				const value: unknown = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
	}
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

	/**
	 * A terminal session on `sessionManager`, serving its socket, answered by `script`; a request of its own to the
	 * provider (as an automatic compaction makes) goes to `baseUrl`.
	 */
	async function start(
		sessionManager: SessionManager,
		script: Script,
		settings: Record<string, unknown> = {},
		baseUrl?: string,
	) {
		const skillFile = home.join("skills", "wave", "SKILL.md");
		await Bun.write(skillFile, "---\nname: wave\ndescription: Waves\n---\nWave at the user.\n");
		const skill = {
			name: "wave",
			description: "Waves",
			filePath: skillFile,
			baseDir: home.join("skills", "wave"),
			source: "(test)",
		};
		const listed = getTestModel("anthropic", candidate => candidate.id === "claude-sonnet-4-5");
		const model = baseUrl === undefined ? listed : { ...listed, baseUrl };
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
			// A compaction's summary asks the same model.
			sideStreamFn: mock.stream,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, ...settings }),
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

	/** Enough of a conversation that a compaction has something to do: `count` messages of `words` words. */
	async function converse(client: Client, session: AgentSession, words = 20_000, count = 4): Promise<void> {
		for (let n = 0; n < count; n++) {
			await client.call({ type: "prompt", message: `${n} ${"word ".repeat(words)}`, submission: `c0${n}` });
			await client.next(entryOf(`c0${n}`));
			await until(() => !session.isStreaming, "the end of the turn");
		}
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
		expect(answer.data).toBeUndefined();
		const told = client.indexOf(tells("s1"));
		expect(told).toBeGreaterThan(-1);
		expect(told).toBeLessThan(at);
		expect(takenOf(client.frames[told]!)).toEqual([{ submission: "s1", text: "Hello" }]);

		// Sent again, as after a lost answer: the same answer, and nothing more is taken.
		const again = await client.call({ type: "steer", message: "Hello", submission: "s1" });
		expect(again.answer).toMatchObject({ success: true });
		expect(client.frames.slice(again.at).filter(tells("s1"))).toEqual([]);

		// A long one is told by its first line, cut short: the number is what counts.
		const long = `${"x".repeat(300)}\nThe second line`;
		await client.call({ type: "follow_up", message: long, submission: "s2" });
		expect(takenOf(client.frames[client.indexOf(tells("s2"))]!)).toContainEqual({
			submission: "s2",
			text: "x".repeat(200),
		});

		open();
		const entry = await client.next(entryOf("s1"));
		const gone = await client.next(dropped("s1"), told + 1);
		expect(client.frames.indexOf(entry)).toBeLessThan(client.frames.indexOf(gone));
		await client.next(entryOf("s2"));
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

	it("tells apart the same text twice and a photo alone; what begins with a slash goes without a number", async () => {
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

		// A command, a template or a skill, wherever the terminal reads one, has no number: a numbered one is refused,
		// and nothing of it runs.
		for (const message of ["/greet Bob", "/skill:wave now", "/new", "Please /skill:wave now", "  /skill:wave now"]) {
			const refused = await client.call({ type: "prompt", message, submission: "slash" });
			expect(refused.answer).toMatchObject({ success: false });
		}
		expect(client.frames.filter(tells("slash"))).toEqual([]);
		// Without a number it works as it always did.
		const before = client.frames.length;
		await client.call({ type: "prompt", message: "/greet Bob" });
		await client.next(frame => frame.type === "entry", before);
		await until(() => !session.isStreaming, "the end of the turn");
		await client.call({ type: "prompt", message: "/skill:wave now" });
		await until(
			() => session.sessionManager.getEntries().some(each => each.type === "custom_message"),
			"the skill's entry",
		);
		await until(() => !session.isStreaming, "the end of the turn");

		const users = session.sessionManager
			.getEntries()
			.flatMap(each => (each.type === "message" && each.message.role === "user" ? [each.message] : []));
		expect(users.map(user => user.submission)).toEqual(["a", "b", "p", undefined]);
		expect(JSON.stringify(users[3]!.content)).toContain("Say hello to Bob");
		expect(session.sessionManager.getEntries().find(each => each.type === "custom_message")).not.toHaveProperty(
			"submission",
		);
		// What was taken is what the client sent; a photo alone has no text.
		const items = client.frames.flatMap(frame => takenOf(frame) ?? []);
		expect(items).toContainEqual({ submission: "p", text: "" });
		// No provider sees the number.
		const sent = JSON.stringify(mock.calls.map(call => call.context.messages));
		expect(sent).toContain("Say hello to Bob");
		expect(sent).not.toContain('"submission"');
		client.close();
	}, 30_000);

	it("writes two equal messages that came in the same millisecond, each once", async () => {
		await setUp();
		const script = new Script();
		const { session } = await start(SessionManager.create(home.path(), home.path()), script);
		const { client } = await follower();
		const open = script.gate();
		await client.call({ type: "prompt", message: "Busy", submission: "m0" });
		await until(() => session.isStreaming, "the turn");

		// A client's backlog after a break: two equal messages, taken in the same millisecond.
		const now = spyOn(Date, "now").mockReturnValue(Date.now());
		try {
			client.send(
				{ id: "m1", type: "steer", message: "Same", submission: "m1" },
				{ id: "m2", type: "steer", message: "Same", submission: "m2" },
			);
			await client.next(frame => frame.type === "response" && frame.id === "m2");
		} finally {
			now.mockRestore();
		}
		open();
		await client.next(entryOf("m1"));
		await client.next(entryOf("m2"));
		await until(() => !session.isStreaming, "the end of the turn");
		const same = session.sessionManager
			.getEntries()
			.flatMap(each =>
				each.type === "message" && each.message.role === "user" && each.message.submission !== "m0"
					? [each.message.submission]
					: [],
			);
		expect(same).toEqual(["m1", "m2"]);
		client.close();
	}, 30_000);

	it("answers a message an interrupt sent after it reached first as cancelled, and never takes it", async () => {
		await setUp();
		const { session } = await start(SessionManager.create(home.path(), home.path()), new Script());
		const { client } = await follower();
		client.send({ id: "late", type: "prompt", message: "Too late", submission: "x" }, { id: "stop", type: "abort" });
		const answer = await client.next(frame => frame.type === "response" && frame.id === "late");
		expect(answer).toMatchObject({ success: true, data: { cancelled: true } });
		await client.next(frame => frame.type === "response" && frame.id === "stop");
		await Bun.sleep(300);
		expect(client.frames.filter(tells("x"))).toEqual([]);
		expect(client.frames.filter(entryOf("x"))).toEqual([]);

		// Never taken, so it can go again, and is taken then.
		await client.call({ type: "prompt", message: "Too late", submission: "x" });
		await client.next(entryOf("x"));
		await until(() => !session.isStreaming, "the end of the turn");
		client.close();
	}, 30_000);

	it("has a new session's first message on disk before it tells the client", async () => {
		await setUp();
		const script = new Script();
		const { session } = await start(SessionManager.create(home.path(), home.path()), script);
		const { client } = await follower();
		// The agent does not answer yet: nothing but the message makes the session's file.
		const open = script.gate();
		await client.call({ type: "prompt", message: "Keep me", submission: "d" });
		await client.next(entryOf("d"));
		await client.next(dropped("d"), client.indexOf(tells("d")) + 1);
		const file = session.sessionManager.getSessionFile()!;
		expect(await Bun.file(file).exists()).toBe(true);
		expect(await Bun.file(file).text()).toContain('"submission":"d"');
		open();
		await until(() => !session.isStreaming, "the end of the turn");
		client.close();
	}, 30_000);

	it("holds a message through a compaction before its turn", async () => {
		await setUp();
		const { session } = await start(SessionManager.create(home.path(), home.path()), new Script());
		const { client } = await follower();
		await converse(client, session);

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

	it("gives a message back to the terminal whose user stopped the compaction it waited for", async () => {
		await setUp();
		const script = new Script();
		// A compaction that asks the model for its summary, which does not come yet.
		const { session, mode, terminal, mock } = await start(SessionManager.create(home.path(), home.path()), script, {
			"compaction.methodOrder": ["soft"],
		});
		const { client } = await follower();
		await converse(client, session);

		// Each summary the compaction asks for takes a minute, unless it is stopped.
		const slow = () => ({ content: ["Summary"], delayMs: 60_000 });
		script.replies.push(slow, slow);
		const calls = mock.calls.length;
		const compacting = session.compact().catch(() => undefined);
		await until(() => mock.calls.length > calls, "the compaction's summary");
		const { at } = await client.call({ type: "prompt", message: "Not after all", submission: "c2" });
		expect(client.indexOf(tells("c2"))).toBeLessThan(at);
		// One without a number waits too, and is answered only once the session took it: it is none of 3c's business.
		client.send({ id: "unnumbered", type: "prompt", message: "Unnumbered" });

		// Esc at the terminal stops the compaction, and the numbered message that waited for it goes to the editor.
		terminal.press("escape");
		await compacting;
		const gone = await client.next(dropped("c2"), client.indexOf(tells("c2")) + 1);
		expect(client.frames.indexOf(gone)).toBeGreaterThan(at);
		await until(() => mode.composer.text().includes("Not after all"), "the message in the terminal's editor");
		await Bun.sleep(300);
		expect(client.frames.filter(entryOf("c2"))).toEqual([]);
		expect(JSON.stringify(mock.calls.slice(calls).map(call => call.context.messages))).not.toContain("Not after all");
		// The other goes on after the compaction, as it always did.
		await until(
			() => JSON.stringify(mock.calls.slice(calls).map(call => call.context.messages)).includes("Unnumbered"),
			"the unnumbered message at the model",
		);
		client.close();
	}, 30_000);

	it("gives a message back to the terminal whose user stopped the compaction that came by itself before its turn", async () => {
		await setUp();
		// The provider takes the compaction's request and never answers it.
		const asked = { count: 0 };
		await using provider = Bun.serve({
			port: 0,
			fetch: () => {
				asked.count++;
				return new Promise<Response>(() => {});
			},
		});
		const script = new Script();
		// A conversation below the threshold, which the next message takes over it: the session compacts before its turn.
		const { session, mode, terminal, mock } = await start(
			SessionManager.create(home.path(), home.path()),
			script,
			{
				"compaction.methodOrder": ["soft"],
				"compaction.enabled": true,
				"compaction.thresholdPercent": 10,
				"compaction.modelThresholdsEnabled": false,
				"compaction.keepRecentTokens": 1_000,
				// No summary prepared ahead in the background, nor while idle: the compaction blocks the turn.
				"compaction.asyncEnabled": false,
				"compaction.idleEnabled": false,
			},
			provider.url.origin,
		);
		spyOn(session.modelRegistry, "getApiKey").mockResolvedValue("test-key");
		const { client } = await follower();
		await converse(client, session, 6_000, 2);
		const calls = mock.calls.length;
		const message = `Not after all ${"word ".repeat(12_000)}`;
		const { at } = await client.call({ type: "prompt", message, submission: "c3" });
		await until(() => asked.count > 0 && session.isCompacting, "the compaction's request");

		terminal.press("escape");
		const gone = await client.next(dropped("c3"), client.indexOf(tells("c3")) + 1);
		expect(client.frames.indexOf(gone)).toBeGreaterThan(at);
		await until(() => mode.composer.text().includes("Not after all"), "the message in the terminal's editor");
		await until(() => !session.isStreaming && !session.isCompacting, "the end of the compaction");
		expect(client.frames.filter(entryOf("c3"))).toEqual([]);
		expect(JSON.stringify(mock.calls.slice(calls).map(call => call.context.messages))).not.toContain("Not after all");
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

	it("keeps a follow-up taken while it waits aside for a turn of another agent's message", async () => {
		await setUp();
		const script = new Script();
		const { session, mock } = await start(SessionManager.create(home.path(), home.path()), script);
		const { client } = await follower();
		script.gate();
		await client.call({ type: "prompt", message: "Busy", submission: "h0" });
		await until(() => session.isStreaming, "the turn");
		const { at } = await client.call({ type: "follow_up", message: "Then this", submission: "h1" });
		await session.deliverIrcMessage({ id: "i1", from: "peer", to: "me", body: "ping", ts: Date.now() });

		// The user stops the turn: the follow-up is held, and a turn answers the other agent with it put aside.
		const calls = mock.calls.length;
		await client.call({ type: "abort" });
		await until(() => mock.calls.length > calls, "the turn for the other agent");
		await until(() => !session.isStreaming, "the end of the turn for the other agent");
		await Bun.sleep(200);
		expect(client.frames.slice(at).filter(dropped("h1"))).toEqual([]);
		expect(session.taken.list().map(item => item.submission)).toEqual(["h1"]);

		// The next message lets it go on: written once, and only then out of the list.
		await client.call({ type: "prompt", message: "Go on", submission: "h2" });
		const entry = await client.next(entryOf("h1"));
		const gone = await client.next(dropped("h1"), at);
		expect(client.frames.indexOf(entry)).toBeLessThan(client.frames.indexOf(gone));
		client.close();
	}, 30_000);

	it("leaves out of a new conversation what the one before took and never wrote", async () => {
		await setUp();
		const script = new Script();
		const { session } = await start(SessionManager.create(home.path(), home.path()), script);
		const { client } = await follower();
		const first = session.sessionManager.getSessionFile()!;

		// A follow-up waits on the line, behind a turn that waits for the model, when the user starts a new conversation.
		script.gate();
		await client.call({ type: "prompt", message: "Busy", submission: "n0" });
		await client.next(entryOf("n0"));
		await client.call({ type: "follow_up", message: "Left behind", submission: "n1" });
		const renewed = client.frames.length;
		expect((await client.call({ type: "new_session" })).answer).toMatchObject({ success: true });
		const fresh = await client.next(frame => frame.type === "snapshot", renewed);
		expect(fresh).toMatchObject({ snapshot: { status: { taken: [] } } });
		await Bun.sleep(200);
		expect(client.frames.slice(client.frames.indexOf(fresh)).filter(tells("n1"))).toEqual([]);

		// The same as the user goes back to the first conversation.
		script.gate();
		await client.call({ type: "prompt", message: "Busy again", submission: "r0" });
		await client.next(entryOf("r0"));
		await client.call({ type: "follow_up", message: "Left behind too", submission: "r1" });
		const resumed = client.frames.length;
		expect((await client.call({ type: "switch_session", sessionPath: first })).answer).toMatchObject({
			success: true,
			data: { cancelled: false },
		});
		const back = await client.next(frame => frame.type === "snapshot", resumed);
		expect(back).toMatchObject({ snapshot: { status: { taken: [] } } });
		await Bun.sleep(200);
		expect(client.frames.slice(client.frames.indexOf(back)).filter(tells("r1"))).toEqual([]);
		expect(session.taken.list()).toEqual([]);
		client.close();
	}, 30_000);

	it("leaves out of a new conversation a message the one before took that was still on its way", async () => {
		await setUp();
		const { session } = await start(SessionManager.create(home.path(), home.path()), new Script());
		const { client } = await follower();
		await client.call({ type: "prompt", message: "First", submission: "w0" });
		await client.next(entryOf("w0"));
		await until(() => !session.isStreaming, "the end of the turn");

		// The next message waits for its credentials when the user starts a new conversation.
		const credentials = Promise.withResolvers<void>();
		const lookup = spyOn(session.modelRegistry, "getApiKey").mockImplementation(async () => {
			await credentials.promise;
			return "test-key";
		});
		await client.call({ type: "prompt", message: "On its way", submission: "w1" });
		await until(() => lookup.mock.calls.length > 0, "the credentials asked for");
		const renewed = client.frames.length;
		expect((await client.call({ type: "new_session" })).answer).toMatchObject({ success: true });
		const fresh = await client.next(frame => frame.type === "snapshot", renewed);
		expect(fresh).toMatchObject({ snapshot: { status: { taken: [] } } });
		credentials.resolve();
		await Bun.sleep(300);
		expect(client.frames.slice(client.frames.indexOf(fresh)).filter(tells("w1"))).toEqual([]);
		expect(session.taken.list()).toEqual([]);
		client.close();
	}, 30_000);

	it("knows a number another writer added to a conversation the session goes back to", async () => {
		await setUp();
		const { session } = await start(SessionManager.create(home.path(), home.path()), new Script());
		const { client } = await follower();
		await client.call({ type: "prompt", message: "In the first", submission: "f0" });
		await client.next(entryOf("f0"));
		await until(() => !session.isStreaming, "the end of the turn");
		const first = session.sessionManager.getSessionFile()!;
		expect((await client.call({ type: "new_session" })).answer).toMatchObject({ success: true });

		// Another terminal adds a numbered message to the first conversation meanwhile.
		const lines = (await Bun.file(first).text()).trimEnd().split("\n");
		const last = JSON.parse(lines.at(-1)!);
		const sent = JSON.parse(lines.find(line => line.includes('"submission":"f0"'))!);
		const foreign = {
			...sent,
			id: "0f0e1d2c",
			parentId: last.id,
			timestamp: new Date().toISOString(),
			message: { ...sent.message, content: [{ type: "text", text: "From elsewhere" }], submission: "x9" },
		};
		await Bun.write(first, `${[...lines, JSON.stringify(foreign)].join("\n")}\n`);
		expect((await client.call({ type: "switch_session", sessionPath: first })).answer).toMatchObject({
			success: true,
			data: { cancelled: false },
		});

		// Sent again with that number: the session has it, and takes it no more.
		const again = await client.call({ type: "prompt", message: "From elsewhere", submission: "x9" });
		expect(again.answer).toMatchObject({ success: true });
		await Bun.sleep(300);
		expect(client.frames.filter(tells("x9"))).toEqual([]);
		const numbered = session.sessionManager
			.getEntries()
			.filter(each => each.type === "message" && each.message.role === "user" && each.message.submission === "x9");
		expect(numbered).toHaveLength(1);
		client.close();
	}, 30_000);

	it("tells no numbers in a session without a file: it is an older one to the app", async () => {
		await setUp();
		const { session } = await start(SessionManager.inMemory(home.path()), new Script());
		const { client, snapshot } = await follower();
		expect(snapshot.status).not.toHaveProperty("taken");
		await client.call({ type: "prompt", message: "Unkept", submission: "u" });
		const entry = await client.next(
			frame => frame.type === "entry" && JSON.stringify(frame.entry).includes("Unkept"),
		);
		expect(submissionOfEntry(entry.entry as Frame)).toBeUndefined();
		await until(() => !session.isStreaming, "the end of the turn");
		expect(client.frames.filter(frame => takenOf(frame) !== undefined)).toEqual([]);
		// Nor does any other reader of entries or messages tell it.
		const id = (entry.entry as Frame).id;
		for (const command of [
			{ type: "get_entry", entryId: id },
			{ type: "get_entries" },
			{ type: "get_history_page" },
			{ type: "get_history_page", compact: true },
			{ type: "get_tree" },
			{ type: "get_messages" },
			{ type: "get_messages_page" },
		]) {
			const { answer } = await client.call(command);
			expect(answer).toMatchObject({ success: true });
			expect(JSON.stringify(answer)).toContain("Unkept");
			expect(JSON.stringify(answer)).not.toContain('"submission"');
		}
		client.close();
	}, 30_000);

	it("tells no numbers while the session's file cannot be written, and tells them again from a snapshot once it can", async () => {
		await setUp();
		const disk = new FlakyDisk();
		const script = new Script();
		const { session } = await start(SessionManager.create(home.path(), home.path(), disk), script);
		const { client } = await follower();
		await client.call({ type: "prompt", message: "Kept", submission: "k0" });
		await client.next(entryOf("k0"));
		await until(() => !session.isStreaming, "the end of the turn");

		// The disk is full when the next message is written: the app hears of it as of an older session.
		disk.failing = true;
		const open = script.gate();
		const from = client.frames.length;
		await client.call({ type: "prompt", message: "Not yet kept", submission: "k1" });
		const entry = await client.next(
			frame => frame.type === "entry" && JSON.stringify(frame.entry).includes("Not yet kept"),
			from,
		);
		expect(submissionOfEntry(entry.entry as Frame)).toBeUndefined();
		const older = await client.next(frame => frame.type === "snapshot", from);
		expect((older.snapshot as Frame).status).not.toHaveProperty("taken");
		expect(JSON.stringify(older)).not.toContain('"submission"');

		// It takes writes again: a snapshot tells the numbers, the one written meanwhile among them.
		disk.failing = false;
		open();
		const again = await client.next(
			frame =>
				frame.type === "snapshot" &&
				takenOf({ type: "status", status: (frame.snapshot as Frame).status }) !== undefined,
			client.frames.indexOf(older) + 1,
		);
		expect(again).toMatchObject({ snapshot: { status: { taken: [] } } });
		expect(((again.snapshot as Frame).entries as Frame[]).some(each => submissionOfEntry(each) === "k1")).toBe(true);
		expect(await Bun.file(session.sessionManager.getSessionFile()!).text()).toContain('"submission":"k1"');
		client.close();
	}, 30_000);

	it("tells no recovery of a file that a move did not write", async () => {
		await setUp();
		const disk = new FlakyDisk();
		const { session } = await start(SessionManager.create(home.path(), home.path(), disk), new Script());
		const { client } = await follower();
		await client.call({ type: "prompt", message: "Kept", submission: "m0" });
		await client.next(entryOf("m0"));
		await until(() => !session.isStreaming, "the end of the turn");

		// The disk is full: the app hears of an older session.
		disk.failing = true;
		const from = client.frames.length;
		await client.call({ type: "prompt", message: "Not yet kept", submission: "m1" });
		const older = await client.next(frame => frame.type === "snapshot", from);
		await until(() => !session.isStreaming, "the end of the turn");
		// The session moves, and its file cannot be written there either.
		const elsewhere = home.join("elsewhere");
		await Bun.write(home.join("elsewhere", ".keep"), "");
		await session.moveSession(elsewhere).catch(() => undefined);
		await Bun.sleep(300);
		const after = client.frames.slice(client.frames.indexOf(older));
		expect(after.filter(frame => JSON.stringify(frame).includes('"submission"'))).toEqual([]);
		expect(after.filter(frame => takenOf(frame) !== undefined)).toEqual([]);

		// Once a write lands, a snapshot tells the numbers again.
		disk.failing = false;
		const back = client.frames.length;
		await client.call({ type: "prompt", message: "Kept again", submission: "m2" });
		const told = await client.next(
			frame =>
				frame.type === "snapshot" &&
				takenOf({ type: "status", status: (frame.snapshot as Frame).status }) !== undefined,
			back,
		);
		expect(JSON.stringify(told)).toContain('"submission"');
		client.close();
	}, 30_000);

	it("keeps the number of a message in line when the conversation forks", async () => {
		await setUp();
		const script = new Script();
		const { session } = await start(SessionManager.create(home.path(), home.path()), script);
		const { client } = await follower();
		script.gate();
		await client.call({ type: "prompt", message: "Busy", submission: "k0" });
		await client.next(entryOf("k0"));
		await client.call({ type: "follow_up", message: "After the fork", submission: "k1" });
		// The user stops the turn: the follow-up waits in line for the next message.
		await client.call({ type: "abort" });
		await until(() => !session.isStreaming, "the end of the turn");
		expect(session.getQueuedMessages().followUp).toHaveLength(1);

		const before = session.sessionManager.getSessionId();
		const from = client.frames.length;
		expect((await client.call({ type: "fork" })).answer).toMatchObject({ success: true });
		expect(session.sessionManager.getSessionId()).not.toBe(before);
		const forked = await client.next(frame => frame.type === "snapshot", from);
		expect(forked).toMatchObject({ snapshot: { status: { taken: [{ submission: "k1" }] } } });
		// Sent again in the fork: the fork has it, and takes it no more.
		await client.call({ type: "follow_up", message: "After the fork", submission: "k1" });
		expect(session.getQueuedMessages().followUp).toHaveLength(1);

		await client.call({ type: "prompt", message: "Go on", submission: "k2" });
		await client.next(entryOf("k1"));
		await until(() => !session.isStreaming, "the end of the turn");
		const numbered = session.sessionManager
			.getEntries()
			.filter(each => each.type === "message" && each.message.role === "user" && each.message.submission === "k1");
		expect(numbered).toHaveLength(1);
		client.close();
	}, 30_000);

	it("tells the messages in line whole, as before 3c", async () => {
		await setUp();
		const script = new Script();
		const { session } = await start(SessionManager.create(home.path(), home.path()), script);
		const { client } = await follower();
		script.gate();
		await client.call({ type: "prompt", message: "Busy", submission: "l0" });
		await client.next(entryOf("l0"));
		// What an app without numbers sent, compared by its whole text.
		const whole = `${"y".repeat(300)}\nand a second line`;
		await client.call({ type: "follow_up", message: whole });
		await client.call({ type: "follow_up", message: "Numbered", submission: "l1" });
		const told = await client.next(
			frame =>
				frame.type === "status" &&
				isRecord(frame.status) &&
				Array.isArray(frame.status.followUp) &&
				frame.status.followUp.length === 2,
		);
		expect(told).toMatchObject({ status: { followUp: [whole, "Numbered"] } });
		const again = await follower();
		expect(again.snapshot).toMatchObject({ status: { followUp: [whole, "Numbered"] } });
		expect(session.getQueuedMessages().followUp).toHaveLength(2);
		client.close();
		again.client.close();
	}, 30_000);

	it("keeps a snapshot within the frame, however long the messages in line", async () => {
		await setUp();
		const script = new Script();
		const { session } = await start(SessionManager.create(home.path(), home.path()), script);
		const first = await follower();
		script.gate();
		await first.client.call({ type: "prompt", message: "Busy", submission: "q0" });
		await first.client.next(entryOf("q0"));
		const long = (n: number) => `${n} ${"x".repeat(600_000)}`;
		await first.client.call({ type: "follow_up", message: long(1), submission: "q1" });
		await first.client.call({ type: "follow_up", message: long(2), submission: "q2" });
		await until(() => session.getQueuedMessages().followUp.length === 2, "the two in line");

		// A client that comes now gets a snapshot: the line does not fit beside the rest, and is left out, as it would
		// not have come before either; what was taken does, by its labels.
		const second = await follower();
		expect(second.snapshot).toMatchObject({
			status: {
				taken: [
					{ submission: "q1", text: long(1).slice(0, 200) },
					{ submission: "q2", text: long(2).slice(0, 200) },
				],
			},
		});
		expect(second.snapshot.status).not.toHaveProperty("followUp");
		first.client.close();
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
		expect(client.frames.filter(entryOf("e"))).toEqual([]);

		// Sent again with the same number, it is taken again: nothing has it.
		mode.composer.setText("");
		await client.call({ type: "prompt", message: "Never mind", submission: "e" });
		await client.next(entryOf("e"));
		client.close();
	}, 30_000);

	it("knows a written message after the session started again", async () => {
		await setUp();
		const script = new Script();
		const manager = SessionManager.create(home.path(), home.path());
		const { session } = await start(manager, script);
		const { client } = await follower();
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
		expect(back.client.frames.filter(tells("r"))).toEqual([]);
		const users = restarted.session.sessionManager
			.getEntries()
			.filter(each => each.type === "message" && each.message.role === "user");
		expect(users).toHaveLength(1);
		back.client.close();
	}, 30_000);
});
