import { afterEach, describe, expect, it, type Mock, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryModelRegistry } from "./helpers/agent-session-setup";

const registries: Array<ReturnType<typeof createInMemoryModelRegistry>> = [];

function createPrefixBindingModel(): Model<"anthropic-messages"> {
	return buildModel({
		id: "claude-fable-5-1",
		name: "Claude Fable 5.1",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
	});
}

function createTool(name: string): AgentTool {
	return {
		name,
		label: name,
		description: `${name} tool`,
		parameters: type({ value: "string" }),
		strict: true,
		async execute() {
			return { content: [{ type: "text", text: `${name} executed` }] };
		},
	};
}

interface TestSession {
	session: AgentSession;
	contexts: Message[][];
	systemPrompts: string[][];
	promptCacheKeys: (string | undefined)[];
	rebuild: Mock<(toolNames: string[]) => Promise<string>>;
	/** Changes a non-roster prompt input (e.g. a model switch), so the next rebuild breaks the prefix anyway. */
	changePromptInputs: () => void;
}

function newSession(
	model: Model,
	options: {
		beforeAgentStartSystemPrompt?: string[];
		sessionManager?: SessionManager;
		/** Runs after a request captured its prompt, before its reply starts. */
		beforeRequest?: () => Promise<void>;
		/** Prompt-cache key inherited from the session a fork was taken from. */
		forkPromptCacheKey?: string;
		responseDelayMs?: number;
	} = {},
): TestSession {
	const read = createTool("read");
	const bash = createTool("bash");
	const toolRegistry = new Map<string, AgentTool>([
		[read.name, read],
		[bash.name, bash],
	]);
	const mock = createMockModel({
		responses: [{ content: ["ok"] }, { content: ["ok"], delayMs: options.responseDelayMs }],
	});
	const contexts: Message[][] = [];
	const systemPrompts: string[][] = [];
	const promptCacheKeys: (string | undefined)[] = [];
	let promptInputs = "";
	const rebuilder = {
		async rebuildSystemPrompt(toolNames: string[]): Promise<string> {
			return `tools:${toolNames.join(",")}${promptInputs}`;
		},
	};
	const rebuild = vi.spyOn(rebuilder, "rebuildSystemPrompt");
	const agent = new Agent({
		getApiKey: () => "test-key",
		promptCacheKey: options.forkPromptCacheKey,
		initialState: {
			model,
			systemPrompt: ["initial"],
			tools: [read],
			// A resumed session restores the transcript before it is constructed (sdk.ts).
			messages: options.sessionManager ? options.sessionManager.buildSessionContext().messages : [],
		},
		convertToLlm,
		streamFn: async (requestModel, context, streamOptions) => {
			contexts.push([...context.messages]);
			systemPrompts.push([...(context.systemPrompt ?? [])]);
			promptCacheKeys.push(streamOptions?.promptCacheKey);
			await options.beforeRequest?.();
			return mock.stream(requestModel, context, streamOptions);
		},
	});
	const registry = createInMemoryModelRegistry(model.provider);
	registries.push(registry);
	const session = new AgentSession({
		agent,
		sessionManager: options.sessionManager ?? SessionManager.inMemory(),
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: registry,
		toolRegistry,
		builtInToolNames: ["read", "bash"],
		providerPromptCacheKeySource: options.forkPromptCacheKey ? "fork" : undefined,
		extensionRunner: options.beforeAgentStartSystemPrompt
			? ({
					emitBeforeAgentStart: async () => ({ systemPrompt: options.beforeAgentStartSystemPrompt }),
					emit: async () => undefined,
				} as unknown as ExtensionRunner)
			: undefined,
		rebuildSystemPrompt: async toolNames => ({
			systemPrompt: [await rebuilder.rebuildSystemPrompt(toolNames)],
		}),
	});
	// Recorded provider contexts share the loop's message array and can retain replies after disposal.
	session.addDisposer(() => mock.reset());
	return {
		session,
		contexts,
		systemPrompts,
		promptCacheKeys,
		rebuild,
		changePromptInputs: () => {
			promptInputs = ";changed";
		},
	};
}

function providerText(messages: Message[]): string {
	return messages
		.flatMap(message =>
			typeof message.content === "string"
				? [message.content]
				: message.content.flatMap(part => (part.type === "text" ? [part.text] : [])),
		)
		.join("\n");
}

describe("prefix-bound tool roster changes", () => {
	const sessions: AgentSession[] = [];

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		for (const registry of registries.splice(0)) registry.authStorage.close();
		vi.restoreAllMocks();
	});

	// Subagent task prompts are direct user-role prompts attributed to the parent agent.
	for (const attribution of ["user", "agent"] as const) {
		it(`delivers one hidden roster notice with the next ${attribution}-attributed prompt`, async () => {
			const harness = newSession(createPrefixBindingModel());
			sessions.push(harness.session);
			await harness.session.setActiveToolPresentation(["read"], []);
			await harness.session.prompt("first");
			await harness.session.setActiveToolPresentation(["read", "bash"], []);

			await harness.session.prompt("second", { attribution });

			const notices = harness.session.agent.state.messages.filter(
				message => message.role === "custom" && message.customType === "tool-roster-notice",
			);
			expect(notices).toHaveLength(1);
			expect(notices[0]).toMatchObject({
				details: { added: ["bash"], removed: [] },
				display: false,
				attribution: "agent",
			});
			const secondRequest = providerText(harness.contexts[1]);
			expect(secondRequest).toContain("Tool availability changed.");
			expect(secondRequest).toContain("Now available: bash.");
			expect(secondRequest.match(/Tool availability changed\./g)).toHaveLength(1);
		});
	}

	describe("after a resume", () => {
		/** Transcript of a process that sent its first turn with `toolNames` active. */
		async function liveTranscript(toolNames = ["read", "bash"]): Promise<{
			sessionManager: SessionManager;
			replyEntryId: string;
			systemPrompt: string[];
		}> {
			const sessionManager = SessionManager.inMemory();
			const live = newSession(createPrefixBindingModel(), { sessionManager });
			sessions.push(live.session);
			await live.session.setActiveToolPresentation(toolNames, []);
			await live.session.prompt("first");
			const reply = sessionManager
				.getEntries()
				.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
			if (!reply) throw new Error("live turn persisted no reply");
			const systemPrompt = live.systemPrompts[0];
			if (!systemPrompt) throw new Error("live turn captured no prompt");
			return { sessionManager, replyEntryId: reply.id, systemPrompt };
		}

		it("restores the prompt after reopening the journal in a new session", async () => {
			using tempDir = TempDir.createSync("@pi-prefix-binding-resume-");
			const sessionManager = SessionManager.create(tempDir.path(), tempDir.join("sessions"));
			const live = newSession(createPrefixBindingModel(), { sessionManager });
			sessions.push(live.session);
			await live.session.setActiveToolPresentation(["read", "bash"], []);
			await live.session.prompt("first");
			const sessionFile = sessionManager.getSessionFile();
			if (!sessionFile) throw new Error("Expected a persisted session");
			await live.session.dispose();
			const reopened = await SessionManager.open(sessionFile);
			const resumed = newSession(createPrefixBindingModel(), { sessionManager: reopened });
			sessions.push(resumed.session);
			await resumed.session.setActiveToolPresentation(["read"], []);
			await resumed.session.setActiveToolPresentation(["read", "bash"], []);

			await resumed.session.prompt("second");

			expect(resumed.systemPrompts[0]).toEqual(live.systemPrompts[0]);
			expect(providerText(resumed.contexts[0])).not.toContain("Tool availability changed.");
		});

		it("records the base behind a per-turn override for a late-tool resume", async () => {
			const sessionManager = SessionManager.inMemory();
			const override = ["per-turn replacement"];
			const live = newSession(createPrefixBindingModel(), {
				sessionManager,
				beforeAgentStartSystemPrompt: override,
			});
			sessions.push(live.session);
			await live.session.setActiveToolPresentation(["read", "bash"], []);
			await live.session.prompt("first");
			const resumed = newSession(createPrefixBindingModel(), {
				sessionManager,
				beforeAgentStartSystemPrompt: override,
			});
			sessions.push(resumed.session);
			await resumed.session.setActiveToolPresentation(["read"], []);
			await resumed.session.setActiveToolPresentation(["read", "bash"], []);

			await resumed.session.prompt("second");

			expect(resumed.systemPrompts[0]).toEqual(override);
			expect(providerText(resumed.contexts[0])).not.toContain("Tool availability changed.");
		});

		it.each([
			{
				path: "a before-model-call gate stops it",
				stopBeforeDispatch: (session: AgentSession) => {
					session.agent.addBeforeModelCall(() => ({ stop: true, reason: "gated" }));
				},
			},
			{
				path: "its credential lookup fails",
				stopBeforeDispatch: (session: AgentSession) => {
					session.agent.getApiKey = () => {
						throw new Error("no credentials");
					};
				},
			},
		])(
			"keeps the transcript's prompt when a call captured a newer prompt but $path",
			async ({ stopBeforeDispatch }) => {
				const sessionManager = SessionManager.inMemory();
				const live = newSession(createPrefixBindingModel(), { sessionManager });
				sessions.push(live.session);
				await live.session.setActiveToolPresentation(["read"], []);
				await live.session.prompt("first");
				// A forced refresh moves the base to a prompt no reply was produced under.
				await live.session.setActiveToolPresentation(["read", "bash"], []);
				await live.session.refreshBaseSystemPrompt();
				stopBeforeDispatch(live.session);
				await live.session.prompt("second").catch(() => undefined);
				const resumed = newSession(createPrefixBindingModel(), { sessionManager });
				sessions.push(resumed.session);
				await resumed.session.setActiveToolPresentation(["read"], []);
				await resumed.session.setActiveToolPresentation(["read", "bash"], []);

				await resumed.session.prompt("third");

				expect(live.systemPrompts).toEqual([["tools:read"]]);
				expect(resumed.systemPrompts[0]).toEqual(["tools:read"]);
				expect(providerText(resumed.contexts[0])).toContain("Now available: bash.");
			},
		);

		it("does not replace the recorded prompt when a provider call aborts before its first event", async () => {
			const sessionManager = SessionManager.inMemory();
			let calls = 0;
			const live = newSession(createPrefixBindingModel(), {
				sessionManager,
				responseDelayMs: 1,
				beforeRequest: async () => {
					if (++calls === 2) live.session.agent.abort();
				},
			});
			sessions.push(live.session);
			await live.session.setActiveToolPresentation(["read"], []);
			await live.session.prompt("first");
			await live.session.setActiveToolPresentation(["read", "bash"], []);
			await live.session.refreshBaseSystemPrompt();
			await live.session.prompt("second");
			const resumed = newSession(createPrefixBindingModel(), { sessionManager });
			sessions.push(resumed.session);
			await resumed.session.setActiveToolPresentation(["read"], []);
			await resumed.session.setActiveToolPresentation(["read", "bash"], []);

			await resumed.session.prompt("third");

			expect(resumed.systemPrompts[0]).toEqual(["tools:read"]);
			expect(providerText(resumed.contexts[0])).toContain("Now available: bash.");
		});

		it("freezes a restored transcript with a malformed digest attached to its latest reply", async () => {
			const transcript = await liveTranscript();
			transcript.sessionManager.appendCustomEntry("system-prompt-digest", { malformed: true });
			const previous = transcript.sessionManager
				.getEntries()
				.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
			if (previous?.type !== "message" || previous.message.role !== "assistant") throw new Error("Expected a reply");
			transcript.sessionManager.appendMessage({
				...previous.message,
				content: [{ type: "text", text: "Reply after the malformed record" }],
				timestamp: Date.now(),
			});
			const resumed = newSession(createPrefixBindingModel(), { sessionManager: transcript.sessionManager });
			sessions.push(resumed.session);
			await resumed.session.setActiveToolPresentation(["read"], []);
			await resumed.session.setActiveToolPresentation(["read", "bash"], []);

			await resumed.session.prompt("second");

			expect(resumed.systemPrompts[0]).toEqual(["tools:read"]);
			expect(providerText(resumed.contexts[0])).toContain("Now available: bash.");
		});

		it("ignores a prompt digest left orphaned by interrupted reply persistence on cold reopen", async () => {
			using tempDir = TempDir.createSync("@pi-prefix-binding-interrupted-");
			const sessionManager = SessionManager.create(tempDir.path(), tempDir.join("sessions"));
			const live = newSession(createPrefixBindingModel(), { sessionManager });
			sessions.push(live.session);
			await live.session.setActiveToolPresentation(["read"], []);
			await live.session.prompt("first");
			await live.session.waitForIdle();
			// The digest a reply under the wider roster records, taken from a session sent under it.
			const wider = newSession(createPrefixBindingModel(), { sessionManager: SessionManager.inMemory() });
			sessions.push(wider.session);
			await wider.session.setActiveToolPresentation(["read", "bash"], []);
			await wider.session.prompt("wider");
			await wider.session.waitForIdle();
			const widerDigest = wider.session.sessionManager
				.getEntries()
				.find(entry => entry.type === "custom" && entry.customType === "system-prompt-digest");
			if (widerDigest?.type !== "custom") throw new Error("Expected the wider roster's prompt digest");
			// A crash can leave the digest append durable while losing its following reply.
			sessionManager.appendCustomEntry("system-prompt-digest", widerDigest.data);
			const entries = sessionManager.getEntries();
			const header = sessionManager.getHeader();
			const sessionFile = sessionManager.getSessionFile();
			if (!header || !sessionFile) throw new Error("Expected a session file");
			await live.session.dispose();
			await Bun.write(sessionFile, `${[header, ...entries].map(entry => JSON.stringify(entry)).join("\n")}\n`);
			const reopened = await SessionManager.open(sessionFile);
			const resumed = newSession(createPrefixBindingModel(), { sessionManager: reopened });
			sessions.push(resumed.session);
			await resumed.session.setActiveToolPresentation(["read"], []);
			await resumed.session.setActiveToolPresentation(["read", "bash"], []);

			console.log(
				"DBGB",
				JSON.stringify(reopened.getEntries().map(e => [e.type, (e as any).customType ?? (e as any).message?.role])),
			);
			await resumed.session.prompt("third");

			expect(resumed.systemPrompts[0]).toEqual(["tools:read"]);
			expect(providerText(resumed.contexts[0])).toContain("Now available: bash.");
			await resumed.session.dispose();
			const again = newSession(createPrefixBindingModel(), {
				sessionManager: await SessionManager.open(sessionFile),
			});
			sessions.push(again.session);
			await again.session.setActiveToolPresentation(["read"], []);
			await again.session.setActiveToolPresentation(["read", "bash"], []);
			await again.session.prompt("fourth");
			expect(again.systemPrompts[0]).toEqual(["tools:read"]);
			expect(providerText(again.contexts[0])).toContain("Now available: bash.");
		});
	});
});
