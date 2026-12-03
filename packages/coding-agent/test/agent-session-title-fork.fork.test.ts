import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TodoTool, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { createAssistantMessage } from "./helpers/agent-session-setup";

let session: AgentSession | undefined;
let authStorage: AuthStorage | undefined;
// Full-suite files that boot main() in ACP/RPC mode leave PI_NO_TITLE=1 behind,
// which gates titling off.
let previousNoTitle: string | undefined;

beforeEach(() => {
	previousNoTitle = Bun.env.PI_NO_TITLE;
	delete Bun.env.PI_NO_TITLE;
});

afterEach(async () => {
	if (previousNoTitle === undefined) delete Bun.env.PI_NO_TITLE;
	else Bun.env.PI_NO_TITLE = previousNoTitle;
	vi.restoreAllMocks();
	await session?.dispose();
	authStorage?.close();
	session = undefined;
	authStorage = undefined;
});

const FIRST_MESSAGE = "fix the flaky park tests";
const CARD_REPLY = '<title nf="nf-md-flask" emoji="🧪" code="FLAKY">Fix flaky park tests</title>';

/**
 * A session whose main turns answer from `main` and whose side turns (the title fork) from `side`;
 * `todo` gives the agent the todo tool, whose replans refresh the title.
 */
async function createSession(
	main: MockModel,
	side: MockModel,
	settings: Record<string, unknown> = {},
	{
		autoTitle = true,
		todo = false,
		sessionModel,
	}: { autoTitle?: boolean; todo?: boolean; sessionModel?: ai.Model } = {},
): Promise<AgentSession> {
	authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("anthropic", "test-key");
	const titleModel = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!titleModel) throw new Error("Expected claude-sonnet-4-5 model to exist");
	const model = sessionModel ?? titleModel;
	authStorage.keys.setRuntime(model.provider, "test-key");
	const sessionManager = SessionManager.inMemory();
	const sessionSettings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		modelRoles: { tiny: `${titleModel.provider}/${titleModel.id}` },
		// The default `nf+emoji` follows the global theme's symbol preset, which an
		// earlier file in the suite can leave on nerd glyphs; the card under test is emoji.
		"title.icons": "emoji",
		...settings,
	});
	const tools: AgentTool[] = [];
	if (todo) {
		const toolSession: ToolSession = {
			cwd: process.cwd(),
			hasUI: false,
			getSessionFile: () => sessionManager.getSessionFile() ?? null,
			getSessionSpawns: () => "*",
			settings: sessionSettings,
			setTodoPhases: phases => session?.setTodoPhases(phases),
		};
		tools.push(new TodoTool(toolSession) as unknown as AgentTool);
	}
	session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools, messages: [] },
			streamFn: main.stream,
		}),
		sessionManager,
		settings: sessionSettings,
		modelRegistry: new ModelRegistry(authStorage),
		toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
		sideStreamFn: side.stream,
		autoTitle,
	});
	return session;
}

/** The text of a title-model request: the title prompt's input, or the title a card request heads. */
function titleRequestInput(context: ai.Context): string {
	const content = context.messages[0]?.content;
	return typeof content === "string" ? content : "";
}

/** Resolves on the session's next title change. */
function nextTitle(target: AgentSession): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	const unsubscribe = target.sessionManager.onSessionNameChanged(() => {
		unsubscribe();
		resolve();
	});
	return promise;
}

describe("AgentSession title fork", () => {
	it.each<[string, MockResponse, MockResponse]>([
		["the fork declines", { content: ["Reading the park tests first."] }, { content: ["<title/>"] }],
		["the fork request fails", { content: ["Reading the park tests first."] }, { throw: "overloaded" }],
	])("falls back to the title model, then cards its title, when %s", async (_case, mainResponse, sideResponse) => {
		const main = createMockModel({ responses: [mainResponse] });
		const side = createMockModel({ handler: sideResponse });
		const target = await createSession(main, side);
		const titleInputs: string[] = [];
		const replies = ["<title>Fix flaky park tests</title>", "<title>🧪 FLAKY</title>"];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
			titleInputs.push(titleRequestInput(context));
			return createAssistantMessage(replies[titleInputs.length - 1] ?? "<title/>");
		});
		const titled = nextTitle(target);

		await target.prompt(FIRST_MESSAGE);
		await titled;

		expect(target.sessionName).toBe("🧪 FLAKY: Fix flaky park tests");
		expect(titleInputs).toHaveLength(2);
		expect(titleInputs[0]).toContain(FIRST_MESSAGE);
		expect(titleInputs[1]).toContain("Fix flaky park tests");
	});

	it.each([
		["omits the code", '<title nf="nf-md-flask" emoji="🧪">Fix flaky park tests</title>'],
		[
			"names a code over 6 letters",
			'<title nf="nf-md-flask" emoji="🧪" code="FLAKIEST">Fix flaky park tests</title>',
		],
	])("cards the title of a fork reply that %s", async (_case, reply) => {
		const main = createMockModel({ responses: [{ content: ["Reading the park tests first."] }] });
		const side = createMockModel({ handler: { content: [reply] } });
		const target = await createSession(main, side);
		const titleInputs: string[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
			titleInputs.push(titleRequestInput(context));
			return createAssistantMessage("<title>🅿️ PARK</title>");
		});
		const titled = nextTitle(target);

		await target.prompt(FIRST_MESSAGE);
		await titled;

		expect(target.sessionName).toBe("🅿️ PARK: Fix flaky park tests");
		expect(titleInputs).toEqual([expect.stringContaining("Fix flaky park tests")]);
	});

	it("titles an agent-client session with the title model, never a fork that would start a cold client conversation", async () => {
		const agentClient = getBundledModel("antigravity-cli", "gemini-4-neon");
		if (!agentClient) throw new Error("Expected antigravity-cli/gemini-4-neon to be bundled");
		const main = createMockModel({ responses: [{ content: ["Reading the park tests first."] }] });
		const side = createMockModel({ handler: { content: [CARD_REPLY] } });
		const target = await createSession(main, side, {}, { sessionModel: agentClient });
		const titleInputs: string[] = [];
		const replies = ["<title>Fix flaky park tests</title>", "<title>🧪 FLAKY</title>"];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
			titleInputs.push(titleRequestInput(context));
			return createAssistantMessage(replies[titleInputs.length - 1] ?? "<title/>");
		});
		const titled = nextTitle(target);

		await target.prompt(FIRST_MESSAGE);
		await titled;

		expect(target.sessionName).toBe("🧪 FLAKY: Fix flaky park tests");
		expect(side.calls).toHaveLength(0);
		expect(titleInputs[0]).toContain(FIRST_MESSAGE);
	});
});
