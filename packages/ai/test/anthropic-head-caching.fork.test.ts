/**
 * Unit test: the general (API-key, non-OAuth) Anthropic path must anchor a
 * cache breakpoint on the stable request head — the last system block and the
 * last tool definition — in addition to the moving message tail. Without the
 * head anchor, tail churn re-writes the whole tools+system prefix uncached,
 * which is the prompt-cache hit-rate regression this patch fixes.
 *
 * The canonical cache order is tools -> system -> messages and Anthropic allows
 * at most 4 breakpoints per request, so we also assert the total stays within
 * budget and that head caching is gated off when caching is disabled.
 *
 * No network: a capturing `fetch` records the serialized wire body and returns
 * a 400 so the request short-circuits.
 */
import { describe, expect, it } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { type AnthropicOptions, streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { MessageCreateParams, TextBlockParam } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import {
	claudeBillingHeaderPrefix,
	claudeCodeSystemInstruction,
} from "@oh-my-pi/pi-ai/providers/claude-code-fingerprint";
import type { AssistantMessage, CacheRetention, Context, Message, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { HarnessProfile } from "@oh-my-pi/pi-catalog/compat/harness";
import { isRecord } from "@oh-my-pi/pi-utils";
import claudeCodeGoldenJson from "./fixtures/harness/claude-code-2.1.284.golden.json" with { type: "json" };
import { anthropicFraming } from "./helpers/harness-golden";

const MODEL_SPEC: ModelSpec<"anthropic-messages"> = {
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
};

const CONTEXT: Context = {
	systemPrompt: ["You are a precise assistant.", "Follow the house style guide."],
	messages: [{ role: "user", content: "Use the tools", timestamp: 1 }],
	tools: [
		{
			name: "lookup",
			description: "Lookup a value",
			parameters: { type: "object", properties: {}, additionalProperties: false },
		},
		{
			name: "compute",
			description: "Compute a value",
			parameters: { type: "object", properties: {}, additionalProperties: false },
		},
	],
};

/**
 * Builds one OAuth request and aborts it once the payload is built. `message`
 * is the terminal message; its `requestControls` go on the reply appended for
 * the next turn. `options` override the OAuth defaults (harness profile, auth,
 * retention).
 */
async function captureTurn(
	model: Model<"anthropic-messages">,
	context: Context,
	sessionId: string,
	options: AnthropicOptions = {},
): Promise<{ body: MessageCreateParams; message: AssistantMessage }> {
	const controller = new AbortController();
	let body: MessageCreateParams | undefined;
	const message = await streamAnthropic(model, context, {
		apiKey: "sk-ant-api-test",
		signal: controller.signal,
		isOAuth: true,
		sessionId,
		...options,
		onPayload: payload => {
			body = payload as unknown as MessageCreateParams;
			controller.abort();
		},
	}).result();
	if (!body) throw new Error("wire body was not captured");
	return { body, message };
}

function textSystemBlocks(body: MessageCreateParams): TextBlockParam[] {
	const system = body.system;
	if (!Array.isArray(system)) return [];
	return system.filter((block): block is TextBlockParam => typeof block !== "string");
}

function findCachedMessageIndices(body: MessageCreateParams): number[] {
	const indices: number[] = [];
	for (let idx = 0; idx < (body.messages?.length ?? 0); idx++) {
		const msg = body.messages[idx];
		if (
			Array.isArray(msg?.content) &&
			msg.content.some(b => typeof b === "object" && b != null && "cache_control" in b && b.cache_control != null)
		) {
			indices.push(idx);
		}
	}
	return indices;
}
function assistantMessage(text: string, timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp,
	};
}

/**
 * Breakpoint placement per harness profile. Claude Opus 5 carries the
 * claude-code catalog profile, so a `harnessProfile: null` override is the
 * user's `harness.mode: native` on the same model.
 */
/**
 * The system blocks the prompt cache compares. Claude Code's billing block carries per-prompt and per-turn
 * fields that change on every request (2.1.336), so it stays out of the comparison, as in Claude Code.
 */
function cachedSystem(body: MessageCreateParams): TextBlockParam[] {
	return textSystemBlocks(body).filter(block => !block.text.startsWith(claudeBillingHeaderPrefix));
}

describe("anthropic cache breakpoints per harness profile", () => {
	const PROFILED_MODEL = buildModel({ ...MODEL_SPEC, id: "claude-opus-5", name: "Claude Opus 5" });
	const HEAD_TTL = { type: "ephemeral", ttl: "1h" } as const;
	const STATIC_PROMPT = ["Static agent prompt.", "Eval prelude guidance."];
	const MEMORIES = "<memories>\nrecall\n</memories>";
	const projectContext = (cwd: string) =>
		`<project-context>\n<workstation>\n- cwd: ${cwd}\n</workstation>\n</project-context>`;
	const PROFILES: readonly (HarnessProfile | null)[] = [null, "claude-code"];

	function cacheControls(nodes: readonly unknown[] | undefined): unknown[] {
		return (nodes ?? []).flatMap(node => (isRecord(node) && node.cache_control != null ? [node.cache_control] : []));
	}

	function breakpoints(body: MessageCreateParams): { head: unknown[]; messages: unknown[] } {
		return {
			head: [...cacheControls(body.tools), ...cacheControls(Array.isArray(body.system) ? body.system : [])],
			messages: body.messages.flatMap(message =>
				Array.isArray(message.content) ? cacheControls(message.content) : [],
			),
		};
	}

	function systemSlots(body: MessageCreateParams): string[] {
		return anthropicFraming(body, [claudeCodeSystemInstruction]).cachedSystemSlots;
	}

	function conversation(turns: number): Message[] {
		const messages: Message[] = [];
		for (let turn = 1; turn <= turns; turn++) {
			messages.push({ role: "user", content: `question ${turn}`, timestamp: turn * 2 });
			messages.push(assistantMessage(`answer ${turn}`, turn * 2 + 1));
		}
		messages.push({ role: "user", content: "last question", timestamp: turns * 2 + 2 });
		return messages;
	}

	it("keeps the claude-code golden's identity and last-block slots, working-directory context included", async () => {
		const golden = claudeCodeGoldenJson.ompFraming.cachedSystemSlots;
		expect(golden).toEqual(["identity:ephemeral/1h", "prompt-last:ephemeral/1h"]);
		const layouts = [
			["# Reporting outcomes\n\nBe brief.", "You are omp, a coding agent."],
			[...STATIC_PROMPT, projectContext("/work/a")],
		];
		for (const systemPrompt of layouts) {
			for (const tools of [CONTEXT.tools, []]) {
				const { body } = await captureTurn(
					PROFILED_MODEL,
					{ systemPrompt, messages: CONTEXT.messages, tools },
					"sess-claude-code",
					{ harnessProfile: "claude-code" },
				);
				expect(systemSlots(body)).toEqual(golden);
				expect(cacheControls(body.tools)).toEqual([]);
			}
		}
	});

	it("anchors the claude-code head before per-turn recall and keeps the identity slot", async () => {
		const { body } = await captureTurn(
			PROFILED_MODEL,
			{
				systemPrompt: [...STATIC_PROMPT, projectContext("/work/a"), MEMORIES],
				messages: CONTEXT.messages,
				tools: CONTEXT.tools,
			},
			"sess-claude-code-recall",
			{ harnessProfile: "claude-code" },
		);
		// Recall never appears in the captured client, so the second system
		// breakpoint stops before it and a refresh re-bills only the suffix.
		expect(systemSlots(body)).toEqual(["identity:ephemeral/1h", "prompt:ephemeral/1h"]);
		const system = textSystemBlocks(body);
		expect(system.at(-2)?.text).toBe(projectContext("/work/a"));
		expect(system.at(-2)?.cache_control).toEqual(HEAD_TTL);
		expect(system.at(-1)?.cache_control).toBeUndefined();
	});

	it("moves the native identity breakpoint onto the block before the first volatile segment", async () => {
		const layouts: readonly { systemPrompt: string[]; slots: string[] }[] = [
			{ systemPrompt: STATIC_PROMPT, slots: ["prompt-last:ephemeral/1h"] },
			{ systemPrompt: [...STATIC_PROMPT, projectContext("/work/a")], slots: ["prompt:ephemeral/1h"] },
			{
				systemPrompt: [...STATIC_PROMPT, projectContext("/work/a"), "Role: spawn 1", MEMORIES],
				slots: ["prompt:ephemeral/1h"],
			},
			{ systemPrompt: [...STATIC_PROMPT, MEMORIES], slots: ["prompt:ephemeral/1h"] },
		];
		for (const { systemPrompt, slots } of layouts) {
			for (const isOAuth of [true, false]) {
				const { body } = await captureTurn(
					PROFILED_MODEL,
					{ systemPrompt, messages: CONTEXT.messages, tools: CONTEXT.tools },
					"sess-native",
					{ harnessProfile: null, isOAuth, cacheRetention: "long" },
				);
				const system = textSystemBlocks(body);
				const anchored = system.filter(block => block.cache_control != null);
				expect(anchored.map(block => block.text)).toEqual([STATIC_PROMPT[1]]);
				expect(anchored[0]?.cache_control).toEqual(HEAD_TTL);
				if (isOAuth) {
					expect(system[1]?.text).toBe(claudeCodeSystemInstruction);
					expect(systemSlots(body)).toEqual(slots);
				}
				expect(cacheControls(body.tools)).toEqual([HEAD_TTL]);
				expect(cacheControls(body.tools?.slice(-1))).toEqual([HEAD_TTL]);
			}
		}
	});

	it("honours the session's native override through streamSimple, the path sessions use", async () => {
		const systemPrompt = [...STATIC_PROMPT, projectContext("/work/a")];
		for (const [harnessProfile, anchoredText] of [
			[null, STATIC_PROMPT[1]],
			["claude-code", projectContext("/work/a")],
		] as const) {
			const controller = new AbortController();
			let body: MessageCreateParams | undefined;
			await streamSimple(
				PROFILED_MODEL,
				{ systemPrompt, messages: CONTEXT.messages, tools: CONTEXT.tools },
				{
					apiKey: "sk-ant-oat-test",
					signal: controller.signal,
					harnessProfile,
					onPayload: payload => {
						body = payload as unknown as MessageCreateParams;
						controller.abort();
					},
				},
			).result();
			if (!body) throw new Error("wire body was not captured");
			const anchored = textSystemBlocks(body).filter(block => block.cache_control != null);
			expect(anchored.at(-1)?.text).toBe(anchoredText);
			if (harnessProfile === null) expect(anchored).toHaveLength(1);
		}
	});

	it("pins head breakpoints at 1h and keeps message breakpoints at 5m unless retention is long", async () => {
		const cases: readonly { isOAuth: boolean; cacheRetention?: CacheRetention; messageTtl: unknown }[] = [
			{ isOAuth: true, messageTtl: { type: "ephemeral" } },
			{ isOAuth: true, cacheRetention: "long", messageTtl: HEAD_TTL },
			{ isOAuth: false, cacheRetention: "long", messageTtl: HEAD_TTL },
		];
		for (const harnessProfile of PROFILES) {
			for (const { isOAuth, cacheRetention, messageTtl } of cases) {
				const { body } = await captureTurn(
					PROFILED_MODEL,
					{
						systemPrompt: [...STATIC_PROMPT, projectContext("/work/a")],
						messages: conversation(3),
						tools: CONTEXT.tools,
					},
					"sess-ttl",
					{ harnessProfile, isOAuth, ...(cacheRetention ? { cacheRetention } : {}) },
				);
				const { head, messages } = breakpoints(body);
				expect(head.length).toBeGreaterThan(0);
				expect(messages.length).toBeGreaterThan(0);
				for (const control of head) expect(control).toEqual(HEAD_TTL);
				for (const control of messages) expect(control).toEqual(messageTtl);
			}
		}
	});

	it("never sends more than 4 breakpoints on any profile, auth, layout, or tool set", async () => {
		for (const harnessProfile of PROFILES) {
			for (const isOAuth of [true, false]) {
				for (const withProjectContext of [true, false]) {
					for (const withMemories of [true, false]) {
						for (const tools of [CONTEXT.tools, []]) {
							for (const cacheRetention of [undefined, "long"] as const) {
								const systemPrompt = [
									...STATIC_PROMPT,
									...(withProjectContext ? [projectContext("/work/a")] : []),
									...(withMemories ? [MEMORIES] : []),
								];
								const { body } = await captureTurn(
									PROFILED_MODEL,
									{ systemPrompt, messages: conversation(40), tools },
									"sess-budget",
									{ harnessProfile, isOAuth, ...(cacheRetention ? { cacheRetention } : {}) },
								);
								const { head, messages } = breakpoints(body);
								expect(head.length).toBeGreaterThan(0);
								expect(head.length + messages.length).toBeLessThanOrEqual(4);
							}
						}
					}
				}
			}
		}
	});

	it("keeps tools and system bytes identical across consecutive turns of one session", async () => {
		for (const harnessProfile of PROFILES) {
			for (const isOAuth of [true, false]) {
				const systemPrompt = [...STATIC_PROMPT, projectContext("/work/a"), MEMORIES];
				const history: Message[] = [{ role: "user", content: "hello", timestamp: 1 }];
				const options: AnthropicOptions = { harnessProfile, isOAuth };
				const first = await captureTurn(
					PROFILED_MODEL,
					{ systemPrompt, messages: history, tools: CONTEXT.tools },
					"sess-stable",
					options,
				);
				history.push(
					{ ...assistantMessage("hi there", 2), requestControls: first.message.requestControls },
					{ role: "user", content: "again", timestamp: 3 },
				);
				const second = await captureTurn(
					PROFILED_MODEL,
					{ systemPrompt, messages: history, tools: CONTEXT.tools },
					"sess-stable",
					options,
				);
				expect(JSON.stringify(second.body.tools)).toBe(JSON.stringify(first.body.tools));
				expect(JSON.stringify(cachedSystem(second.body))).toBe(JSON.stringify(cachedSystem(first.body)));
				expect(findCachedMessageIndices(first.body)).toEqual([0]);
				expect(findCachedMessageIndices(second.body)).toEqual([1, 2]);
			}
		}
	});

	it("shares the native head across working directories up to and including the anchor", async () => {
		for (const isOAuth of [true, false]) {
			const capture = (cwd: string, role: string) =>
				captureTurn(
					PROFILED_MODEL,
					{
						systemPrompt: [...STATIC_PROMPT, projectContext(cwd), role, MEMORIES],
						messages: CONTEXT.messages,
						tools: CONTEXT.tools,
					},
					`sess-${cwd}`,
					{ harnessProfile: null, isOAuth },
				);
			const first = (await capture("/work/a", "Role: spawn 1")).body;
			const second = (await capture("/work/b", "Role: spawn 2")).body;
			expect(JSON.stringify(second.tools)).toBe(JSON.stringify(first.tools));
			const firstSystem = cachedSystem(first);
			const secondSystem = cachedSystem(second);
			const anchorIndex = firstSystem.findIndex(block => block.cache_control != null);
			expect(firstSystem[anchorIndex]?.text).toBe(STATIC_PROMPT[1]);
			expect(JSON.stringify(secondSystem.slice(0, anchorIndex + 1))).toBe(
				JSON.stringify(firstSystem.slice(0, anchorIndex + 1)),
			);
			expect(secondSystem[anchorIndex + 1]?.text).not.toBe(firstSystem[anchorIndex + 1]?.text);
		}
	});
});
