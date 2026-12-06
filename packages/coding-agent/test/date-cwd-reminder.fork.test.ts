import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import type {
	Api,
	AssistantMessage,
	Context,
	ImageContent,
	Message,
	Model,
	ModelSpec,
	ToolCall,
	UserMessage,
} from "@oh-my-pi/pi-ai";
import { clearCustomApis, registerCustomApi } from "@oh-my-pi/pi-ai";
import { isPerCallContextMessage, markPerCallContextMessage } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession, type ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { DateCwdReminderInjector, renderDateCwdReminder } from "@oh-my-pi/pi-coding-agent/session/date-cwd-reminder";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { normalizePromptPath } from "@oh-my-pi/pi-coding-agent/utils/prompt-path";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { createAssistantMessage } from "./helpers/agent-session-setup";

describe("date-cwd-reminder", () => {
	afterEach(() => {
		clearCustomApis();
	});

	describe("DateCwdReminderInjector", () => {
		it("preserves retained turns and reminder controls after compaction changes the root", () => {
			const injector = new DateCwdReminderInjector();
			const first: Message = { role: "user", content: "first", timestamp: 1 };
			const retained: Message = { role: "user", content: "retained", timestamp: 2 };
			const toolTurn = createAssistantMessage("continuing a tool turn");
			const original = injector.transform(
				{ systemPrompt: ["system"], messages: [first, retained, toolTurn] },
				"2026-08-14",
				"/old",
			);
			const live = injector.transform(
				{ systemPrompt: ["system"], messages: [first, retained, toolTurn] },
				"2026-08-15",
				"/new",
			);
			const control = live.messages.at(-1);
			if (!control || control.role !== "developer") throw new Error("Expected an appended reminder control");
			expect(live.messages.slice(0, original.messages.length)).toEqual(original.messages);
			const summary: Message = { role: "user", content: "compaction summary", timestamp: 3 };
			const compacted = injector.transform(
				{ systemPrompt: ["system"], messages: [summary, retained, toolTurn] },
				"2026-08-15",
				"/new",
			);
			expect(compacted.messages.slice(1)).toEqual([...original.messages.slice(1), control]);
			expect(compacted.messages[0]?.content).toBe(
				`${renderDateCwdReminder("2026-08-15", "/new")}\n\ncompaction summary`,
			);
		});
		it("sends a turn's current content with the reminder it carries after an owner rewrites it in place", () => {
			const injector = new DateCwdReminderInjector();
			const first: UserMessage = { role: "user", content: "first", timestamp: 1 };
			const transform = () =>
				injector.transform({ systemPrompt: ["system"], messages: [first] }, "2026-08-14", "/work").messages[0];
			const reminder = renderDateCwdReminder("2026-08-14", "/work");
			expect(transform()).toEqual({ ...first, content: `${reminder}\n\nfirst` });

			first.content = "[shaken]";
			const rewritten = transform();

			expect(rewritten).toEqual({ ...first, content: `${reminder}\n\n[shaken]` });
			expect(transform()).toBe(rewritten);
		});

		it("trails a changed reminder after a context hook's per-call note, leaving the sent history alone", () => {
			const injector = new DateCwdReminderInjector();
			const first: Message = { role: "user", content: "first", timestamp: 1 };
			const toolTurn = createAssistantMessage("continuing a tool turn");
			const note = (): Message => {
				const message: Message = { role: "user", content: "per-call note", timestamp: 0 };
				markPerCallContextMessage(message, "added");
				return message;
			};
			const transform = (date: string) =>
				injector.transform({ systemPrompt: ["system"], messages: [first, toolTurn, note()] }, date, "/work")
					.messages;
			const sent = transform("2026-08-14");

			const changed = transform("2026-08-15");
			const next = transform("2026-08-15");

			// Mid tool loop there is no new user turn: the control is anchored on the last
			// history message, but while only per-call messages follow it, it trails them as
			// a per-call message itself, so the history the next request repeats is unchanged.
			expect(changed.slice(0, 2)).toEqual(sent.slice(0, 2));
			expect(changed[2]?.content).toBe("per-call note");
			expect(changed[3]).toMatchObject({ role: "developer", content: renderDateCwdReminder("2026-08-15", "/work") });
			expect(isPerCallContextMessage(changed[3])).toBe(true);
			expect(next).toEqual(changed);
		});

		// A context hook (superpowers' bootstrap) inserts its own first message, built afresh and
		// stamped `Date.now()`, on every request until the run ends.
		for (const { advisor: advisorRequests, label } of [
			{ advisor: "none", label: "" },
			// The side request's state sits between the main conversation's: the predecessor is not the newest state.
			{ advisor: "every", label: " with a side request before each request" },
			// The side request's state ages behind ten main requests, more than the injector keeps conversations for.
			{ advisor: "once", label: " with one side request ten requests back" },
		] as const) {
			it(`keeps a first turn a context hook re-creates under a new timestamp${label}`, () => {
				const injector = new DateCwdReminderInjector();
				const wire = (messages: Message[]) =>
					messages.map(message => JSON.stringify([message.role, message.content]));
				let stamp = 1000;
				const task: Message = { role: "user", content: "task", timestamp: 1 };
				const advisorTurn: Message = { role: "user", content: "review the turn", timestamp: 2 };
				const history: Message[] = [task];
				const main = (date: string) =>
					injector.transform(
						{
							systemPrompt: ["system"],
							messages: [{ role: "user", content: "BOOTSTRAP", timestamp: stamp++ }, ...history],
						},
						date,
						"/work",
					);
				const advisor = (date: string) =>
					injector.transform({ systemPrompt: ["advisor"], messages: [advisorTurn] }, date, "/work");
				const sent: string[][] = [];
				let firstAdvisor: Context | undefined;
				for (let request = 0; request < 10; request++) {
					if (advisorRequests === "every" || (advisorRequests === "once" && request === 0)) {
						const out = advisor("2026-08-14");
						firstAdvisor ??= out;
					}
					sent.push(wire(main("2026-08-14").messages));
					history.push(createAssistantMessage(`call ${request}`), {
						role: "toolResult",
						toolCallId: `call-${request}`,
						toolName: "read",
						content: [{ type: "text", text: `result ${request}` }],
						isError: false,
						timestamp: 10 + request,
					});
				}
				const rolledAdvisor = advisorRequests === "none" ? undefined : advisor("2026-08-15");
				sent.push(wire(main("2026-08-15").messages));
				history.push(createAssistantMessage("call last"));
				sent.push(wire(main("2026-08-15").messages));

				for (let request = 1; request < sent.length; request++) {
					expect(sent[request]!.slice(0, sent[request - 1]!.length)).toEqual(sent[request - 1]!);
				}
				expect(sent[0]![0]).toBe(
					JSON.stringify(["user", `${renderDateCwdReminder("2026-08-14", "/work")}\n\nBOOTSTRAP`]),
				);
				const control = JSON.stringify(["developer", renderDateCwdReminder("2026-08-15", "/work")]);
				expect(sent.at(-2)!.at(-1)).toBe(control);
				expect(sent.at(-1)!.filter(message => message === control)).toHaveLength(1);
				if (rolledAdvisor) expect(rolledAdvisor.messages[0]?.content).toBe(firstAdvisor!.messages[0]!.content);
			});
		}

		for (const recreated of [false, true]) {
			it(`tells the model the new date again when a request leaves out the turn that carried it${recreated ? " under a re-created first turn" : ""}`, () => {
				// A side request (/btw) appends its own question to the history; the question takes the new
				// date, and the next main request does not resend it.
				const injector = new DateCwdReminderInjector();
				let stamp = 1000;
				const head = (): Message[] =>
					recreated ? [{ role: "user", content: "BOOTSTRAP", timestamp: stamp++ }] : [];
				const task: Message = { role: "user", content: "task", timestamp: 1 };
				const assistant = createAssistantMessage("call 1");
				const toolResult: Message = {
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "read",
					content: [{ type: "text", text: "result" }],
					isError: false,
					timestamp: 3,
				};
				const question: Message = { role: "user", content: "side question", timestamp: 50 };
				injector.transform({ systemPrompt: ["system"], messages: [...head(), task] }, "2026-08-14", "/work");
				const side = injector.transform(
					{ systemPrompt: ["system"], messages: [...head(), task, assistant, toolResult, question] },
					"2026-08-15",
					"/work",
				);
				const main = injector.transform(
					{ systemPrompt: ["system"], messages: [...head(), task, assistant, toolResult] },
					"2026-08-15",
					"/work",
				);

				const newDate = renderDateCwdReminder("2026-08-15", "/work");
				expect(side.messages.at(-1)?.content).toBe(`${newDate}\n\nside question`);
				expect(JSON.stringify([main.messages.at(-1)?.role, main.messages.at(-1)?.content])).toBe(
					JSON.stringify(["developer", newDate]),
				);
			});
		}
	});
});

/** A decodable one-pixel PNG. */
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

describe("date-cwd reminder on the provider wire", () => {
	const sessions: Array<{ dispose(): Promise<void> }> = [];

	afterEach(async () => {
		// Restore the clock here, not only in each test's `finally`: an aborted test would
		// otherwise leave every later test file running at the faked date.
		setSystemTime();
		clearCustomApis();
		for (const session of sessions.splice(0)) {
			await session.dispose();
		}
	});

	/** Eight screenshots: over an unlisted provider's five-image floor. */
	const screenshots = () =>
		Array.from({ length: 8 }, (): ImageContent => ({ type: "image", data: PNG_1X1, mimeType: "image/png" }));

	/** A real session over `seed`'s history whose provider requests reach `contexts`; its provider gets the five-image floor. */
	async function openImageCapSession(tempDir: TempDir, seed: (sessionManager: SessionManager) => void) {
		const api = "test-date-cwd-image-cap";
		const contexts: Context[] = [];
		registerCustomApi(api, (_model, context) => {
			contexts.push(context);
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => stream.push({ type: "done", reason: "stop", message: createAssistantMessage("ok") }));
			return stream;
		});
		const model = buildModel({
			id: "date-cwd-image-cap",
			name: "Date cwd image cap",
			api,
			provider: "managed-primary",
			baseUrl: "http://127.0.0.1:8080/v1",
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400_000,
			maxTokens: 1024,
		});
		const sessionManager = SessionManager.inMemory(tempDir.path());
		seed(sessionManager);
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		authStorage.keys.setRuntime(model.provider, "test-key");
		const { session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager,
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
			settings: Settings.isolated({ "compaction.enabled": false }),
			model,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		sessions.push(session);
		return { session, sessionManager, contexts, close: () => authStorage.close() };
	}

	const imageCount = (context: Context | undefined) =>
		context?.messages.flatMap(message =>
			Array.isArray(message.content) ? message.content.filter(part => part.type === "image") : [],
		).length;

	it("sends an agent client only what the user wrote: agy keeps its own date and working directory", async () => {
		using tempDir = TempDir.createSync("@pi-date-cwd-agent-client-");
		const api = "test-date-cwd-agent-client";
		const contexts: Context[] = [];
		registerCustomApi(api, (_model, context) => {
			contexts.push(context);
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => stream.push({ type: "done", reason: "stop", message: createAssistantMessage("ok") }));
			return stream;
		});
		// Antigravity CLI is the agent client: its catalog policy, not the transport, sets that.
		const model = buildModel({
			id: "gemini-4-neon",
			name: "Gemini 4 Neon",
			api,
			provider: "antigravity-cli",
			baseUrl: "https://antigravity.google",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400_000,
			maxTokens: 1024,
		});
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		authStorage.keys.setRuntime(model.provider, "agy");
		try {
			const { session } = await createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				sessionManager: SessionManager.inMemory(tempDir.path()),
				authStorage,
				modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
				settings: Settings.isolated({ "compaction.enabled": false }),
				model,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
			});
			sessions.push(session);
			await session.prompt("run the tests");
		} finally {
			authStorage.close();
		}
		expect(contexts).toHaveLength(1);
		expect(contexts[0]?.messages).toMatchObject([
			{ role: "user", content: [{ type: "text", text: "run the tests" }] },
		]);
	});

	it("keeps the first turn's reminder across a cwd move while the image cap drops the same images", async () => {
		using tempDir = TempDir.createSync("@pi-date-cwd-image-cap-");
		const opened = await openImageCapSession(tempDir, sessionManager => {
			sessionManager.appendMessage({
				role: "user",
				content: [{ type: "text", text: "compare these screenshots" }, ...screenshots()],
				timestamp: 1,
			});
			sessionManager.appendMessage({ ...createAssistantMessage("compared"), timestamp: 2 });
		});
		const movedCwd = vi.spyOn(opened.sessionManager, "getCwd");
		try {
			await opened.session.prompt("first");
			movedCwd.mockReturnValue(tempDir.join("moved"));
			await opened.session.prompt("second");
		} finally {
			movedCwd.mockRestore();
			opened.close();
		}

		expect(opened.contexts).toHaveLength(2);
		const [first, second] = opened.contexts;
		// Both requests are over the cap and drop the same oldest images.
		expect(imageCount(first)).toBe(5);
		expect(imageCount(second)).toBe(5);
		expect(second?.messages.slice(0, first?.messages.length)).toEqual(first?.messages);
		expect(JSON.stringify(second?.messages.at(-1))).toContain(tempDir.join("moved"));
	});

	it("sends a tool result's shaken content while the image cap drops the same images", async () => {
		using tempDir = TempDir.createSync("@pi-image-cap-shake-");
		const opened = await openImageCapSession(tempDir, sessionManager => {
			sessionManager.appendMessage({ role: "user", content: "inspect the screenshots", timestamp: 1 });
			sessionManager.appendMessage({
				...createAssistantMessage("capturing"),
				content: [{ type: "toolCall", id: "call_shots", name: "bash", arguments: { command: "shoot" } }],
				stopReason: "toolUse",
				timestamp: 2,
			});
			sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: "call_shots",
				toolName: "bash",
				content: [{ type: "text", text: "CAPTURE-LOG ".repeat(800) }, ...screenshots()],
				isError: false,
				timestamp: 3,
			});
			// Recent context shake keeps: the tool result sits before it.
			sessionManager.appendMessage({
				role: "user",
				content: `newer context ${"tail ".repeat(4_000)}`,
				timestamp: 4,
			});
			sessionManager.appendMessage({ ...createAssistantMessage("noted"), timestamp: 5 });
		});
		try {
			await opened.session.prompt("first");
			const shaken = await opened.session.shake("elide");
			expect(shaken.toolResultsDropped).toBe(1);
			await opened.session.prompt("second");
		} finally {
			opened.close();
		}

		expect(opened.contexts).toHaveLength(2);
		const [first, second] = opened.contexts;
		const toolResult = (context: Context | undefined) =>
			JSON.stringify(context?.messages.find(message => message.role === "toolResult"));
		// Both requests drop the same three screenshots; the second carries what shake left.
		expect(imageCount(first)).toBe(5);
		expect(imageCount(second)).toBe(5);
		expect(toolResult(first)).toContain("CAPTURE-LOG");
		expect(toolResult(second)).not.toContain("CAPTURE-LOG");
	});

	it("keeps sent steering turns stable across midnight during a real tool continuation", async () => {
		using tempDir = TempDir.createSync("@pi-date-cwd-steer-");
		await Bun.write(tempDir.join("notes.txt"), "notes");
		const api = "test-date-cwd-steer";
		const contexts: Context[] = [];
		const pushRead = (stream: AssistantMessageEventStream, id: string) => {
			const toolCall: ToolCall = { type: "toolCall", id, name: "read", arguments: { path: "notes.txt" } };
			const message: AssistantMessage = {
				...createAssistantMessage(""),
				content: [toolCall],
				stopReason: "toolUse",
			};
			stream.push({ type: "start", partial: message });
			stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
			stream.push({ type: "done", reason: "toolUse", message });
		};
		registerCustomApi(api, (_model, context) => {
			contexts.push(context);
			const stream = new AssistantMessageEventStream();
			const request = contexts.length;
			queueMicrotask(() => {
				if (request === 1) {
					void session.steer("steered");
					pushRead(stream, "read-first");
				} else if (request === 2) {
					setSystemTime(new Date(2026, 7, 15, 0, 1));
					pushRead(stream, "read-next");
				} else {
					stream.push({ type: "done", reason: "stop", message: createAssistantMessage("ok") });
				}
			});
			return stream;
		});
		const model = buildModel({
			id: "date-cwd-steer",
			name: "Date cwd steer",
			api,
			provider: "managed-primary",
			baseUrl: "https://api.example.com/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 4096,
			maxTokens: 1024,
		});
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		authStorage.keys.setRuntime(model.provider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const { session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			authStorage,
			modelRegistry,
			settings: Settings.isolated({ "compaction.enabled": false }),
			model,
			toolNames: ["read"],
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			taskDepth: 1,
			agentId: "SubAgent",
		});
		sessions.push(session);
		setSystemTime(new Date(2026, 7, 14, 23, 59));
		try {
			await session.sendUserMessage("first");
			await session.waitForIdle();
			const before = contexts[1];
			const after = contexts[2];
			if (!before || !after) throw new Error("Expected both tool-continuation requests");
			expect(after.messages.slice(0, before.messages.length)).toEqual(before.messages);
			expect(after.messages.at(-1)).toMatchObject({
				role: "developer",
				content: renderDateCwdReminder("2026-08-15", normalizePromptPath(tempDir.path())),
			});
		} finally {
			setSystemTime();
			authStorage.close();
		}
	});

	// Both producers hand the reminder injector new copies of every earlier turn on each request.
	for (const { producer, change } of [
		{ producer: "a context hook", change: "date" },
		{ producer: "a context hook", change: "cwd" },
		{ producer: "secret obfuscation", change: "date" },
	] as const) {
		it(`keeps the first user turn byte-identical when the ${change} changes under ${producer}`, async () => {
			using tempDir = TempDir.createSync("@pi-date-cwd-reminder-");
			const secret = "s3cret-rollover-token";
			await Bun.write(
				tempDir.join("secrets.yml"),
				`- type: plain\n  content: ${secret}\n  mode: replace\n  replacement: "[redacted]"\n`,
			);
			const api = "test-date-cwd-reminder-copies";
			const contexts: Context[] = [];
			registerCustomApi(api, (_model, context) => {
				contexts.push(context);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "done", reason: "stop", message: createAssistantMessage("ok") });
				});
				return stream;
			});
			const model = buildModel({
				id: "date-cwd-reminder-copies",
				name: "Date cwd reminder copies",
				api,
				provider: "managed-primary",
				// Remote endpoint: a loopback URL would turn on append-only context, which pins message identity.
				baseUrl: "https://api.example.com/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 4096,
				maxTokens: 1024,
			} as ModelSpec<Api>) as Model<Api>;
			const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
			authStorage.keys.setRuntime(model.provider, "test-key");
			const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
			const sessionManager = SessionManager.inMemory(tempDir.path());
			const contextHook: ExtensionFactory = pi => {
				pi.on("context", () => undefined);
			};
			const { session } = await createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				sessionManager,
				authStorage,
				modelRegistry,
				settings: Settings.isolated({
					"compaction.enabled": false,
					"secrets.enabled": producer === "secret obfuscation",
				}),
				model,
				disableExtensionDiscovery: true,
				extensions: producer === "a context hook" ? [contextHook] : [],
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				taskDepth: 1,
				agentId: "SubAgent",
			});
			sessions.push(session);

			setSystemTime(new Date(2026, 7, 14, 23, 59));
			try {
				await session.sendUserMessage(`first ${secret}`);
				let cwd = tempDir.path();
				if (change === "date") {
					setSystemTime(new Date(2026, 7, 15, 0, 1));
				} else {
					cwd = tempDir.join("moved");
					sessionManager.setCwdWithoutRelocation(cwd);
				}
				await session.sendUserMessage("second");

				expect(contexts).toHaveLength(2);
				const wire = contexts.map(context =>
					context.messages.map(message => JSON.stringify([message.role, message.content])),
				);
				if (producer === "secret obfuscation") expect(wire[0]![0]).not.toContain(secret);
				// The turns the provider already saw are resent byte-for-byte; the new value rides on the new turn.
				expect(wire[1]!.slice(0, wire[0]!.length)).toEqual(wire[0]!);
				const date = change === "date" ? "2026-08-15" : "2026-08-14";
				expect(contexts[1]!.messages.at(-1)?.content).toEqual([
					{ type: "text", text: renderDateCwdReminder(date, normalizePromptPath(cwd)) },
					{ type: "text", text: "second" },
				]);
			} finally {
				setSystemTime();
				authStorage.close();
			}
		});
	}
});

describe("date-cwd reminder across reader views of a snapcompact archive", () => {
	const PER_CALL_NOTE = "per-call note";

	afterEach(() => {
		clearCustomApis();
		vi.restoreAllMocks();
	});

	/**
	 * A live session on a GPT model over an archive it rendered with reasoning.
	 * Live requests reach `contexts` after the provider transforms, the date/cwd
	 * reminder included.
	 */
	async function openSession(tempDir: TempDir, extensions: ExtensionFactory[] = []) {
		const api = "test-date-cwd-reader-view";
		const contexts: Context[] = [];
		registerCustomApi(api, (_model, context) => {
			contexts.push(context);
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({ type: "done", reason: "stop", message: createAssistantMessage("ok") });
			});
			return stream;
		});
		const gpt = buildModel({
			id: "gpt-5.4",
			name: "GPT reader",
			api,
			provider: "managed-primary",
			baseUrl: "https://api.example.com/v1",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400_000,
			maxTokens: 32_000,
		});
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: 1 });
		const archived = await snapcompact.compact(
			{
				firstKeptEntryId: keptId,
				messagesToSummarize: [
					{ role: "user", content: "Plan the migration.", timestamp: 0 },
					{
						...createAssistantMessage("Migrated."),
						content: [
							{ type: "thinking", thinking: "PRIVATE-REASONING about the migration." },
							{ type: "text", text: "Migrated." },
						],
					},
				],
				turnPrefixMessages: [],
				tokensBefore: 10_000,
				fileOps: snapcompact.createFileOps(),
			},
			{ model: gpt },
		);
		expect(archived.summary).toContain("¶think:");
		sessionManager.appendCompaction(archived.summary, archived.shortSummary, keptId, archived.tokensBefore, {
			details: archived.details,
			preserveData: archived.preserveData,
			method: "snapcompact",
		});
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		authStorage.keys.setRuntime(gpt.provider, "test-key");
		const { session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager,
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
			settings: Settings.isolated({ "compaction.enabled": false }),
			model: gpt,
			extensions,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		// A reminder change is what a date rollover or a cwd move produces; the cwd is the deterministic one.
		const moveCwd = () => vi.spyOn(sessionManager, "getCwd").mockReturnValue(tempDir.join("moved"));
		/** A side request over the live history, as the reader `model` reads it (the live model by default). */
		const sideRequest = async (model?: Model) =>
			session.agent.buildSideRequestContext(await session.convertMessagesToLlm(session.messages, undefined, model));
		const close = async () => {
			await session.dispose();
			authStorage.close();
		};
		return { session, contexts, moveCwd, sideRequest, close };
	}

	/** The request's history: a hook's note rides at its end, exactly as the hook wrote it. */
	function history(context: Context | undefined): Message[] {
		if (!context) throw new Error("Expected a live request");
		const last = context.messages.at(-1);
		if (last?.role !== "user" || last.content !== PER_CALL_NOTE) return context.messages;
		return context.messages.slice(0, -1);
	}

	function expectExtends(next: Context | undefined, previous: Context | undefined): void {
		const sent = history(previous);
		expect(history(next).slice(0, sent.length)).toEqual(sent);
	}

	/** Appends a fresh note to every request, as a Better Compact style context hook does. */
	const appendNote: ExtensionFactory = pi => {
		pi.on("context", event => ({
			messages: [...event.messages, { role: "user", content: PER_CALL_NOTE, timestamp: 0 }],
		}));
	};

	it("keeps the live model's sent bytes when a request for a reader without reasoning passes through", async () => {
		using tempDir = TempDir.createSync("@pi-date-cwd-reader-view-");
		const claude = getBundledModel("anthropic", "claude-opus-5-5");
		const opened = await openSession(tempDir);
		try {
			await opened.session.prompt("first");
			opened.moveCwd();
			const side = await opened.sideRequest(claude);
			expect(JSON.stringify(side.messages)).not.toContain("PRIVATE-REASONING");
			await opened.session.prompt("second");
		} finally {
			await opened.close();
		}

		expect(opened.contexts).toHaveLength(2);
		expectExtends(opened.contexts[1], opened.contexts[0]);
	});

	it("keeps the live model's sent bytes across a side request on the same model", async () => {
		using tempDir = TempDir.createSync("@pi-date-cwd-same-reader-");
		const opened = await openSession(tempDir);
		try {
			await opened.session.prompt("first");
			opened.moveCwd();
			await opened.sideRequest();
			await opened.session.prompt("second");
		} finally {
			await opened.close();
		}

		expectExtends(opened.contexts[1], opened.contexts[0]);
	});

	it("keeps the live model's sent bytes across a reminder change when a context hook adds a note to every request", async () => {
		using tempDir = TempDir.createSync("@pi-date-cwd-hook-");
		const opened = await openSession(tempDir, [appendNote]);
		try {
			await opened.session.prompt("first");
			opened.moveCwd();
			await opened.session.prompt("second");
		} finally {
			await opened.close();
		}

		for (const context of opened.contexts) expect(context.messages.at(-1)?.content).toBe(PER_CALL_NOTE);
		expectExtends(opened.contexts[1], opened.contexts[0]);
		// The moved cwd rides on the turn that followed the move.
		expect(JSON.stringify(history(opened.contexts[1]).at(-1))).toContain(tempDir.join("moved"));
	});

	it("keeps the live model's sent bytes across a side request when a context hook adds a note to every request", async () => {
		using tempDir = TempDir.createSync("@pi-date-cwd-same-reader-hook-");
		const opened = await openSession(tempDir, [appendNote]);
		try {
			await opened.session.prompt("first");
			opened.moveCwd();
			await opened.sideRequest();
			await opened.session.prompt("second");
		} finally {
			await opened.close();
		}

		expectExtends(opened.contexts[1], opened.contexts[0]);
	});
});
