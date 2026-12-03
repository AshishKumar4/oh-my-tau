import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { Agent, type AgentToolContext } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	ExtensionFormDialogResult,
	ExtensionUIDialogOptions,
	ExtensionUISelectItem,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { presentTool } from "@oh-my-pi/pi-coding-agent/harness/facade";
import { harnessToolBinding } from "@oh-my-pi/pi-coding-agent/harness/manifest";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { AskTool, recoverAskHtml } from "@oh-my-pi/pi-coding-agent/tools/ask";
import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";

// 1x1 transparent PNG.

function createSession(overrides: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd: "/tmp/test",
		hasUI: true,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "ask.notify": "off" }),
		...overrides,
		canPromptUser: overrides.canPromptUser ?? overrides.hasUI ?? true,
	};
}

type Select = (
	title: string,
	options: ExtensionUISelectItem[],
	dialogOptions?: ExtensionUIDialogOptions,
) => Promise<string | undefined>;
type Input = (
	title: string,
	placeholder?: string,
	dialogOptions?: ExtensionUIDialogOptions,
) => Promise<string | undefined>;
type Editor = (
	title: string,
	prefill?: string,
	dialogOptions?: ExtensionUIDialogOptions,
	editorOptions?: { promptStyle?: boolean },
) => Promise<string | undefined>;
type FormDialog = (
	html: string,
	dialogOptions?: ExtensionUIDialogOptions,
) => Promise<ExtensionFormDialogResult | undefined>;

function createContext(args: {
	formDialog?: FormDialog;
	select?: Select;
	input?: Input;
	editor?: Editor;
	abort?: () => void;
	steeringSignal?: AbortSignal;
}): AgentToolContext {
	const unexpected = async () => {
		throw new Error("unexpected prompt");
	};
	// AgentToolContext includes many runtime fields; tests only need UI + abort behavior.
	return {
		hasUI: true,
		ui: {
			...(args.formDialog ? { formDialog: args.formDialog } : {}),
			select: args.select ?? unexpected,
			input: args.input ?? unexpected,
			editor: args.editor ?? unexpected,
		},
		abort: args.abort ?? (() => {}),
		...(args.steeringSignal ? { toolCall: { steeringSignal: args.steeringSignal } } : {}),
	} as unknown as AgentToolContext;
}

function text(result: { content: { type: string; text?: string }[] }): string | undefined {
	const block = result.content[0];
	return block?.type === "text" ? block.text : undefined;
}

beforeAll(async () => {
	await initTheme();
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("AskTool under the claude-code harness", () => {
	const CLAUDE_CODE = getBundledModel("anthropic", "claude-opus-5");
	const VENDOR_CALL = {
		questions: [
			{
				question: "Which backend?",
				header: "Storage",
				options: [
					{ label: "SQLite", description: "Single file." },
					{ label: "PostgreSQL", description: "Server <db>." },
				],
				multiSelect: true,
			},
		],
	};

	it("declares Claude Code's AskUserQuestion shape", () => {
		const tool = new AskTool(createSession({ getActiveModel: () => CLAUDE_CODE }));
		const schema = ai.toolWireSchema({ name: "ask", description: "", parameters: tool.parameters }) as {
			properties: { questions: { items: { properties: Record<string, unknown>; required: string[] } } };
			required: string[];
		};
		// `answers`/`annotations`/`metadata` are host-filled in Claude Code; no omp host fills them.
		expect(Object.keys(schema.properties)).toEqual(["questions"]);
		expect(schema.required).toEqual(["questions"]);
		expect(schema.properties.questions.items.required).toEqual(["question", "header", "options"]);
		expect(tool.description).toContain("multiSelect");
		expect(new AskTool(createSession()).description).not.toContain("multiSelect");
	});

	it("shows a vendor payload as a form with escaped labels and returns the submitted answers", async () => {
		const formDialog = vi.fn<FormDialog>(async () => ({ data: { q1: ["SQLite", "PostgreSQL"], q1_other: "" } }));
		const tool = new AskTool(createSession({ getActiveModel: () => CLAUDE_CODE }));
		const result = await tool.execute(
			"call-vendor",
			VENDOR_CALL,
			undefined,
			undefined,
			createContext({ formDialog }),
		);
		const html = formDialog.mock.calls[0]?.[0] ?? "";
		expect(html).toContain('<input type="checkbox" name="q1" value="SQLite">');
		expect(html).toContain("Server &lt;db&gt;.");
		expect(html).toContain('name="q1_other"');
		expect(text(result)).toContain("PostgreSQL");
	});

	it("recovers the form from a persisted vendor-shaped call for /tree re-answer", () => {
		expect(recoverAskHtml(VENDOR_CALL)).toContain("<legend>Storage: Which backend?</legend>");
		// Neither vendor shape: upstream recovers it as omp's legacy `questions` ask instead.
		expect(recoverAskHtml({ questions: [{ question: "no header" }] })).toContain("<legend>no header</legend>");
	});
});

describe("AskTool under the codex harness", () => {
	const CODEX = getBundledModel("openai-codex", "gpt-6-astra");
	/** `request_user_input` as codex-rs 0.155.1 declares it (the owner's served capture). */
	const SERVED_DECLARATION = {
		description:
			"Request user input for one to three short questions and wait for the response. This tool is only available in Plan mode.",
		inputSchema: {
			type: "object",
			properties: {
				questions: {
					type: "array",
					description: "Questions to show the user. Prefer 1 and do not exceed 3",
					items: {
						type: "object",
						properties: {
							header: { type: "string", description: "Short header label shown in the UI (12 or fewer chars)." },
							id: { type: "string", description: "Stable identifier for mapping answers (snake_case)." },
							options: {
								type: "array",
								description: "Provide 2-3 mutually exclusive choices.",
								items: {
									type: "object",
									properties: {
										description: { type: "string", description: "One short sentence explaining impact." },
										label: { type: "string", description: "User-facing label (1-5 words)." },
									},
									required: ["label", "description"],
									additionalProperties: false,
								},
							},
							question: { type: "string", description: "Single-sentence prompt shown to the user." },
						},
						required: ["id", "header", "question", "options"],
						additionalProperties: false,
					},
				},
			},
			required: ["questions"],
			additionalProperties: false,
		},
	};
	const VENDOR_CALL = {
		questions: [
			{
				id: "storage_backend",
				header: "Storage",
				question: "Which backend?",
				options: [
					{ label: "SQLite (Recommended)", description: "Single file." },
					{ label: "PostgreSQL", description: "Server <db>." },
				],
			},
			{
				id: "retention_days",
				header: "Retention",
				question: "How long to keep sessions?",
				options: [
					{ label: "30 days", description: "Default." },
					{ label: "90 days", description: "Longer." },
				],
			},
		],
	};

	it("runs a request_user_input call through the agent loop under the served declaration, answered by question id", async () => {
		const ask = new AskTool(createSession({ getActiveModel: () => CODEX }));
		const presented = presentTool(ask as never, harnessToolBinding("codex", "ask"), () => SERVED_DECLARATION);
		expect(presented.customWireName).toBe("request_user_input");
		expect(presented.parameters).toBe(SERVED_DECLARATION.inputSchema);
		const formDialog = vi.fn<FormDialog>(async html => {
			expect(html).toContain('name="storage_backend"');
			expect(html).toContain('name="retention_days"');
			return { data: { storage_backend: "PostgreSQL", storage_backend_other: "", retention_days: "30 days" } };
		});
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "call_ask", name: "request_user_input", arguments: VENDOR_CALL }] },
				{ content: ["done"] },
			],
		});
		const agent = new Agent({
			initialState: { model: mock, systemPrompt: [], tools: [presented], messages: [] },
			streamFn: mock.stream,
			getToolContext: () => createContext({ formDialog }),
		});
		await agent.prompt("go");

		const result = agent.state.messages.find(message => message.role === "toolResult");
		if (result?.role !== "toolResult") throw new Error("the call produced no tool result");
		expect(result.isError).toBeFalsy();
		expect(formDialog).toHaveBeenCalledTimes(1);
		const html = formDialog.mock.calls[0]?.[0] ?? "";
		expect(html).toContain("<legend>Storage: Which backend?</legend>");
		expect(html).toContain("Server &lt;db&gt;.");
		expect(html).toContain('<input type="radio" name="storage_backend" value="PostgreSQL">');
		const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(text).toContain('"storage_backend": "PostgreSQL"');
		expect(text).toContain('"retention_days": "30 days"');
	});

	it("declares Codex's questions shape with its own description when no capture is served", () => {
		const tool = new AskTool(createSession({ getActiveModel: () => CODEX }));
		const schema = ai.toolWireSchema({ name: "ask", description: "", parameters: tool.parameters }) as {
			properties: { questions: { items: { required: string[] } } };
		};
		expect(schema.properties.questions.items.required).toEqual(["id", "header", "question", "options"]);
		expect(tool.description).toContain("snake_case `id`");
	});

	it("recovers the form from a persisted request_user_input call for /tree re-answer", () => {
		const html = recoverAskHtml(VENDOR_CALL);
		expect(html).toContain('name="storage_backend"');
		expect(html).toContain("<legend>Retention: How long to keep sessions?</legend>");
	});
});
