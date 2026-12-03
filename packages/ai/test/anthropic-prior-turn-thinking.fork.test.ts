import { describe, expect, it } from "bun:test";
import { renderDemotedThinking } from "@oh-my-pi/pi-ai/dialect";
import {
	type AnthropicConversionOptions,
	type AnthropicMessageParam,
	convertAnthropicMessages,
	streamAnthropic,
} from "@oh-my-pi/pi-ai/providers/anthropic";
import type {
	AssistantMessage,
	Message,
	Model,
	ModelSpec,
	ToolResultMessage,
	UserMessage,
} from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

/**
 * Cross-model `anthropic-messages` continuations must preserve the prior
 * turn's reasoning chain. Anthropic enforces an all-or-none contract on
 * thinking blocks ("if you include thinking blocks in prior assistant turns,
 * you must include ALL thinking blocks (including redacted ones)") but the
 * legacy transform only honored that for the LATEST surviving assistant.
 * Every earlier turn fell through to the cross-API text-demotion path
 * whenever the conversation crossed a model boundary — silently dropping the
 * reasoning chain on continuation for custom anthropic-messages providers
 * configured via `models.yaml` and for session-level model swaps (#2257).
 *
 * The signature policy is a second axis. Same-deployment official Anthropic
 * replays preserve signatures across model switches so Anthropic can apply
 * its model-compatibility rules. Deployment-boundary replays strip signatures;
 * unsigned-replay third-party fixtures treat them as opaque continuation hints
 * and preserve them to keep the reasoning chain signed (#2265).
 */
function makeAnthropicModel(overrides: Partial<ModelSpec<"anthropic-messages">> = {}): Model<"anthropic-messages"> {
	return buildModel({
		api: "anthropic-messages",
		provider: "custom-anthropic",
		id: "reasoning-model",
		name: "Reasoning Anthropic-Compatible Model",
		baseUrl: "https://llm.example.com/anthropic",
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		maxTokens: 8_192,
		contextWindow: 200_000,
		reasoning: true,
		...overrides,
	} as ModelSpec<"anthropic-messages">);
}

function makeUser(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 0 };
}

function makeAssistant(
	content: AssistantMessage["content"],
	overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "custom-anthropic",
		model: "reasoning-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 0,
		...overrides,
	};
}

function toolResult(toolCallId: string, text: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "read",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 0,
	};
}

interface WireThinkingBlock {
	type: "thinking";
	thinking: string;
	signature: string;
}
interface WireTextBlock {
	type: "text";
	text: string;
}
interface WireRedactedBlock {
	type: "redacted_thinking";
	data: string;
}
interface WireToolUseBlock {
	type: "tool_use";
	id: string;
	name: string;
	input: Record<string, unknown>;
}
interface WireToolResultBlock {
	type: "tool_result";
	tool_use_id: string;
}
type WireBlock =
	| WireThinkingBlock
	| WireTextBlock
	| WireRedactedBlock
	| WireToolUseBlock
	| WireToolResultBlock
	| { type: string; [key: string]: unknown };

describe("Anthropic prior-turn thinking preservation (#2257, #2265)", () => {
	it("strips foreign signatures and drops reasoning and redacted_thinking on official Anthropic", () => {
		// 3p → official Anthropic. The official endpoint rejects foreign
		// signatures cryptographically, so the stripped visible thinking cannot
		// replay natively; Claude drops it rather than demoting it to text (the
		// `reasoning_extraction` classifier refuses re-sent reasoning), and the
		// matching redacted sibling must not remain as a lone native
		// redacted_thinking block.
		const target = makeAnthropicModel({
			provider: "anthropic",
			id: "claude-sonnet-4-6",
			baseUrl: "https://api.anthropic.com",
		});
		const messages: Message[] = [
			makeUser("Summarize README"),
			makeAssistant(
				[
					{ type: "thinking", thinking: "visible reasoning", thinkingSignature: "sig_custom" },
					{ type: "redactedThinking", data: "foreign-encrypted-blob" },
					{ type: "toolCall", id: "toolu_prior", name: "read", arguments: { path: "README.md" } },
				],
				{ model: "reasoning-model-v1" },
			),
			toolResult("toolu_prior", "README body"),
			makeAssistant(
				[
					{ type: "thinking", thinking: "official latest", thinkingSignature: "sig_latest" },
					{ type: "text", text: "summary" },
				],
				{
					provider: "anthropic",
					model: "claude-sonnet-4-6",
					stopReason: "stop",
				},
			),
			makeUser("Translate"),
		];

		const params = convertAnthropicMessages(messages, target, false);
		const assistants = params.filter(p => p.role === "assistant");
		const priorBlocks = assistants[0].content as WireBlock[];
		expect(priorBlocks.map(b => b.type)).toEqual(["tool_use"]);
		expect(JSON.stringify(priorBlocks)).not.toContain("visible reasoning");
	});

	describe("other models' reasoning past a credential or prefix boundary", () => {
		const officialTarget = () =>
			makeAnthropicModel({ provider: "anthropic", id: "claude-fable-5-1", baseUrl: "https://api.anthropic.com" });
		const TARGET_CREDENTIAL = 3;
		const OTHER_CREDENTIAL = 7;
		const conversation = (assistant: AssistantMessage): Message[] => [
			makeUser("Plan the migration"),
			assistant,
			makeUser("Continue"),
		];
		const codexTurn = makeAssistant(
			[
				{ type: "thinking", thinking: "codex private plan", thinkingSignature: '{"encrypted_content":"blob"}' },
				{ type: "text", text: "Codex answer" },
			],
			{
				api: "openai-codex-responses",
				provider: "openai-codex",
				model: "gpt-5.5",
				stopReason: "stop",
				credentialId: OTHER_CREDENTIAL,
			},
		);
		const kimiTurn = (overrides: Partial<AssistantMessage>) =>
			makeAssistant(
				[
					{ type: "thinking", thinking: "kimi private plan", thinkingSignature: "kimi-signature" },
					{ type: "redactedThinking", data: "kimi-redacted" },
					{ type: "text", text: "Kimi answer" },
				],
				{ provider: "kimi-code", model: "k3", stopReason: "stop", ...overrides },
			);
		const assistantBlocks = (messages: Message[], opts: AnthropicConversionOptions = {}): WireBlock[] => {
			const params = convertAnthropicMessages(messages, officialTarget(), false, {
				credentialId: TARGET_CREDENTIAL,
				...opts,
			});
			const content = params.find(param => param.role === "assistant")?.content;
			if (!Array.isArray(content)) throw new Error("expected assistant content blocks");
			return content as WireBlock[];
		};

		// A Claude target never receives another model's reasoning, even demoted
		// to text (see `dropsUnreplayableThinking`): the answers replay alone.
		it("drops another provider's reasoning under another credential", () => {
			const target = officialTarget();
			expect(renderDemotedThinking(target.id, "codex private plan")).toBe("");
			expect(assistantBlocks(conversation(codexTurn))).toEqual([{ type: "text", text: "Codex answer" }]);
			expect(assistantBlocks(conversation(kimiTurn({ credentialId: OTHER_CREDENTIAL })))).toEqual([
				{ type: "text", text: "Kimi answer" },
			]);
		});

		it("drops another provider's reasoning from before a compaction", () => {
			const messages: Message[] = [
				{ role: "user", content: "Compacted session summary", historyRewriteAt: 100, timestamp: 100 },
				kimiTurn({ timestamp: 50 }),
				makeUser("Continue"),
			];
			expect(assistantBlocks(messages)).toEqual([{ type: "text", text: "Kimi answer" }]);
		});

		it("drops a non-Claude model's reasoning from before a compaction on a gateway that replays unsigned thinking", () => {
			const gatewayTarget = makeAnthropicModel({ provider: "openrouter", id: "anthropic/claude-fable-5-1" });
			expect(gatewayTarget.thinking?.prefixBinding).toBe(true);
			const messages: Message[] = [
				{ role: "user", content: "Compacted session summary", historyRewriteAt: 100, timestamp: 100 },
				kimiTurn({ api: "openai-completions", provider: "openrouter", model: "moonshotai/kimi-k3", timestamp: 50 }),
				makeUser("Continue"),
			];
			const params = convertAnthropicMessages(messages, gatewayTarget, false);
			expect(params.find(param => param.role === "assistant")?.content).toEqual([
				{ type: "text", text: "Kimi answer" },
			]);
		});

		// The owner's rule: Claude never receives another model's reasoning, signed or not.
		it("drops a non-Claude model's signed anthropic-messages reasoning from before a compaction on a gateway", () => {
			const gatewayTarget = makeAnthropicModel({ provider: "openrouter", id: "anthropic/claude-fable-5-1" });
			expect(gatewayTarget.thinking?.prefixBinding).toBe(true);
			const messages: Message[] = [
				{ role: "user", content: "Compacted session summary", historyRewriteAt: 100, timestamp: 100 },
				kimiTurn({ timestamp: 50 }),
				makeUser("Continue"),
			];
			const params = convertAnthropicMessages(messages, gatewayTarget, false);
			expect(params.find(param => param.role === "assistant")?.content).toEqual([
				{ type: "text", text: "Kimi answer" },
			]);
		});

		it("drops a non-Claude model's signed reasoning with no boundary on a non-signing Claude gateway", () => {
			const gatewayTarget = makeAnthropicModel({ provider: "openrouter", id: "anthropic/claude-fable-5-1" });
			expect(gatewayTarget.compat.signingEndpoint).toBeFalsy();
			const params = convertAnthropicMessages(conversation(kimiTurn({})), gatewayTarget, false);
			expect(JSON.stringify(params)).not.toContain("kimi private plan");
			expect(JSON.stringify(params)).not.toContain("kimi-redacted");
			expect(params.find(param => param.role === "assistant")?.content).toEqual([
				{ type: "text", text: "Kimi answer" },
			]);
		});

		it("still replays another Claude model's signed reasoning on the same deployment", () => {
			const opusTurn = makeAssistant(
				[
					{ type: "thinking", thinking: "opus signed plan", thinkingSignature: "sig_opus" },
					{ type: "text", text: "Opus answer" },
				],
				{ provider: "anthropic", model: "claude-opus-4-5", stopReason: "stop", credentialId: TARGET_CREDENTIAL },
			);
			expect(assistantBlocks(conversation(opusTurn))).toEqual([
				{ type: "thinking", thinking: "opus signed plan", signature: "sig_opus" },
				{ type: "text", text: "Opus answer" },
			]);
		});
	});
});

function isToolResultBlock(block: WireBlock): block is WireToolResultBlock {
	return block.type === "tool_result";
}

function wireBlocks(param: AnthropicMessageParam | undefined): WireBlock[] {
	if (!param || typeof param.content === "string") return [];
	return param.content as WireBlock[];
}

function toolResultIds(param: AnthropicMessageParam | undefined): string[] {
	return wireBlocks(param).flatMap(block => (isToolResultBlock(block) ? [block.tool_use_id] : []));
}

describe("Claude targets drop prior reasoning they cannot replay natively (reasoning_extraction)", () => {
	// Anthropic's `reasoning_extraction` classifier refuses requests that re-send
	// prior reasoning to Claude as conversation content ("… restrictions on
	// reverse engineering or duplicating model outputs"); long multi-model
	// histories accumulate enough of it to be refused even as bare prose. Claude
	// therefore receives prior reasoning only as a native thinking block it
	// accepts. Everything else is dropped, while visible text and tool calls
	// replay unchanged.
	const GPT_REASONING = "gpt-5.6-sol private chain: inspect the parser before patching";
	const MUSE_REASONING = "muse-spark private chain: the tokenizer drops trailing commas";
	const CLAUDE_REASONING = "claude own chain: the patch compiles";
	const LEAKED_REASONING = "private chain that must not reach Claude as text";

	const officialClaude = () =>
		makeAnthropicModel({
			provider: "anthropic",
			id: "claude-opus-5-5",
			name: "Claude Opus 5.5",
			baseUrl: "https://api.anthropic.com",
		});
	// A non-signing gateway resolves `replayUnsignedThinking: true`.
	const gatewayClaude = () =>
		makeAnthropicModel({
			provider: "claude-gateway",
			id: "claude-opus-5-5",
			name: "Claude Opus 5.5 via gateway",
		});

	it("drops gpt and muse reasoning, keeping text, tool calls, and signed same-model thinking", () => {
		for (const target of [officialClaude(), gatewayClaude()]) {
			const messages: Message[] = [
				makeUser("Fix the parser"),
				makeAssistant(
					[
						{ type: "thinking", thinking: GPT_REASONING, thinkingSignature: '{"type":"reasoning"}' },
						{ type: "text", text: "Reading the parser first." },
						{ type: "toolCall", id: "call_gpt", name: "read", arguments: { path: "parser.ts" } },
					],
					{ api: "openai-codex-responses", provider: "openai-codex", model: "gpt-5.6-sol" },
				),
				toolResult("call_gpt", "parser body"),
				makeAssistant(
					[
						{ type: "thinking", thinking: MUSE_REASONING },
						{ type: "toolCall", id: "call_muse", name: "read", arguments: { path: "tokenizer.ts" } },
					],
					{ api: "openai-completions", provider: "meta", model: "muse-spark" },
				),
				toolResult("call_muse", "tokenizer body"),
				makeAssistant(
					[
						{ type: "thinking", thinking: CLAUDE_REASONING, thinkingSignature: "sig_claude" },
						{ type: "text", text: "Patched and verified." },
					],
					{ provider: target.provider, model: target.id, stopReason: "stop" },
				),
				makeUser("Ship it"),
			];

			const params = convertAnthropicMessages(messages, target, false);

			const wire = JSON.stringify(params);
			expect(wire).not.toContain(GPT_REASONING);
			expect(wire).not.toContain(MUSE_REASONING);
			const roles = params.map(p => p.role);
			expect(roles).toEqual(["user", "assistant", "user", "assistant", "user", "assistant", "user"]);
			expect(wireBlocks(params[1])).toEqual([
				{ type: "text", text: "Reading the parser first." },
				{ type: "tool_use", id: "call_gpt", name: "read", input: { path: "parser.ts" } },
			]);
			expect(toolResultIds(params[2])).toEqual(["call_gpt"]);
			expect(wireBlocks(params[3])).toEqual([
				{ type: "tool_use", id: "call_muse", name: "read", input: { path: "tokenizer.ts" } },
			]);
			expect(toolResultIds(params[4])).toEqual(["call_muse"]);
			// Claude's own signed block still replays byte-for-byte.
			expect(wireBlocks(params[5])).toEqual([
				{ type: "thinking", thinking: CLAUDE_REASONING, signature: "sig_claude" },
				{ type: "text", text: "Patched and verified." },
			]);
		}
	});

	const unreplayableCases: Array<{
		name: string;
		target: Model<"anthropic-messages">;
		content: AssistantMessage["content"];
		source: Partial<AssistantMessage>;
		kept: WireBlock[];
	}> = [
		{
			name: "unsigned reasoning from another Claude model on the same deployment",
			target: officialClaude(),
			content: [{ type: "thinking", thinking: LEAKED_REASONING }],
			source: { provider: "anthropic", model: "claude-sonnet-4-6" },
			kept: [],
		},
		{
			name: "reasoning whose signature another deployment minted",
			target: officialClaude(),
			content: [{ type: "thinking", thinking: LEAKED_REASONING, thinkingSignature: "sig_vertex" }],
			source: { provider: "google-vertex", model: "claude-opus-5-5" },
			kept: [],
		},
		{
			// The gateway replays unsigned thinking natively, but only the
			// target's own: the stripped official block is not.
			name: "official reasoning stripped of its signature for an unsigned-replay gateway",
			target: gatewayClaude(),
			content: [{ type: "thinking", thinking: LEAKED_REASONING, thinkingSignature: "sig_official" }],
			source: { provider: "anthropic", model: "claude-opus-5-5" },
			kept: [],
		},
		{
			// An unsigned block cannot ride natively beside signed siblings.
			name: "unsigned same-model reasoning beside a signed sibling",
			target: gatewayClaude(),
			content: [
				{ type: "thinking", thinking: CLAUDE_REASONING, thinkingSignature: "sig_claude" },
				{ type: "thinking", thinking: LEAKED_REASONING },
			],
			source: { provider: "claude-gateway", model: "claude-opus-5-5" },
			kept: [{ type: "thinking", thinking: CLAUDE_REASONING, signature: "sig_claude" }],
		},
	];

	for (const testCase of unreplayableCases) {
		it(`drops ${testCase.name} instead of demoting it to text`, () => {
			const messages: Message[] = [
				makeUser("Summarize README"),
				makeAssistant([...testCase.content, { type: "text", text: "Visible summary." }], {
					...testCase.source,
					stopReason: "stop",
				}),
				makeUser("Translate"),
			];

			const params = convertAnthropicMessages(messages, testCase.target, false);

			expect(JSON.stringify(params)).not.toContain(LEAKED_REASONING);
			expect(wireBlocks(params[1])).toEqual([...testCase.kept, { type: "text", text: "Visible summary." }]);
		});
	}

	it("drops a reasoning-only turn without leaving an empty assistant message or breaking tool pairing", () => {
		const reasoningOnly = "gpt-6-astra private chain: nothing else was said this turn";
		const messages: Message[] = [
			makeUser("Fix the parser"),
			makeAssistant([{ type: "toolCall", id: "call_gpt", name: "read", arguments: { path: "parser.ts" } }], {
				api: "openai-codex-responses",
				provider: "openai-codex",
				model: "gpt-5.6-sol",
			}),
			toolResult("call_gpt", "parser body"),
			makeAssistant([{ type: "thinking", thinking: reasoningOnly, thinkingSignature: '{"type":"reasoning"}' }], {
				api: "openai-codex-responses",
				provider: "openai-codex",
				model: "gpt-6-astra",
				stopReason: "stop",
			}),
			makeUser("Continue"),
		];

		const params = convertAnthropicMessages(messages, officialClaude(), false);

		expect(JSON.stringify(params)).not.toContain(reasoningOnly);
		// The reasoning-only turn leaves no assistant param at all; Anthropic
		// merges the adjacent user turns.
		expect(params.map(p => p.role)).toEqual(["user", "assistant", "user", "user"]);
		expect(wireBlocks(params[1])).toEqual([
			{ type: "tool_use", id: "call_gpt", name: "read", input: { path: "parser.ts" } },
		]);
		expect(toolResultIds(params[2])).toEqual(["call_gpt"]);
	});

	it("applies under Sonnet 5.5's between_tools thinking-off mode, replaying its signed in-loop thinking", async () => {
		// `between_tools` is how Sonnet 5.5 turns thinking off, yet it still thinks
		// between tool calls: that signed block must replay natively, while the
		// reasoning Claude cannot replay stays out exactly as with thinking on.
		const target = makeAnthropicModel({
			provider: "anthropic",
			id: "claude-sonnet-5-5",
			name: "Claude Sonnet 5.5",
			baseUrl: "https://api.anthropic.com",
		});
		const messages: Message[] = [
			makeUser("Fix the parser"),
			makeAssistant(
				[
					{ type: "thinking", thinking: GPT_REASONING, thinkingSignature: '{"type":"reasoning"}' },
					{ type: "toolCall", id: "call_gpt", name: "read", arguments: { path: "parser.ts" } },
				],
				{ api: "openai-codex-responses", provider: "openai-codex", model: "gpt-5.6-sol" },
			),
			toolResult("call_gpt", "parser body"),
			makeAssistant(
				[
					{ type: "thinking", thinking: CLAUDE_REASONING, thinkingSignature: "sig_sonnet" },
					{ type: "thinking", thinking: LEAKED_REASONING },
					{ type: "toolCall", id: "call_sonnet", name: "read", arguments: { path: "tokenizer.ts" } },
				],
				{ provider: target.provider, model: target.id },
			),
			toolResult("call_sonnet", "tokenizer body"),
		];
		let payload: { thinking?: unknown; context_management?: unknown; messages: AnthropicMessageParam[] } | undefined;
		const controller = new AbortController();
		controller.abort();
		await streamAnthropic(
			target,
			{ systemPrompt: [], messages },
			{
				apiKey: "sk-ant-api-test",
				signal: controller.signal,
				thinkingEnabled: false,
				onPayload: captured => {
					payload = captured as typeof payload;
				},
			},
		).result();

		expect(payload?.thinking).toEqual({ type: "between_tools" });
		expect(payload?.context_management).toBeUndefined();
		const wire = JSON.stringify(payload?.messages);
		expect(wire).not.toContain(GPT_REASONING);
		expect(wire).not.toContain(LEAKED_REASONING);
		expect(payload?.messages.map(p => p.role)).toEqual(["user", "assistant", "user", "assistant", "user"]);
		expect(wireBlocks(payload?.messages[1])).toEqual([
			{ type: "tool_use", id: "call_gpt", name: "read", input: { path: "parser.ts" } },
		]);
		expect(wireBlocks(payload?.messages[3])).toMatchObject([
			{ type: "thinking", thinking: CLAUDE_REASONING, signature: "sig_sonnet" },
			{ type: "tool_use", id: "call_sonnet", name: "read", input: { path: "tokenizer.ts" } },
		]);
	});
});
