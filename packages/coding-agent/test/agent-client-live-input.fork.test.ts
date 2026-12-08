import { afterEach, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { clearCustomApis, type Message, registerCustomApi } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { CreateElicitationResponse } from "@oh-my-pi/pi-utils/acp";
import { createAssistantMessage } from "./helpers/agent-session-setup";

const sessions: Array<{ dispose(): Promise<void> }> = [];
const closers: Array<() => void> = [];

afterEach(async () => {
	clearCustomApis();
	for (const session of sessions.splice(0)) await session.dispose();
	for (const close of closers.splice(0)) close();
});

const textOf = (message: Message): string =>
	typeof message.content === "string"
		? message.content
		: message.content.map(block => (block.type === "text" ? block.text : "")).join("");

/** A default-settings session on an agent client whose transport is `stream`; the catalog policy of the
 * antigravity-cli provider, not the transport, makes it an agent client. */
async function agentClientSession(tempDir: TempDir, api: string, stream: Parameters<typeof registerCustomApi>[1]) {
	registerCustomApi(api, stream);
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
	closers.push(() => authStorage.close());
	const created = await createAgentSession({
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
	sessions.push(created.session);
	return created;
}

const transcriptOf = (messages: readonly AgentMessage[]) =>
	messages.flatMap(message =>
		message.role === "user" || message.role === "assistant" ? [[message.role, textOf(message)]] : [],
	);

// An agent client (agy) runs its whole turn inside one response, for as long as its own background work runs.
// Input typed meanwhile must reach that turn under default settings; the client's answer follows the input.
it("delivers input typed during an agent client's turn into that turn, and shows its answer after the input", async () => {
	using tempDir = TempDir.createSync("@pi-agent-client-live-input-");
	const contexts: string[][] = [];
	const turnRunning = Promise.withResolvers<void>();
	let delivered: string[] | undefined;
	const { session } = await agentClientSession(tempDir, "test-agent-client-live-input", (_model, context, options) => {
		contexts.push(context.messages.map(textOf));
		const stream = new AssistantMessageEventStream();
		void (async () => {
			const live = options?.liveSteering;
			const signal = options?.signal ?? new AbortController().signal;
			// The client takes the input up and ends this response there; the next request continues its turn.
			if (contexts.length === 1 && live) {
				turnRunning.resolve();
				await live.wait(signal);
				const claim = await live.claim(signal);
				delivered = claim?.messages.map(textOf);
				claim?.accept();
			} else turnRunning.resolve();
			const text = contexts.length === 1 ? "Formatting the file." : "Switched to tabs.";
			stream.push({ type: "done", reason: "stop", message: createAssistantMessage(text) });
		})();
		return stream;
	});
	const running = session.prompt("format the file");
	await turnRunning.promise;
	await session.steer("use tabs");
	await running;

	expect(delivered?.join("")).toContain("use tabs");
	expect(contexts).toHaveLength(2);
	expect(transcriptOf(session.messages)).toEqual([
		["user", "format the file"],
		["assistant", "Formatting the file."],
		["user", "use tabs"],
		["assistant", "Switched to tabs."],
	]);
});

// agy asks with its own `ask_question` tool, which reaches OMP as a form elicitation while its turn waits.
it("puts an agent client's question to the user through the session's forms, inside the same turn", async () => {
	using tempDir = TempDir.createSync("@pi-agent-client-question-");
	const forms: string[] = [];
	let answer: CreateElicitationResponse | undefined;
	const created = await agentClientSession(tempDir, "test-agent-client-question", (_model, _context, options) => {
		const stream = new AssistantMessageEventStream();
		void (async () => {
			answer = await options?.elicit?.(
				{
					sessionId: "agy",
					mode: "form",
					message: "Which run should start first?",
					requestedSchema: {
						type: "object",
						properties: { a1: { type: "string", title: "Run", enum: ["Run 1", "Run 2"] } },
						required: ["a1"],
					},
				},
				options.signal ?? new AbortController().signal,
			);
			stream.push({ type: "done", reason: "stop", message: createAssistantMessage("Starting Run 2.") });
		})();
		return stream;
	});
	created.setToolUIContext(
		{
			...createNoOpUIContext(() => false),
			formDialog: async html => {
				forms.push(html);
				return { data: { a1: "Run 2" } };
			},
		},
		true,
	);
	await created.session.prompt("plan the runs");

		expect(delivered?.join("")).toContain("use tabs");
		expect(contexts).toHaveLength(2);
		const transcript = session.messages.flatMap(message =>
			message.role === "user" || message.role === "assistant" ? [[message.role, textOf(message)]] : [],
		);
		expect(transcript).toEqual([
			["user", "format the file"],
			["assistant", "Formatting the file."],
			["user", "use tabs"],
			["assistant", "Switched to tabs."],
		]);
	} finally {
		authStorage.close();
	}
});
