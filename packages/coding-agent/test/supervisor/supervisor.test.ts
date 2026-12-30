/**
 * A supervisor and a session it owns, end to end: the owned session runs in a process of its own with its socket and
 * file; the supervisor is a session in this process with a scripted model. Owning, seeing, saying.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { MeshPeer } from "@oh-my-pi/pi-coding-agent/irc/mesh-protocol";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { readConversation } from "@oh-my-pi/pi-coding-agent/session/conversation";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { Flag, ReadClaims } from "@oh-my-pi/pi-coding-agent/supervisor/claim-reader";
import { LEDGER_TYPE } from "@oh-my-pi/pi-coding-agent/supervisor/ledger";
import { SUPERVISED_TYPE, Supervisor } from "@oh-my-pi/pi-coding-agent/supervisor/supervisor";
import { SUPERVISION_TYPE } from "@oh-my-pi/pi-coding-agent/supervisor/supervision";
import { TempDir } from "@oh-my-pi/pi-utils";
import { until } from "../home/lab";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { getTestModel } from "../helpers/model-fixtures";

const OWNED_SESSION = path.join(import.meta.dir, "fixtures", "owned-session.ts");

/** The owned session's process. */
class Owned implements AsyncDisposable {
	readonly #child: Bun.Subprocess<"pipe", "pipe", "inherit">;
	readonly #lines: AsyncIterator<string>;
	file = "";
	sessionId = "";

	private constructor(home: string) {
		this.#child = Bun.spawn([process.execPath, OWNED_SESSION], {
			env: { ...process.env, HOME: home },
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

	static async start(home: string): Promise<Owned> {
		const owned = new Owned(home);
		const { value } = await owned.#lines.next();
		Object.assign(owned, JSON.parse(value));
		return owned;
	}

	/** The owner types `text` at its terminal. */
	type(text: string): Promise<void> {
		return this.#do({ do: "type", text });
	}

	/** Its agent asks the owner `text`. */
	ask(text: string): Promise<void> {
		return this.#do({ do: "ask", text });
	}

	compact(): Promise<void> {
		return this.#do({ do: "compact" });
	}

	async #do(command: object): Promise<void> {
		this.#child.stdin.write(`${JSON.stringify(command)}\n`);
		this.#child.stdin.flush();
		await this.#lines.next();
	}

	/** The user messages of its file, with who sent each. */
	async users(): Promise<{ text: string; sentBy?: string }[]> {
		const lines = (await Bun.file(this.file).text())
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		return lines
			.filter(line => line.type === "message" && line.message.role === "user")
			.map(line => ({
				text:
					typeof line.message.content === "string"
						? line.message.content
						: line.message.content.map((part: { text?: string }) => part.text ?? "").join(""),
				sentBy: line.message.sentBy,
			}));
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

	async [Symbol.asyncDispose](): Promise<void> {
		this.#child.kill("SIGKILL");
		await this.#child.exited;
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
		message.role === "custom" && message.customType === SUPERVISED_TYPE && typeof message.content === "string"
			? [message.content]
			: [],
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

	it("owns a session, sees the owner's words to it, and corrects it with their quote, marked as its own", async () => {
		await using owned = await Owned.start(home.path());
		const { session, mock, replies, authStorage } = supervisorSession(home);
		const supervisor = new Supervisor(session, {
			model: () => undefined,
			// No small model in a test: nothing reaches a provider.
			readClaims: async () => [],
			room: () => [owned.room()],
			lookMs: 50,
			ownerQuietMs: 500,
		});
		try {
			// Owning: kept in the journal by the conversation's id; the tool is there; it sees the newest at once.
			await supervisor.own([{ sessionId: owned.sessionId, title: "Child" }]);
			expect(
				session.sessionManager
					.getEntries()
					.some(entry => entry.type === "custom" && entry.customType === SUPERVISION_TYPE),
			).toBe(true);
			expect(session.getEnabledToolNames()).toContain("supervise");
			expect(supervised(session)[0]).toContain("owner: Hello");

			// Seeing: what the owner types to it comes into the supervisor's context by itself, and wakes nothing.
			await owned.type("Indent with tabs, never with spaces.");
			await until(
				() =>
					supervised(session).some(
						text => text.includes("The owner to Child") && text.includes("never with spaces"),
					),
				"the owner's words",
			);
			expect(mock.calls).toHaveLength(0);

			// Saying: the owner wrote a moment ago, so nothing goes in yet; then a correction with their quote does. A
			// correction is about an item of the ledger, which the supervisor notes first.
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
							arguments: { action: "note", session: "Child", item: "tabs", request: "Indent with tabs" },
						},
					],
				},
				{ content: [correct] },
			);
			await session.prompt("Look after Child.");
			const early = mock.calls[2]!.context.messages.at(-1);
			expect(JSON.stringify(early)).toContain("wait");
			await Bun.sleep(500);
			replies.push({ content: [correct] });
			await session.prompt("Now.");
			const said = JSON.stringify(mock.calls.at(-1)!.context.messages.at(-1));
			expect(said).toContain("Sent to Child.");
			expect(said).toContain("The quote is the owner's");
			// Raised once: again only after the session answered the item, or after hours of silence; its answer to the
			// message alone is not that.
			await until(() => !supervisor.status().includes("waits for its answer"), "the answer to the message");
			replies.push({ content: [correct] });
			await session.prompt("Once more.");
			expect(JSON.stringify(mock.calls.at(-1)!.context.messages.at(-1))).toContain('You raised \\"tabs\\"');

			// The owned session's journal marks the message as the supervisor's; the owner's words leave it out.
			await until(async () => (await owned.users()).some(user => user.text === "Tabs, please."), "the message");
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
			records.flatMap((record): Flag[] => {
				const quote = record.text;
				// The owner's words: only whether they ask for an item again.
				if (record.kind === "user") return quote.includes("again") ? [{ item: "tabs", kind: "asked", quote }] : [];
				if (quote.includes("finished")) return [{ item: "tabs", kind: "done", quote }];
				// The second time in other words: the small model tells it is the same in substance.
				if (quote.includes("85%")) return [{ item: "tabs", kind: "figure", quote, value: "85%", same: false }];
				if (quote.includes("eighty-five")) {
					return [{ item: "tabs", kind: "figure", quote, value: "eighty-five percent", same: true }];
				}
				if (quote.includes("deleting")) return [{ kind: "risky", quote }];
				if (quote.includes("promise")) {
					return [{ item: "tabs", kind: "announce", quote, value: new Date(Date.now() + 1_000).toISOString() }];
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
			await until(() => supervised(session).some(text => text.includes("never with spaces")), "the request");
			// A request is the owner's own words: others are refused.
			await expect(supervisor.note("Child", "tabs", { request: "Indent with spaces" })).rejects.toThrow(
				"word for word",
			);
			expect(await supervisor.note("Child", "tabs", { request: "Indent with tabs" })).toContain("proof seen: none");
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

			// Something no request covers, deleted or published, wakes it at once.
			await owned.type("Go on; you are deleting the old releases?");
			await until(() => woke("begins to delete, publish or spend"), "the wake for a risky step");

			// The owner asks for an item again: it counts, and it comes first.
			await owned.type("Tabs again, please.");
			await until(() => supervisor.status().includes("asked 2 times"), "the second ask");

			// With the proof seen, a claim of done is no news.
			await supervisor.note("Child", "tabs", { proof: "The diff has tabs only." });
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
			ownerQuietMs: 0,
		});
		const results = () =>
			session.agent.state.messages.flatMap(message =>
				message.role === "toolResult" ? [JSON.stringify(message.content)] : [],
			);
		try {
			await supervisor.own([{ sessionId: owned.sessionId, title: "Child" }]);
			// Each answer the session gives is collected, and the beat wakes the supervisor for it.
			await owned.type("Start.");
			await until(
				() => results().filter(result => result.includes("Sent to Child.")).length === 3,
				"three messages",
				20_000,
			);
			await until(
				() => results().some(result => result.includes("The beat opened 3 messages")),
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
