/**
 * A remote client beside a live terminal session: the real InteractiveMode on an in-memory terminal, its real
 * input loop, and an RPC client on the session's own socket.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import { createConnection, type Socket } from "node:net";
import * as os from "node:os";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import type { MeshPeer } from "@oh-my-pi/pi-coding-agent/irc/mesh-protocol";
import { OpenSession } from "@oh-my-pi/pi-coding-agent/remote/open-session";
import { sessionEndpoint } from "@oh-my-pi/pi-coding-agent/remote/session-endpoint";
import { SessionServer } from "@oh-my-pi/pi-coding-agent/remote/session-server";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "../../src/ui/theme/service";
import { until } from "../home/lab";
import { longConversation, readsOf } from "./conversations";
import { linkTo } from "./wire";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { createModeTerminal, type ModeTerminal } from "../helpers/mode-terminal";
import { getTestModel } from "../helpers/model-fixtures";

type Frame = Record<string, unknown>;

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
		for (;;) {
			const found = this.frames.slice(from).find(matches);
			if (found) return found;
			await this.#wake.promise;
		}
	}

	async call(command: Frame): Promise<Frame> {
		const id = `call-${++this.#calls}`;
		this.send({ id, ...command });
		return this.next(frame => frame.type === "response" && frame.id === id);
	}

	close(): void {
		this.#socket.destroy();
	}
}

const isDialog = (method: string) => (frame: Frame) => frame.type === "extension_ui_request" && frame.method === method;

/**
 * A session's socket that answers the hub's link as a terminal session does, from `snapshot`, its transcript `file`:
 * what else it is asked it keeps in `asked` and answers `{}`, and `tell` says something more on every connection. A
 * snapshot that is a string is the error it answers a follow with.
 */
async function fakeSession(pid: number, snapshot: Frame | string, file: string | null) {
	const asked: Frame[] = [];
	const sockets = new Set<Socket>();
	const server = net.createServer(socket => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		let buffered = "";
		socket.on("data", chunk => {
			buffered += chunk.toString();
			const lines = buffered.split("\n");
			buffered = lines.pop()!;
			for (const line of lines.filter(Boolean)) {
				const request = JSON.parse(line) as Frame;
				const answer = (data: unknown) =>
					socket.write(
						`${JSON.stringify({ id: request.id, type: "response", command: request.type, success: true, data })}\n`,
					);
				if (request.type === "follow" && typeof snapshot === "string")
					socket.write(
						`${JSON.stringify({ type: "response", command: "follow", success: false, error: snapshot })}\n`,
					);
				else if (request.type === "follow") answer(snapshot);
				else if (request.type === "get_status")
					answer({
						sessionId: typeof snapshot === "string" ? undefined : (snapshot.status as Frame).sessionId,
						sessionFile: file,
						cwd: "/",
					});
				else if (request.type === "negotiate_protocol") answer({ protocolVersion: 2 });
				else if (request.type === "set_form_dialog") answer({ format: request.format });
				else {
					asked.push(request);
					if (request.id !== undefined) answer({});
				}
			}
		});
	});
	await new Promise<void>(resolve => server.listen(sessionEndpoint(pid), resolve));
	return {
		asked,
		tell(frame: Frame) {
			for (const socket of sockets) socket.write(`${JSON.stringify(frame)}\n`);
		},
		close: () => new Promise<void>(resolve => server.close(() => resolve())),
	};
}

describe.skipIf(process.platform === "win32")("remote client of a live terminal session", () => {
	let home: TempDir;
	let homedir: ReturnType<typeof spyOn>;
	let authStorage: AuthStorage;
	let terminal: ModeTerminal;
	let session: AgentSession;
	let jobs: AsyncJobManager;
	let mode: InteractiveMode;

	beforeEach(async () => {
		initTheme();
		resetSettingsForTest();
		home = TempDir.createSync("@pi-remote-");
		homedir = spyOn(os, "homedir").mockReturnValue(home.path());
		const cwd = home.path();
		await Settings.init({ inMemory: true, cwd });
		const settings = Settings.isolated({ "compaction.enabled": false });
		authStorage = createInMemoryAuthStorage();
		// Replies carry a listed model's name, so the session can be reopened with it.
		const model = getTestModel("anthropic", candidate => candidate.id === "claude-sonnet-4-5");
		const mock = createMockModel({
			id: model.id,
			provider: model.provider,
			responses: [{ content: [{ type: "thinking", thinking: "Short and plain" }, "First answer"] }],
		});
		authStorage.keys.setRuntime(model.provider, "test-key");
		session = new AgentSession({
			agent: new Agent({
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: mock.stream,
			}),
			sessionManager: SessionManager.create(cwd, cwd),
			settings,
			modelRegistry: new ModelRegistry(authStorage),
			asyncJobManager: (jobs = new AsyncJobManager({})),
		});
		terminal = createModeTerminal();
		mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, terminal.frame);
		await mode.init();
		const server = new SessionServer(mode);
		mode.sessionServer = server;
		session.addDisposer(() => server.stop());
		await server.start();
		void (async () => {
			for (;;) await submitInteractiveInput(mode, session, await mode.getUserInput());
		})();
	});

	afterEach(async () => {
		mode.stop();
		await session.dispose();
		terminal.dispose();
		authStorage.close();
		homedir.mockRestore();
		home.removeSync();
		resetSettingsForTest();
	});

	it("prompts, answers a form, follows a session change, and loses its socket with the session", async () => {
		const client = new Client();
		await client.next(frame => frame.type === "ready");
		await client.call({ type: "negotiate_protocol", protocolVersion: 2 });
		await client.call({ type: "set_form_dialog", format: "fields" });

		// A prompt runs as the terminal's own and leaves the draft in its composer alone.
		mode.composer.setText("half-typed draft");
		expect(await client.call({ type: "prompt", message: "From the phone" })).toMatchObject({ success: true });
		const reply = await client.next(
			frame => frame.type === "message_end" && isRecord(frame.message) && frame.message.role === "assistant",
		);
		expect(JSON.stringify(reply)).toContain("First answer");
		await terminal.waitFor(screen => screen.join("\n").includes("First answer"));
		expect(terminal.text()).toContain("From the phone");
		expect(mode.composer.text()).toBe("half-typed draft");

		// The terminal's form reaches every client whole; the first fitting answer closes it everywhere.
		const answered = mode
			.getToolUIContext()
			?.formDialog?.(
				'<form><p>Which database?</p><label><input type="radio" name="db" value="pg"> Postgres</label><label><input type="radio" name="db" value="sqlite"> SQLite</label></form>',
			);
		const form = await client.next(isDialog("form_fields"));
		expect(JSON.stringify(form.form)).toContain("Which database?");
		const late = new Client();
		const lateForm = await late.next(isDialog("form"));
		client.send({ type: "extension_ui_response", id: form.id, data: { unknown: "pg" } });
		const again = await client.next(frame => isDialog("form_fields")(frame) && frame.id !== form.id);
		client.send({ type: "extension_ui_response", id: again.id, data: { db: "pg" } });
		expect(await answered).toEqual({ data: { db: "pg" } });
		expect(await late.next(isDialog("cancel"))).toMatchObject({ targetId: lateForm.id });
		late.close();

		// A session change runs in the terminal, and the client hears of it.
		const before = session.sessionManager.getSessionId();
		expect(await client.call({ type: "new_session" })).toMatchObject({ success: true, data: { cancelled: false } });
		expect(session.sessionManager.getSessionId()).not.toBe(before);
		await client.next(
			frame => frame.type === "session_info_update" && frame.sessionId === session.sessionManager.getSessionId(),
		);
		expect(await client.call({ type: "switch_session", sessionId: before })).toMatchObject({
			data: { cancelled: false },
		});
		expect(JSON.stringify(await client.call({ type: "get_messages" }))).toContain("First answer");

		// A message that names its conversation is not for another one.
		expect(await client.call({ type: "prompt", message: "Meant elsewhere", sessionId: "another" })).toMatchObject({
			success: false,
			error: "Another conversation is open there now",
		});
		expect(JSON.stringify(await client.call({ type: "get_messages" }))).not.toContain("Meant elsewhere");

		// What needs the screen says so instead of opening a picker nobody at the phone can see.
		expect(await client.call({ type: "prompt", message: "/settings" })).toMatchObject({ success: false });

		client.close();
		await session.dispose();
		expect(await fs.exists(sessionEndpoint(process.pid))).toBe(false);
	}, 20_000);

	it("follows a session in compact form: one answer to open it, then only what changes", async () => {
		const { sessionManager } = session;
		const details = { diff: "-old\n+new\n+more", files: "x".repeat(50_000) };
		sessionManager.appendMessage({ role: "user", content: "Make the edit", timestamp: 1 });
		const edit = sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "call",
			toolName: "edit",
			content: [{ type: "text", text: "y".repeat(10_000) }],
			details,
			isError: false,
			timestamp: 2,
		});
		const entriesOf = (frame: Frame) => (frame.data as { entries: Frame[] }).entries;
		const isFrame = (type: string) => (frame: Frame) => frame.type === type;

		const client = new Client();
		const opened = await client.call({ type: "follow" });
		expect(opened).toMatchObject({ data: { reset: true, hasMore: false, status: { working: false } } });
		expect(entriesOf(opened).at(-1)).toMatchObject({
			id: edit,
			message: {
				content: [{ text: "", tail: "y".repeat(360), elided: 9_640 }],
				details: { changes: [{ added: 2, removed: 1 }] },
			},
		});
		expect(JSON.stringify(opened).length).toBeLessThan(2_500);
		expect(await client.call({ type: "get_entry", entryId: edit })).toMatchObject({
			data: { entry: { message: { details } } },
		});

		// The preview of the reply is the message that is then saved.
		await client.call({ type: "prompt", message: "Go on" });
		await client.next(frame => frame.type === "live" && frame.phase === "end");
		const live = client.frames.flatMap(frame => (frame.type === "live" && frame.text ? [frame.text] : [])).join("");
		expect(live).toBe("First answer");
		const thought = client.frames.flatMap(frame => (frame.type === "live" && frame.thinking ? [frame.thinking] : []));
		expect(thought.join("")).toBe("Short and plain");
		const saved = client.frames.filter(isFrame("entry")).map(frame => frame.entry as Frame);
		expect(saved.map(entry => (entry.message as Frame).role)).toEqual(["user", "assistant"]);
		expect(JSON.stringify(saved[1])).toContain(live);
		expect(client.frames.some(isFrame("message_update"))).toBe(false);
		client.close();

		// Back after a lost connection: only what it missed.
		const back = new Client();
		const missed = await back.call({ type: "follow", after: saved[0]!.id as string });
		expect(missed).toMatchObject({ data: { reset: false } });
		expect(entriesOf(missed).map(entry => entry.id)).toEqual([saved[1]!.id]);

		// Another conversation in the terminal arrives unasked.
		await mode.handleNewCommand();
		expect(await back.next(isFrame("snapshot"))).toMatchObject({ snapshot: { reset: true, entries: [] } });
		back.close();
	}, 20_000);

	it("tells all the agent said in a reply of hours to a phone that comes while it goes on", async () => {
		const said = Array.from({ length: 60 }, (_, round) => `Found ${round}`);
		const step = { type: "toolCall" as const, name: "bash", arguments: { command: "x".repeat(300), i: "Look" } };
		const thought = { type: "thinking" as const, thinking: "Where could it be? ".repeat(20) };
		const { stream: hours } = createMockModel({
			responses: [
				{ content: said.flatMap(text => [text, step, thought, step, step]) },
				{ content: ["All of it is found"] },
			],
		});
		// agy's hundreds of calls are parts of one reply, which ends hours later.
		const end = Promise.withResolvers<void>();
		session.agent.streamFn = (...call) => {
			const held = new AssistantMessageEventStream();
			void (async () => {
				for await (const event of await hours(...call)) {
					if (event.type === "done") await end.promise;
					held.push(event);
				}
			})();
			return held;
		};
		const first = new Client();
		await first.call({ type: "follow" });
		await first.call({ type: "prompt", message: "Find it" });
		await first.next(frame => frame.type === "live" && frame.text === said.at(-1));

		const late = new Client();
		const opened = await late.call({ type: "follow" });
		const { reply } = opened.data as { reply: Frame[] };
		expect(reply.flatMap(frame => frame.text ?? [])).toEqual(said);
		expect(reply.filter(frame => frame.phase === "tool")).toHaveLength(180);
		// What it did long ago is told as no more than that it did it.
		expect(JSON.stringify(reply).length).toBeLessThan(35_000);
		end.resolve();
		await late.next(frame => frame.type === "live" && frame.phase === "end");
		first.close();
		late.close();
	}, 20_000);

	it("is named by hand live: its title's card takes the name, and every follower is told", async () => {
		await session.sessionManager.setSessionName("🧭 FLAKY: Fix the flaky test", "auto");
		const client = new Client();
		expect(await client.next(frame => frame.type === "ready")).toMatchObject({ supportsNaming: true });
		await client.call({ type: "follow" });
		// Asked about another conversation than the one it shows, it changes nothing.
		expect(
			await client.call({ type: "name_session", name: "other", sessionId: "another conversation" }),
		).toMatchObject({ success: false, error: "It shows another conversation now" });
		expect(
			await client.call({
				type: "name_session",
				name: "harbor: work",
				sessionId: session.sessionManager.getSessionId(),
			}),
		).toMatchObject({ success: true });
		// The colon ends a name.
		expect(session.sessionName).toBe("🧭 harbor work: Fix the flaky test");
		expect(session.sessionManager.titleSource).toBe("auto");
		await client.next(
			frame =>
				frame.type === "status" &&
				isRecord(frame.status) &&
				frame.status.title === "🧭 harbor work: Fix the flaky test",
		);
		client.close();
	});

	it("tells how many background commands run, apart from the jobs that run its agents", async () => {
		const client = new Client();
		const opened = await client.call({ type: "follow" });
		expect((opened.data as { status: Frame }).status).not.toHaveProperty("jobs");
		const ends = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const run = (end: PromiseWithResolvers<void>) => async () => {
			await end.promise;
			return "done";
		};
		jobs.register("bash", "bun test", run(ends[0]!));
		jobs.register("task", "scout", run(ends[1]!));
		const told = (jobs: unknown) => (frame: Frame) =>
			frame.type === "status" && isRecord(frame.status) && frame.status.jobs === jobs;
		await client.next(told(1));
		ends[0]!.resolve();
		await client.next(told(null));
		ends[1]!.resolve();
		client.close();
	});

	it("is opened from the hub before its socket is up, and goes live once it is", async () => {
		// A session joins the room before it listens: opened in between, it is read from what the room says.
		mode.sessionServer?.stop();
		while (await fs.exists(sessionEndpoint(process.pid))) await Bun.sleep(10);
		const frames: Frame[] = [];
		let heard = Promise.withResolvers<void>();
		const peer = (): MeshPeer => ({
			pid: process.pid,
			project: home.path(),
			sessionFile: null,
			sessionId: session.sessionManager.getSessionId(),
			status: "running",
			agents: [],
		});
		const link = linkTo(process.pid);
		const open = new OpenSession(
			peer,
			() => link,
			json => {
				frames.push(JSON.parse(json));
				heard.resolve();
				heard = Promise.withResolvers<void>();
				return true;
			},
			() => {},
		);
		const next = async (matches: (frame: Frame) => boolean): Promise<Frame> => {
			for (;;) {
				const found = frames.find(matches);
				if (found) return found;
				await heard.promise;
			}
		};
		open.receive({ type: "follow", id: "follow" });
		expect(await next(frame => frame.id === "follow")).toMatchObject({ data: { status: { working: true } } });

		const server = new SessionServer(mode);
		mode.sessionServer = server;
		await server.start();
		const live = await next(frame => frame.type === "snapshot");
		expect(live).toMatchObject({ snapshot: { status: { working: false } } });
		open.receive({ type: "prompt", id: "prompt", message: "From the hub" });
		expect(await next(frame => frame.id === "prompt")).toMatchObject({ success: true });
		open.close();
		link.close();
		server.stop();
	}, 20_000);

	it("going live, shows the session's own entries until its transcript tells the same conversation", async () => {
		mode.sessionServer?.stop();
		while (await fs.exists(sessionEndpoint(process.pid))) await Bun.sleep(10);
		// Another conversation's file, which the room named before.
		let count = 0;
		const line = (parentId: string | null, role: string, text: string) =>
			JSON.stringify({
				type: "message",
				id: `old${count++}`,
				parentId,
				timestamp: "2026-12-28T00:00:00.000Z",
				message: { role, content: role === "user" ? text : [{ type: "text", text }] },
			});
		const old = home.join("old.jsonl");
		await Bun.write(old, `${line(null, "user", "Old question")}\n${line("old0", "assistant", "Old answer")}\n`);
		// The new session's first prompt: it writes its file only with its first reply.
		session.sessionManager.appendMessage({ role: "user", content: "First from the phone", timestamp: 1 });
		expect(session.sessionManager.isSessionOnDisk()).toBe(false);

		// The terminal went on with a new conversation: the room names no file for it yet, or one not yet written.
		for (const sessionFile of [null, session.sessionManager.getSessionFile()!]) {
			const room: MeshPeer = {
				pid: process.pid,
				project: home.path(),
				sessionFile: old,
				sessionId: "old-conversation",
				status: "idle",
				agents: [],
			};
			const frames: Frame[] = [];
			const link = linkTo(process.pid);
			const open = new OpenSession(
				() => room,
				() => link,
				json => (frames.push(JSON.parse(json)), true),
				() => {},
			);
			open.receive({ type: "follow", id: "follow" });
			await until(() => frames.find(frame => frame.id === "follow"), "the follow");
			expect(JSON.stringify(frames)).toContain("Old answer");

			frames.length = 0;
			Object.assign(room, { sessionFile, sessionId: session.sessionManager.getSessionId() });
			const server = new SessionServer(mode);
			mode.sessionServer = server;
			await server.start();
			const { snapshot } = (await until(
				() => frames.find(frame => frame.type === "snapshot"),
				"the live snapshot",
			)) as {
				snapshot: { entries: Frame[]; status: Frame };
			};
			expect(snapshot.status.sessionId).toBe(session.sessionManager.getSessionId());
			expect(JSON.stringify(snapshot.entries)).toContain("First from the phone");
			expect(JSON.stringify(snapshot.entries)).not.toContain("Old");
			open.close();
			link.close();
			server.stop();
			while (await fs.exists(sessionEndpoint(process.pid))) await Bun.sleep(10);
		}
	}, 20_000);

	it("keeps one connection to a session however many phones open it, and leaves none behind", async () => {
		const pid = 2 ** 22 + 4322;
		const connections = new Set<Socket>();
		const fake = net.createServer(socket => {
			connections.add(socket);
			// Read what it is asked, never answering: an end comes after what was written before it.
			socket.resume();
			socket.on("close", () => connections.delete(socket));
		});
		await new Promise<void>(resolve => fake.listen(sessionEndpoint(pid), resolve));
		try {
			const link = linkTo(pid);
			const room: MeshPeer = {
				pid,
				project: home.path(),
				sessionFile: null,
				sessionId: "conversation",
				status: "idle",
				agents: [],
			};
			const opens = [0, 1].map(
				() =>
					new OpenSession(
						() => room,
						() => link,
						() => true,
						() => {},
					),
			);
			// Each follows, and the room tells of the session again, while the session has not answered.
			for (const open of opens) {
				open.receive({ type: "follow", id: "follow", early: true });
				open.peerChanged();
			}
			await Bun.sleep(200);
			expect(connections.size).toBe(1);
			for (const open of opens) open.close();
			await Bun.sleep(200);
			// The list goes on hearing the session.
			expect(connections.size).toBe(1);
			link.close();
			await Bun.sleep(200);
			expect(connections.size).toBe(0);
		} finally {
			fake.close();
		}
	}, 20_000);

	it("never shows one conversation's transcript with another's status, wherever the room changes", async () => {
		let count = 0;
		const line = (parentId: string | null, role: string, text: string) =>
			JSON.stringify({
				type: "message",
				id: `old${count++}`,
				parentId,
				timestamp: "2026-12-28T00:00:00.000Z",
				message: { role, content: role === "user" ? text : [{ type: "text", text }] },
			});
		const old = home.join("old.jsonl");
		await Bun.write(old, `${line(null, "user", "Old question")}\n${line("old0", "assistant", "Old answer")}\n`);
		// No session serves a socket for this pid: what it shows comes from the room and the transcript.
		const pid = 2 ** 22 + 4323;
		const before: MeshPeer = {
			pid,
			project: home.path(),
			sessionFile: old,
			sessionId: "conversation-a",
			status: "idle",
			agents: [],
		};
		const after: MeshPeer = { ...before, sessionFile: null, sessionId: "conversation-b" };
		// The room changes at the room's first reading, its second, and so on: somewhere amid the transcript's.
		for (let changesAt = 1; changesAt <= 6; changesAt++) {
			let readings = 0;
			const frames: Frame[] = [];
			const open = new OpenSession(
				() => (++readings < changesAt ? before : after),
				() => undefined,
				json => (frames.push(JSON.parse(json)), true),
				() => {},
			);
			open.receive({ type: "follow", id: "follow" });
			const { data } = (await until(() => frames.find(frame => frame.id === "follow"), "the follow")) as {
				data: { entries: Frame[]; status: { sessionId?: string } };
			};
			const told = JSON.stringify(data.entries).includes("Old answer");
			expect({ changesAt, conversation: data.status.sessionId, told }).toEqual({
				changesAt,
				conversation: told ? "conversation-a" : data.status.sessionId,
				told,
			});
			if (told) expect(data.status.sessionId).toBe("conversation-a");
			open.close();
		}
	}, 20_000);

	it("follows a session without a socket into its next conversation, and that conversation's transcript", async () => {
		let count = 0;
		const line = (parentId: string | null, role: string, text: string) => {
			const id = `e${count++}`;
			return {
				id,
				json: `${JSON.stringify({
					type: "message",
					id,
					parentId,
					timestamp: "2026-12-28T00:00:00.000Z",
					message: { role, content: role === "user" ? text : [{ type: "text", text }] },
				})}\n`,
			};
		};
		const [question, answer] = [line(null, "user", "Old question"), line("e0", "assistant", "Old answer")];
		const old = home.join("old.jsonl");
		await Bun.write(old, question.json + answer.json);
		const next = home.join("next.jsonl");
		const asked = line(null, "user", "New question");
		await Bun.write(next, asked.json);
		const pid = 2 ** 22 + 4324;
		const room: MeshPeer = {
			pid,
			project: home.path(),
			sessionFile: old,
			sessionId: "conversation-a",
			status: "idle",
			agents: [],
		};
		const frames: Frame[] = [];
		const open = new OpenSession(
			() => room,
			() => undefined,
			json => (frames.push(JSON.parse(json)), true),
			() => {},
		);
		open.receive({ type: "follow", id: "follow" });
		await until(() => frames.find(frame => frame.id === "follow"), "the follow");

		// The terminal goes on with another conversation, which has its own file.
		Object.assign(room, { sessionFile: next, sessionId: "conversation-b" });
		open.peerChanged();
		const { snapshot } = (await until(() => frames.find(frame => frame.type === "snapshot"), "the next one")) as {
			snapshot: { entries: Frame[]; reset: boolean; status: { sessionId?: string } };
		};
		expect(snapshot.reset).toBe(true);
		expect(snapshot.status.sessionId).toBe("conversation-b");
		expect(JSON.stringify(snapshot.entries)).toContain("New question");
		expect(JSON.stringify(snapshot.entries)).not.toContain("Old");
		// What that file gains comes as it is written.
		await fs.appendFile(next, line(asked.id, "assistant", "New answer").json);
		await until(
			() => frames.some(frame => frame.type === "entry" && JSON.stringify(frame).includes("New answer")),
			"the new answer",
		);

		// Another, not written yet: the phone shows none of the one before.
		frames.length = 0;
		Object.assign(room, { sessionFile: null, sessionId: "conversation-c" });
		open.peerChanged();
		const empty = (await until(() => frames.find(frame => frame.type === "snapshot"), "the empty one")) as {
			snapshot: { entries: Frame[]; status: { sessionId?: string } };
		};
		expect(empty.snapshot).toMatchObject({ entries: [], reset: true, status: { sessionId: "conversation-c" } });
		open.close();
	}, 20_000);

	it.skipIf(process.platform !== "linux")(
		"answers an entry of a subagent's page after a restart without reading the long main transcript",
		async () => {
			const main = home.join("main.jsonl");
			await longConversation(main, 100);
			const agentFile = home.join("agent.jsonl");
			const asked = JSON.stringify({
				type: "message",
				id: "a1",
				parentId: null,
				timestamp: "2026-12-28T00:00:00.000Z",
				message: { role: "user", content: `the agent's task ${"long ".repeat(2_000)}` },
			});
			await Bun.write(agentFile, `${asked}\n`);
			const pid = 2 ** 22 + 4325;
			const room: MeshPeer = {
				pid,
				project: home.path(),
				sessionFile: main,
				sessionId: "conversation-a",
				status: "running",
				agents: [{ id: "agent-1", status: "running", sessionFile: agentFile }],
			};
			const frames: Frame[] = [];
			const open = new OpenSession(
				() => room,
				() => undefined,
				json => (frames.push(JSON.parse(json)), true),
				() => {},
			);
			open.receive({ type: "follow", id: "follow" });
			await until(() => frames.find(frame => frame.id === "follow"), "the follow");

			// The characters the page left out, of an agent's entry the phone kept from before the service started
			// again: the agents' files come before the conversation's own.
			using reads = await readsOf(main);
			open.receive({ type: "get_entry", id: "whole", entryId: "a1" });
			const answer = await until(() => frames.find(frame => frame.id === "whole"), "the whole entry");
			expect(JSON.stringify(answer)).toContain("the agent's task");
			expect(reads.bytes).toBeLessThan(1 << 20);

			// One that is in no file is told so, as an older page before one.
			open.receive({ type: "get_entry", id: "none", entryId: "nowhere" });
			open.receive({ type: "get_history_page", id: "older", before: "nowhere#2" });
			for (const [id, entry] of [
				["none", "nowhere"],
				["older", "nowhere#2"],
			])
				expect(await until(() => frames.find(frame => frame.id === id), `the answer for ${id}`)).toMatchObject({
					success: false,
					error: `No entry ${entry} in this conversation`,
				});
			open.close();
		},
		30_000,
	);

	it("reads an agent's own child that the room no longer names, from where its parent writes it", async () => {
		const main = home.join("main.jsonl");
		await longConversation(main, 2);
		// A child of `Parent` is `Parent.Child`, written in its parent's transcript path without `.jsonl`.
		const childFile = home.join("main", "Parent", "Parent.Child.jsonl");
		await Bun.write(
			childFile,
			`${JSON.stringify({
				type: "message",
				id: "c1",
				parentId: null,
				timestamp: "2026-12-28T00:00:00.000Z",
				message: { role: "user", content: "the child's task" },
			})}\n`,
		);
		const pid = 2 ** 22 + 4326;
		const room: MeshPeer = {
			pid,
			project: home.path(),
			sessionFile: main,
			sessionId: "conversation-a",
			status: "running",
			agents: [],
		};
		const frames: Frame[] = [];
		const open = new OpenSession(
			() => room,
			() => undefined,
			json => (frames.push(JSON.parse(json)), true),
			() => {},
		);
		open.receive({ type: "get_subagent_messages", id: "child", subagentId: "Parent.Child" });
		const answer = await until(() => frames.find(frame => frame.id === "child"), "the child's page");
		expect(answer).toMatchObject({ success: true, data: { sessionFile: childFile } });
		expect(JSON.stringify(answer)).toContain("the child's task");
		open.close();
	});

	it("tells a phone that follows early only the agents that changed and the ids that are gone", async () => {
		const main = home.join("main.jsonl");
		await longConversation(main, 2);
		const agent = (id: string, status: MeshPeer["agents"][number]["status"]) => ({
			id,
			status,
			sessionFile: home.join("main", `${id}.jsonl`),
		});
		const statusesOf = async (early: boolean) => {
			const room: MeshPeer = {
				pid: 2 ** 22 + 4327,
				project: home.path(),
				sessionFile: main,
				sessionId: "conversation-a",
				status: "running",
				agents: [agent("One", "running"), agent("Two", "running"), agent("Three", "running")],
			};
			const frames: Frame[] = [];
			const open = new OpenSession(
				() => room,
				() => undefined,
				json => (frames.push(JSON.parse(json)), true),
				() => {},
			);
			open.receive({ type: "follow", id: "follow", early });
			const answer = await until(() => frames.find(frame => frame.id === "follow"), "the follow");
			// One ends and one leaves the list; then nothing of the agents changes, only whether the session works.
			room.agents = [agent("One", "running"), agent("Three", "parked")];
			open.peerChanged();
			await until(() => frames.find(frame => frame.type === "status"), "the first change");
			room.status = "idle";
			open.peerChanged();
			await until(() => frames.filter(frame => frame.type === "status").length === 2, "the second change");
			open.close();
			return { answer, statuses: frames.filter(frame => frame.type === "status").map(frame => frame.status) };
		};

		const early = await statusesOf(true);
		// Said in the first answer, here one of a session without a socket, which carries no `asking`.
		expect(early.answer).toMatchObject({ data: { agentChanges: true } });
		expect(JSON.stringify(early.answer)).toContain('"Two"');
		expect(early.statuses[0]).toMatchObject({ agents: [{ id: "Three", status: "completed" }], agentsGone: ["Two"] });
		expect(early.statuses[1]).toMatchObject({ working: false });
		expect(early.statuses[1]).not.toHaveProperty("agents");
		expect(early.statuses[1]).not.toHaveProperty("agentsGone");

		// Without `early`, as before: the list whole.
		const whole = await statusesOf(false);
		expect(JSON.stringify(whole.answer)).not.toContain("agentChanges");
		expect(whole.statuses[0]).toMatchObject({
			agents: [
				{ id: "One", status: "running" },
				{ id: "Three", status: "completed" },
			],
		});
		expect(whole.statuses[0]).not.toHaveProperty("agentsGone");
		expect(whole.statuses[1]).toMatchObject({ agents: [{ id: "One" }, { id: "Three" }] });
	});

	it("pages the branch the session is on after a step back, also when opened anew", async () => {
		const { sessionManager } = session;
		const start = sessionManager.appendMessage({ role: "user", content: "Start", timestamp: 1 });
		const asked = sessionManager.appendMessage(createAssistantMessage("Which way?"));
		sessionManager.appendMessage({ role: "user", content: "Left", timestamp: 3 });
		sessionManager.appendMessage(createAssistantMessage("Gone left"));
		expect(sessionManager.isSessionOnDisk()).toBe(true);
		const room = (): MeshPeer => ({
			pid: process.pid,
			project: home.path(),
			sessionFile: sessionManager.getSessionFile()!,
			sessionId: sessionManager.getSessionId(),
			status: "idle",
			agents: [],
		});
		// One link to the session, as the hub has, for both phones.
		const link = linkTo(process.pid);
		const opened = (frames: Frame[]) =>
			new OpenSession(
				room,
				() => link,
				json => (frames.push(JSON.parse(json)), true),
				() => {},
			);
		const ids = (entries: Frame[]) => entries.map(entry => entry.id);
		const frames: Frame[] = [];
		const open = opened(frames);
		open.receive({ type: "follow", id: "follow" });
		expect(JSON.stringify(await until(() => frames.find(frame => frame.id === "follow"), "the follow"))).toContain(
			"Gone left",
		);

		// The terminal steps back to the first answer: its file gains nothing.
		await session.navigateTree(asked);
		expect((await Bun.file(sessionManager.getSessionFile()!).text()).trim().split("\n").at(-1)).toContain(
			"Gone left",
		);
		// What a phone shows last: its follow's answer, or a snapshot after it.
		const shown = (frames: Frame[]) => {
			const last = frames.findLast(frame => frame.id === "follow" || frame.type === "snapshot") as
				| { data?: { entries: Frame[] }; snapshot?: { entries: Frame[] } }
				| undefined;
			return last && ids((last.data ?? last.snapshot)!.entries);
		};
		const onBranch = (frames: Frame[]) => JSON.stringify(shown(frames)) === JSON.stringify([start, asked]);
		// Opened anew straight after, as after the service started again, before the link may have heard of the step
		// back: it ends on the branch the session is on, not the file's last line, by its answer or the snapshot after it.
		const again: Frame[] = [];
		const reopened = opened(again);
		reopened.receive({ type: "follow", id: "follow" });
		await until(() => onBranch(again), "the branch the session is on, opened anew");

		// Who had it open hears of the step back as the session tells it, with nothing else done in the session.
		await until(() => onBranch(frames), "the step back");
		open.close();
		reopened.close();
		link.close();
	}, 20_000);

	it("going live, keeps the session's own snapshot over a room change that waited behind it", async () => {
		mode.sessionServer?.stop();
		while (await fs.exists(sessionEndpoint(process.pid))) await Bun.sleep(10);
		const { sessionManager } = session;
		sessionManager.appendMessage({ role: "user", content: "Live question", timestamp: 1 });
		sessionManager.appendMessage(createAssistantMessage("Live answer"));
		const other = home.join("other.jsonl");
		const message = { role: "user", content: "Other question" };
		await Bun.write(
			other,
			`${JSON.stringify({ type: "message", id: "o1", parentId: null, timestamp: "x", message })}\n`,
		);
		const room: MeshPeer = {
			pid: process.pid,
			project: home.path(),
			sessionFile: sessionManager.getSessionFile()!,
			sessionId: sessionManager.getSessionId(),
			status: "idle",
			agents: [],
		};
		const frames: Frame[] = [];
		const link = linkTo(process.pid);
		const open = new OpenSession(
			() => room,
			() => link,
			json => (frames.push(JSON.parse(json)), true),
			() => {},
		);
		open.receive({ type: "follow", id: "follow" });
		await until(() => frames.find(frame => frame.id === "follow"), "the follow");

		// The socket comes up, and the room tells of another conversation before the promotion had its turn.
		frames.length = 0;
		const server = new SessionServer(mode);
		mode.sessionServer = server;
		await server.start();
		await until(() => link.isLive, "the hub's link");
		Object.assign(room, { sessionFile: other, sessionId: "other-conversation" });
		open.peerChanged();
		// Answered after both turns: the session's own state, which adds nothing to the page the phone has.
		open.receive({ type: "get_history_page", id: "after" });
		await until(() => frames.find(frame => frame.id === "after"), "the answer after both");
		const live = frames.filter(frame => frame.type === "snapshot").at(-1) as { snapshot: Frame } | undefined;
		expect(live?.snapshot).toMatchObject({
			entries: [],
			reset: false,
			status: { sessionId: sessionManager.getSessionId() },
		});
		expect(JSON.stringify(frames)).not.toContain("Other question");
		open.close();
		link.close();
		server.stop();
	}, 20_000);

	it("tells no entry written to another branch, as the late result of a command started there", async () => {
		const { sessionManager } = session;
		const firstUser = sessionManager.appendMessage({ role: "user", content: "first prompt", timestamp: 1 });
		const firstAnswer = sessionManager.appendMessage(createAssistantMessage("first answer"));
		const client = new Client();
		await client.call({ type: "follow" });
		// Back to the first prompt and on from there; a command started on the other branch ends after that.
		sessionManager.branch(firstUser);
		sessionManager.appendMessage({ role: "user", content: "second prompt", timestamp: 3 });
		sessionManager.appendMessageToBranch(
			{
				role: "bashExecution",
				command: "sleep 5",
				output: "late output",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				timestamp: 4,
			},
			firstAnswer,
		);
		sessionManager.appendMessage(createAssistantMessage("second answer"));
		await client.next(frame => frame.type === "entry" && JSON.stringify(frame).includes("second answer"));
		const told = JSON.stringify(client.frames.filter(frame => frame.type === "entry"));
		expect(told).toContain("second prompt");
		expect(told).not.toContain("sleep 5");
		client.close();
	});

	it("going live, keeps the session's own snapshot over what its file's watcher queued behind it", async () => {
		mode.sessionServer?.stop();
		while (await fs.exists(sessionEndpoint(process.pid))) await Bun.sleep(10);
		const { sessionManager } = session;
		sessionManager.appendMessage({ role: "user", content: "Live question", timestamp: 1 });
		sessionManager.appendMessage(createAssistantMessage("Live answer"));
		const main = home.join("socketless.jsonl");
		const first = { type: "message", id: "s1", parentId: null, timestamp: "x" };
		await Bun.write(main, `${JSON.stringify({ ...first, message: { role: "user", content: "Socketless" } })}\n`);
		// Agents whose files take a while to look through for an entry that is nowhere.
		const agentFile = home.join("agent.jsonl");
		await longConversation(agentFile, 100);
		const room: MeshPeer = {
			pid: process.pid,
			project: home.path(),
			sessionFile: main,
			sessionId: "socketless-conversation",
			status: "running",
			agents: Array.from({ length: 8 }, (_, at) => ({
				id: `agent-${at}`,
				status: "idle",
				sessionFile: agentFile,
			})),
		};
		const frames: Frame[] = [];
		const link = linkTo(process.pid);
		const open = new OpenSession(
			() => room,
			() => link,
			json => (frames.push(JSON.parse(json)), true),
			() => {},
		);
		open.receive({ type: "follow", id: "follow" });
		await until(() => frames.find(frame => frame.id === "follow"), "the follow");
		const server = new SessionServer(mode);
		mode.sessionServer = server;
		await server.start();

		// Something long first; the socket comes up behind it; the file gains a line its watcher sees meanwhile.
		open.receive({ type: "get_entry", id: "long", entryId: "nowhere" });
		const appended = { ...first, id: "s2", parentId: "s1", message: { role: "user", content: "Appended" } };
		await fs.appendFile(main, `${JSON.stringify(appended)}\n`);
		await Bun.sleep(600);
		open.receive({ type: "get_history_page", id: "after" });
		await until(() => frames.find(frame => frame.id === "after"), "the answer after all of it", 20_000);
		const live = frames.findIndex(
			frame => frame.type === "snapshot" && JSON.stringify(frame).includes("Live answer"),
		);
		expect(live).toBeGreaterThan(-1);
		expect(JSON.stringify(frames.slice(live))).not.toContain("Appended");
		open.close();
		link.close();
		server.stop();
	}, 30_000);

	it("leaves no connection to a session behind when its link closes while connecting", async () => {
		const pid = 2 ** 22 + 4321;
		const connections = new Set<Socket>();
		const fake = net.createServer(socket => {
			connections.add(socket);
			socket.on("close", () => connections.delete(socket));
		});
		await new Promise<void>(resolve => fake.listen(sessionEndpoint(pid), resolve));
		try {
			for (let round = 0; round < 5; round++) linkTo(pid).close();
			await Bun.sleep(200);
			expect(connections.size).toBe(0);
		} finally {
			fake.close();
		}
	}, 20_000);
	it("closes a dialog one phone answered on every phone of the PC, and lets none change what the link carries", async () => {
		const pid = 2 ** 22 + 4330;
		const room: MeshPeer = {
			pid,
			project: home.path(),
			sessionFile: null,
			sessionId: "conversation-a",
			status: "idle",
			agents: [],
		};
		const snapshot = { entries: [], reset: true, hasMore: false, status: { sessionId: "conversation-a" } };
		const session = await fakeSession(pid, snapshot, null);
		const link = linkTo(pid);
		try {
			await until(() => link.isLive, "the hub's link");
			const phones = [0, 1].map(() => {
				const frames: Frame[] = [];
				const open = new OpenSession(
					() => room,
					() => link,
					json => (frames.push(JSON.parse(json)), true),
					() => {},
				);
				open.receive({ type: "follow", id: "follow", early: true });
				return { frames, open };
			});
			for (const { frames } of phones) await until(() => frames.find(frame => frame.id === "follow"), "the follow");
			session.tell({
				type: "extension_ui_request",
				id: "q1",
				method: "select",
				title: "Which?",
				options: ["A", "B"],
			});
			for (const { frames } of phones) await until(() => frames.find(isDialog("select")), "the question");

			phones[0]!.open.receive({ type: "extension_ui_response", id: "q1", value: "A" });
			await until(() => session.asked.find(frame => frame.type === "extension_ui_response"), "the answer");
			// The other phone hears it is over, as from the session when another client answers.
			const cancel = await until(() => phones[1]!.frames.find(isDialog("cancel")), "the end of the question");
			expect(cancel).toMatchObject({ targetId: "q1" });

			// What the link carries is the same for every phone: none chooses it.
			phones[1]!.open.receive({ type: "set_event_filter", id: "events", events: null });
			phones[1]!.open.receive({ type: "set_subagent_subscription", id: "agents", level: "full" });
			for (const id of ["events", "agents"])
				expect(await until(() => phones[1]!.frames.find(frame => frame.id === id), id)).toMatchObject({
					success: false,
				});
			expect(session.asked.map(frame => frame.type)).toEqual(["extension_ui_response"]);
			for (const { open } of phones) open.close();
		} finally {
			link.close();
			await session.close();
		}
	}, 20_000);

	it("opens at once from what the session told when its file does not have that entry yet, and reads no file for it", async () => {
		const main = home.join("main.jsonl");
		const ids = await longConversation(main, 100);
		const pid = 2 ** 22 + 4331;
		const room: MeshPeer = {
			pid,
			project: home.path(),
			sessionFile: main,
			sessionId: "conversation-a",
			status: "running",
			agents: [],
		};
		const last = { id: ids.at(-1)!, type: "message", message: { role: "user", content: "last" } };
		const snapshot = { entries: [last], reset: true, hasMore: true, status: { sessionId: "conversation-a" } };
		const session = await fakeSession(pid, snapshot, main);
		const link = linkTo(pid);
		try {
			await until(() => link.isLive, "the hub's link");
			// Told before its file has it.
			const fresh = { id: "fresh", parentId: last.id, type: "message", message: { role: "user", content: "fresh" } };
			session.tell({ type: "entry", entry: fresh });
			await until(() => link.told().leaf === "fresh", "the word of it");
			const frames: Frame[] = [];
			const open = new OpenSession(
				() => room,
				() => link,
				json => (frames.push(JSON.parse(json)), true),
				() => {},
			);
			using reads = await readsOf(main);
			const askedAt = performance.now();
			open.receive({ type: "follow", id: "follow", early: true });
			const { data } = (await until(() => frames.find(frame => frame.id === "follow"), "the follow")) as {
				data: { entries: Frame[]; reset: boolean; status: Frame };
			};
			expect(performance.now() - askedAt).toBeLessThan(500);
			expect(data).toMatchObject({ reset: true, status: { sessionId: "conversation-a" } });
			expect(data.entries.map(entry => entry.id)).toEqual([last.id, "fresh"]);
			// The newest page of the file at most: no line before it is looked through for the entry it lacks.
			expect(reads.bytes).toBeLessThan(8 << 20);
			open.close();
		} finally {
			link.close();
			await session.close();
		}
	}, 30_000);
	it("answers what a phone asked when the session's link goes before it answered, and waits for it no more", async () => {
		const pid = 2 ** 22 + 4332;
		const main = home.join("main.jsonl");
		await longConversation(main, 1);
		const room: MeshPeer = {
			pid,
			project: home.path(),
			sessionFile: main,
			sessionId: "conversation-a",
			status: "idle",
			agents: [],
		};
		// It takes the connection and what is sent there, and goes without a word.
		const fake = net.createServer(socket => {
			socket.resume();
			setTimeout(() => socket.destroy(), 300);
		});
		await new Promise<void>(resolve => fake.listen(sessionEndpoint(pid), resolve));
		const link = linkTo(pid);
		try {
			await link.connected();
			const frames: Frame[] = [];
			const open = new OpenSession(
				() => room,
				() => link,
				json => (frames.push(JSON.parse(json)), true),
				() => {},
			);
			// Two without an id, each answered.
			open.receive({ type: "get_available_commands" });
			open.receive({ type: "get_available_commands" });
			open.receive({ type: "follow", id: "follow" });
			const isAnswer = (frame: Frame) => frame.type === "response" && frame.command === "get_available_commands";
			await until(() => frames.filter(isAnswer).length === 2, "the answers");
			for (const answer of frames.filter(isAnswer)) expect(answer).toMatchObject({ success: false });
			const { data } = (await until(() => frames.find(frame => frame.id === "follow"), "the follow")) as {
				data: { entries: Frame[]; status: Frame };
			};
			expect(data.status.asking).toBeUndefined();
			expect(data.entries.length).toBeGreaterThan(0);
			open.close();
		} finally {
			link.close();
			fake.close();
		}
	}, 20_000);
	it("answers what a phone asks of a session whose follow failed, and follows it from its file", async () => {
		const pid = 2 ** 22 + 4333;
		const main = home.join("main.jsonl");
		await longConversation(main, 1);
		const room: MeshPeer = {
			pid,
			project: home.path(),
			sessionFile: main,
			sessionId: "conversation-a",
			status: "idle",
			agents: [],
		};
		const session = await fakeSession(pid, "The state is larger than a frame", main);
		const link = linkTo(pid);
		try {
			await link.settled();
			expect(link.isLive).toBe(false);
			const frames: Frame[] = [];
			const open = new OpenSession(
				() => room,
				() => link,
				json => (frames.push(JSON.parse(json)), true),
				() => {},
			);
			open.receive({ type: "get_available_commands", id: "commands" });
			open.receive({ type: "follow", id: "follow" });
			expect(await until(() => frames.find(frame => frame.id === "commands"), "the answer")).toMatchObject({
				success: true,
			});
			const { data } = (await until(() => frames.find(frame => frame.id === "follow"), "the follow")) as {
				data: { entries: Frame[]; status: Frame };
			};
			expect(data.status.asking).toBeUndefined();
			expect(data.entries.length).toBeGreaterThan(0);
			open.close();
		} finally {
			link.close();
			await session.close();
		}
	}, 20_000);
});
