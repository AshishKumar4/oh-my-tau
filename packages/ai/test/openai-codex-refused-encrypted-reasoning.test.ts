/**
 * Native Codex replays earlier turns' encrypted reasoning, and its WebSocket sessions are keyed by
 * account, so after a credential rotation the new account receives blobs another account minted.
 * The server refuses them; resending fails the same way. The request retries once as a full replay
 * without them, and the recovered turn records a floor so later requests omit the refused blobs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { streamOpenAICodexResponses } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import type {
	AssistantMessage,
	Context,
	FetchImpl,
	Message,
	OpenAIResponsesHistoryPayload,
} from "@oh-my-pi/pi-ai/types";
import * as piUtils from "@oh-my-pi/pi-utils";
import { createCodexModel } from "./helpers";

beforeEach(() => {
	vi.spyOn(piUtils, "getInstallId").mockReturnValue("00000000-0000-4000-8000-000000000001");
});

afterEach(() => {
	vi.restoreAllMocks();
});

const model = createCodexModel("gpt-6-sol-refusal", { preferWebsockets: false });

function token(accountId: string): string {
	const payload = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
		"utf8",
	).toBase64();
	return `aaa.${payload}.bbb`;
}

/** The fork's wording for a blob minted under another account, as OpenAI and gateways send it. */
const REFUSAL = JSON.stringify({
	error: {
		message: "The encrypted content for item rs_old could not be verified.",
		type: "invalid_request_error",
		code: "invalid_encrypted_content",
	},
});

function completedSse(blob: string): string {
	const events = [
		{
			type: "response.output_item.done",
			item: { type: "reasoning", id: `rs_${blob}`, summary: [], encrypted_content: blob },
		},
		{ type: "response.output_text.delta", delta: "Done." },
		{
			type: "response.output_item.done",
			item: {
				type: "message",
				id: `msg_${blob}`,
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: "Done.", annotations: [] }],
			},
		},
		{
			type: "response.completed",
			response: {
				status: "completed",
				usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } },
			},
		},
	];
	return `${events.map(event => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\n`;
}

function decodeBody(body: RequestInit["body"]): { input?: Array<Record<string, unknown>> } {
	const text =
		typeof body === "string"
			? body
			: body instanceof Uint8Array
				? new TextDecoder().decode(Bun.zstdDecompressSync(body))
				: undefined;
	if (text === undefined) throw new Error("expected a string or binary Codex request body");
	return JSON.parse(text);
}

/** Answers each `/responses` call with the next status, recording the encrypted blobs each request replayed. */
function scriptedFetch(statuses: number[], blobs: string[][], reply: string): FetchImpl {
	return (async (input: string | URL, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input.toString();
		if (!url.endsWith("/responses")) return new Response("not found", { status: 404 });
		const sent = decodeBody(init?.body).input ?? [];
		blobs.push(sent.flatMap(item => (typeof item.encrypted_content === "string" ? [item.encrypted_content] : [])));
		const status = statuses[blobs.length - 1] ?? 200;
		return status === 200
			? new Response(completedSse(reply), { status, headers: { "content-type": "text/event-stream" } })
			: new Response(REFUSAL, { status, headers: { "content-type": "application/json" } });
	}) as FetchImpl;
}

/** An earlier turn by this model, carrying the reasoning blob the credential that produced it minted. */
function earlierTurn(blob: string, credentialId?: number): AssistantMessage {
	return {
		credentialId,
		role: "assistant",
		content: [{ type: "text", text: "Earlier." }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		providerPayload: {
			type: "openaiResponsesHistory",
			provider: model.provider,
			dt: true,
			items: [
				{ type: "reasoning", id: `rs_${blob}`, summary: [], encrypted_content: blob },
				{
					type: "message",
					id: `msg_${blob}`,
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "Earlier.", annotations: [] }],
				},
			],
		},
		usage: {
			input: 5,
			output: 3,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 8,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1,
	};
}

describe("openai-codex refused encrypted reasoning", () => {
	it("replays once without the refused blobs, then keeps them out of later requests", async () => {
		const messages: Message[] = [
			{ role: "user", content: "First", timestamp: 0 },
			earlierTurn("old-account-blob"),
			{ role: "user", content: "Second", timestamp: 2 },
		];
		const blobs: string[][] = [];
		const recovered = await streamOpenAICodexResponses(
			model,
			{ systemPrompt: ["Test"], messages },
			{
				apiKey: token("acct-new"),
				fetch: scriptedFetch([400, 200], blobs, "new-account-blob"),
			},
		).result();

		expect(recovered.stopReason).toBe("stop");
		expect(blobs).toEqual([["old-account-blob"], []]);

		// The next turn replays the blob the new account minted, never the refused one.
		blobs.length = 0;
		const next: Context = {
			systemPrompt: ["Test"],
			messages: [...messages, recovered, { role: "user", content: "Third", timestamp: 3 }],
		};
		const following = await streamOpenAICodexResponses(model, next, {
			apiKey: token("acct-new"),
			fetch: scriptedFetch([200], blobs, "later-blob"),
		}).result();
		expect(following.stopReason).toBe("stop");
		expect(blobs).toEqual([["new-account-blob"]]);
	});

	it("surfaces a second refusal instead of retrying again", async () => {
		const blobs: string[][] = [];
		const result = await streamOpenAICodexResponses(
			model,
			{
				systemPrompt: ["Test"],
				messages: [
					{ role: "user", content: "First", timestamp: 0 },
					earlierTurn("old-account-blob"),
					{ role: "user", content: "Second", timestamp: 2 },
				],
			},
			{ apiKey: token("acct-new"), fetch: scriptedFetch([400, 400, 200], blobs, "unused") },
		).result();

		expect(result.stopReason).toBe("error");
		expect(blobs).toEqual([["old-account-blob"], []]);
	});

	// A turn whose reasoning only survives as a signature (no native payload) replays it too; the
	// floor must reach it as it reaches native items.
	it("omits a refused blob replayed from a reasoning signature after the floor", async () => {
		const signed: AssistantMessage = {
			...earlierTurn("unused", 1),
			providerPayload: undefined,
			content: [
				{
					type: "thinking",
					thinking: "",
					thinkingSignature: JSON.stringify({
						type: "reasoning",
						id: "rs_signed",
						summary: [],
						encrypted_content: "signed-old-blob",
					}),
				},
				{ type: "text", text: "Earlier." },
			],
		};
		const recovered: AssistantMessage = {
			...earlierTurn("recovered-blob", 2),
			providerPayload: {
				...(earlierTurn("recovered-blob", 2).providerPayload as OpenAIResponsesHistoryPayload),
				encryptedReasoningFloor: true,
			},
		};
		const blobs: string[][] = [];
		const result = await streamOpenAICodexResponses(
			model,
			{
				systemPrompt: ["Test"],
				messages: [
					{ role: "user", content: "First", timestamp: 0 },
					signed,
					{ role: "user", content: "Second", timestamp: 2 },
					recovered,
					{ role: "user", content: "Third", timestamp: 4 },
				],
			},
			{ apiKey: token("acct-new"), credentialId: 2, fetch: scriptedFetch([200], blobs, "next-blob") },
		).result();

		expect(result.stopReason).toBe("stop");
		expect(blobs).toEqual([["recovered-blob"]]);
	});

	// Mixed history: only the other account's reasoning was refused, so this account's own stays,
	// with the prefix cache it matches, across the retry and later turns while it serves.
	it("keeps the serving credential's own reasoning through a refusal and after it", async () => {
		const history: Message[] = [
			{ role: "user", content: "First", timestamp: 0 },
			earlierTurn("foreign-blob", 1),
			{ role: "user", content: "Second", timestamp: 2 },
			earlierTurn("own-blob", 2),
			{ role: "user", content: "Third", timestamp: 4 },
		];
		const blobs: string[][] = [];
		const recovered = await streamOpenAICodexResponses(
			model,
			{ systemPrompt: ["Test"], messages: history },
			{ apiKey: token("acct-new"), credentialId: 2, fetch: scriptedFetch([400, 200], blobs, "new-blob") },
		).result();
		expect(recovered.stopReason).toBe("stop");
		expect(blobs).toEqual([["foreign-blob", "own-blob"], ["own-blob"]]);

		const later = (credentialId: number) => {
			const sent: string[][] = [];
			const next = {
				systemPrompt: ["Test"],
				messages: [...history, recovered, { role: "user" as const, content: "Fourth", timestamp: 6 }],
			};
			return streamOpenAICodexResponses(model, next, {
				apiKey: token("acct-new"),
				credentialId,
				fetch: scriptedFetch([200], sent, "later-blob"),
			})
				.result()
				.then(() => sent);
		};
		expect(await later(2)).toEqual([["own-blob", "new-blob"]]);
		// Another credential serving later gets none of the reasoning from before the floor.
		expect(await later(3)).toEqual([["new-blob"]]);
	});

	it("drops all earlier reasoning when the refusal repeats without the other account's", async () => {
		const blobs: string[][] = [];
		const result = await streamOpenAICodexResponses(
			model,
			{
				systemPrompt: ["Test"],
				messages: [
					{ role: "user", content: "First", timestamp: 0 },
					earlierTurn("foreign-blob", 1),
					{ role: "user", content: "Second", timestamp: 2 },
					earlierTurn("own-blob", 2),
					{ role: "user", content: "Third", timestamp: 4 },
				],
			},
			{ apiKey: token("acct-new"), credentialId: 2, fetch: scriptedFetch([400, 400, 200], blobs, "new-blob") },
		).result();

		expect(result.stopReason).toBe("stop");
		expect(blobs).toEqual([["foreign-blob", "own-blob"], ["own-blob"], []]);
	});
});
