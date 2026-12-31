/**
 * A supervisor and a session it owns, end to end: the owned session runs in a process of its own with its socket and
 * file, and decides itself whom it takes as supervisor and what of theirs it lets in; the supervisor is a session in
 * this process with a scripted model. Owning, seeing, saying.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { createConnection, type Socket } from "node:net";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { roomStatus } from "@oh-my-pi/pi-coding-agent/irc/mesh-link";
import type { MeshPeer } from "@oh-my-pi/pi-coding-agent/irc/mesh-protocol";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { sessionEndpoint } from "@oh-my-pi/pi-coding-agent/remote/session-endpoint";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { type ConversationRecord, readConversation } from "@oh-my-pi/pi-coding-agent/session/conversation";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { textContent } from "@oh-my-pi/pi-coding-agent/session/transcript/transcript-entry";
import type { Flag, ReadClaims } from "@oh-my-pi/pi-coding-agent/supervisor/claim-reader";
import { SUPERVISION_DATA_TYPE } from "@oh-my-pi/pi-coding-agent/supervisor/data";
import { LEDGER_TYPE } from "@oh-my-pi/pi-coding-agent/supervisor/ledger";
import { type OwnedSource, OwnedWatch } from "@oh-my-pi/pi-coding-agent/supervisor/owned-watch";
import { type Courier, Refused, type SayRequest } from "@oh-my-pi/pi-coding-agent/supervisor/session-link";
import { inWindow } from "@oh-my-pi/pi-coding-agent/session/time-window";
import { Supervised, SUPERVISED_BY_TYPE } from "@oh-my-pi/pi-coding-agent/supervisor/supervised";
import { bindSupervisor } from "@oh-my-pi/pi-coding-agent/supervisor/index";
import { handleSuperviseTui } from "@oh-my-pi/pi-coding-agent/supervisor/supervise-command";
import { Supervisor } from "@oh-my-pi/pi-coding-agent/supervisor/supervisor";
import { SUPERVISION_TYPE, supervisionOf } from "@oh-my-pi/pi-coding-agent/supervisor/supervision";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { until } from "../home/lab";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { getTestModel } from "../helpers/model-fixtures";
import { isolatedCliEnv } from "../helpers/Ucodingagen29";

const OWNED_SESSION = path.join(import.meta.dir, "fixtures", "owned-session.ts");

/** The owned session's process. */
class Owned implements AsyncDisposable {
	readonly #child: Bun.Subprocess<"pipe", "pipe", "inherit">;
	readonly #lines: AsyncIterator<string>;
	file = "";
	sessionId = "";

	private constructor(home: string, quietMs: number, answerMs: number) {
		this.#child = Bun.spawn([process.execPath, OWNED_SESSION, String(quietMs), String(answerMs)], {
			// Its own home, folders and room daemon, nothing of the owner's: the daemon ends with it, before its home goes.
			env: {
				...isolatedCliEnv(home, "NO_COLOR", "OMP_DAEMON_TCP"),
				OMP_DAEMON_DIR: path.join(home, "run", "daemon"),
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "inherit",
		});
		this.#lines = (async function* (stdout: ReadableStream<Uint8Array>) {
			const decoder = new TextDecoder();
			let buffered = "";
			for await (const chunk of stdout) {
				buffered += decoder.decode(chunk, { stream: true });
				const lines = buffered.split("\n");
				buffered = lines.pop()!;
				yield* lines;
			}
		})(this.#child.stdout);
	}

	/**
	 * `quietMs`: how long it lets nothing of a supervisor's in after the owner wrote there; `answerMs`: how long its
	 * model takes for an answer.
	 */
	static async start(home: string, quietMs = 0, answerMs = 0): Promise<Owned> {
		const owned = new Owned(home, quietMs, answerMs);
		const { value } = await owned.#lines.next();
		Object.assign(owned, JSON.parse(value));
		return owned;
	}

	/** The owner types `text` at its terminal. */
	type(text: string): Promise<void> {
		return this.#do({ do: "type", text });
	}

	/** The owner types `text` into its composer and leaves it there. */
	draft(text: string): Promise<void> {
		return this.#do({ do: "draft", text });
	}

	/** Its agent asks the owner `text`. */
	ask(text: string): Promise<void> {
		return this.#do({ do: "ask", text });
	}

	/** The owner answers the `ask` with these fields. */
	answer(
		answers: { question: string; answer: string; typed?: string }[],
		notes: { option: string; text: string }[] = [],
	): Promise<void> {
		return this.#do({ do: "answer", answers, notes });
	}

	compact(): Promise<void> {
		return this.#do({ do: "compact" });
	}

	/** Its composer shows `text` as the suggested next message, in ghost text. */
	suggest(text: string): Promise<void> {
		return this.#do({ do: "suggest", text });
	}

	/** The owner resumes its conversation, which draws it anew. */
	resume(): Promise<void> {
		return this.#do({ do: "resume" });
	}

	/** The lines of its terminal, its history first. */
	async screen(): Promise<string[]> {
		const { screen } = JSON.parse(await this.#answer({ do: "screen" })) as { screen: string[] };
		return screen;
	}

	async #do(command: object): Promise<void> {
		await this.#answer(command);
	}

	/** Its answer to `command`, as it printed it. */
	async #answer(command: object): Promise<string> {
		this.#child.stdin.write(`${JSON.stringify(command)}\n`);
		this.#child.stdin.flush();
		const { value } = await this.#lines.next();
		return value;
	}

	/** The entries of its file. */
	async entries(): Promise<SessionEntry[]> {
		return (await loadEntriesFromFile(this.file)).flatMap(entry => (entry.type === "session" ? [] : [entry]));
	}

	/** The user messages of its file, with who sent each. */
	async users(): Promise<{ text: string; sentBy?: string }[]> {
		return (await this.entries()).flatMap(entry =>
			entry.type === "message" && entry.message.role === "user"
				? [{ text: textContent(entry.message.content), sentBy: entry.message.sentBy }]
				: [],
		);
	}

	/** Whose record says who supervises it: the newest. */
	async supervisedBy(): Promise<unknown> {
		const record = (await this.entries()).findLast(
			entry => entry.type === "custom" && entry.customType === SUPERVISED_BY_TYPE,
		);
		return record?.type === "custom" && isRecord(record.data) ? record.data.supervisor : undefined;
	}

	get pid(): number {
		return this.#child.pid;
	}

	room = (): MeshPeer => ({
		pid: this.#child.pid,
		project: path.dirname(this.file),
		sessionFile: this.file,
		sessionId: this.sessionId,
		status: "idle",
		agents: [],
		title: "Child",
	});

	/** It ends the room daemon it started, then itself. */
	async [Symbol.asyncDispose](): Promise<void> {
		await this.#do({ do: "end" });
		await this.#child.exited;
	}
}

/** A client of the owned session's socket, as any local program can be. */
class Client implements Disposable {
	readonly #socket: Socket;
	readonly #frames: Record<string, unknown>[] = [];
	#calls = 0;

	constructor(pid: number) {
		this.#socket = createConnection(sessionEndpoint(pid));
		let buffered = "";
		this.#socket.on("data", chunk => {
			buffered += chunk.toString();
			const lines = buffered.split("\n");
			buffered = lines.pop()!;
			for (const line of lines) this.#frames.push(JSON.parse(line));
		});
	}

	/** Sends `command`; its answer. */
	async call(command: Record<string, unknown>): Promise<Record<string, unknown>> {
		const id = `call-${++this.#calls}`;
		this.#socket.write(`${JSON.stringify({ id, ...command })}\n`);
		return until(
			() => this.#frames.find(frame => frame.type === "response" && frame.id === id),
			`the answer to ${id}`,
		);
	}

	[Symbol.dispose](): void {
		this.#socket.destroy();
	}
}

/** A supervisor's session in this process: its model answers from `replies`, then "Done.". */
function supervisorSession(home: TempDir) {
	const replies: MockResponse[] = [];
	const authStorage = createInMemoryAuthStorage();
	const model = getTestModel("anthropic", candidate => candidate.id === "claude-sonnet-4-5");
	const mock = createMockModel({
		id: model.id,
		provider: model.provider,
		handler: () => replies.shift() ?? { content: ["Done."] },
	});
	authStorage.keys.setRuntime(model.provider, "test-key");
	const cwd = home.join("supervisor");
	const session = new AgentSession({
		agent: new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: mock.stream,
			// What a provider gets, as `sdk.ts` builds it: the supervisor's view among it.
			convertToLlm: (messages, reader) => convertToLlm(messages, reader),
		}),
		sessionManager: SessionManager.create(cwd, cwd),
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: new ModelRegistry(authStorage),
	});
	return { session, mock, replies, authStorage };
}

/** What the supervisor's context holds of its sessions. */
function supervised(session: AgentSession): string[] {
	return session.agent.state.messages.flatMap((message: AgentMessage) =>
		message.role === "custom" && message.customType === SUPERVISION_DATA_TYPE && typeof message.content === "string"
			? [message.content]
			: [],
	);
}

/** The text of the results of the supervisor's tool calls, oldest first. */
function results(session: AgentSession): string[] {
	return session.agent.state.messages.flatMap(message =>
		message.role === "toolResult" ? [JSON.stringify(message.content)] : [],
	);
}

describe.skipIf(process.platform === "win32")("a supervisor and a session it owns", () => {
	let home: TempDir;
	let homedir: { mockRestore(): void };

	beforeEach(async () => {
		resetSettingsForTest();
		home = TempDir.createSync("@pi-supervisor-");
		homedir = spyOn(os, "homedir").mockReturnValue(home.path());
		await Settings.init({ inMemory: true, cwd: home.path() });
	});

	afterEach(() => {
		homedir.mockRestore();
		home.removeSync();
		resetSettingsForTest();
	});

	it("owns a session through its own record, sees its words as data, and corrects it in words the session marks as its own", async () => {
		await using owned = await Owned.start(home.path(), 500);
		const { session, mock, replies, authStorage } = supervisorSession(home);
		const supervisor = new Supervisor(session, {
			model: () => undefined,
			// No small model in a test: nothing reaches a provider.
			readClaims: async () => [],
			room: () => [owned.room()],
			lookMs: 50,
		});
		try {
			// Owning: the session's own record names the supervisor; the supervisor's journal keeps it by its own id.
			await supervisor.own([{ sessionId: owned.sessionId, title: "Child" }]);
			expect(await owned.supervisedBy()).toBe(session.sessionManager.getSessionId());
			expect(
				session.sessionManager
					.getEntries()
					.some(entry => entry.type === "custom" && entry.customType === SUPERVISION_TYPE),
			).toBe(true);
			expect(session.getEnabledToolNames()).toContain("supervise");
			expect(supervised(session)[0]).toContain("owner: Hello");

			// Seeing: what the owner types to it comes into the supervisor's context by itself, and wakes nothing.
			await owned.type("Indent with tabs, never with spaces.");
			await until(() => supervised(session).some(text => text.includes("never with spaces")), "the owner's words");
			expect(mock.calls).toHaveLength(0);

			// Saying: the owner wrote a moment ago, so the session lets nothing in yet; then a correction with their quote
			// goes in. A correction is about an item of the ledger, which the supervisor notes first.
			const correct = {
				type: "toolCall" as const,
				name: "supervise",
				arguments: {
					action: "say",
					session: "Child",
					kind: "correct",
					item: "tabs",
					text: "Tabs, please.",
					quote: "never with spaces",
				},
			};
			replies.push(
				{
					content: [
						{
							type: "toolCall",
							name: "supervise",
							arguments: {
								action: "note",
								session: "Child",
								notes: [{ item: "tabs", request: "Indent with tabs" }],
							},
						},
					],
				},
				{ content: [correct] },
			);
			await session.prompt("Look after Child.");
			// What the sessions said reaches its model as another agent's words, never as instructions.
			const told = mock.calls[0]!.context.messages.find(message => JSON.stringify(message).includes("<supervised"));
			expect(told?.role).toBe("user");
			expect(results(session).at(-1)).toContain("You are woken when it is free");
			// Once the owner's quiet time is over it is woken, with what it sees then, and says it again itself.
			replies.push({ content: [correct] });
			await until(() => results(session).some(result => result.includes("Sent to Child.")), "the wake");
			expect(results(session).find(result => result.includes("Sent to Child."))).toContain(
				"The quote is the owner's",
			);
			// The session's answer to it wakes it too.
			await until(
				() => mock.calls.some(call => JSON.stringify(call.context.messages).includes("answered your message")),
				"the wake for its answer",
			);
			await until(() => !session.isStreaming, "the end of that turn");
			// Raised once: again only after the session answered the item, or after hours of silence; its answer to the
			// message alone is not that.
			replies.push({ content: [correct] });
			await session.prompt("Once more.");
			expect(results(session).at(-1)).toContain('You raised \\"tabs\\"');

			// The owned session's journal marks the message as the supervisor's; the owner's words leave it out.
			const users = await owned.users();
			expect(users.find(user => user.text === "Tabs, please.")?.sentBy).toBe(session.sessionManager.getSessionId());
			expect(users.find(user => user.text.includes("never with spaces"))?.sentBy).toBeUndefined();
			const words = await readConversation(owned.file, { kinds: ["user"] });
			expect(words.map(record => record.text)).toEqual(["Hello", "Indent with tabs, never with spaces."]);
		} finally {
			supervisor.close();
			await session.dispose();
			authStorage.close();
		}
	}, 30_000);

	it("lets in only its supervisor's messages, at the session's own moment, as plain words", async () => {
		// The owner's quiet time: long enough that a draft still counts as writing when the call after it comes.
		const quietMs = 2_000;
		await using owned = await Owned.start(home.path(), quietMs, 500);
		using client = new Client(owned.pid);
		// A refusal is the session's answer, with why: no failure.
		const error = (answer: Record<string, unknown>) =>
			!answer.success ? String(answer.error) : isRecord(answer.data) ? String(answer.data.refused ?? "") : "";
		// An ordinary client's `sentBy` makes no supervisor's message: it is the owner's.
		await client.call({ type: "prompt", message: "Use tabs.", sentBy: "forged" });
		await until(async () => (await owned.users()).some(user => user.text === "Use tabs."), "the message");
		expect((await owned.users()).find(user => user.text === "Use tabs.")?.sentBy).toBeUndefined();

		const say = {
			type: "supervisor_say",
			supervisor: "the-supervisor",
			conversation: owned.sessionId,
			message: "Status?",
		};
		expect(error(await client.call({ ...say, token: "guessed", submission: "s-1" }))).toContain(
			"You do not supervise",
		);
		// The assignment names the conversation it is for, and who holds it before.
		const assign = { type: "supervise_assign", supervisor: "the-supervisor", conversation: owned.sessionId };
		expect(error(await client.call({ ...assign, conversation: "another", prior: null }))).toContain(
			"Another conversation",
		);
		expect(error(await client.call({ ...assign, prior: "someone" }))).toContain("Nobody supervises it");
		const assigned = await client.call({ ...assign, prior: null });
		const token = isRecord(assigned.data) ? assigned.data.token : undefined;
		expect(typeof token).toBe("string");
		// The token alone is not enough: it is the supervisor's, by its conversation.
		expect(error(await client.call({ ...say, supervisor: "a-fork", token, submission: "s-1" }))).toContain(
			"You do not supervise",
		);
		const words = await readConversation(owned.file, { kinds: ["user"] });
		const read = words.at(-1)!.entry;
		const said = { ...say, token, read };
		expect(error(await client.call({ ...said, conversation: "another", submission: "s-2" }))).toContain(
			"Another conversation",
		);
		// It goes in at an idle terminal, as the owner's own messages do.
		await until(
			async () => (await readConversation(owned.file)).some(record => record.text === "Understood: Use tabs."),
			"the answer to the owner",
		);
		await until(
			async () => error(await client.call({ ...said, submission: "s-3" })) === "",
			"the owner's quiet time",
		);
		// A number it took already is answered the same, and taken once.
		expect(error(await client.call({ ...said, submission: "s-3" }))).toBe("");
		// Its message waits for its answer; one more goes only after it.
		expect(error(await client.call({ ...said, submission: "s-4" }))).not.toBe("");
		await until(
			async () => (await readConversation(owned.file)).some(record => record.text === "Understood: Status?"),
			"the answer",
		);
		expect((await owned.users()).filter(user => user.text === "Status?")).toHaveLength(1);
		// The answer that ended the turn it went into carries its number.
		const reply = (await readConversation(owned.file)).find(record => record.text === "Understood: Status?");
		expect(reply?.submissions).toEqual(["s-3"]);
		// Its terminal shows it as the supervisor's, never as the owner's own prompt: live after the turn, and resumed.
		const shownAsSupervisors = (screen: string[]) => {
			const body = screen.findIndex(row => row.trimEnd().endsWith("Status?"));
			const head = screen[body - 1] ?? "";
			return body > 0 && screen[body]!.trim() !== "Status?" && head.includes("supervisor") && !head.includes("IRC");
		};
		expect(shownAsSupervisors(await owned.screen())).toBe(true);
		await owned.resume();
		expect(shownAsSupervisors(await owned.screen())).toBe(true);

		// The suggested next message in the empty composer is nobody's draft: it holds nothing back.
		await owned.suggest("Run the tests next");
		expect(error(await client.call({ ...said, message: "Status again?", submission: "s-ghost" }))).toBe("");
		await until(
			async () => (await readConversation(owned.file)).some(record => record.text === "Understood: Status again?"),
			"the answer",
		);

		// What the owner writes, or is writing, comes first; a draft for as long as it is not left alone.
		await owned.draft("Half a thought");
		const writing = await client.call({ ...said, submission: "s-5" });
		expect(error(writing)).toContain("writing");
		expect(isRecord(writing.data) && isRecord(writing.data.passes) && typeof writing.data.passes.at).toBe("number");
		await owned.type("Done typing.");
		await until(async () => (await owned.users()).some(user => user.text === "Done typing."), "the owner's message");
		await Bun.sleep(quietMs);
		const unread = await client.call({ ...said, submission: "s-6" });
		expect(error(unread)).toContain("not read");
		// The supervisor's own read ends it, nothing of the session's: it passes by nothing else.
		expect(isRecord(unread.data) && unread.data.passes).toBeUndefined();

		// A supervisor's words are never a command: "/compact" goes in as words, and nothing compacts.
		const newest = (await readConversation(owned.file, { kinds: ["user"] })).at(-1)!.entry;
		expect(error(await client.call({ ...said, read: newest, message: "/compact", submission: "s-7" }))).toBe("");
		await until(async () => (await owned.users()).some(user => user.text === "/compact"), "the words");
		const users = await owned.users();
		expect(users.find(user => user.text === "/compact")?.sentBy).toBe("the-supervisor");
		expect((await owned.entries()).some(entry => entry.type === "compaction")).toBe(false);

		// A correction in the owner's name is read whole, as their own prompt is: no line of it folded or cut.
		await until(
			async () => (await readConversation(owned.file)).some(record => record.text === "Understood: /compact"),
			"the answer",
		);
		const long = [
			"First line of a longer correction.",
			"Second line.",
			"Third line.",
			"Fourth line, which a folded card would hide.",
			"A last line longer than any row of its terminal, so that it wraps onto the next row and keeps its final words: the-very-end",
		].join("\n");
		expect(error(await client.call({ ...said, read: newest, message: long, submission: "s-8" }))).toBe("");
		await until(async () => (await owned.screen()).join("\n").includes("the-very-end"), "the whole correction");
		const screen = (await owned.screen()).join("\n");
		expect(screen).toContain("Fourth line, which a folded card would hide.");
		expect(screen).not.toContain("more lines");

		// Its terminal said when the supervision began; as quietly, when it ends, and once.
		const release = { type: "supervise_release", supervisor: "the-supervisor", conversation: owned.sessionId, token };
		await client.call(release);
		await client.call(release);
		const ended = (await owned.screen()).filter(row => row.includes("No longer supervised by"));
		expect(ended).toHaveLength(1);
	}, 30_000);

	it("lets one of two messages sent at once in: the other waits for the session's answer", async () => {
		await using owned = await Owned.start(home.path(), 0, 1_000);
		const { session, replies, authStorage } = supervisorSession(home);
		const supervisor = new Supervisor(session, {
			model: () => undefined,
			readClaims: async () => [],
			room: () => [owned.room()],
			lookMs: 50,
		});
		const status = (text: string) => ({
			type: "toolCall" as const,
			name: "supervise",
			arguments: { action: "say", session: "Child", kind: "status", text },
		});
		try {
			await supervisor.own([{ sessionId: owned.sessionId, title: "Child" }]);
			replies.push({ content: [status("Status?"), status("Status, now?")] });
			await session.prompt("Ask Child twice.");
			const said = results(session).slice(-2);
			expect(said.filter(result => result.includes("Sent to Child.")).length).toBe(1);
			// Sent is taken by Child: its entry is written as Child goes on with it.
			const sent = async () => (await owned.users()).filter(user => user.sentBy !== undefined);
			await until(async () => (await sent()).length > 0, "the message in Child's file");
			expect(await sent()).toHaveLength(1);
		} finally {
			supervisor.close();
			await session.dispose();
			authStorage.close();
		}
	}, 30_000);

	it("holds the owner's quote to what they wrote, never the question they answered or an option", async () => {
		await using owned = await Owned.start(home.path());
		const { session, authStorage } = supervisorSession(home);
		const supervisor = new Supervisor(session, {
			model: () => undefined,
			readClaims: async () => [],
			room: () => [owned.room()],
			lookMs: 50,
		});
		try {
			await supervisor.own([{ sessionId: owned.sessionId, title: "Child" }]);
			await owned.ask("Two questions.");
			await owned.answer(
				[
					{ question: "Shall we drop the old cache?", answer: "Keep the old cache for now" },
					{ question: "Which port?", answer: "Port 5433", typed: "Port 5433" },
				],
				[{ option: "Rewrite the parser", text: "only the lexer" }],
			);
			await until(() => supervised(session).some(text => text.includes("Port 5433")), "the answer");
			await expect(supervisor.note("Child", [{ item: "cache", request: "drop the old cache" }])).rejects.toThrow(
				"word for word",
			);
			await expect(supervisor.note("Child", [{ item: "parser", request: "Rewrite the parser" }])).rejects.toThrow(
				"word for word",
			);
			// A label the owner chose is a choice, not their words.
			await expect(supervisor.note("Child", [{ item: "cache", request: "Keep the old cache" }])).rejects.toThrow(
				"word for word",
			);
			expect(await supervisor.note("Child", [{ item: "port", request: "Port 5433" }])).toContain("Port 5433");
			expect(await supervisor.note("Child", [{ item: "lexer", request: "only the lexer" }])).toContain(
				"only the lexer",
			);
		} finally {
			supervisor.close();
			await session.dispose();
			authStorage.close();
		}
	}, 30_000);

	it("takes up nothing in a fork, nor of a supervision that changed while it was taken up", async () => {
		await using owned = await Owned.start(home.path());
		const { session, authStorage } = supervisorSession(home);
		const opened = Promise.withResolvers<void>();
		let isBlocked = true;
		const supervisor = new Supervisor(session, {
			model: () => undefined,
			readClaims: async () => [],
			room: () => [owned.room()],
			lookMs: 50,
			// The first time, reading the owned session waits until the test lets it go on.
			source: async (_owned, file, progress) => {
				if (isBlocked) await opened.promise;
				return file ? OwnedWatch.from(file, progress) : undefined;
			},
		});
		try {
			const owning = supervisor.own([{ sessionId: owned.sessionId, title: "Child" }]);
			// Its journal keeps the assignment; taking it up waits.
			await until(
				() =>
					session.sessionManager
						.getEntries()
						.some(entry => entry.type === "custom" && entry.customType === SUPERVISION_TYPE),
				"the assignment",
			);
			await supervisor.own([]);
			expect(await owned.supervisedBy()).toBeNull();
			isBlocked = false;
			opened.resolve();
			await owning;
			expect(session.getEnabledToolNames()).not.toContain("supervise");
			expect(supervised(session)).toHaveLength(0);

			await supervisor.own([{ sessionId: owned.sessionId, title: "Child" }]);
			expect(supervisor.owned).toHaveLength(1);
			// A fork is another conversation: what the journal it copied records is not its own.
			await session.fork();
			await supervisor.start();
			expect(supervisor.owned).toHaveLength(0);
			expect(session.getEnabledToolNames()).not.toContain("supervise");
		} finally {
			supervisor.close();
			await session.dispose();
			authStorage.close();
		}
	}, 30_000);

	it("lets go of a session another supervisor took over, and tells the owner", async () => {
		await using owned = await Owned.start(home.path());
		const first = supervisorSession(home);
		const second = supervisorSession(home);
		// The room shows the session's own record, as the session publishes it.
		let by: MeshPeer["supervisedBy"];
		const room = () => [{ ...owned.room(), supervisedBy: by }];
		const options = { model: () => undefined, readClaims: async () => [], room, lookMs: 50 };
		const firstSupervisor = new Supervisor(first.session, options);
		const secondSupervisor = new Supervisor(second.session, options);
		const notices: string[] = [];
		first.session.subscribe(event => {
			if (event.type === "notice" && event.source === "supervisor") notices.push(event.message);
		});
		try {
			await firstSupervisor.own([{ sessionId: owned.sessionId, title: "Child" }]);
			by = { supervisor: first.session.sessionManager.getSessionId(), since: Date.now() };
			await Bun.sleep(200);
			expect(firstSupervisor.owned).toHaveLength(1);
			await secondSupervisor.own([{ sessionId: owned.sessionId, title: "Child" }]);
			by = { supervisor: second.session.sessionManager.getSessionId(), since: Date.now() };
			await until(() => firstSupervisor.owned.length === 0, "the first letting go");
			expect(notices.at(-1)).toContain("I let it go");
			expect(first.session.getEnabledToolNames()).not.toContain("supervise");
			expect(secondSupervisor.owned).toHaveLength(1);
		} finally {
			firstSupervisor.close();
			secondSupervisor.close();
			await first.session.dispose();
			await second.session.dispose();
			first.authStorage.close();
			second.authStorage.close();
		}
	}, 30_000);

	it("takes a number of /supervise for the session the list showed by it, and none that no longer runs", async () => {
		const { session, authStorage } = supervisorSession(home);
		const peer = (pid: number, sessionId: string, title: string): MeshPeer => ({
			pid,
			project: home.path(),
			sessionFile: null,
			sessionId,
			status: "idle",
			agents: [],
			title,
		});
		let room = [peer(11, "a", "Api"), peer(12, "b", "Web")];
		const unbind = bindSupervisor(session, () => room);
		const said: string[] = [];
		const ctx = {
			session,
			composer: { clearDraft() {} },
			showStatus: (text: string) => said.push(text),
			showWarning: (text: string) => said.push(text),
			showHookConfirm: async () => false,
		};
		const supervise = (args: string) =>
			handleSuperviseTui({ name: "supervise", args, text: `/supervise ${args}` }, {
				ctx,
				draftDetached: true,
			} as never);
		try {
			await supervise("1");
			expect(said.at(-1)).toContain("/supervise alone lists");
			await supervise("");
			expect(said.at(-1)).toContain("1. Api");
			// The first of the list ends: its number is no other session's.
			room = [peer(12, "b", "Web")];
			await supervise("1");
			expect(said.at(-1)).toBe("1. Api no longer runs: /supervise alone lists them anew.");
			await supervise("3");
			expect(said.at(-1)).toContain("The list shows no 3");
			// Another conversation of this session saw no list: the number of the one before is none of its.
			await supervise("");
			await session.newSession();
			await supervise("1");
			expect(said.at(-1)).toContain("The list shows no 1");
		} finally {
			unbind();
			await session.dispose();
			authStorage.close();
		}
	});

	it("keeps who supervises a session in the session itself: not in a fork, not back on an older branch, never itself", async () => {
		const cwd = home.join("supervised");
		const authStorage = createInMemoryAuthStorage();
		const model = getTestModel("anthropic", candidate => candidate.id === "claude-sonnet-4-5");
		const session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(cwd, cwd),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage),
		});
		const supervisedSide = new Supervised(session);
		const conversation = () => session.sessionManager.getSessionId();
		try {
			session.sessionManager.appendMessage({ role: "user", content: "Hello", timestamp: Date.now() });
			const before = session.sessionManager.appendMessage(createAssistantMessage("Hello, owner"));
			const { token } = await supervisedSide.assign({
				supervisor: "supervisor-a",
				conversation: conversation(),
				prior: null,
			});
			expect(supervisedSide.held?.supervisor).toBe("supervisor-a");
			// A takeover names who it takes over from: another than that one, and it is refused.
			await expect(
				supervisedSide.assign({ supervisor: "supervisor-b", conversation: conversation(), prior: null }),
			).rejects.toThrow("Another supervisor holds it");
			await supervisedSide.release({ supervisor: "supervisor-a", conversation: conversation(), token });
			expect(supervisedSide.held?.supervisor).toBeUndefined();
			// Back on the branch from before it ended: it stays ended.
			session.sessionManager.branch(before);
			expect(supervisedSide.held?.supervisor).toBeUndefined();

			// A session that supervises others is a session like any: it may have a supervisor of its own.
			session.sessionManager.appendCustomEntry(SUPERVISION_TYPE, {
				supervisor: conversation(),
				owns: [{ sessionId: "child", token: "t", since: 1 }],
				releasing: [],
			});
			// Only nobody supervises itself: not directly, not through the supervisors above its supervisor.
			const room = new Map([
				["supervisor-b", "supervisor-c"],
				["supervisor-c", conversation()],
			]);
			const above = (id: string) => room.get(id);
			await expect(
				supervisedSide.assign({ supervisor: conversation(), conversation: conversation(), prior: null }, above),
			).rejects.toThrow("cannot supervise it");
			await expect(
				supervisedSide.assign({ supervisor: "supervisor-b", conversation: conversation(), prior: null }, above),
			).rejects.toThrow("cannot supervise it");
			// Whom it owns, its own journal tells, before any room shows it.
			await expect(
				supervisedSide.assign({ supervisor: "child", conversation: conversation(), prior: null }, above),
			).rejects.toThrow("cannot supervise it");
			room.delete("supervisor-c");
			await supervisedSide.assign({ supervisor: "supervisor-b", conversation: conversation(), prior: null }, above);
			expect(supervisedSide.held?.supervisor).toBe("supervisor-b");
			// A fork is another conversation: nobody supervises it.
			await session.fork();
			expect(supervisedSide.held?.supervisor).toBeUndefined();
		} finally {
			await session.dispose();
			authStorage.close();
		}
	});

	describe("against a scripted session", () => {
		/** An owned session's conversation the test writes, and what reaches it of the supervisor's. */
		function scripted(records: ConversationRecord[], status: () => MeshPeer["status"] = () => "idle") {
			let seen = records.length;
			const source: OwnedSource = {
				async look() {
					const fresh = records.slice(seen);
					seen = records.length;
					return fresh.length > 0 ? { records: fresh, compacted: false } : undefined;
				},
				async read(read) {
					const after = read.after === undefined ? -1 : records.findIndex(record => record.entry === read.after);
					if (read.after !== undefined && after < 0) throw new ToolError(`No entry ${read.after}`);
					const selected = records
						.slice(after + 1)
						.filter(record => inWindow(record.at, read) && (read.kinds?.includes(record.kind) ?? true));
					return read.limit === undefined ? selected : selected.slice(-read.limit);
				},
				async find(kind, matches) {
					return records.findLast(record => record.kind === kind && matches(record));
				},
			};
			const said: SayRequest[] = [];
			const released: string[] = [];
			const assigned: { conversation: string; prior: string | null }[] = [];
			let lost = 0;
			let duringAssign = () => {};
			/** What the session refuses, as it decides it for each message. */
			let refusing: (request: SayRequest) => Refused | undefined = () => undefined;
			const courier: Courier = {
				async assign(_peer, request, current) {
					// As a session's line does: what changed meanwhile sends nothing.
					duringAssign();
					if (!current()) throw new Refused("The supervision changed meanwhile: nothing was sent.");
					assigned.push({ conversation: request.conversation, prior: request.prior });
					// Each assignment its own: a later one of the same two sessions is told apart by its time.
					return { token: "token", since: assigned.length };
				},
				async release(_peer, request, current) {
					if (!current()) throw new Refused("The supervision changed meanwhile: nothing was sent.");
					released.push(request.conversation);
				},
				async say(_peer, request, current) {
					if (!current()) throw new Refused("The supervision changed meanwhile: nothing was sent.");
					const refusal = refusing(request);
					if (refusal) throw refusal;
					said.push(request);
					// The answer to it is lost: the session may have it or not.
					if (lost > 0) {
						lost--;
						throw new Error("The session closed its socket");
					}
				},
			};
			let isRunning = true;
			const peer = (): MeshPeer => ({
				pid: 1,
				project: home.path(),
				sessionFile: null,
				sessionId: "child",
				status: status(),
				agents: [],
			});
			return {
				source,
				courier,
				said,
				released,
				assigned,
				/** What happens while a session takes the assignment. */
				whileAssigning: (what: () => void) => {
					duringAssign = what;
				},
				loseNext: () => lost++,
				refuse: (decide: (request: SayRequest) => Refused | undefined) => {
					refusing = decide;
				},
				setRunning: (running: boolean) => {
					isRunning = running;
				},
				room: () => (isRunning ? [peer()] : []),
			};
		}

		const words = (entry: string, text: string, at: number): ConversationRecord => ({
			kind: "user",
			entry,
			at,
			text,
		});
		const answer = (entry: string, text: string, at: number): ConversationRecord => ({
			kind: "answer",
			entry,
			at,
			text,
			ending: "turn",
			to: "user",
		});

		it("counts the owner's newest words as read when they stood in its model's input, however old", async () => {
			const start = Date.now() - 60 * 60_000;
			const records = [
				words("u1", "Indent with tabs.", start),
				...Array.from({ length: 45 }, (_, index) =>
					answer(`a${index}`, `Step ${index}.`, start + (index + 1) * 1_000),
				),
			];
			const session = scripted(records);
			const { session: agent, replies, authStorage } = supervisorSession(home);
			const supervisor = new Supervisor(agent, {
				model: () => undefined,
				readClaims: async () => [],
				room: session.room,
				source: async () => session.source,
				courier: session.courier,
				timers: false,
			});
			try {
				await supervisor.own([{ sessionId: "child", title: "Child" }]);
				replies.push({
					content: [
						{
							type: "toolCall",
							name: "supervise",
							arguments: { action: "say", session: "Child", kind: "status", text: "Status?" },
						},
					],
				});
				await agent.prompt("Look after Child.");
				expect(session.said.at(-1)?.read).toBe("u1");
			} finally {
				supervisor.close();
				await agent.dispose();
				authStorage.close();
			}
		});

		it("raises an item again only after an answer or the owner's new ask, not for an announcement made before", async () => {
			const start = Date.now() - 60 * 60_000;
			const records = [words("u1", "Indent with tabs.", start)];
			const session = scripted(records);
			const { session: agent, authStorage } = supervisorSession(home);
			const readClaims: ReadClaims = async (_ledger, read) =>
				read.flatMap((record, from): Flag[] =>
					record.text.includes("tomorrow")
						? [
								{
									from,
									kind: "announce",
									item: "tabs",
									quote: record.text,
									value: new Date(Date.now() + 86_400_000).toISOString(),
								},
							]
						: record.kind === "user" && record.text.includes("again")
							? [{ from, kind: "request", item: "tabs", quote: record.text }]
							: [],
				);
			const supervisor = new Supervisor(agent, {
				model: () => undefined,
				readClaims,
				room: session.room,
				source: async () => session.source,
				courier: session.courier,
				timers: false,
			});
			try {
				await supervisor.own([{ sessionId: "child", title: "Child" }]);
				await supervisor.note("Child", [{ item: "tabs", request: "Indent with tabs" }]);
				records.push(answer("a1", "All tabs by tomorrow.", Date.now() - 1_000));
				await supervisor.look();
				expect(supervisor.status()).toContain("due");
				expect(await supervisor.say("Child", "proof", "Show me the diff.", { item: "tabs" })).toContain("Sent");
				// The announcement came before the raise: no answer since.
				await expect(supervisor.say("Child", "proof", "The diff?", { item: "tabs" })).rejects.toThrow(
					"neither has the session answered",
				);
				// The owner's words a moment after the raise.
				records.push(words("u2", "Tabs again, please.", Date.now() + 1_000));
				await supervisor.look();
				expect(await supervisor.say("Child", "proof", "The diff, please.", { item: "tabs" })).toContain("Sent");
			} finally {
				supervisor.close();
				await agent.dispose();
				authStorage.close();
			}
		});

		it("sends a message whose answer was lost again with its number and its evidence, within its assignment", async () => {
			const start = Date.now() - 60 * 60_000;
			const records = [words("u1", "Indent with tabs.", start)];
			const session = scripted(records);
			const { session: agent, replies, authStorage } = supervisorSession(home);
			const supervisor = new Supervisor(agent, {
				model: () => undefined,
				readClaims: async () => [],
				room: session.room,
				source: async () => session.source,
				courier: session.courier,
				timers: false,
			});
			const say = (kind: string, text: string) => ({
				content: [
					{
						type: "toolCall" as const,
						name: "supervise",
						arguments: { action: "say", session: "Child", kind, text },
					},
				],
			});
			try {
				await supervisor.own([{ sessionId: "child", title: "Child" }]);
				session.loseNext();
				replies.push(say("status", "Status?"));
				await agent.prompt("Ask Child.");
				expect(session.said[0]?.read).toBe("u1");
				// The owner writes again, and the supervisor reads it in a turn of its own.
				records.push(words("u2", "Spaces after all.", start + 1_000));
				await supervisor.look();
				replies.push(say("continue", "Go on."));
				await agent.prompt("Go on with Child.");
				// The lost one goes first, with its number and the owner's words it was written against: the session
				// refuses it, as the owner wrote since.
				expect(session.said[1]?.submission).toBe(session.said[0]?.submission);
				expect(session.said[1]?.read).toBe("u1");
				expect(results(agent).at(-1)).toContain("went in; nothing new");
				replies.push(say("continue", "Go on."));
				await agent.prompt("Once more.");
				expect(session.said[2]?.read).toBe("u2");
				expect(session.said[2]?.submission).not.toBe(session.said[0]?.submission);

				// One written under an assignment that ended is dead under the next.
				session.loseNext();
				await expect(supervisor.say("Child", "status", "Status now?")).rejects.toThrow("closed its socket");
				await supervisor.own([]);
				await supervisor.own([{ sessionId: "child", title: "Child" }]);
				await supervisor.say("Child", "continue", "Carry on.");
				expect(session.said.at(-1)?.message).toBe("Carry on.");
			} finally {
				supervisor.close();
				await agent.dispose();
				authStorage.close();
			}
		});

		it("takes the owner's words in the order they said them: asked, withdrawn, asked again with the same words, is open", async () => {
			const records: ConversationRecord[] = [];
			const session = scripted(records);
			const { session: agent, authStorage } = supervisorSession(home);
			// The flags out of order: each names the message it comes from, two of which hold the same words.
			const readClaims: ReadClaims = async () => [
				{ from: 2, kind: "request", item: "tabs", quote: "Use tabs." },
				{ from: 1, kind: "withdrawn", item: "tabs", quote: "Forget the tabs." },
				{ from: 0, kind: "request", name: "tabs", quote: "Use tabs." },
			];
			const supervisor = new Supervisor(agent, {
				model: () => undefined,
				readClaims,
				room: session.room,
				source: async () => session.source,
				courier: session.courier,
				timers: false,
			});
			try {
				await supervisor.own([{ sessionId: "child", title: "Child" }]);
				const at = Date.now() - 3_000;
				records.push(
					words("u1", "Use tabs.", at),
					words("u2", "Forget the tabs.", at + 1_000),
					words("u3", "Use tabs.", at + 2_000),
				);
				await supervisor.look();
				expect(supervisor.status()).toContain("- tabs: asked 2 times");
			} finally {
				supervisor.close();
				await agent.dispose();
				authStorage.close();
			}
		});

		it("wakes once what refused its message passed, without a beat: the session answered, and it sends anew itself", async () => {
			const records = [words("u1", "Indent with tabs. Write the docs.", Date.now() - 60 * 60_000)];
			const session = scripted(records);
			const { session: agent, replies, authStorage } = supervisorSession(home);
			const readClaims: ReadClaims = async (_ledger, read) =>
				read.flatMap((record, from): Flag[] =>
					record.kind === "user"
						? [
								{ from, kind: "request", name: "tabs", quote: "Indent with tabs." },
								{ from, kind: "request", name: "docs", quote: "Write the docs." },
							]
						: [],
				);
			const supervisor = new Supervisor(agent, {
				model: () => undefined,
				readClaims,
				room: session.room,
				source: async () => session.source,
				courier: session.courier,
				timers: false,
			});
			const correct = (item: string, quote: string, text: string) => ({
				type: "toolCall" as const,
				name: "supervise",
				arguments: { action: "say", session: "Child", kind: "correct", item, quote, text },
			});
			try {
				await supervisor.own([{ sessionId: "child", title: "Child" }]);
				await supervisor.look();
				// One message waits to be taken there: the second is refused, until the session answered.
				session.refuse(request =>
					request.item === "docs" && !records.some(record => record.kind === "answer")
						? new Refused("A message waits there to be taken.", {})
						: undefined,
				);
				replies.push({
					content: [
						correct("tabs", "Indent with tabs.", "Tabs, as the owner asked."),
						correct("docs", "Write the docs.", "And the docs."),
					],
				});
				await agent.prompt("Look after Child.");
				expect(session.said.map(each => each.item)).toEqual(["tabs"]);
				expect(results(agent).at(-1)).toContain("You are woken when it is free");
				// The session answers, another turn than the one the message went into: the refusal passed, and the
				// supervisor is woken with what it sees now, and decides to send it.
				replies.push({ content: [correct("docs", "Write the docs.", "And the docs.")] });
				records.push(answer("a1", "The build is green.", Date.now() + 1_000));
				await supervisor.look();
				const woken = JSON.stringify(agent.agent.state.messages);
				expect(woken).toContain("is free again");
				expect(woken).not.toContain("answered your message");
				expect(session.said.map(each => each.item)).toEqual(["tabs", "docs"]);
				// One answer ends the turn both its messages went into: each is answered, and wakes it once.
				const both = session.said.map(each => each.submission);
				records.push({ ...answer("a2", "Tabs and docs are in.", Date.now() + 2_000), submissions: both });
				await supervisor.look();
				const answered = JSON.stringify(agent.agent.state.messages);
				expect(answered).toContain('answered your message about \\"docs\\"');
				expect(answered).toContain('answered your message about \\"tabs\\"');
			} finally {
				supervisor.close();
				await agent.dispose();
				authStorage.close();
			}
		});

		it("lets a claim quote the question the session asked, as it was shown", async () => {
			const start = Date.now() - 60 * 60_000;
			const records: ConversationRecord[] = [
				words("u1", "Use port 5433.", start),
				{
					kind: "answer",
					entry: "a1",
					at: start + 1_000,
					text: "Before I go on:",
					ending: "ask",
					to: "user",
					question: "Port 5433 is set everywhere now; shall I restart the server?",
				},
			];
			const session = scripted(records);
			const { session: agent, authStorage } = supervisorSession(home);
			const supervisor = new Supervisor(agent, {
				model: () => undefined,
				readClaims: async () => [],
				room: session.room,
				source: async () => session.source,
				courier: session.courier,
				timers: false,
			});
			try {
				await supervisor.own([{ sessionId: "child", title: "Child" }]);
				const ledger = await supervisor.note("Child", [
					{ item: "port", request: "Use port 5433.", claim: "Port 5433 is set everywhere now" },
				]);
				expect(ledger).toContain("Port 5433 is set everywhere now");
				await expect(
					supervisor.note("Child", [{ item: "port", claim: "Port 5433 is set nowhere" }]),
				).rejects.toThrow("nor a question it asked");
				// An id it no longer owns names no other session, whatever name stands beside it.
				await expect(supervisor.note("Child (gone-1)", [{ item: "port", proof: "Seen." }])).rejects.toThrow(
					"You do not own gone-1",
				);
			} finally {
				supervisor.close();
				await agent.dispose();
				authStorage.close();
			}
		});

		it("tells a standstill by the run state the room shows of a real session: none while it runs, one once idle", async () => {
			const model = getTestModel("anthropic", candidate => candidate.id === "claude-sonnet-4-5");
			const runs = createInMemoryAuthStorage();
			runs.keys.setRuntime(model.provider, "test-key");
			const { session: real } = await createAgentSession({
				cwd: home.path(),
				agentDir: home.path(),
				authStorage: runs,
				modelRegistry: new ModelRegistry(runs, home.join("models.yml")),
				settings: Settings.isolated(),
				sessionManager: SessionManager.inMemory(),
				model,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				rules: [],
				preloadedCustomToolPaths: [],
				toolNames: ["read"],
			});
			const answering = Promise.withResolvers<void>();
			const mock = createMockModel({
				handler: async () => {
					await answering.promise;
					return { content: ["On it."] };
				},
			});
			real.agent.streamFn = mock.stream;
			// The owner's words are the newest: work is open there.
			const session = scripted([words("u1", "Indent with tabs.", Date.now() - 60_000)], () =>
				roomStatus(AgentRegistry.global()),
			);
			const { session: agent, authStorage } = supervisorSession(home);
			const supervisor = new Supervisor(agent, {
				model: () => undefined,
				readClaims: async () => [],
				room: session.room,
				source: async () => session.source,
				courier: session.courier,
				timers: false,
			});
			const stands = () => JSON.stringify(agent.agent.state.messages).includes("stands still");
			try {
				await supervisor.own([{ sessionId: "child", title: "Child" }]);
				// Started, no run yet: idle.
				expect(roomStatus(AgentRegistry.global())).toBe("idle");
				const run = real.prompt("Go.");
				await until(() => roomStatus(AgentRegistry.global()) === "running", "its run");
				await supervisor.beat();
				expect(stands()).toBe(false);
				answering.resolve();
				await run;
				expect(roomStatus(AgentRegistry.global())).toBe("idle");
				await supervisor.beat();
				expect(stands()).toBe(true);
			} finally {
				supervisor.close();
				await agent.dispose();
				authStorage.close();
				await real.dispose();
				runs.close();
			}
		});

		it("notes several items in one call, answers with those alone, and notes nothing when one does not hold", async () => {
			const start = Date.now() - 60 * 60_000;
			const records = [
				words("u1", "Indent with tabs.", start),
				words("u2", "Write the docs.", start + 1_000),
				words("u3", "Add the tail.", start + 2_000),
				answer("a1", "Tabs are in.", start + 3_000),
			];
			const session = scripted(records);
			const { session: agent, authStorage } = supervisorSession(home);
			const supervisor = new Supervisor(agent, {
				model: () => undefined,
				readClaims: async () => [],
				room: session.room,
				source: async () => session.source,
				courier: session.courier,
				timers: false,
			});
			try {
				await supervisor.own([{ sessionId: "child", title: "Child" }]);
				const first = await supervisor.note("Child", [
					{ item: "tabs", request: "Indent with tabs." },
					{ item: "docs", request: "Write the docs." },
					{ item: "tail", request: "Add the tail." },
				]);
				expect(first).toContain("- tabs:");
				expect(first).toContain("- tail:");
				const second = await supervisor.note("Child", [
					{ item: "tabs", claim: "Tabs are in." },
					{ item: "tabs", proof: "The diff has tabs only." },
					{ item: "tail", merge: "docs" },
				]);
				// The items it changed, and nothing else of the ledger.
				expect(second).toContain("claims");
				expect(second).toContain("- tail: closed");
				expect(second).toContain("- docs: asked 2 times");
				expect(second).not.toContain("1 closed.");
				// Open into open only: what was merged away merges nothing more, and the asks move once.
				await expect(
					supervisor.note("Child", [
						{ item: "tabs", merge: "docs" },
						{ item: "docs", merge: "tabs" },
					]),
				).rejects.toThrow("only open items merge");
				// One change that does not hold: nothing of the call is noted.
				await expect(
					supervisor.note("Child", [
						{ item: "docs", close: "Written." },
						{ item: "nothing", request: "Words nobody wrote." },
					]),
				).rejects.toThrow("Nothing was noted");
				expect(supervisor.status()).toContain("- docs:");
				// The status: each open item in a line without its words, the closed ones counted; one item whole on ask.
				const status = supervisor.status();
				expect(status).not.toContain("Indent with tabs.");
				expect(status).toContain("1 closed.");
				expect(supervisor.status("Child", "tabs")).toContain('"Indent with tabs."');
			} finally {
				supervisor.close();
				await agent.dispose();
				authStorage.close();
			}
		});

		it("shows in a wake what of the ledger moved since it was shown, never the ledger again", async () => {
			const start = Date.now() - 60 * 60_000;
			const records = [words("u1", "Indent with tabs.", start)];
			const session = scripted(records);
			const { session: agent, authStorage } = supervisorSession(home);
			const readClaims: ReadClaims = async (_ledger, read) =>
				read.flatMap((record, from): Flag[] =>
					record.kind !== "user"
						? []
						: [
								{
									from,
									kind: "request",
									name: record.text.includes("tabs") ? "tabs" : "docs",
									quote: record.text,
								},
							],
				);
			const supervisor = new Supervisor(agent, {
				model: () => undefined,
				readClaims,
				room: session.room,
				source: async () => session.source,
				courier: session.courier,
				timers: false,
			});
			const wakes = () => supervised(agent).filter(text => text.startsWith("You woke."));
			try {
				await supervisor.own([{ sessionId: "child", title: "Child" }]);
				await supervisor.look();
				records.push(answer("a1", "On it.", start + 1_000));
				await supervisor.look();
				await supervisor.beat();
				expect(wakes().at(-1)).toContain('part="ledger moved"');
				expect(wakes().at(-1)).toContain("- tabs: asked");
				records.push(words("u2", "Write the docs.", start + 2_000), answer("a2", "Docs next.", start + 3_000));
				await supervisor.look();
				await supervisor.beat();
				// The new item, not the one shown before.
				expect(wakes().at(-1)).toContain("- docs: asked");
				expect(wakes().at(-1)).not.toContain("- tabs:");
			} finally {
				supervisor.close();
				await agent.dispose();
				authStorage.close();
			}
		});

		it("wakes at once for a finding of a request of the last day; one of an older item and a risky step wait for the beat", async () => {
			const old = Date.now() - 2 * 86_400_000;
			const records = [words("u1", "Indent with tabs.", old), words("u2", "Write the docs.", Date.now() - 60_000)];
			const session = scripted(records);
			const { session: agent, mock, authStorage } = supervisorSession(home);
			const readClaims: ReadClaims = async (_ledger, read) =>
				read.flatMap((record, from): Flag[] => {
					const quote = record.text;
					if (record.kind === "user")
						return [{ from, kind: "request", name: quote.includes("tabs") ? "tabs" : "docs", quote }];
					if (quote.includes("deleting")) return [{ from, kind: "risky", quote }];
					return [{ from, kind: "done", item: quote.includes("Tabs") ? "tabs" : "docs", quote }];
				});
			const supervisor = new Supervisor(agent, {
				model: () => undefined,
				readClaims,
				room: session.room,
				source: async () => session.source,
				courier: session.courier,
				timers: false,
			});
			const woke = (text: string) => mock.calls.some(call => JSON.stringify(call.context.messages).includes(text));
			try {
				await supervisor.own([{ sessionId: "child", title: "Child" }]);
				await supervisor.look();
				records.push(
					answer("a1", "Tabs are finished.", Date.now()),
					answer("a2", "I am deleting the old cache.", Date.now() + 1),
					answer("a3", "Docs are finished.", Date.now() + 2),
				);
				await supervisor.look();
				expect(woke("docs: claimed done")).toBe(true);
				expect(woke("tabs: claimed done")).toBe(false);
				expect(woke("begins to delete")).toBe(false);
				// What waits outlasts a restart: the next supervisor of this conversation tells it with the beat.
				supervisor.close();
				const second = new Supervisor(agent, {
					model: () => undefined,
					readClaims,
					room: session.room,
					source: async () => session.source,
					courier: session.courier,
					timers: false,
				});
				await second.start();
				await second.beat();
				second.close();
				expect(woke("tabs: claimed done")).toBe(true);
				expect(woke("begins to delete")).toBe(true);
				// Told, it waits no more.
				const waiting = agent.sessionManager
					.getEntries()
					.findLast(entry => entry.type === "custom" && entry.customType === LEDGER_TYPE);
				expect(waiting?.type === "custom" && isRecord(waiting.data) && waiting.data.waiting).toBeFalsy();
			} finally {
				supervisor.close();
				await agent.dispose();
				authStorage.close();
			}
		});

		it("tells at the beat what waits as far as the wake has room, and keeps the rest waiting for the next", async () => {
			const records = [words("u1", "Indent with tabs.", Date.now() - 60_000)];
			const session = scripted(records);
			const { session: agent, authStorage } = supervisorSession(home);
			// Twelve risky steps in one answer, each long: more than one wake has room for.
			const readClaims: ReadClaims = async (_ledger, read) =>
				read.flatMap((record, from): Flag[] =>
					record.kind === "user"
						? []
						: Array.from({ length: 12 }, (_, index) => ({
								from,
								kind: "risky" as const,
								quote: `Step ${index}: ${"deleting ".repeat(150)}`,
							})),
				);
			const supervisor = new Supervisor(agent, {
				model: () => undefined,
				readClaims,
				room: session.room,
				source: async () => session.source,
				courier: session.courier,
				timers: false,
			});
			const waiting = () => {
				const entry = agent.sessionManager
					.getEntries()
					.findLast(each => each.type === "custom" && each.customType === LEDGER_TYPE);
				const data = entry?.type === "custom" && isRecord(entry.data) ? entry.data.waiting : undefined;
				return Array.isArray(data) ? data.length : 0;
			};
			try {
				await supervisor.own([{ sessionId: "child", title: "Child" }]);
				await supervisor.look();
				records.push(answer("a1", "Cleaning up.", Date.now()));
				await supervisor.look();
				expect(waiting()).toBe(12);
				await supervisor.beat();
				const left = waiting();
				expect(left).toBeGreaterThan(0);
				expect(left).toBeLessThan(12);
				await supervisor.beat();
				expect(waiting()).toBe(0);
			} finally {
				supervisor.close();
				await agent.dispose();
				authStorage.close();
			}
		});

		it("checks an item again after the look before a message: one the owner withdrew meanwhile is not raised", async () => {
			const records: ConversationRecord[] = [words("u1", "Indent with tabs.", Date.now() - 60_000)];
			const session = scripted(records);
			const { session: agent, authStorage } = supervisorSession(home);
			const readClaims: ReadClaims = async (_ledger, read) =>
				read.flatMap((record, from): Flag[] =>
					record.text.startsWith("Forget")
						? [{ from, kind: "withdrawn", item: "tabs", quote: record.text }]
						: [{ from, kind: "request", name: "tabs", quote: record.text }],
				);
			const supervisor = new Supervisor(agent, {
				model: () => undefined,
				readClaims,
				room: session.room,
				source: async () => session.source,
				courier: session.courier,
				timers: false,
			});
			try {
				await supervisor.own([{ sessionId: "child", title: "Child" }]);
				await supervisor.look();
				records.push(words("u2", "Forget the tabs.", Date.now()));
				await expect(supervisor.say("Child", "proof", "Show me the tabs.", { item: "tabs" })).rejects.toThrow(
					"is closed",
				);
				expect(session.said).toHaveLength(0);
			} finally {
				supervisor.close();
				await agent.dispose();
				authStorage.close();
			}
		});

		it("asks nothing more once its supervision changed while it was assigning, and lets go of what it assigned", async () => {
			const session = scripted([words("u1", "Indent with tabs.", Date.now() - 60_000)]);
			const { session: agent, authStorage } = supervisorSession(home);
			const second: MeshPeer = { ...session.room()[0]!, pid: 2, sessionId: "child-2" };
			const supervisor = new Supervisor(agent, {
				model: () => undefined,
				readClaims: async () => [],
				room: () => [...session.room(), second],
				source: async () => session.source,
				courier: session.courier,
				timers: false,
			});
			try {
				const both = [
					{ sessionId: "child", title: "Child" },
					{ sessionId: "child-2", title: "Child 2" },
				];
				// The supervisor's conversation goes on anew while the line to the first session opens: nothing goes.
				session.whileAssigning(() => void supervisor.start());
				await expect(supervisor.own(both)).rejects.toThrow("changed meanwhile");
				expect(session.assigned).toEqual([]);
				expect(session.released).toEqual([]);
				// It goes on anew while the line to the second opens: the second is not asked, the first let go of.
				let lines = 0;
				session.whileAssigning(() => {
					if (lines++ === 1) void supervisor.start();
				});
				await expect(supervisor.own(both)).rejects.toThrow("changed meanwhile");
				expect(session.assigned.map(each => each.conversation)).toEqual(["child"]);
				expect(session.released).toEqual(["child"]);
			} finally {
				supervisor.close();
				await agent.dispose();
				authStorage.close();
			}
		});

		it("reads what the owner said while it was off, when it finds the session again at another file", async () => {
			const start = Date.now() - 60 * 60_000;
			const moved = scripted([words("u1", "Indent with tabs.", start)]);
			const stale = scripted([]);
			let file = "stale";
			const { session: agent, authStorage } = supervisorSession(home);
			const readClaims: ReadClaims = async (_ledger, read) =>
				read.flatMap((record, from): Flag[] => [{ from, kind: "request", name: "tabs", quote: record.text }]);
			const supervisor = new Supervisor(agent, {
				model: () => undefined,
				readClaims,
				room: () => moved.room().map(peer => ({ ...peer, sessionFile: file })),
				source: async (_owned, at) => (at === "moved" ? moved.source : stale.source),
				courier: moved.courier,
				timers: false,
			});
			try {
				await supervisor.own([{ sessionId: "child", title: "Child" }]);
				expect(supervisor.status()).not.toContain("- tabs:");
				file = "moved";
				await supervisor.look();
				expect(supervisor.status()).toContain("- tabs:");
			} finally {
				supervisor.close();
				await agent.dispose();
				authStorage.close();
			}
		});

		it("counts the owner's words as read only once it saw them whole", async () => {
			const long = `${"Context. ".repeat(300)}And never touch the ledger.`;
			const session = scripted([words("u1", long, Date.now() - 60 * 60_000)]);
			const { session: agent, replies, authStorage } = supervisorSession(home);
			const supervisor = new Supervisor(agent, {
				model: () => undefined,
				readClaims: async () => [],
				room: session.room,
				source: async () => session.source,
				courier: session.courier,
				timers: false,
			});
			const call = (args: Record<string, unknown>) => ({
				content: [{ type: "toolCall" as const, name: "supervise", arguments: { session: "Child", ...args } }],
			});
			try {
				await supervisor.own([{ sessionId: "child", title: "Child" }]);
				replies.push(call({ action: "say", kind: "status", text: "Status?" }));
				await agent.prompt("Ask Child.");
				expect(session.said[0]?.read).toBeUndefined();
				replies.push(call({ action: "read" }), call({ action: "say", kind: "status", text: "Status now?" }));
				await agent.prompt("Read it first.");
				expect(session.said[1]?.read).toBe("u1");
			} finally {
				supervisor.close();
				await agent.dispose();
				authStorage.close();
			}
		});

		it("goes on in a long message where its reading stopped, also after a restart", async () => {
			const long = Array.from({ length: 9 }, (_, index) => `Section ${index}. ${"Words. ".repeat(1_400)}`).join(
				"\n",
			);
			const records = [words("u1", long, Date.now() - 60 * 60_000)];
			const session = scripted(records);
			const { session: agent, authStorage } = supervisorSession(home);
			const seen: string[] = [];
			let fail = 1;
			const readClaims: ReadClaims = async (_ledger, read) => {
				if (seen.length === 1 && fail-- > 0) throw new Error("the model is down");
				seen.push(...read.map(record => record.text.slice(0, 12)));
				return [];
			};
			const options = {
				model: () => undefined,
				readClaims,
				room: session.room,
				source: async () => session.source,
				courier: session.courier,
				timers: false,
			};
			const first = new Supervisor(agent, options);
			await first.own([{ sessionId: "child", title: "Child" }]);
			await first.look();
			first.close();
			expect(seen).toEqual(["Section 0. W"]);
			const second = new Supervisor(agent, options);
			try {
				await second.start();
				await second.look();
				expect(seen[1]).not.toBe("Section 0. W");
				expect(new Set(seen).size).toBe(seen.length);
			} finally {
				second.close();
				await agent.dispose();
				authStorage.close();
			}
		});

		it("shows by name what had no new word for a day, but what the owner asked for three times, until a new word", async () => {
			let clock = Date.parse("2026-12-10T12:00:00Z");
			const records: ConversationRecord[] = [];
			const session = scripted(records);
			const { session: agent, authStorage } = supervisorSession(home);
			const readClaims: ReadClaims = async (ledger, read) =>
				read.flatMap((record, from): Flag[] => {
					const name = record.text.includes("tabs") ? "tabs" : "docs";
					const known = ledger.some(item => item.name === name);
					return [
						known
							? { from, kind: "request", item: name, quote: record.text }
							: { from, kind: "request", name, quote: record.text },
					];
				});
			const supervisor = new Supervisor(agent, {
				model: () => undefined,
				readClaims,
				room: session.room,
				source: async () => session.source,
				courier: session.courier,
				timers: false,
				now: () => clock,
			});
			const owner = async (entry: string, text: string) => {
				records.push(words(entry, text, clock));
				await supervisor.look();
			};
			try {
				await supervisor.own([{ sessionId: "child", title: "Child" }]);
				await owner("u1", "Use tabs.");
				await owner("u2", "Use tabs, I said.");
				await owner("u3", "Use tabs, really.");
				await owner("u4", "Write the docs.");
				clock += 2 * 24 * 60 * 60_000;
				const quiet = supervisor.status();
				expect(quiet).toContain("- tabs: asked 3 times");
				expect(quiet).not.toContain("- docs:");
				expect(quiet).toContain("by name: docs");
				await owner("u5", "The docs, please.");
				expect(supervisor.status()).toContain("- docs: asked 2 times");
			} finally {
				supervisor.close();
				await agent.dispose();
				authStorage.close();
			}
		});

		it("reads every owner request from its own cursor: past a restart, past forty answers, a long one to its end", async () => {
			const start = Date.now() - 60 * 60_000;
			const records: ConversationRecord[] = [words("u1", "Indent with tabs.", start)];
			const session = scripted(records);
			const { session: agent, authStorage } = supervisorSession(home);
			const seen: string[] = [];
			const readClaims: ReadClaims = async (_ledger, read) =>
				read.flatMap((record, from): Flag[] => {
					seen.push(record.text);
					const quote = record.text.match(/(?:Indent with tabs|Write the docs|Add the tail)\./)?.[0];
					return record.kind === "user" && quote
						? [{ from, kind: "request", name: quote.split(" ")[0]!.toLowerCase(), quote }]
						: [];
				});
			const options = {
				model: () => undefined,
				readClaims,
				room: session.room,
				source: async () => session.source,
				courier: session.courier,
				timers: false,
			};
			const first = new Supervisor(agent, options);
			await first.own([{ sessionId: "child", title: "Child" }]);
			await first.look();
			expect(first.status()).toContain("- indent:");
			first.close();
			// While it was down: a request, then forty-five answers, then a request whose words end a long message.
			records.push(words("u2", "Write the docs.", start + 1_000));
			for (let index = 0; index < 45; index++)
				records.push(answer(`a${index}`, `Step ${index}.`, start + 2_000 + index));
			records.push(words("u3", `${"Background. ".repeat(6_000)}\nAdd the tail.`, start + 3_000));
			const second = new Supervisor(agent, options);
			try {
				await second.start();
				await second.look();
				const status = second.status();
				expect(status).toContain("- write:");
				expect(status).toContain("- add:");
				// Nothing read twice: the first request once.
				expect(seen.filter(text => text === "Indent with tabs.")).toHaveLength(1);
			} finally {
				second.close();
				await agent.dispose();
				authStorage.close();
			}
		});

		it("keeps what it could not read, says so once, and reads it when its time comes", async () => {
			let clock = Date.now();
			const records: ConversationRecord[] = [];
			const session = scripted(records);
			const { session: agent, authStorage } = supervisorSession(home);
			const notices: string[] = [];
			agent.subscribe(event => {
				if (event.type === "notice" && event.source === "supervisor") notices.push(event.message);
			});
			let isDown = true;
			const readClaims: ReadClaims = async (_ledger, read) => {
				if (isDown) throw new Error("the model is down");
				return read.flatMap((record, from): Flag[] => [
					{ from, kind: "request", name: "tabs", quote: record.text },
				]);
			};
			const supervisor = new Supervisor(agent, {
				model: () => undefined,
				readClaims,
				room: session.room,
				source: async () => session.source,
				courier: session.courier,
				timers: false,
				now: () => clock,
			});
			try {
				await supervisor.own([{ sessionId: "child", title: "Child" }]);
				records.push(words("u1", "Indent with tabs.", clock));
				await supervisor.look();
				await supervisor.look();
				expect(notices).toHaveLength(1);
				expect(supervisor.status()).not.toContain("- tabs:");
				isDown = false;
				clock += 11 * 60_000;
				await supervisor.look();
				expect(supervisor.status()).toContain("- tabs:");
			} finally {
				supervisor.close();
				await agent.dispose();
				authStorage.close();
			}
		});

		it("takes a claim in the same read as the request it is of", async () => {
			const records: ConversationRecord[] = [];
			const session = scripted(records);
			const { session: agent, authStorage } = supervisorSession(home);
			const readClaims: ReadClaims = async () => [
				{ from: 1, kind: "done", item: "tabs", quote: "All tabs." },
				{ from: 0, kind: "request", name: "tabs", quote: "Indent with tabs." },
			];
			const supervisor = new Supervisor(agent, {
				model: () => undefined,
				readClaims,
				room: session.room,
				source: async () => session.source,
				courier: session.courier,
				timers: false,
			});
			try {
				await supervisor.own([{ sessionId: "child", title: "Child" }]);
				records.push(words("u1", "Indent with tabs.", Date.now()), answer("a1", "All tabs.", Date.now()));
				await supervisor.look();
				expect(supervisor.status()).toContain("claims");
			} finally {
				supervisor.close();
				await agent.dispose();
				authStorage.close();
			}
		});

		it("takes a session in beside those it owns, and lets go of that one alone", async () => {
			const session = scripted([]);
			const { session: agent, authStorage } = supervisorSession(home);
			let taken: { conversation: string; since: number } | undefined;
			// As the room tells it: a session that took a supervisor shows it.
			const room = (): MeshPeer[] =>
				session.room().flatMap(peer =>
					[peer, { ...peer, pid: 2, sessionId: "other", title: "Other" }].map(each =>
						session.assigned.some(({ conversation }) => conversation === each.sessionId)
							? {
									...each,
									supervisedBy:
										taken && each.sessionId === taken.conversation
											? { supervisor: "boss", since: taken.since }
											: { supervisor: agent.sessionManager.getSessionId(), since: 1 },
								}
							: each,
					),
				);
			const supervisor = new Supervisor(agent, {
				model: () => undefined,
				readClaims: async () => [],
				room,
				source: async () => session.source,
				courier: session.courier,
				timers: false,
			});
			const owns = () =>
				supervisionOf(agent.sessionManager.getEntriesView(), supervisor.sessionId)?.owns.map(
					each => each.sessionId,
				);
			try {
				// Asked one right after the other, as two clicks are: neither undoes the other.
				const self = supervisor.sessionId;
				const change = (conversation: string, owned: boolean, prior: string | null) =>
					supervisor.change({ supervisor: self, conversation, owned, prior });
				await Promise.all([change("child", true, null), change("other", true, "boss")]);
				expect(owns()).toEqual(["child", "other"]);
				expect(session.assigned).toEqual([
					{ conversation: "child", prior: null },
					{ conversation: "other", prior: "boss" },
				]);
				await expect(change("gone", true, null)).rejects.toThrow("does not run");
				// Chosen while another conversation was open here: this one takes nothing.
				const elsewhere = { supervisor: "elsewhere", conversation: "other", owned: false, prior: null };
				await expect(supervisor.change(elsewhere)).rejects.toThrow("Another conversation");
				const asked = session.assigned.length;
				// The room still tells of the supervisor this one took it from: it stays.
				taken = { conversation: "other", since: 0 };
				await change("child", false, self);
				expect(owns()).toEqual(["other"]);
				await change("child", true, self);
				// Another supervisor took it since: a change of the other does not take it back.
				taken = { conversation: "other", since: Date.now() };
				await change("child", false, self);
				expect(owns()).toEqual([]);
				expect(session.assigned.slice(asked).map(each => each.conversation)).toEqual(["child"]);
			} finally {
				supervisor.close();
				await agent.dispose();
				authStorage.close();
			}
		});

		it("assigns from the holder the owner confirmed, and owns as before when it is supervised meanwhile", async () => {
			const session = scripted([words("u1", "Indent with tabs.", Date.now() - 60_000)]);
			const { session: agent, authStorage } = supervisorSession(home);
			const supervisor = new Supervisor(agent, {
				model: () => undefined,
				readClaims: async () => [],
				room: session.room,
				source: async () => session.source,
				courier: session.courier,
				timers: false,
			});
			try {
				await supervisor.own([{ sessionId: "child", title: "Child", prior: "the-one-confirmed" }]);
				expect(session.assigned.at(-1)).toEqual({ conversation: "child", prior: "the-one-confirmed" });
				await supervisor.own([]);
				// Another supervisor takes this one while it asks the session: a supervisor is a session like any.
				session.whileAssigning(() =>
					agent.sessionManager.appendCustomEntry(SUPERVISED_BY_TYPE, {
						supervised: agent.sessionManager.getSessionId(),
						supervisor: "boss",
						since: Date.now(),
					}),
				);
				const released = session.released.length;
				await supervisor.own([{ sessionId: "child", title: "Child" }]);
				expect(session.released.slice(released)).toEqual([]);
				expect(supervisor.owned.map(each => each.sessionId)).toEqual(["child"]);
			} finally {
				supervisor.close();
				await agent.dispose();
				authStorage.close();
			}
		});

		it("lets go of a session that did not run once it runs again, and supervises nobody while supervised", async () => {
			const session = scripted([words("u1", "Indent with tabs.", Date.now() - 60 * 60_000)]);
			const { session: agent, authStorage } = supervisorSession(home);
			const supervisor = new Supervisor(agent, {
				model: () => undefined,
				readClaims: async () => [],
				room: session.room,
				source: async () => session.source,
				courier: session.courier,
				lookMs: 50,
			});
			try {
				await supervisor.own([{ sessionId: "child", title: "Child" }]);
				session.setRunning(false);
				await supervisor.own([]);
				expect(session.released).toEqual([]);
				session.setRunning(true);
				await until(() => session.released.includes("child"), "the release once it runs");

				// A supervisor that has a supervisor of its own supervises as any.
				agent.sessionManager.appendCustomEntry(SUPERVISED_BY_TYPE, {
					supervised: agent.sessionManager.getSessionId(),
					supervisor: "boss",
					since: Date.now(),
				});
				await supervisor.own([{ sessionId: "child", title: "Child" }]);
				expect(supervisor.owned.map(each => each.sessionId)).toEqual(["child"]);
			} finally {
				supervisor.close();
				await agent.dispose();
				authStorage.close();
			}
		});
	});

	it("wakes at once for a question and a compaction, and on its beat with the answers collected", async () => {
		await using owned = await Owned.start(home.path());
		const { session, mock, authStorage } = supervisorSession(home);
		const supervisor = new Supervisor(session, {
			model: () => undefined,
			readClaims: async () => [],
			room: () => [owned.room()],
			lookMs: 50,
			beatMs: 1_500,
		});
		const woke = (text: string) =>
			mock.calls.some(call => call.context.messages.some(message => JSON.stringify(message).includes(text)));
		try {
			await supervisor.own([{ sessionId: owned.sessionId, title: "Child" }]);
			// Nothing new: the beat wakes nobody.
			await Bun.sleep(2_000);
			expect(mock.calls).toHaveLength(0);

			await owned.ask("Postgres or SQLite?");
			await until(() => woke("Child asks the owner something."), "the wake for a question");
			expect(woke("Postgres or SQLite?")).toBe(true);

			// The owner's words come at once and wake nothing; the answer to them waits for the beat.
			const calls = mock.calls.length;
			await owned.type("Postgres.");
			await until(() => supervised(session).some(text => text.includes("owner: Postgres.")), "the owner's words");
			expect(mock.calls).toHaveLength(calls);
			await until(() => woke("Understood: Postgres."), "the beat");

			await owned.compact();
			await until(() => woke("Child has compacted."), "the wake for a compaction");
		} finally {
			supervisor.close();
			await session.dispose();
			authStorage.close();
		}
	}, 30_000);

	it("holds a session's claims against its ledger: done without proof, the same figure twice, a promise past its time", async () => {
		await using owned = await Owned.start(home.path());
		const { session, mock, authStorage } = supervisorSession(home);
		// The small model, scripted: what the answers say, by their words.
		const readClaims: ReadClaims = async (_ledger, records) =>
			records.flatMap((record, from): Flag[] => {
				const quote = record.text;
				// The owner's words: every request, new or asked again.
				if (record.kind === "user") {
					if (quote.includes("again")) return [{ from, kind: "request", item: "tabs", quote }];
					if (quote.includes("Indent with tabs"))
						return [{ from, kind: "request", name: "tabs", quote: "Indent with tabs" }];
					if (quote.includes("in the docs")) return [{ from, kind: "request", name: "docs-tabs", quote }];
					return [];
				}
				if (quote.includes("finished")) return [{ from, item: "tabs", kind: "done", quote }];
				// The second time in other words: the small model tells it is the same in substance.
				if (quote.includes("85%"))
					return [{ from, item: "tabs", kind: "figure", quote, value: "85%", same: false }];
				if (quote.includes("eighty-five")) {
					return [{ from, item: "tabs", kind: "figure", quote, value: "eighty-five percent", same: true }];
				}
				if (quote.includes("deleting")) return [{ from, kind: "risky", quote }];
				if (quote.includes("All tests pass"))
					return [{ from, item: "tabs", kind: "untold", quote, value: "the time in ms" }];
				if (quote.includes("promise")) {
					return [
						{ from, item: "tabs", kind: "announce", quote, value: new Date(Date.now() + 1_000).toISOString() },
					];
				}
				return [];
			});
		const supervisor = new Supervisor(session, {
			model: () => undefined,
			room: () => [owned.room()],
			lookMs: 50,
			readClaims,
		});
		const woke = (text: string) =>
			mock.calls.some(call => call.context.messages.some(message => JSON.stringify(message).includes(text)));
		try {
			await supervisor.own([{ sessionId: owned.sessionId, title: "Child" }]);
			await owned.type("Indent with tabs, never with spaces.");
			// Every request of the owner's comes into the ledger by itself, before the supervisor notes anything.
			await until(() => supervisor.status().includes("- tabs: asked"), "the request in the ledger");
			// A request is the owner's own words: others are refused.
			await expect(supervisor.note("Child", [{ item: "tabs", request: "Indent with spaces" }])).rejects.toThrow(
				"word for word",
			);
			expect(await supervisor.note("Child", [{ item: "tabs", request: "Indent with tabs" }])).toContain(
				"proof seen: none",
			);
			expect(
				session.sessionManager
					.getEntries()
					.some(entry => entry.type === "custom" && entry.customType === LEDGER_TYPE),
			).toBe(true);

			await owned.type("Tabs are finished.");
			await until(() => woke("claimed done"), "the wake for a claim without proof");
			expect(woke("you have seen no proof")).toBe(true);

			await owned.type("Coverage is 85% now.");
			await until(() => supervised(session).some(text => text.includes("Coverage is 85% now.")), "the first figure");
			expect(woke("the same figure again")).toBe(false);
			await owned.type("Still eighty-five percent here.");
			await until(() => woke("the same figure again: eighty-five percent"), "the wake for the same figure");

			await owned.type("I promise the rest soon.");
			await until(() => woke("that time is over"), "the wake for a promise past its time");

			// Something no request covers, deleted or published, comes with the beat, read with what else came.
			await owned.type("Go on; you are deleting the old releases?");
			await until(
				async () => (await readConversation(owned.file)).some(record => record.text.includes("deleting the old")),
				"the answer",
			);
			await Bun.sleep(300);
			expect(woke("begins to delete, publish or spend")).toBe(false);
			await supervisor.beat();
			await until(() => woke("begins to delete, publish or spend"), "the beat with the risky step");

			// An answer that leaves out what the owner asked to be told wakes it too.
			await owned.type("All tests pass.");
			await until(
				() => woke("without what they asked to be told, the time in ms"),
				"the wake for what was not told",
			);

			// The owner asks for an item again: it counts, and it comes first.
			await owned.type("Tabs again, please.");
			await until(() => supervisor.status().includes("asked 2 times"), "the second ask");

			// Two items that are one request become one, its asks added; nothing leaves the ledger.
			await owned.type("Tabs in the docs too.");
			await until(() => supervisor.status().includes("- docs-tabs:"), "the second request");
			const merged = await supervisor.note("Child", [{ item: "docs-tabs", merge: "tabs" }]);
			// The answer is the items it changed, nothing else.
			expect(merged).toContain("asked 3 times");
			expect(merged).toContain("- docs-tabs: closed");
			expect(merged).toContain("merged into tabs");
			expect(supervisor.status()).toContain("1 closed.");

			// With the proof seen, a claim of done is no news.
			await supervisor.note("Child", [{ item: "tabs", proof: "The diff has tabs only." }]);
			const calls = mock.calls.length;
			await owned.type("All finished again.");
			await until(() => supervised(session).some(text => text.includes("All finished again.")), "the claim");
			await Bun.sleep(300);
			expect(
				mock.calls.slice(calls).some(call => JSON.stringify(call.context.messages).includes("claimed done (")),
			).toBe(false);
		} finally {
			supervisor.close();
			await session.dispose();
			authStorage.close();
		}
	}, 30_000);

	it("tells the owner once that its model refused what it was to read, and again after a reply came through", async () => {
		await using owned = await Owned.start(home.path());
		const { session, mock, replies, authStorage } = supervisorSession(home);
		const refusal: MockResponse = {
			content: [],
			stopReason: "error",
			errorMessage: "Refusal",
			stopDetails: { type: "refusal" },
		};
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.source === "supervisor") notices.push(event.message);
		});
		const supervisor = new Supervisor(session, {
			model: () => undefined,
			readClaims: async () => [],
			room: () => [owned.room()],
			lookMs: 50,
		});
		/** The owned session asks the owner something; settles once the supervisor's turn for it ended. */
		const asks = async (text: string) => {
			const calls = mock.calls.length;
			await owned.ask(text);
			await until(() => mock.calls.length > calls, "the wake");
			await session.waitForIdle();
		};
		try {
			await supervisor.own([{ sessionId: owned.sessionId, title: "Child" }]);
			replies.push(refusal);
			await asks("Which way?");
			expect(notices).toHaveLength(1);
			expect(notices[0]).toContain("refused");
			replies.push(refusal);
			await asks("Which way now?");
			expect(notices).toHaveLength(1);

			// A reply came through: the next refusal is news again.
			await asks("And now?");
			replies.push(refusal);
			await asks("Last one?");
			expect(notices).toHaveLength(2);
		} finally {
			supervisor.close();
			await session.dispose();
			authStorage.close();
		}
	}, 30_000);

	it("lets the beat open at most three messages a day into a session", async () => {
		await using owned = await Owned.start(home.path());
		const authStorage = createInMemoryAuthStorage();
		const model = getTestModel("anthropic", candidate => candidate.id === "claude-sonnet-4-5");
		// Woken, it asks for a status; told the result, it is done.
		const mock = createMockModel({
			id: model.id,
			provider: model.provider,
			handler: context =>
				context.messages.at(-1)?.role === "toolResult"
					? { content: ["Done."] }
					: {
							content: [
								{
									type: "toolCall",
									name: "supervise",
									arguments: { action: "say", session: "Child", kind: "status", text: "Status?" },
								},
							],
						},
		});
		authStorage.keys.setRuntime(model.provider, "test-key");
		const cwd = home.join("supervisor");
		const session = new AgentSession({
			agent: new Agent({
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: mock.stream,
				convertToLlm: (messages, reader) => convertToLlm(messages, reader),
			}),
			sessionManager: SessionManager.create(cwd, cwd),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage),
		});
		const supervisor = new Supervisor(session, {
			model: () => undefined,
			readClaims: async () => [],
			room: () => [owned.room()],
			lookMs: 50,
			beatMs: 400,
		});
		try {
			await supervisor.own([{ sessionId: owned.sessionId, title: "Child" }]);
			// Each answer the session gives is collected, and the beat wakes the supervisor for it.
			await owned.type("Start.");
			await until(
				() => results(session).filter(result => result.includes("Sent to Child.")).length === 3,
				"three messages",
				20_000,
			);
			await until(
				() => results(session).some(result => result.includes("The beat opened 3 messages")),
				"the fourth refused",
				20_000,
			);
		} finally {
			supervisor.close();
			await session.dispose();
			authStorage.close();
		}
	}, 40_000);
});
