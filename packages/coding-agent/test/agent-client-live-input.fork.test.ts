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
	messages.flatMap(message => {
		if (message.role === "user" || message.role === "assistant") return [[message.role, textOf(message)]];
		if (message.role === "custom" && message.display && typeof message.content === "string")
			return [[message.customType, message.content]];
		return [];
	});

/**
 * An agent client whose first response waits for live input, takes it up and ends there with `replies[0]`; the
 * next request continues its turn with `replies[1]`.
 */
function liveInputClient(replies: [string, string]) {
	const contexts: string[][] = [];
	const turnRunning = Promise.withResolvers<void>();
	const delivered: string[] = [];
	const stream: Parameters<typeof registerCustomApi>[1] = (_model, context, options) => {
		contexts.push(context.messages.map(textOf));
		const stream = new AssistantMessageEventStream();
		void (async () => {
			const live = options?.liveSteering;
			const signal = options?.signal ?? new AbortController().signal;
			if (contexts.length === 1 && live) {
				turnRunning.resolve();
				await live.wait(signal);
				const claim = await live.claim(signal);
				delivered.push(...(claim?.messages.map(textOf) ?? []));
				claim?.accept();
			} else turnRunning.resolve();
			const text = contexts.length === 1 ? replies[0] : replies[1];
			stream.push({ type: "done", reason: "stop", message: createAssistantMessage(text) });
		})();
		return stream;
	};
	return { contexts, turnRunning: turnRunning.promise, delivered, stream };
}

// An agent client (agy) runs its whole turn inside one response, for as long as its own background work runs.
// Input typed meanwhile must reach that turn under default settings; the client's answer follows the input.
it("delivers input typed during an agent client's turn into that turn, and shows its answer after the input", async () => {
	using tempDir = TempDir.createSync("@pi-agent-client-live-input-");
	const client = liveInputClient(["Formatting the file.", "Switched to tabs."]);
	const { session } = await agentClientSession(tempDir, "test-agent-client-live-input", client.stream);
	const running = session.prompt("format the file");
	await client.turnRunning;
	await session.steer("use tabs");
	await running;

	expect(client.delivered.join("")).toContain("use tabs");
	expect(client.contexts).toHaveLength(2);
	expect(transcriptOf(session.messages)).toEqual([
		["user", "format the file"],
		["assistant", "Formatting the file."],
		["user", "use tabs"],
		["assistant", "Switched to tabs."],
	]);
});

// A note that never ends a wait (an advisor's nit, a note downgraded after an interrupt) still reaches the turn
// while it runs, with no input from the user to carry it.
it("delivers a note queued during an agent client's turn into that turn without other input", async () => {
	using tempDir = TempDir.createSync("@pi-agent-client-live-note-");
	const client = liveInputClient(["Launching the run.", "Set the head tile."]);
	const { session } = await agentClientSession(tempDir, "test-agent-client-live-note", client.stream);
	// The advisor's aside channel: queued notes build one card, delivered only at a boundary or live.
	session.yieldQueue.register<string>("test-note", {
		build: notes => ({
			role: "custom",
			customType: "advisor",
			content: notes.join("\n"),
			display: true,
			attribution: "agent",
			timestamp: Date.now(),
		}),
		skipIdleFlush: true,
	});
	const running = session.prompt("launch the run");
	await client.turnRunning;
	session.yieldQueue.enqueue("test-note", "Set --head-tile tiled explicitly.");
	await running;

	expect(client.delivered.join("")).toContain("Set --head-tile tiled explicitly.");
	expect(client.contexts[1]?.join("\n")).toContain("Set --head-tile tiled explicitly.");
	expect(transcriptOf(session.messages)).toEqual([
		["user", "launch the run"],
		["assistant", "Launching the run."],
		["advisor", "Set --head-tile tiled explicitly."],
		["assistant", "Set the head tile."],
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

	expect(forms).toHaveLength(1);
	expect(forms[0]).toContain("Gemini 4 Neon");
	expect(forms[0]).toContain("Which run should start first?");
	expect(answer).toEqual({ action: "accept", content: { a1: "Run 2" } });
	expect(transcriptOf(created.session.messages)).toEqual([
		["user", "plan the runs"],
		["assistant", "Starting Run 2."],
	]);
});
