import { describe, expect, it } from "bun:test";
import type { Context, ImageContent, ModelSpec, TextContent, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import {
	capArchiveFrameBytes,
	clampProviderContextImageBytes,
	clampProviderContextImages,
} from "@oh-my-pi/pi-coding-agent/session/provider-image-budget";

const UMANS_MODEL = buildModel({
	id: "umans-glm-5.2",
	name: "umans-glm-5.2",
	api: "anthropic-messages",
	provider: "umans",
	baseUrl: "https://api.code.umans.ai",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 4096,
});

const ANTHROPIC_SPEC: ModelSpec<"anthropic-messages"> = {
	id: "claude-test",
	name: "claude-test",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 4096,
};
const ANTHROPIC_MODEL = buildModel(ANTHROPIC_SPEC);
const ANTHROPIC_PROXY_MODEL = buildModel({ ...ANTHROPIC_SPEC, baseUrl: "https://anthropic-proxy.example.com" });
const CODEX_MODEL = getBundledModel("openai-codex", "gpt-6.1-sol");
const CODEX_PROXY_MODEL = buildModel({
	...toModelSpec(CODEX_MODEL),
	baseUrl: "https://codex-proxy.example/backend-api",
});
const XAI_MODEL = getBundledModel("xai", "grok-4.7");
const XAI_OAUTH_MODEL = getBundledModel("xai-oauth", "grok-4.7");
const CURSOR_CLAUDE_MODEL = getBundledModel("cursor", "claude-opus-5-high");
const CURSOR_GPT_MODEL = getBundledModel("cursor", "gpt-5.5");
const CURSOR_DEFAULT_MODEL = getBundledModel("cursor", "default");
const DEEPSEEK_MODEL = buildModel({
	...toModelSpec(getBundledModel("deepseek", "deepseek-flash")),
});
const DEEPSEEK_PROXY_MODEL = buildModel({
	...toModelSpec(getBundledModel("deepseek", "deepseek-flash")),
	baseUrl: "https://deepseek-proxy.example/v1",
});

// Factory's hosted HTTP routes refuse request bodies over 4,500,000 bytes (HTTP 413).

// A base64 character occupies one byte in Anthropic's JSON request body.
const HALF_ANTHROPIC_IMAGE_BUDGET = "A".repeat(60_000_000);
// Anthropic's Messages API refuses request bodies over 128 MB (HTTP 413).

function image(data: string): ImageContent {
	return { type: "image", data, mimeType: "image/png" };
}

function text(value: string): TextContent {
	return { type: "text", text: value };
}

function imageData(context: Context): string[] {
	const data: string[] = [];
	for (const message of context.messages) {
		if (!Array.isArray(message.content)) continue;
		for (const part of message.content) {
			if (part.type === "image") data.push(part.data);
		}
	}
	return data;
}

function textData(context: Context): string[] {
	const data: string[] = [];
	for (const message of context.messages) {
		if (typeof message.content === "string") {
			data.push(message.content);
			continue;
		}
		for (const part of message.content) {
			if (part.type === "text") data.push(part.text);
		}
	}
	return data;
}

describe("provider context image budgets", () => {
	it("keeps the earlier request byte-identical while a growing conversation adds images past the cap", () => {
		const model = ANTHROPIC_PROXY_MODEL;
		const turn = (index: number): Context["messages"][number] => ({
			role: "user",
			content: [text(`look at screenshot ${index}`), image(`screenshot-${index}`)],
			timestamp: index,
		});
		let previous: Context["messages"] = [];
		let rewrites = 0;
		const added = 120;
		for (let total = 1; total <= 90 + added; total++) {
			const messages = Array.from({ length: total }, (_, index) => turn(index));
			const sent = clampProviderContextImages({ systemPrompt: ["system"], tools: [], messages }, model).messages;
			expect(imageData({ systemPrompt: [], tools: [], messages: sent }).length).toBeLessThanOrEqual(90);
			expect(JSON.stringify(sent.at(-1))).toContain(`screenshot-${total - 1}`);
			if (JSON.stringify(sent.slice(0, previous.length)) !== JSON.stringify(previous)) rewrites++;
			previous = sent;
		}
		// Each rewrite re-sends the whole cached prompt; it may happen once per batch of images, not per image.
		expect(rewrites).toBeLessThanOrEqual(Math.ceil(added / 20));
	});

	it("clamps a tool result's current content after its owner rewrites it in place", () => {
		// Shake replaces a tool result's content array, keeping its images, and marks it pruned.
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call-shots",
			toolName: "bash",
			content: [text("CAPTURE-LOG"), ...Array.from({ length: 12 }, (_, index) => image(`shot-${index}`))],
			isError: false,
			timestamp: 1,
		};
		const clamp = () => clampProviderContextImages({ systemPrompt: [], tools: [], messages: [result] }, UMANS_MODEL);
		const first = clamp();
		expect(textData(first)).toEqual(["CAPTURE-LOG", "[2 images omitted: provider image limit]"]);

		result.content = [text("[shaken]"), ...result.content.filter(part => part.type === "image")];
		result.prunedAt = 2;
		const second = clamp();

		// The same images drop, and what goes out is what the message holds now.
		expect(imageData(second)).toEqual(imageData(first));
		expect(textData(second)).toEqual(["[shaken]", "[2 images omitted: provider image limit]"]);
		expect(second.messages[0]).toMatchObject({ prunedAt: 2 });
	});

	it.each([
		["the official Anthropic API", ANTHROPIC_MODEL, 600],
		["an Anthropic proxy", ANTHROPIC_PROXY_MODEL, 90],
		["the official Codex backend", CODEX_MODEL, 2000],
		["a Codex proxy", CODEX_PROXY_MODEL, 200],
		["xAI", XAI_MODEL, 60],
		["xAI OAuth", XAI_OAUTH_MODEL, 60],
		["Claude on Cursor", CURSOR_CLAUDE_MODEL, 20],
		["GPT on Cursor", CURSOR_GPT_MODEL, 60],
		["Cursor's default route", CURSOR_DEFAULT_MODEL, 20],
		["the official DeepSeek API", DEEPSEEK_MODEL, 600],
		["a DeepSeek proxy", DEEPSEEK_PROXY_MODEL, 5],
	] as const)("keeps the newest images up to the count %s allows", (_label, model, budget) => {
		const imaged = (count: number): Context => ({
			systemPrompt: [],
			tools: [],
			messages: Array.from({ length: count }, (_, index) => ({
				role: "user",
				content: [image(`image-${index}`)],
				timestamp: index,
			})),
		});
		const full = imaged(budget);
		expect(clampProviderContextImages(full, model)).toBe(full);

		// One past the budget drops a quarter-budget step of the oldest images.
		const step = Math.max(1, Math.floor(budget / 4));
		const clamped = clampProviderContextImages(imaged(budget + 1), model);

		expect(imageData(clamped)).toEqual(
			Array.from({ length: budget + 1 - step }, (_, index) => `image-${index + step}`),
		);
	});

	it.each([
		// api.x.ai rejects a body over 50 MiB.
		["xAI", XAI_MODEL, 52_428_800],
		["xAI OAuth", XAI_OAUTH_MODEL, 52_428_800],
		// Cursor took a 64 MB body for both upstreams.
		["Claude on Cursor", CURSOR_CLAUDE_MODEL, 64_000_000],
		["GPT on Cursor", CURSOR_GPT_MODEL, 64_000_000],
	] as const)(
		"keeps %s under its measured body limit at omp's 500 KiB image resize target",
		(_label, model, bodyLimit) => {
			// No byte budget applies on these hosts, so the count alone bounds the
			// inline bytes of resized screenshots (`images.autoResize`, on by default).
			const resized = image("A".repeat(Math.ceil((500 * 1024) / 3) * 4));
			const context: Context = {
				systemPrompt: [],
				tools: [],
				messages: Array.from({ length: 1_000 }, (_, index) => ({
					role: "user",
					content: [resized],
					timestamp: index,
				})),
			};

			const kept = imageData(clampProviderContextImages(context, model));

			expect(clampProviderContextImageBytes(context, model)).toBe(context);
			expect(kept.length).toBeGreaterThan(5);
			expect(kept.reduce((bytes, data) => bytes + data.length, 0)).toBeLessThan(bodyLimit);
		},
	);

	it("keeps every screenshot when assistant images alone pass the cap", () => {
		const model = ANTHROPIC_PROXY_MODEL;
		const generated = Array.from({ length: 89 }, (_, index) => image(`generated-${index}`));
		const context: Context = {
			systemPrompt: [],
			tools: [],
			messages: [
				{ role: "user", content: [text("first"), image("screenshot-0")], timestamp: 0 },
				{
					role: "assistant",
					content: [text("generated"), ...generated],
					api: "anthropic-messages",
					provider: "anthropic",
					model: model.id,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: 1,
				},
				{ role: "user", content: [text("second"), image("screenshot-1")], timestamp: 2 },
			],
		};

		expect(clampProviderContextImages(context, model)).toBe(context);
	});

	it("keeps the earlier request byte-identical while screenshots past the inline byte budget accumulate", () => {
		// Distinct 534 KB screenshots, one per tool result; 46 of them fill Codex's 24 MB inline budget.
		const shots = Array.from({ length: 120 }, (_, index) => `${index}:`.padEnd(534_000, "A"));
		// The text and image payloads of each tool result, as sent.
		const sentContent = (messages: Context["messages"]) =>
			messages.map(message =>
				message.role === "toolResult"
					? message.content.map(part => (part.type === "image" ? part.data : part.text))
					: [],
			);
		let previous: string[][] = [];
		let rewrites = 0;
		const added = shots.length - 46;
		for (let total = 46; total <= shots.length; total++) {
			const messages: Context["messages"] = shots.slice(0, total).map((shot, index) => ({
				role: "toolResult",
				toolCallId: `call-${index}`,
				toolName: "screenshot",
				content: [text(`result-${index}`), image(shot)],
				isError: false,
				timestamp: index,
			}));
			const sent = sentContent(
				clampProviderContextImageBytes({ systemPrompt: [], tools: [], messages }, CODEX_MODEL).messages,
			);
			const kept = sent.flat().filter(part => part.length === 534_000);
			expect(kept.reduce((bytes, data) => bytes + data.length, 0)).toBeLessThanOrEqual(24_000_000);
			expect(kept.at(-1)).toBe(shots[total - 1]);
			const prefix = sent.slice(0, previous.length);
			if (prefix.some((parts, index) => !Bun.deepEquals(parts, previous[index]))) rewrites++;
			previous = sent;
		}
		// Each rewrite re-sends the cached prompt; it happens once per 6 MB step, not per screenshot.
		expect(rewrites).toBeLessThanOrEqual(Math.ceil((added * 534_000) / 6_000_000));
	});

	it.each([
		["ANTHROPIC_BASE_URL", { ANTHROPIC_BASE_URL: "https://anthropic-proxy.example/v1" }],
		[
			"Foundry's FOUNDRY_BASE_URL",
			{ CLAUDE_CODE_USE_FOUNDRY: "1", FOUNDRY_BASE_URL: "https://foundry-proxy.example" },
		],
	] as const)("does not apply Anthropic's byte policy to an official model rerouted by %s", (_, reroute) => {
		const frame = (fill: string) => image(fill.repeat(1_600_000));
		const context: Context = {
			systemPrompt: [],
			tools: [],
			messages: [
				{
					role: "user",
					content: [text("summary"), frame("A"), frame("B"), frame("C")],
					historyRewriteAt: 1,
					timestamp: 0,
				},
				{
					role: "user",
					content: [image(HALF_ANTHROPIC_IMAGE_BUDGET), image(HALF_ANTHROPIC_IMAGE_BUDGET)],
					timestamp: 1,
				},
			],
		};
		const keys = ["ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_FOUNDRY", "FOUNDRY_BASE_URL"] as const;
		const previous = keys.map(key => [key, Bun.env[key]] as const);
		try {
			for (const key of keys) delete Bun.env[key];
			expect(clampProviderContextImageBytes(context, ANTHROPIC_MODEL)).not.toBe(context);
			expect(capArchiveFrameBytes(context, ANTHROPIC_MODEL)).toBe(context);
			Object.assign(Bun.env, reroute);
			expect(clampProviderContextImageBytes(context, ANTHROPIC_MODEL)).toBe(context);
			// The proxy's 3 MB frame budget keeps only the newest frame.
			const capped = capArchiveFrameBytes(context, ANTHROPIC_MODEL);
			expect(imageData(capped)).toEqual([
				"C".repeat(1_600_000),
				HALF_ANTHROPIC_IMAGE_BUDGET,
				HALF_ANTHROPIC_IMAGE_BUDGET,
			]);
		} finally {
			for (const [key, value] of previous) {
				if (value === undefined) delete Bun.env[key];
				else Bun.env[key] = value;
			}
		}
	});
});
