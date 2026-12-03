import type { ToolCommandState } from "@oh-my-pi/pi-coding-agent/tools/tool-commands";
/**
 * Tests for the ACP permission gate in AgentSession.
 *
 * Verifies that tools with a real ACP approval policy (bash/delete/move) are gated behind
 * `ClientBridge.requestPermission`, while regular file-editing tools keep the same no-approval
 * behavior they have in the TUI.
 */
import { afterAll, afterEach, beforeAll, expect, it, spyOn } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModelOptions } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type {
	ClientBridge,
	ClientBridgePermissionOutcome,
	ClientBridgePermissionToolCall,
} from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { MonitorTool } from "@oh-my-pi/pi-coding-agent/tools/monitor";
import { TempDir } from "@oh-my-pi/pi-utils";

// ---------------------------------------------------------------------------
// Shared setup
// ---------------------------------------------------------------------------

let tempDir: TempDir;
let session: AgentSession | undefined;
const authStorages: AuthStorage[] = [];

/** Fake tool that records execute calls. */
function makeFakeTool(name: string): AgentTool & { executeCalls: number } {
	const tool = {
		name,
		label: name,
		description: `Fake ${name}`,
		parameters: type({ "command?": "string" }),
		executeCalls: 0,
		async execute() {
			tool.executeCalls++;
			return { content: [{ type: "text" as const, text: "ok" }] };
		},
	};
	return tool;
}

function makeToolSession(bridge: ClientBridge): ToolSession {
	return {
		cwd: tempDir.path(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		enableLsp: false,
		settings: Settings.isolated({ "edit.mode": "apply_patch" }),
		getArtifactsDir: () => null,
		getSessionId: () => null,
		getPlanModeState: () => undefined,
		getClientBridge: () => bridge,
	} as unknown as ToolSession;
}

/** Build a minimal ClientBridge whose requestPermission resolves to the given outcome. */
function makeBridge(outcome: ClientBridgePermissionOutcome): ClientBridge {
	return {
		capabilities: { requestPermission: true },
		async requestPermission(_toolCall, _options, _signal) {
			return outcome;
		},
	};
}

async function createSession(
	tools: AgentTool[],
	bridge?: ClientBridge,
	settingsOverrides: Record<string, unknown> = {},
	options?: {
		xdev?: ToolCommandState;
		builtInToolNames?: string[];
		persist?: boolean;
	},
): Promise<AgentSession> {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");

	const settings = Settings.isolated({ "compaction.enabled": false, ...settingsOverrides });
	const sessionManager = options?.persist
		? SessionManager.create(tempDir.path(), `${tempDir.path()}/sessions`)
		: SessionManager.inMemory(tempDir.path());

	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: {
			model,
			systemPrompt: ["Test"],
			tools,
			messages: [],
		},
		convertToLlm,
		streamFn: () => new AssistantMessageEventStream(),
	});

	const toolRegistry = options?.xdev?.tools ?? new Map<string, AgentTool>();
	for (const tool of tools) toolRegistry.set(tool.name, tool);
	const authStorage = await AuthStorage.create(":memory:");
	authStorages.push(authStorage);
	const sess = new AgentSession({
		agent,
		sessionManager,
		settings,
		modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
		toolRegistry,
		toolCommands: options?.xdev,
		builtInToolNames: options?.builtInToolNames,
	});

	if (bridge) sess.setClientBridge(bridge);
	return sess;
}

beforeAll(() => {
	tempDir = TempDir.createSync("@pi-acp-permission-test-");
});

afterEach(async () => {
	await session?.dispose();
	session = undefined;
	for (const authStorage of authStorages) authStorage.close();
	authStorages.length = 0;
});

afterAll(async () => {
	await tempDir.remove();
});

/**
 * Minimal runner for wrapping a tool exactly as an ACP session does: no
 * interactive UI (so the inner tier gate fails closed) and no event handlers.
 */
function noUiRunner(): ExtensionRunner {
	return {
		hasHandlers: () => false,
		consumeToolCallEmitted: () => false,
		hasUI: () => false,
		hasSessionApproval: () => false,
		sessionId: "acp-permission-test",
		runScoped<T>(fn: () => T): T {
			return fn();
		},
	} as unknown as ExtensionRunner;
}

it("ACP monitor commands follow bash's grant scoping: Always allow never covers a critical command", async () => {
	const settingsOverrides = { "tools.approvalMode": "always-ask", "tools.approval": { monitor: "prompt" } };
	const settings = Settings.isolated(settingsOverrides);
	const requests: string[] = [];
	const bridge: ClientBridge = {
		capabilities: { requestPermission: true },
		async requestPermission(toolCall) {
			const input = toolCall.rawInput;
			requests.push(input && typeof input === "object" && "command" in input ? String(input.command) : "");
			return { outcome: "selected", optionId: "allow_always", kind: "allow_always" };
		},
	};
	const monitorTool = makeFakeTool("monitor");
	monitorTool.approval = new MonitorTool({ ...makeToolSession(bridge), settings }).approval;
	const wrapped = new ExtensionToolWrapper(monitorTool, noUiRunner()) as unknown as AgentTool;
	session = await createSession([wrapped], bridge, settingsOverrides);
	await session.setActiveToolsByName(["monitor"]);
	const gated = session.agent.state.tools.find(tool => tool.name === "monitor");
	if (!gated) throw new Error("Missing monitor tool");
	const ctx = { settings } as never;
	const run = (command: string) =>
		gated.execute(
			`call-${command}`,
			{ description: "x", timeout_ms: 1_000, command },
			undefined,
			undefined as never,
			ctx,
		);

	await run("tail -f a.log");
	await run("tail -f b.log");
	// "Always allow" covers later ordinary monitors.
	expect(requests).toEqual(["tail -f a.log"]);
	await run("rm -rf /");
	await run("rm -rf /");
	// A critical command asks on every call, whatever was granted.
	expect(requests).toEqual(["tail -f a.log", "rm -rf /", "rm -rf /"]);
	expect(monitorTool.executeCalls).toBe(4);
});

it("a monitor's command asks permission like a bash command, and a WebSocket monitor does not", async () => {
	const monitorTool = makeFakeTool("monitor");
	const requests: ClientBridgePermissionToolCall[] = [];
	const bridge: ClientBridge = {
		capabilities: { requestPermission: true },
		async requestPermission(toolCall, _options, _signal) {
			requests.push(toolCall);
			return { outcome: "selected", optionId: "allow_once", kind: "allow_once" };
		},
	};
	session = await createSession([monitorTool], bridge);

	await session.setActiveToolsByName(["monitor"]);
	const wrapped = session.agent.state.tools.find(t => t.name === "monitor");
	const command = "tail -f run.log | grep --line-buffered ERROR";
	await wrapped!.execute(
		"call-monitor",
		{ description: "errors", timeout_ms: 60_000, command },
		undefined,
		undefined as never,
		undefined as never,
	);
	expect(requests).toHaveLength(1);
	expect(requests[0]).toMatchObject({
		toolName: "monitor",
		title: command,
		kind: "execute",
		content: [{ type: "content", content: { type: "text", text: `$ ${command}` } }],
	});

	await wrapped!.execute(
		"call-monitor-ws",
		{ description: "deploys", timeout_ms: 60_000, ws: { url: "wss://events.example.com" } },
		undefined,
		undefined as never,
		undefined as never,
	);
	expect(requests).toHaveLength(1);
	expect(monitorTool.executeCalls).toBe(2);
});

// ---------------------------------------------------------------------------
// 2. Reject once: throws, underlying execute never called
// ---------------------------------------------------------------------------

it("reject_once: throws ToolError and never calls underlying execute", async () => {
	const bashTool = makeFakeTool("bash");
	const bridge = makeBridge({ outcome: "selected", optionId: "reject_once", kind: "reject_once" });
	session = await createSession([bashTool], bridge);

	await session.setActiveToolsByName(["bash"]);
	const wrappedBash = session.agent.state.tools.find(t => t.name === "bash");

	await expect(
		wrappedBash!.execute("call-1", { command: "echo hi" }, undefined, undefined as never, undefined as never),
	).rejects.toThrow(/rejected by user/);

	expect(bashTool.executeCalls).toBe(0);
});

// ---------------------------------------------------------------------------
// 4. Read tool not gated: bridge never called even when bridge is set
// ---------------------------------------------------------------------------

it("read tool: requestPermission is never called for non-gated tools", async () => {
	const readTool = makeFakeTool("read");
	const bridge = makeBridge({ outcome: "selected", optionId: "allow_once", kind: "allow_once" });
	const permissionSpy = spyOn(bridge, "requestPermission");
	session = await createSession([readTool], bridge);

	await session.setActiveToolsByName(["read"]);
	const wrappedRead = session.agent.state.tools.find(t => t.name === "read");

	await wrappedRead!.execute("call-1", {}, undefined, undefined as never, undefined as never);

	expect(permissionSpy).toHaveBeenCalledTimes(0);
	expect(readTool.executeCalls).toBe(1);
});

// ---------------------------------------------------------------------------
// 5. Steering supersedes an open permission dialog (ACP `_session/steering`)
// ---------------------------------------------------------------------------

it("a steer sent while a permission dialog is open supersedes it instead of waiting behind it", async () => {
	const deleteTool = makeFakeTool("delete");
	const permissionPending = Promise.withResolvers<ClientBridgePermissionOutcome>();
	const permissionOpened = Promise.withResolvers<void>();
	const bridge: ClientBridge = {
		capabilities: { requestPermission: true },
		async requestPermission(_toolCall, _options, _signal) {
			permissionOpened.resolve();
			return await permissionPending.promise;
		},
	};
	session = await createSessionWithMockModel([deleteTool as AgentTool], bridge, [
		{
			content: [{ type: "toolCall", id: "call-delete-1", name: "delete", arguments: { path: "/tmp/gone.ts" } }],
		},
		{ content: ["done after steer"] },
	]);

	// Drive the turn; the delete tool's permission elicit pends inside it.
	let promptSettled = false;
	const promptDone = session.prompt("delete something").then(() => {
		promptSettled = true;
	});
	// Await the observable signal that the elicit is open — not a guessed delay.
	await permissionOpened.promise;

	// The turn is live, so the steer joins it — and must supersede the open
	// dialog: the elicit is abandoned, its tool call surfaces as a cancelled
	// permission (a normal tool error), and the queued message is injected at
	// the next batch boundary (the model call that produced the final
	// response), not behind the dialog until the user answers.
	const admitted = await session.joinActiveTurn("wait — use the other parser instead");
	expect(admitted).toBe(true);

	await promptDone;
	expect(promptSettled).toBe(true);
	// The superseded call never executed.
	expect(deleteTool.executeCalls).toBe(0);
	// The steer reached the model inside the same turn.
	const messages = session.agent.state.messages;
	expect(
		messages.some(
			message => message.role === "user" && JSON.stringify(message.content).includes("use the other parser"),
		),
	).toBe(true);

	// Resolve the abandoned elicit so nothing dangles into the next test.
	permissionPending.resolve({ outcome: "cancelled" });
});

async function createSessionWithMockModel(
	tools: AgentTool[],
	bridge: ClientBridge,
	responses: NonNullable<MockModelOptions["responses"]>,
	options?: { getApiKey?: () => Promise<string> | string; loopSteeringSignal?: AbortSignal },
): Promise<AgentSession> {
	const mock = createMockModel({ responses });
	const settings = Settings.isolated({ "compaction.enabled": false });
	const sessionManager = SessionManager.inMemory(tempDir.path());
	const getApiKey = options?.getApiKey ?? (() => "test-key");
	const agent = new Agent({
		getApiKey,
		// With a loop steering signal the tool calls run under a ctx
		// (`ctx.toolCall.steeringSignal`), the path the production loop
		// wires; the test aborts it on command to simulate the loop's
		// any-source steering abort.
		...(options?.loopSteeringSignal
			? {
					getToolContext: (() => ({ toolCall: { steeringSignal: options.loopSteeringSignal } }) as never) as never,
				}
			: {}),
		initialState: {
			model: mock.model,
			systemPrompt: ["Test"],
			tools,
			messages: [],
		},
		convertToLlm,
		streamFn: mock.stream,
	});
	const sess = new AgentSession({
		agent,
		sessionManager,
		settings,
		modelRegistry: { getApiKey } as never,
		toolRegistry: new Map(tools.map(t => [t.name, t])),
	});
	sess.setClientBridge(bridge);
	return sess;
}
