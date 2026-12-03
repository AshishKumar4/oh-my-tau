import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse, type MockResponseSource } from "@oh-my-pi/pi-ai/providers/mock";
import { SUBAGENT_CONTEXT_TAG } from "@oh-my-pi/pi-ai/providers/claude-code-fingerprint";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import * as path from "node:path";
import type { EffectiveExtensionRoots } from "@oh-my-pi/pi-coding-agent/capability/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { parseModelPattern } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import type { AgentRef } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionOptions, CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { ModelMentionRegistry } from "@oh-my-pi/pi-coding-agent/session/model-mentions";
import { type RetryFallbackRole } from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { PerCallModelError } from "@oh-my-pi/pi-coding-agent/task/model-approval";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { localSession } from "../helpers/local-session";
import { createSessionDefaults } from "../helpers/session-defaults";

const tempDirs: TempDir[] = [];

function makeTempDir(prefix: string): string {
	const dir = TempDir.createSync(prefix);
	tempDirs.push(dir);
	return dir.path();
}

function createRef(sessionFile: string): AgentRef {
	return {
		id: "persisted-restricted",
		displayName: "Persisted Restricted",
		kind: "sub",
		parentId: "Main",
		status: "parked",
		session: null,
		sessionFile,
		generation: 0,
		createdAt: 0,
		lastActivity: 0,
	};
}

type IrcWakeObserver = (records: CustomMessage[]) => ((error?: unknown) => void | Promise<void>) | undefined;

interface RevivedSessionHandle {
	session: AgentSession;
	observer: () => IrcWakeObserver | undefined;
	/** Reply obligations the wake monitor registered via `trackIrcReply`. */
	trackedReplies: Promise<void>[];
	/** Text the stubbed session reports as its last assistant message (a `stop`ped turn). */
	setLastAssistantText: (text: string) => void;
	/** Report a terminal wake turn: provider error, abort, or empty completion. */
	setLastAssistantStop: (stop: LastAssistantStop) => void;
}

/** Shape of a terminal assistant message the stub can report from a failed/cancelled wake turn. */
interface LastAssistantStop {
	stopReason: string;
	errorMessage?: string;
	provider?: string;
	model?: string;
	content?: Array<{ type: string; text?: string }>;
}

function createRevivedSession(activeToolNames: string[][], extensionRunner?: unknown): RevivedSessionHandle {
	let observer: IrcWakeObserver | undefined;
	let lastAssistant:
		| {
				role: "assistant";
				content: Array<{ type: string; text?: string }>;
				stopReason: string;
				errorMessage?: string;
				provider?: string;
				model?: string;
		  }
		| undefined;
	const trackedReplies: Promise<void>[] = [];
	const session = {
		...createSessionDefaults(),
		getMountedXdevToolNames: () => [],
		// The persisted contract's tools (createPersistedSession): a lane run reads its result mode from them.
		getEnabledToolNames: () => ["read", "yield"],
		setActiveToolsByName: async (names: string[]) => {
			activeToolNames.push(names);
		},
		subscribe: (_listener: (event: AgentSessionEvent) => void) => () => {},
		setIrcWakeTurnObserver: (next: IrcWakeObserver | undefined) => {
			observer = next;
		},
		trackIrcReply: (pending: Promise<void>) => {
			trackedReplies.push(pending);
		},
		subscribeRunState: () => () => {},
		getLastAssistantMessage: () => lastAssistant,
		extensionRunner,
	} as unknown as AgentSession;
	return {
		session,
		observer: () => observer,
		trackedReplies,
		setLastAssistantText: text => {
			lastAssistant = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" };
		},
		setLastAssistantStop: stop => {
			lastAssistant = {
				role: "assistant",
				content: stop.content ?? [],
				stopReason: stop.stopReason,
				errorMessage: stop.errorMessage,
				provider: stop.provider,
				model: stop.model,
			};
		},
	};
}

async function createPersistedSession(
	cwd: string,
	restrictToolNames?: boolean,
	modelRole?: string,
	advisor?: string,
	contract?: {
		tools?: string[];
		readOnly?: boolean;
		agent?: string;
		isolated?: boolean;
		retryFallback?: RetryFallbackRole;
		compactionThreshold?: { thresholdPercent: number; thresholdTokens: number };
		perCallModel?: boolean;
		resolvedModel?: string;
		perCallModelIdentity?: string;
		perCallThinkingLevel?: ConfiguredThinkingLevel | null;
	},
): Promise<string> {
	const manager = SessionManager.create(cwd, path.join(cwd, "sessions"));
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("Expected a persisted session file");
	manager.appendSessionInit({
		systemPrompt: ["persisted prompt"],
		task: "persisted task",
		tools: contract?.tools ?? ["read", "yield"],
		restrictToolNames,
		modelRole,
		resolvedModel: contract?.resolvedModel ?? (modelRole ? "anthropic/claude-sonnet-4-5" : undefined),
		advisor,
		readOnly: contract?.readOnly,
		agent: contract?.agent,
		isolated: contract?.isolated,
		retryFallback: contract?.retryFallback,
		perCallModel: contract?.perCallModel,
		perCallModelIdentity: contract?.perCallModelIdentity,
		perCallThinkingLevel: contract?.perCallThinkingLevel,
		...(contract?.compactionThreshold !== undefined
			? { compactionThreshold: contract.compactionThreshold }
			: undefined),
	});
	manager.appendMessage({
		role: "assistant",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		content: [{ type: "text", text: "persisted" }],
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		api: "anthropic-messages",
		stopReason: "stop",
		timestamp: Date.now(),
	});
	await manager.close();
	return sessionFile;
}

interface ReviveOwnerOptions {
	extensionRoots?: () => EffectiveExtensionRoots;
	preparedExtensions?: readonly PreparedExtension[];
	authStorage?: AuthStorage;
	modelRegistry?: ModelRegistry;
	settings?: Settings;
	sessionAgents?: readonly AgentDefinition[];
}

function createFactory(cwd: string, eventBus?: EventBus, owner: ReviveOwnerOptions = {}) {
	const parentSession = {
		sessionManager: {
			getCwd: () => cwd,
			getArtifactManager: () => undefined,
			getSessionId: () => "parent-session",
		},
		get sessionFile() {
			return path.join(cwd, "parent.jsonl");
		},
		get effectiveExtensionRoots() {
			return (
				owner.extensionRoots?.() ?? {
					explicit: [],
					mode: "merge",
					configured: [],
					configuredLevel: "user",
				}
			);
		},
		get preparedExtensions() {
			return owner.preparedExtensions;
		},
		getSessionAgents: () => owner.sessionAgents ?? [],
	} as unknown as AgentSession;
	return createPersistedSubagentReviverFactory({
		session: parentSession,
		authStorage: owner.authStorage ?? ({} as never),
		modelRegistry: owner.modelRegistry ?? ({ authStorage: {} } as ModelRegistry),
		settings: owner.settings ?? Settings.isolated(),
		enableLsp: true,
		eventBus,
	});
}

afterEach(async () => {
	vi.restoreAllMocks();
	MCPManager.resetForTests();
	await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
});

describe("persisted subagent revival", () => {
	it("revives transcripts of removed bundled agents from their recorded contract", async () => {
		const contracts = [
			{ agent: "security-reviewer", tools: ["read", "find", "grep", "glob", "lsp", "ast_grep", "yield"] },
			{ agent: "sonic", tools: ["read", "edit", "write", "bash", "yield"] },
		];
		const captured: CreateAgentSessionOptions[] = [];
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			if (!options) throw new Error("expected session options");
			captured.push(options);
			return { session: createRevivedSession([]).session } as CreateAgentSessionResult;
		});

		for (const contract of contracts) {
			const cwd = makeTempDir(`@pi-revive-retired-${contract.agent}-`);
			const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, contract);
			const ref = createRef(sessionFile);
			const reviver = await createFactory(cwd)(ref);
			if (typeof reviver !== "function") throw new Error("Expected a persisted reviver");
			await reviver(ref);
		}

		// No definition lookup: each keeps the tools it ran with and its rule scope.
		expect(captured.map(options => [options.agentName, options.toolNames])).toEqual(
			contracts.map(contract => [contract.agent, contract.tools]),
		);
	});

	const perCallModelFixture = (id: string, efforts: Effort[] = [Effort.Low, Effort.High]) =>
		buildModel({
			id,
			name: id,
			api: "anthropic-messages",
			provider: "mock",
			reasoning: true,
			thinking: { mode: "effort", efforts },
			baseUrl: "https://example.invalid",
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200000,
			maxTokens: 8192,
		});

	/** A warm registry stub holding exactly `models`. */
	const stubRegistry = (models: Model[]) =>
		({
			authStorage: {},
			awaitBackgroundRefresh: async () => {},
			getAvailable: () => models,
			getAll: () => models,
		}) as unknown as ModelRegistry;

	it.each([
		{ identity: "mock/coding-router:low", level: Effort.High, availableId: "coding-router" },
		{ identity: "mock/coding-router", level: Effort.Low, availableId: "coding-router:low" },
	])("refuses to revive $identity onto its level-shaped sibling", async ({ identity, level, availableId }) => {
		const sibling = perCallModelFixture(availableId);
		const create = vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue({
			session: Object.assign(createRevivedSession([]).session, { model: sibling }),
		} as CreateAgentSessionResult);
		const cwd = makeTempDir("@pi-revive-per-call-sibling-");
		const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, {
			perCallModel: true,
			resolvedModel: "mock/coding-router:low",
			perCallModelIdentity: identity,
			perCallThinkingLevel: level,
		});
		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd, undefined, { modelRegistry: stubRegistry([sibling]) })(ref);
		if (typeof reviver !== "function") throw new Error("Expected a persisted reviver");

		await expect(reviver(ref)).rejects.toBeInstanceOf(PerCallModelError);
		expect(create).not.toHaveBeenCalled();
	});

	it.each([
		{ identity: "mock/coding-router", level: Effort.Low },
		{ identity: "mock/coding-router:low", level: Effort.High },
	])("restores $identity and its separate $level thinking level exactly", async ({ identity, level }) => {
		const models = [perCallModelFixture("coding-router"), perCallModelFixture("coding-router:low")];
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			const selector = Array.isArray(options?.modelPattern) ? options.modelPattern[0] : options?.modelPattern;
			const parsed = selector ? parseModelPattern(selector, models) : undefined;
			return {
				session: Object.assign(createRevivedSession([]).session, {
					model: options?.model ?? parsed?.model,
					thinkingLevel: options?.thinkingLevel ?? parsed?.thinkingLevel ?? Effort.High,
				}),
			} as CreateAgentSessionResult;
		});
		const cwd = makeTempDir("@pi-revive-per-call-level-");
		const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, {
			perCallModel: true,
			resolvedModel: "mock/coding-router:low",
			perCallModelIdentity: identity,
			perCallThinkingLevel: level,
		});
		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd, undefined, {
			settings: Settings.isolated({ modelRoles: { review: identity } }),
			modelRegistry: stubRegistry(models),
		})(ref);
		if (typeof reviver !== "function") throw new Error("Expected a persisted reviver");

		const revived = await reviver(ref);
		expect(`${revived.model?.provider}/${revived.model?.id}`).toBe(identity);
		expect(revived.thinkingLevel).toBe(level);
	});

	it.each([
		{ identity: undefined, level: Effort.Low },
		{ identity: "mock/coding-router", level: undefined },
		{ identity: undefined, level: undefined },
	])("refuses legacy per-call revival without separate identity/level fields (%j)", async ({ identity, level }) => {
		const model = perCallModelFixture("coding-router");
		const create = vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue({
			session: Object.assign(createRevivedSession([]).session, { model }),
		} as CreateAgentSessionResult);
		const cwd = makeTempDir("@pi-revive-per-call-legacy-");
		const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, {
			perCallModel: true,
			resolvedModel: "mock/coding-router:low",
			perCallModelIdentity: identity,
			perCallThinkingLevel: level,
		});
		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd)(ref);
		if (typeof reviver !== "function") throw new Error("Expected a persisted reviver");

		await expect(reviver(ref)).rejects.toBeInstanceOf(PerCallModelError);
		expect(create).not.toHaveBeenCalled();
	});

	it.each(["parked", "missing"] as const)(
		"refuses a nested %s parent's local grant at revival rather than borrowing a root mention",
		async parentStatus => {
			const cwd = makeTempDir("@pi-revive-unavailable-local-mention-");
			const target = perCallModelFixture("mentioned");
			const parentModel = perCallModelFixture("parent");
			const models = [target, parentModel];
			const modelRegistry = stubRegistry(models);
			const mentions = new ModelMentionRegistry({
				sessionManager: SessionManager.inMemory(cwd),
				modelRegistry,
				scopedModels: () => models,
			});
			mentions.syncFromBranch();
			mentions.register("mock/mentioned");
			const agents = mentions.sessionAgents();
			vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [], projectAgentsDir: null });
			let options: CreateAgentSessionOptions | undefined;
			const create = vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async created => {
				options = created;
				return {
					session: Object.assign(createRevivedSession([]).session, {
						model: created?.model,
						dispose: async () => created?.sessionManager?.close(),
					}),
				} as CreateAgentSessionResult;
			});
			const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, {
				agent: "m1",
				perCallModel: true,
				perCallModelIdentity: "mock/mentioned",
				perCallThinkingLevel: Effort.Low,
			});
			const registry = AgentRegistry.global();
			const parentId = "persisted-unavailable-mention-parent";
			const childId = "persisted-unavailable-mention-child";
			if (parentStatus === "parked") {
				registry.register({
					id: parentId,
					displayName: parentId,
					kind: "sub",
					parentId: "Main",
					status: "parked",
					session: null,
					sessionFile: path.join(cwd, "parent.jsonl"),
				});
			}
			registry.register({ ...createRef(sessionFile), id: childId, parentId });
			const factory = createFactory(cwd, undefined, { modelRegistry, sessionAgents: agents });
			const probes: string[] = [];
			const lifecycle = new AgentLifecycleManager(registry);
			lifecycle.setPersistedSubagentReviverFactory(
				async ref => {
					probes.push(ref.id);
					return factory(ref);
				},
				() => 0,
			);
			try {
				await expect(lifecycle.ensureLive(childId)).rejects.toThrow(
					"parent-local agent grants are unavailable until the parent is revived",
				);
				expect(create).not.toHaveBeenCalled();
				expect(probes).toEqual([childId]);
				expect(registry.get(parentId)?.status).toBe(parentStatus === "parked" ? "parked" : undefined);
				// The failed approval releases the writer and cold adoption, so an explicit
				// parent revival can restore its own authorization before retrying the child.
				const reopened = await SessionManager.open(sessionFile);
				await reopened.close();
				registry.register({
					id: parentId,
					displayName: parentId,
					kind: "sub",
					parentId: "Main",
					status: "idle",
					sessionFile: null,
					session: {
						model: parentModel,
						sessionManager: { getCwd: () => cwd },
						effectiveExtensionRoots: { explicit: [], mode: "merge", configured: [], configuredLevel: "user" },
						getSessionAgents: () => agents,
					} as unknown as AgentSession,
				});
				await lifecycle.ensureLive(childId);
				expect(options?.assertDispatchModel).toBeDefined();
				expect(options!.assertDispatchModel!(target)).toBeUndefined();
			} finally {
				await lifecycle.dispose();
				registry.unregister(childId);
				registry.unregister(parentId);
			}
		},
	);

	// Bundled and user frontmatter share one trust branch; bundled stands for both.
	it.each(["bundled", "role"] as const)(
		"keeps current %s grants when a nested worker's parent is unavailable",
		async grant => {
			const cwd = makeTempDir("@pi-revive-independent-grant-");
			const target = perCallModelFixture("independent");
			vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
				agents: [
					{
						name: "selected",
						description: "selected",
						systemPrompt: "work",
						source: "bundled",
						model: grant === "role" ? undefined : ["mock/independent"],
					},
				],
				projectAgentsDir: null,
			});
			let options: CreateAgentSessionOptions | undefined;
			vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async created => {
				options = created;
				return {
					session: Object.assign(createRevivedSession([]).session, { model: target }),
				} as CreateAgentSessionResult;
			});
			const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, {
				agent: "selected",
				perCallModel: true,
				perCallModelIdentity: "mock/independent",
				perCallThinkingLevel: Effort.Low,
			});
			const ref = { ...createRef(sessionFile), parentId: "unavailable-parent" };
			const reviver = await createFactory(cwd, undefined, {
				settings: Settings.isolated(grant === "role" ? { modelRoles: { review: "mock/independent" } } : {}),
				modelRegistry: stubRegistry([target]),
			})(ref);
			if (typeof reviver !== "function") throw new Error("Expected a persisted reviver");
			try {
				expect((await reviver(ref)).model).toBe(target);
				expect(options?.assertDispatchModel).toBeDefined();
				expect(options!.assertDispatchModel!(target)).toBeUndefined();
			} finally {
				await options?.sessionManager?.close();
			}
		},
	);

	// Contract: a revived subagent warms like a fresh spawn (never). Without the cap it took the
	// session default and kept sending idle warming requests after it settled (#21385).
	it("never warms a revived subagent's prompt cache, like a fresh spawn", async () => {
		const cwd = makeTempDir("@pi-cache-warming-revive-");
		const sessionFile = await createPersistedSession(cwd);
		let capturedOptions: CreateAgentSessionOptions | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			capturedOptions = options;
			return { session: createRevivedSession([]).session } as CreateAgentSessionResult;
		});

		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd, undefined, {
			settings: Settings.isolated({ "providers.cacheWarming": "idle" }),
		})(ref);
		if (typeof reviver !== "function") throw new Error("Expected a persisted reviver");
		await reviver(ref);

		expect(capturedOptions?.cacheWarming).toBe("off");
	});
});

describe("cold revival replays the system prompt the last request sent", () => {
	const sessions: AgentSession[] = [];

	afterEach(async () => {
		await Promise.all(sessions.splice(0).map(session => session.dispose()));
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.global().unregister("prompt-blocks");
		AgentRegistry.global().unregister("Peer");
	});

	function createTool(name: string): AgentTool {
		return {
			name,
			label: name,
			description: `${name} tool`,
			parameters: type({}),
			async execute() {
				return { content: [{ type: "text", text: "ok" }], details: { status: "success", data: {} } };
			},
		};
	}

	interface RecordingSession {
		session: AgentSession;
		/** System blocks of each provider request, in order. */
		requests: string[][];
		/** Tool names and descriptions of each provider request, in order. */
		toolRequests: string[];
	}

	interface ExtensionHooks {
		sessionStart?: () => void;
		/** A `before_agent_start` handler; a returned prompt replaces the turn's system prompt. */
		beforeAgentStart?: (session: AgentSession, systemPrompt: string[]) => Promise<string[] | undefined>;
		/** Runs right before each model call reads the system prompt. */
		beforeModelCall?: (session: AgentSession) => Promise<void>;
	}

	/**
	 * A real AgentSession on a scripted model, recording each request's system blocks. The prompt
	 * builder renders the active tool names into its own block, as the SDK's builder does.
	 */
	function createRecordingSession(
		sessionManager: SessionManager,
		buildPrompt: (toolNames: string[]) => string[],
		responses: MockResponseSource,
		hooks: ExtensionHooks = {},
		toolNames: string[] = ["read"],
	): RecordingSession {
		const mock = createMockModel({ responses, handler: { content: ["done"] } });
		const requests: string[][] = [];
		const toolRequests: string[] = [];
		const owner: { session?: AgentSession } = {};
		// Like the real yield tool, its wire definition carries the active work-pool items.
		const yieldTool: AgentTool = {
			...createTool("yield"),
			get description() {
				const items = owner.session?.getWorkPoolYieldItems() ?? [];
				return `yield tool${items.map(item => ` ${item.id}#${item.index}`).join("")}`;
			},
		};
		const tools = [...toolNames.map(createTool), yieldTool];
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model: buildModel({
					id: "mock",
					name: "mock",
					api: "openai-responses",
					provider: "openai",
					baseUrl: "https://example.invalid",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 8192,
					maxTokens: 2048,
				}),
				systemPrompt: buildPrompt(tools.map(tool => tool.name)),
				tools,
				messages: [],
			},
			convertToLlm,
			streamFn: (model, context, streamOptions) => {
				requests.push([...(context.systemPrompt ?? [])]);
				toolRequests.push(JSON.stringify(context.tools?.map(tool => [tool.name, tool.description])));
				return mock.stream(model, context, streamOptions);
			},
		});
		const session: AgentSession = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
			modelRegistry: {
				getApiKey: async () => "test-key",
				getAvailable: () => [],
				find: () => agent.state.model,
				hasConfiguredAuth: () => true,
			} as never,
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			extensionRunner: {
				initialize: () => {},
				onError: () => () => {},
				hasHandlers: () => false,
				emit: async (event: { type: string }) => {
					if (event.type === "session_start") hooks.sessionStart?.();
				},
				emitBeforeAgentStart: async (_prompt: string, _images: unknown, systemPrompt: string[]) => {
					const override = await hooks.beforeAgentStart?.(session, systemPrompt);
					return override ? { systemPrompt: override } : undefined;
				},
			} as unknown as ExtensionRunner,
			rebuildSystemPrompt: async toolNames => ({ systemPrompt: buildPrompt(toolNames) }),
		});
		owner.session = session;
		const { beforeModelCall } = hooks;
		if (beforeModelCall) agent.addBeforeModelCallHook(() => beforeModelCall(session));
		sessions.push(session);
		return { session, requests, toolRequests };
	}

	const spawnResponses = (): MockResponse[] => [
		{ content: [{ type: "toolCall", name: "yield", arguments: {} }] },
		{ content: ["done"] },
	];

	/** Spawns through runSubprocess on a real session, then returns its live session and requests. */
	async function spawn(
		cwd: string,
		buildPrompt: (toolNames: string[], options?: CreateAgentSessionOptions) => string[],
		responses: MockResponseSource,
		hooks?: ExtensionHooks,
		toolNames?: string[],
		settings = Settings.isolated(),
	): Promise<RecordingSession> {
		let spawned: RecordingSession | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementationOnce(async options => {
			spawned = createRecordingSession(
				options!.sessionManager!,
				names => buildPrompt(names, options),
				responses,
				hooks,
				toolNames,
			);
			// The SDK registers a spawned child, which keeps it live after it yields.
			AgentRegistry.global().register({
				id: "prompt-blocks",
				displayName: "prompt-blocks",
				kind: "sub",
				session: spawned.session,
				sessionFile: options!.sessionManager!.getSessionFile() ?? null,
				status: "running",
			});
			return { session: spawned.session } as CreateAgentSessionResult;
		});
		const result = await executorModule.runSubprocess({
			cwd,
			agent: { name: "task", description: "test", systemPrompt: "charter", source: "bundled" },
			task: "do work",
			index: 0,
			id: "prompt-blocks",
			settings,
			modelRegistry: { refresh: async () => {} } as unknown as ModelRegistry,
			enableLsp: false,
			artifactsDir: cwd,
		});
		expect(result.exitCode).toBe(0);
		if (!spawned) throw new Error("Expected the spawn to create a session");
		return spawned;
	}

	/** The executor's own subagent prompt over a default block listing the active tools. */
	function subagentPrompt(toolNames: string[], options?: CreateAgentSessionOptions, model?: Model): string[] {
		const build = options?.systemPrompt;
		if (typeof build !== "function") throw new Error("Expected a system prompt builder");
		return [build([`default: ${toolNames.join(",")}`], model ? { model } : undefined)].flat();
	}

	function registerPeer(): void {
		AgentRegistry.global().register({
			id: "Peer",
			displayName: "Peer",
			kind: "sub",
			session: null,
			sessionFile: null,
			status: "running",
		});
	}

	/** Parks the spawned subagent, lets `whileParked` change the registry, and warm-revives it. */
	async function parkAndRevive(
		whileParked: () => void,
		hooks?: ExtensionHooks,
		model?: Model,
	): Promise<{ live: AgentSession; warm: RecordingSession }> {
		const lifecycle = AgentLifecycleManager.global();
		await lifecycle.park("prompt-blocks");
		whileParked();
		let warm: RecordingSession | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementationOnce(async options => {
			warm = createRecordingSession(
				options!.sessionManager!,
				names => subagentPrompt(names, options, model),
				[{ content: ["next"] }],
				hooks,
			);
			return { session: warm.session } as CreateAgentSessionResult;
		});
		const live = localSession(await lifecycle.ensureLive("prompt-blocks"));
		if (!warm || live !== warm.session) throw new Error("Expected a warm revive through the lifecycle");
		await live.prompt("next");
		await live.waitForIdle();
		return { live, warm };
	}

	it("warm-revives a Claude Code subagent with the roster its wrapped per-spawn block held", async () => {
		const cwd = makeTempDir("@pi-revive-wrapped-roster-");
		const claudeCode = getBundledModel("anthropic", "claude-opus-5");
		const spawned = await spawn(
			cwd,
			(names, options) => subagentPrompt(names, options, claudeCode),
			spawnResponses(),
			undefined,
			undefined,
			Settings.isolated({ "harness.mode": "claude-code" }),
		);
		const sent = spawned.requests.at(-1)!;
		expect(sent.at(-1)).toStartWith(`<${SUBAGENT_CONTEXT_TAG}>\n`);
		expect(sent.join("\n")).toContain("(no other agents)");
		const { warm } = await parkAndRevive(registerPeer, undefined, claudeCode);
		expect(warm.requests[0]).toEqual(sent);
	});
});
