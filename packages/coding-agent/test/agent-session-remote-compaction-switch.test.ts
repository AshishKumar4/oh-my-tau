/**
 * An OpenAI remote compaction stores the compacted history in an opaque,
 * provider-bound payload and only a placeholder summary. A model that cannot
 * replay that payload must read the history behind it instead of the
 * placeholder, from the first request after the switch, and a target too small
 * for that history must compact it before sending. A session-only switch onto
 * such a target hands off from the model that reads the compaction first.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Context, Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { type GeneratedProvider, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { selectRpcModel } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { cfgCompactionAutoContinue } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { resolveModelCompactionSettings } from "@oh-my-pi/pi-coding-agent/session/model-compaction-threshold";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { __resetDirsFromEnvForTests, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { restoreEnvValue } from "./helpers/settings-test-state";

const FACT = "COMPACTED-FACT";
const PLACEHOLDER = "Remote compaction preserved provider-native history for this session.";
const NATIVE_STATE = "opaque-native-state";
const HANDOFF_GOAL = "Continue from the handoff";
const HANDOFF = `## Goal\n${HANDOFF_GOAL}`;

function bundled(provider: GeneratedProvider, modelId: string): Model {
	const model = getBundledModel(provider, modelId);
	if (!model) throw new Error(`Expected bundled ${provider}/${modelId}`);
	return model;
}

const gpt = bundled("openai", "gpt-5.4");
const claude = bundled("anthropic", "claude-opus-5-5");

function assistant(model: Model, text: string, input = 0): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: {
			input,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: input,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

/**
 * `turns` GPT turns behind an OpenAI remote compaction, then one kept reply.
 * The last usage report is the small post-compaction request.
 */
function seedRemoteCompaction(sessionManager: SessionManager, turns: number): void {
	const filler = "the quick brown fox jumps over the lazy dog. ".repeat(20);
	let lastId = "";
	for (let i = 0; i < turns; i++) {
		sessionManager.appendMessage({ role: "user", content: `${FACT} ${i}: ${filler}`, timestamp: Date.now() });
		lastId = sessionManager.appendMessage(assistant(gpt, `reply ${i}: ${filler}`, 1_000 + i * 400));
	}
	const compactionItem = { type: "compaction", encrypted_content: NATIVE_STATE };
	sessionManager.appendCompaction(PLACEHOLDER, "Remote compaction", lastId, turns * 400, {
		method: "remote",
		preserveData: {
			openaiRemoteCompaction: {
				provider: gpt.provider,
				replacementHistory: [
					{ type: "message", role: "user", content: [{ type: "input_text", text: "retained request" }] },
					compactionItem,
				],
				compactionItem,
			},
		},
	});
	sessionManager.appendMessage({ role: "user", content: "After compaction.", timestamp: Date.now() });
	sessionManager.appendMessage(assistant(gpt, "Post-compaction reply.", 2_000));
}

/** A PNG's leading bytes, enough for its pixel size to be read. */
function pngHeader(width: number, height: number): string {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header[8] = 8;
	header[9] = 2;
	const length = Buffer.alloc(4);
	length.writeUInt32BE(header.length, 0);
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		length,
		Buffer.from("IHDR"),
		header,
		Buffer.alloc(4),
	]).toString("base64");
}

function requestText(context: Context | undefined): string {
	return JSON.stringify(context?.messages ?? []);
}

function countFacts(text: string): number {
	return text.match(new RegExp(`${FACT} \\d+`, "g"))?.length ?? 0;
}

describe("switch after an OpenAI remote compaction", () => {
	const originalEnv = {
		PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
		PI_PROFILE: process.env.PI_PROFILE,
		OMP_PROFILE: process.env.OMP_PROFILE,
	};
	let tempDir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];

	beforeAll(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-compaction-switch-"));
		setAgentDir(path.join(tempDir, "agent"));
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("openai", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await Promise.all(sessions.splice(0).map(session => session.dispose()));
	});

	afterAll(async () => {
		authStorage.close();
		// `setAgentDir` writes the env and clears profile keys: put back exactly what was there, absent included.
		for (const [key, value] of Object.entries(originalEnv)) restoreEnvValue(key, value);
		__resetDirsFromEnvForTests();
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	/** `requested` lists the model of every provider request, in order. */
	function startSession(
		sessionManager: SessionManager,
		model: Model,
		settings: Settings,
		extensionRunner?: ExtensionRunner,
		handler: MockHandler = { content: ["ok"] },
	): { session: AgentSession; mock: MockModel; requested: string[] } {
		const mock = createMockModel({ handler });
		const requested: string[] = [];
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: sessionManager.buildSessionContext().messages,
			},
			convertToLlm,
			streamFn: (requestModel, context, options) => {
				requested.push(requestModel.id);
				return mock.stream(requestModel, context, options);
			},
		});
		// Side requests (a handoff) answer from the same mock: no provider is ever reached.
		const session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			extensionRunner,
			sideStreamFn: mock.stream,
		});
		sessions.push(session);
		return { session, mock, requested };
	}

	/** An extension runner whose only extension is `factory`. */
	async function runnerWith(sessionManager: SessionManager, factory: ExtensionFactory): Promise<ExtensionRunner> {
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(factory, tempDir, new EventBus(), runtime, "switch-hooks");
		return new ExtensionRunner([extension], runtime, tempDir, sessionManager, modelRegistry);
	}

	/** A selector controller whose `/compact` runs the session's real compaction, with its outcomes. */
	function selectorFor(session: AgentSession): SelectorController {
		return new SelectorController(
			createInteractiveModeContext({
				session,
				handleCompactCommand: async (_instructions, mode, _beforeFlush, options) => {
					try {
						await session.compact(undefined, { ...options, mode });
						return "ok";
					} catch (error) {
						return error instanceof compactionModule.CompactionCancelledError ? "cancelled" : "failed";
					}
				},
			}),
		);
	}

	/**
	 * A TUI over `session` with the mode's real `/compact`, compaction queue, `/switch` and Ctrl+Enter;
	 * type into `editor`, then `input.handleFollowUp()`.
	 */
	function tuiFor(session: AgentSession) {
		let draft = "";
		const editor = {
			getText: () => draft,
			getExpandedText: () => draft,
			setText: (text: string) => {
				draft = text;
			},
			clearDraft: () => {
				draft = "";
			},
			addToHistory: () => {},
			pendingImages: [],
			pendingImageLinks: [],
		};
		const ctx = createInteractiveModeContext({
			session,
			sessionManager: session.sessionManager,
			settings: session.settings,
			editor,
			compactionQueuedMessages: [],
		});
		const queue = new UiHelpers(ctx);
		const commands = new CommandController(ctx);
		const selector = new SelectorController(ctx);
		ctx.queueCompactionMessage = (text, mode, images, options) =>
			queue.queueCompactionMessage(text, mode, images, options);
		ctx.flushCompactionQueue = options => queue.flushCompactionQueue(options);
		ctx.isKnownSlashCommand = text => queue.isKnownSlashCommand(text);
		ctx.handleCompactCommand = (instructions, mode, beforeFlush, options) =>
			commands.handleCompactCommand(instructions, mode, beforeFlush, options);
		ctx.switchSessionModel = (model, thinkingLevel) => selector.switchSessionModel(model, thinkingLevel);
		// Prompts the queue sends: no transcript echo to suppress here.
		ctx.recordLocalSubmission = () => () => {};
		ctx.withLocalSubmission = (_text, fn) => fn();
		const statuses: string[] = [];
		ctx.showStatus = text => {
			statuses.push(text);
		};
		return { ctx, editor, input: new InputController(ctx), selector, statuses };
	}

	/** The single call `spy` recorded, or a failure. */
	function onlyCall<T extends unknown[]>(calls: T[]): T {
		expect(calls).toHaveLength(1);
		const [call] = calls;
		if (!call) throw new Error("Expected one call");
		return call;
	}

	it("sends the history behind the compaction to Claude, and the native payload after a switch back", async () => {
		const sessionManager = SessionManager.inMemory();
		seedRemoteCompaction(sessionManager, 6);
		const { session, mock } = startSession(sessionManager, gpt, Settings.isolated({ "compaction.enabled": false }));

		await session.setModel(claude);
		await session.prompt("What came before the compaction?");
		const toClaude = requestText(mock.calls[0]?.context);
		expect(countFacts(toClaude)).toBe(6);
		expect(toClaude).not.toContain(PLACEHOLDER);
		expect(toClaude).not.toContain(NATIVE_STATE);
		expect(toClaude).toContain("Post-compaction reply.");

		await session.setModel(gpt);
		await session.prompt("Continue.");
		const toGpt = requestText(mock.calls[1]?.context);
		expect(countFacts(toGpt)).toBe(0);
		expect(toGpt).toContain(PLACEHOLDER);
	});

	it("compacts the history before the first request to a target whose window cannot hold it", async () => {
		const sessionManager = SessionManager.inMemory();
		seedRemoteCompaction(sessionManager, 160);
		const smallClaude: Model = { ...claude, contextWindow: 64_000, maxTokens: 8_000 };
		const { session, mock } = startSession(
			sessionManager,
			gpt,
			Settings.isolated({ "compaction.methodOrder": ["soft"] }),
		);
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, model) => ({
			summary: `TARGET-SUMMARY by ${model.provider}`,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		}));

		await session.setModel(smallClaude);
		await session.prompt("What came before the compaction?");

		expect(compactSpy).toHaveBeenCalledTimes(1);
		const [preparation, compactionModel] = compactSpy.mock.calls[0]!;
		expect(compactionModel.provider).toBe("anthropic");
		expect(countFacts(JSON.stringify(preparation.messagesToSummarize))).toBeGreaterThan(80);
		expect(preparation.previousSummary).toBeUndefined();

		const sent = requestText(mock.calls[0]?.context);
		expect(sent).toContain("TARGET-SUMMARY by anthropic");
		expect(sent).not.toContain(PLACEHOLDER);
		expect(countFacts(sent)).toBeLessThan(80);
	});

	it("hands off before a /switch onto history behind the compaction that the target cannot hold", async () => {
		const sessionManager = SessionManager.inMemory();
		seedRemoteCompaction(sessionManager, 160);
		const smallClaude: Model = { ...claude, contextWindow: 64_000, maxTokens: 8_000 };
		const { session } = startSession(
			sessionManager,
			gpt,
			Settings.isolated({ "compaction.methodOrder": ["remote", "soft"] }),
		);
		const handoffSpy = vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue(HANDOFF);
		// The viewed usage fits the target; the history behind the compaction does not.
		expect(session.getContextUsage()?.tokens).toBeLessThan(64_000);

		await selectorFor(session).switchSessionModel(smallClaude);

		// One request by the model that reads the compaction, over its compact context.
		const [context, handoffModel] = onlyCall(handoffSpy.mock.calls);
		expect(handoffModel.provider).toBe("openai");
		expect(countFacts(requestText(context))).toBe(0);
		expect(session.model?.provider).toBe("anthropic");
		const toClaude = JSON.stringify(session.agent.state.messages);
		expect(toClaude).toContain(HANDOFF_GOAL);
		expect(toClaude).not.toContain(PLACEHOLDER);
		expect(countFacts(toClaude)).toBeLessThan(160);
	});

	it("still switches when that handoff fails, leaving the history to the target", async () => {
		const sessionManager = SessionManager.inMemory();
		seedRemoteCompaction(sessionManager, 160);
		const smallClaude: Model = { ...claude, contextWindow: 64_000, maxTokens: 8_000 };
		const { session } = startSession(
			sessionManager,
			gpt,
			Settings.isolated({ "compaction.methodOrder": ["remote", "soft"] }),
		);
		const limit = new Error("usage limit reached");
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockRejectedValue(limit);
		vi.spyOn(compactionModule, "compact").mockRejectedValue(limit);

		await selectorFor(session).switchSessionModel(smallClaude);

		expect(session.model?.provider).toBe("anthropic");
		const latest = sessionManager.getBranch().findLast(entry => entry.type === "compaction");
		expect(latest?.type === "compaction" && latest.method).toBe("remote");
	});

	it("keeps the current model when that handoff is cancelled", async () => {
		const sessionManager = SessionManager.inMemory();
		seedRemoteCompaction(sessionManager, 160);
		const smallClaude: Model = { ...claude, contextWindow: 64_000, maxTokens: 8_000 };
		const { session } = startSession(
			sessionManager,
			gpt,
			Settings.isolated({ "compaction.methodOrder": ["remote", "soft"] }),
		);
		// Esc on a running handoff cancels it alone (`abortHandoff`), not the compaction around it.
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockImplementation(async () => {
			session.abortHandoff();
			throw new Error("request aborted");
		});
		const compactSpy = vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error("no summary expected"));

		await selectorFor(session).switchSessionModel(smallClaude);

		expect(session.model?.provider).toBe("openai");
		expect(compactSpy).not.toHaveBeenCalled();
	});

	// Input queued while the compact-first pass runs is the user's next turn after the switch: it
	// must reach the new model, not the one the pass ran on, however long the switch takes.
	it.each(["prompt", "followUp"] as const)(
		"sends a %s queued during the compact-first pass to the new model",
		async kind => {
			const sessionManager = SessionManager.inMemory();
			seedRemoteCompaction(sessionManager, 160);
			const smallClaude: Model = { ...claude, contextWindow: 64_000, maxTokens: 8_000 };
			const { session, requested } = startSession(
				sessionManager,
				gpt,
				Settings.isolated({ "compaction.methodOrder": ["remote", "soft"] }),
			);
			// The switch resolves the target's metadata before it lands; let that take a while.
			const refresh = session.modelRegistry.refreshSelectedModelMetadata.bind(session.modelRegistry);
			vi.spyOn(session.modelRegistry, "refreshSelectedModelMetadata").mockImplementation(async model => {
				await Bun.sleep(50);
				return refresh(model);
			});
			let queued: Promise<unknown> | undefined;
			vi.spyOn(compactionModule, "generateHandoffFromContext").mockImplementation(async () => {
				queued = kind === "prompt" ? session.prompt("And now?") : session.followUp("And now?");
				return HANDOFF;
			});

			const result = await session.selectModel({ kind: "session", model: smallClaude });
			await queued;
			await session.waitForIdle();

			expect(result).toEqual({ switched: true });
			expect(requested).toEqual([smallClaude.id]);
		},
	);

	// Ctrl+Enter queues a builtin typed during a compaction behind it. A second `/switch` queued during
	// the first switch's pass waits on the first switch's transaction, so the first must release it
	// before the queue that delivers the second is flushed.
	it("runs a /switch queued during another switch's compaction after it", async () => {
		const sessionManager = SessionManager.inMemory();
		seedRemoteCompaction(sessionManager, 160);
		const smallClaude: Model = { ...claude, contextWindow: 64_000, maxTokens: 8_000 };
		const { session } = startSession(
			sessionManager,
			gpt,
			Settings.isolated({ "compaction.methodOrder": ["remote", "soft"] }),
		);
		const mini = bundled("openai", "gpt-5.4-mini");
		const tui = tuiFor(session);
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockImplementation(async () => {
			tui.editor.setText(`/switch ${mini.provider}/${mini.id}`);
			await tui.input.handleFollowUp();
			return HANDOFF;
		});

		const done = tui.selector.switchSessionModel(smallClaude).then(() => "done");
		const settled = await Promise.race([done, Bun.sleep(5_000).then(() => "deadlocked")]);

		expect(settled).toBe("done");
		expect(session.model?.id).toBe(mini.id);
		expect(tui.ctx.compactionQueuedMessages).toEqual([]);
		// Each switch reports itself in order: the queued one last.
		expect(tui.statuses.filter(text => text.startsWith("Session-only model:")).at(-1)).toContain(mini.id);
	});

	// The switch applies the model inside the pass's admission barrier: a steer that arrives while
	// the setter resolves the target's metadata waits for the one drain after it, on the new model.
	it("sends a steer that arrives while the switch applies the model to the new model", async () => {
		const sessionManager = SessionManager.inMemory();
		seedRemoteCompaction(sessionManager, 160);
		const smallClaude: Model = { ...claude, contextWindow: 64_000, maxTokens: 8_000 };
		const { session, requested } = startSession(
			sessionManager,
			gpt,
			Settings.isolated({ "compaction.methodOrder": ["remote", "soft"] }),
		);
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue(HANDOFF);
		const refresh = session.modelRegistry.refreshSelectedModelMetadata.bind(session.modelRegistry);
		let steered: Promise<void> | undefined;
		vi.spyOn(session.modelRegistry, "refreshSelectedModelMetadata").mockImplementation(async model => {
			steered ??= session.steer("Keep going.");
			await Bun.sleep(50);
			return refresh(model);
		});

		const result = await session.selectModel({ kind: "session", model: smallClaude });
		await steered;
		await session.waitForIdle();

		expect(result).toEqual({ switched: true });
		expect(steered).toBeDefined();
		expect(requested).toEqual([smallClaude.id]);
	});

	// A `session_before_compact` rewrite that leaves the current model inside its band can still
	// leave the target reading all the history behind the native compaction.
	it("hands off after a hook rewrite unless the rewrite already fits the target", async () => {
		const sessionManager = SessionManager.inMemory();
		seedRemoteCompaction(sessionManager, 160);
		const smallClaude: Model = { ...claude, contextWindow: 64_000, maxTokens: 8_000 };
		const runner = await runnerWith(sessionManager, pi => {
			pi.on("session_before_compact", async event => {
				const reply = event.branchEntries.findLast(
					entry => entry.type === "message" && entry.message.role === "assistant",
				);
				if (reply?.type !== "message" || reply.message.role !== "assistant") return undefined;
				const shortened = { ...reply.message, content: [{ type: "text" as const, text: "Shortened." }] };
				return { rewrite: [{ entryId: reply.id, message: shortened }] };
			});
		});
		const { session } = startSession(
			sessionManager,
			gpt,
			Settings.isolated({ "compaction.methodOrder": ["remote", "soft"] }),
			runner,
		);
		const handoffSpy = vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue(HANDOFF);

		await session.selectModel({ kind: "session", model: smallClaude });

		expect(handoffSpy).toHaveBeenCalledTimes(1);
		expect(session.model?.provider).toBe("anthropic");
		expect(countFacts(JSON.stringify(session.agent.state.messages))).toBeLessThan(160);
	});

	// A `session.compacting` hook shapes a handoff as it shapes a summary.
	it("gives the handoff the compaction hook's prompt and context", async () => {
		const sessionManager = SessionManager.inMemory();
		seedRemoteCompaction(sessionManager, 160);
		const smallClaude: Model = { ...claude, contextWindow: 64_000, maxTokens: 8_000 };
		const runner = await runnerWith(sessionManager, pi => {
			pi.on("session.compacting", async () => ({
				prompt: "HOOK-PROMPT: write the handoff for the deploy",
				context: ["HOOK-FACT: staging is frozen"],
			}));
		});
		const { session } = startSession(
			sessionManager,
			gpt,
			Settings.isolated({ "compaction.methodOrder": ["remote", "soft"] }),
			runner,
		);
		const handoffSpy = vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue(HANDOFF);

		await session.selectModel({ kind: "session", model: smallClaude });

		const [context] = onlyCall(handoffSpy.mock.calls);
		const request = requestText(context);
		expect(request).toContain("HOOK-PROMPT: write the handoff for the deploy");
		expect(request).toContain("HOOK-FACT: staging is frozen");
	});

	// A hook's prompt replaces the handoff instructions but not the document structure the session
	// requires; the handoff request carries both, so the model's document is accepted.
	it("keeps the required handoff structure alongside a hook's prompt", async () => {
		const sessionManager = SessionManager.inMemory();
		seedRemoteCompaction(sessionManager, 160);
		const smallClaude: Model = { ...claude, contextWindow: 64_000, maxTokens: 8_000 };
		const runner = await runnerWith(sessionManager, pi => {
			pi.on("session.compacting", async () => ({ prompt: "HOOK-PROMPT: write the handoff for the deploy" }));
		});
		// The model writes the structure the request asks for, and plain prose otherwise.
		const handler: MockHandler = context => {
			const request = requestText(context);
			const asked = request.includes("HOOK-PROMPT") && request.includes("## Goal");
			return { content: [asked ? `## Goal\n${HANDOFF_GOAL}\n\n## Next Steps\n1. Deploy` : "Deployed nothing yet."] };
		};
		const { session } = startSession(
			sessionManager,
			gpt,
			Settings.isolated({ "compaction.methodOrder": ["remote", "soft"] }),
			runner,
			handler,
		);
		const summarizer = vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error("no summary expected"));

		expect(await session.selectModel({ kind: "session", model: smallClaude })).toEqual({ switched: true });

		expect(summarizer).not.toHaveBeenCalled();
		expect(JSON.stringify(session.agent.state.messages)).toContain(HANDOFF_GOAL);
	});

	// One switch at a time: a later selection made while an earlier one waits on its pass wins at
	// once. The earlier pass is cancelled rather than left to run on, and its switch never applies.
	it("lets a later selection supersede one still compacting, cancelling its pass", async () => {
		const sessionManager = SessionManager.inMemory();
		seedRemoteCompaction(sessionManager, 160);
		const smallClaude: Model = { ...claude, contextWindow: 64_000, maxTokens: 8_000 };
		const { session } = startSession(
			sessionManager,
			gpt,
			Settings.isolated({ "compaction.methodOrder": ["remote", "soft"] }),
		);
		const started = Promise.withResolvers<void>();
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockImplementation((_context, _model, options) => {
			started.resolve();
			// Settles only when the pass is cancelled.
			return new Promise((_resolve, reject) => {
				options.streamOptions?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
					once: true,
				});
			});
		});
		const mini = bundled("openai", "gpt-5.4-mini");

		const first = session.selectModel({ kind: "session", model: smallClaude });
		await started.promise;
		const second = session.selectModel({ kind: "session", model: mini });
		const settled = await Promise.race([Promise.all([first, second]), Bun.sleep(5_000).then(() => "stuck" as const)]);

		expect(settled).toEqual([{ switched: false, reason: "superseded", target: smallClaude }, { switched: true }]);
		expect(session.model?.id).toBe(mini.id);
	});

	// The compaction queue drains in the order it was typed, across nested drains: a `/switch` queued
	// during one switch's pass runs a pass of its own while the outer drain still holds the prompt
	// queued after it, and input queued during that inner pass waits behind that prompt.
	it("keeps the compaction queue in order when a queued /switch compacts and more input queues", async () => {
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage({ role: "user", content: "x".repeat(40_000), timestamp: 1 });
		sessionManager.appendMessage(assistant(gpt, "Noted.", 11_000));
		const mini = bundled("openai", "gpt-5.4-mini");
		// Both targets compact first: their own compaction points sit below the context they read.
		const { session } = startSession(
			sessionManager,
			gpt,
			Settings.isolated({
				"compaction.methodOrder": ["soft"],
				// Mini's sits below even the context Claude's pass leaves.
				"compaction.modelThresholds": {
					[`${claude.provider}/${claude.id}`]: "f8000",
					[`${mini.provider}/${mini.id}`]: "f10",
				},
			}),
		);
		const tui = tuiFor(session);
		const type = async (text: string) => {
			tui.editor.setText(text);
			await tui.input.handleFollowUp();
		};
		const compact = session.compact.bind(session);
		let pass = 0;
		vi.spyOn(session, "compact").mockImplementation((instructions, options) => {
			const current = ++pass;
			const release = options?.beforeRelease;
			// Typed while the pass still holds the session, so Ctrl+Enter queues behind it.
			return compact(instructions, {
				...options,
				beforeRelease: async outcome => {
					if (current === 1) {
						await type(`/switch ${mini.provider}/${mini.id}`);
						await type("FIRST-QUEUED");
					} else {
						await type("QUEUED-DURING-SECOND-PASS");
					}
					await release?.(outcome);
				},
			});
		});

		await tui.selector.switchSessionModel(claude);
		const userTexts = () =>
			session.agent.state.messages.flatMap(message => {
				if (message.role !== "user") return [];
				if (typeof message.content === "string") return [message.content];
				return message.content.flatMap(block => (block.type === "text" ? [block.text] : []));
			});
		const deadline = Date.now() + 5_000;
		while (userTexts().filter(text => text.includes("QUEUED")).length < 2) {
			if (Date.now() > deadline) throw new Error(`Expected both queued prompts, got ${userTexts().join(" | ")}`);
			await Bun.sleep(5);
		}
		await session.waitForIdle();

		expect(pass).toBe(2);
		expect(session.model?.id).toBe(mini.id);
		expect(userTexts().filter(text => text.includes("QUEUED"))).toEqual([
			"FIRST-QUEUED",
			"QUEUED-DURING-SECOND-PASS",
		]);
	});

	// A batch that fails to deliver goes back to the compaction queue ahead of, not instead of, the
	// input queued meanwhile by the pass of a `/switch` that batch delivered.
	it("keeps input queued during a nested pass when the outer batch fails to deliver", async () => {
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage({ role: "user", content: "x".repeat(40_000), timestamp: 1 });
		sessionManager.appendMessage(assistant(gpt, "Noted.", 11_000));
		const mini = bundled("openai", "gpt-5.4-mini");
		const { session } = startSession(
			sessionManager,
			gpt,
			Settings.isolated({
				"compaction.methodOrder": ["soft"],
				"compaction.modelThresholds": {
					[`${claude.provider}/${claude.id}`]: "f8000",
					[`${mini.provider}/${mini.id}`]: "f10",
				},
			}),
		);
		const tui = tuiFor(session);
		const type = async (text: string) => {
			tui.editor.setText(text);
			await tui.input.handleFollowUp();
		};
		const compact = session.compact.bind(session);
		let pass = 0;
		vi.spyOn(session, "compact").mockImplementation((instructions, options) => {
			const current = ++pass;
			const release = options?.beforeRelease;
			return compact(instructions, {
				...options,
				beforeRelease: async outcome => {
					if (current === 1) {
						await type(`/switch ${mini.provider}/${mini.id}`);
						await type("FAILS-TO-SEND");
					} else {
						await type("QUEUED-DURING-SECOND-PASS");
					}
					await release?.(outcome);
				},
			});
		});
		// Fails while the drain still holds the batch, as a queued skill whose file vanished does.
		const prompt = session.prompt.bind(session);
		vi.spyOn(session, "prompt").mockImplementation((text, options) => {
			if (text === "FAILS-TO-SEND") throw new Error("delivery failed");
			return prompt(text, options);
		});

		// The restore reports the failed delivery once the batch is back in the queue.
		const failureReported = Promise.withResolvers<void>();
		tui.ctx.showError = () => failureReported.resolve();

		await tui.selector.switchSessionModel(claude);
		await failureReported.promise;
		await session.waitForIdle();

		expect(pass).toBe(2);
		// The failed batch comes back whole, as on the base; the newer input stays behind it.
		expect(tui.ctx.compactionQueuedMessages.map(message => message.text)).toEqual([
			`/switch ${mini.provider}/${mini.id}`,
			"FAILS-TO-SEND",
			"QUEUED-DURING-SECOND-PASS",
		]);
	});

	// A switch's pass that interrupted a live turn owes that turn a resume. Superseded, the pass
	// is cancelled, and the selection that replaced it owns the resume: it resumes the turn once it
	// lands, directly or after a pass of its own.
	it.each(["directly", "after a pass of its own"] as const)(
		"resumes a turn a superseded switch interrupted once the replacing selection lands %s",
		async how => {
			const sessionManager = SessionManager.inMemory();
			seedRemoteCompaction(sessionManager, 160);
			const smallClaude: Model = { ...claude, contextWindow: 64_000, maxTokens: 8_000 };
			const { session } = startSession(
				sessionManager,
				gpt,
				Settings.isolated({ "compaction.methodOrder": ["remote", "soft"] }),
			);
			cfgCompactionAutoContinue.override(session.settings, true);
			// A live turn the first switch's pass interrupts.
			session.agent.state.isStreaming = true;
			vi.spyOn(session, "abort").mockImplementation(async () => {
				session.agent.state.isStreaming = false;
			});
			const prompted: AgentMessage[][] = [];
			vi.spyOn(session.agent, "prompt").mockImplementation(async input => {
				if (typeof input === "string") throw new Error("Expected the resume as messages");
				prompted.push(Array.isArray(input) ? input : [input]);
			});
			const started = Promise.withResolvers<void>();
			let handoffs = 0;
			vi.spyOn(compactionModule, "generateHandoffFromContext").mockImplementation((_context, _model, options) => {
				if (++handoffs > 1) return Promise.resolve(HANDOFF);
				started.resolve();
				// The first pass settles only when it is cancelled.
				return new Promise((_resolve, reject) => {
					options.streamOptions?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
						once: true,
					});
				});
			});
			// GPT mini replays the native compaction; another small-window Claude needs a pass too.
			const replacement: Model =
				how === "directly" ? bundled("openai", "gpt-5.4-mini") : { ...smallClaude, id: `${claude.id}-small` };

			const first = session.selectModel({ kind: "session", model: smallClaude });
			await started.promise;
			const second = session.selectModel({ kind: "session", model: replacement });
			expect(await first).toMatchObject({ switched: false, reason: "superseded" });
			expect(await second).toEqual({ switched: true });
			await session.waitForIdle();

			expect(session.model?.id).toBe(replacement.id);
			expect(prompted).toHaveLength(1);
			expect(prompted[0]?.some(message => message.role === "developer" && message.synthetic === true)).toBe(true);
		},
	);

	// A cycle step is resolved at its turn: queued behind a switch that is applying, it steps from
	// the model that switch lands on, not from the model current when it was asked.
	it("resolves a model cycle step after the switch ahead of it lands", async () => {
		const sessionManager = SessionManager.inMemory();
		seedRemoteCompaction(sessionManager, 160);
		// Claude's own compaction point sits below the history behind the native compaction.
		const { session } = startSession(
			sessionManager,
			gpt,
			Settings.isolated({
				"compaction.methodOrder": ["remote", "soft"],
				"compaction.modelThresholds": { [`${claude.provider}/${claude.id}`]: "f8000" },
			}),
		);
		const mini = bundled("openai", "gpt-5.4-mini");
		session.setScopedModels([{ model: gpt }, { model: claude }, { model: mini }]);
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue(HANDOFF);
		const refresh = session.modelRegistry.refreshSelectedModelMetadata.bind(session.modelRegistry);
		let cycled: Promise<unknown> | undefined;
		vi.spyOn(session.modelRegistry, "refreshSelectedModelMetadata").mockImplementation(async model => {
			// Asked while the switch to Claude applies, which takes a while to land.
			cycled ??= session.cycleModel();
			await Bun.sleep(50);
			return refresh(model);
		});

		expect(await session.selectModel({ kind: "session", model: claude })).toEqual({ switched: true });
		await cycled;

		expect(session.model?.id).toBe(mini.id);
	});

	// The target takes over the kept tail, counted in its own tokens: a tail sized in the current
	// model's tokens lands over the target's band. Opus 5.5 bills a 3000px image ~1.6x what GPT does.
	it("leaves the target's context inside its own band after the pass", async () => {
		const sessionManager = SessionManager.inMemory();
		const image = { type: "image" as const, data: pngHeader(3_000, 3_000), mimeType: "image/png" };
		for (let i = 0; i < 60; i++) {
			sessionManager.appendMessage({
				role: "user",
				content: [{ type: "text", text: `${FACT} ${i}` }, image],
				timestamp: Date.now(),
			});
			sessionManager.appendMessage(assistant(gpt, `reply ${i}`));
		}
		// The target's band, not the configured tail, bounds what it keeps.
		const settings = Settings.isolated({
			"compaction.methodOrder": ["soft"],
			"compaction.reserveTokens": 1_000,
			"compaction.keepRecentTokens": 100_000,
		});
		const { session } = startSession(sessionManager, gpt, settings);
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "summary",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		}));
		const window = 40_000;
		const target: Model = { ...claude, contextWindow: window, maxTokens: 4_000 };

		expect(await session.selectModel({ kind: "session", model: target })).toEqual({ switched: true });

		const threshold = compactionModule.resolveThresholdTokens(
			window,
			resolveModelCompactionSettings(settings, target),
		);
		const band = Math.floor(threshold * compactionModule.COMPACTION_RECOVERY_BAND);
		expect(session.getContextUsage()?.tokens).toBeLessThanOrEqual(band);
	});

	// RPC model changes switch directly: the target's own maintenance handles the context, as
	// before compact-first switching existed.
	it("switches an RPC set_model directly, with no compact-first pass", async () => {
		const sessionManager = SessionManager.inMemory();
		seedRemoteCompaction(sessionManager, 160);
		// Claude's own compaction point sits below the history behind the native compaction.
		const { session } = startSession(
			sessionManager,
			gpt,
			Settings.isolated({
				"compaction.methodOrder": ["remote", "soft"],
				"compaction.modelThresholds": { [`${claude.provider}/${claude.id}`]: "f8000" },
			}),
		);
		const handoffSpy = vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue(HANDOFF);
		const summarySpy = vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error("no summary expected"));

		await selectRpcModel(session, claude);

		expect(session.model?.id).toBe(claude.id);
		expect(handoffSpy).not.toHaveBeenCalled();
		expect(summarySpy).not.toHaveBeenCalled();
	});

	// Native lanes run before a configured endpoint, so an endpoint does not make the remote method portable.
	it.each([
		["no remote endpoint", {}],
		["a remote endpoint", { "compaction.remoteEndpoint": "https://compactor.invalid/summarize" }],
	])("skips the OpenAI remote method for a reader that cannot replay it, with %s", async (_label, extra) => {
		const sessionManager = SessionManager.inMemory();
		seedRemoteCompaction(sessionManager, 160);
		const { session } = startSession(
			sessionManager,
			gpt,
			Settings.isolated({ "compaction.methodOrder": ["remote", "soft"], ...extra }),
		);
		// The handoff comes first; when it fails, the configured methods run.
		const handoffSpy = vi
			.spyOn(compactionModule, "generateHandoffFromContext")
			.mockRejectedValue(new Error("handoff unavailable"));
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, model) => ({
			summary: `portable summary by ${model.provider}`,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		}));

		const result = await session.compact(undefined, { readerModel: claude });

		expect(handoffSpy).toHaveBeenCalledTimes(1);
		expect(result?.summary).toBe("portable summary by openai");
		expect(compactSpy).toHaveBeenCalledTimes(1);
		// Soft summarization re-expands the history behind the remote boundary.
		expect(countFacts(JSON.stringify(compactSpy.mock.calls[0]![0].messagesToSummarize))).toBeGreaterThan(0);
		const latest = sessionManager.getBranch().findLast(entry => entry.type === "compaction");
		expect(latest?.type === "compaction" && latest.method).toBe("soft");
	});
});
