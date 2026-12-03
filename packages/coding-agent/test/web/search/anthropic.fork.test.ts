import { describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { searchAnthropic } from "@oh-my-pi/pi-coding-agent/web/search/providers/anthropic";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

function makeCaptureFetch(): {
	fetch: FetchImpl;
	body: () => Record<string, unknown> | undefined;
	url: () => string | undefined;
	headers: () => Headers | undefined;
} {
	let capturedBody: Record<string, unknown> | undefined;
	let capturedUrl: string | undefined;
	let capturedHeaders: Headers | undefined;
	const fetch: FetchImpl = async (input, init) => {
		capturedUrl = String(input);
		capturedHeaders = new Headers(init?.headers);
		const raw = init?.body;
		const text =
			typeof raw === "string" ? raw : raw instanceof Uint8Array ? new TextDecoder().decode(raw) : String(raw);
		capturedBody = JSON.parse(text);
		return new Response(
			JSON.stringify({
				id: "msg_test",
				model: "claude-haiku-4-5",
				content: [],
				usage: { input_tokens: 1, output_tokens: 2 },
			}),
			{ status: 200, headers: { "Content-Type": "application/json" } },
		);
	};
	return {
		fetch,
		body: () => capturedBody,
		url: () => capturedUrl,
		headers: () => capturedHeaders,
	};
}

describe("Anthropic search request body", () => {
	it("names a pooled key's stored workspace on the official endpoint", async () => {
		const authStorage = createInMemoryAuthStorage();
		await authStorage.credentials.addApiKey("anthropic", "sk-ant-api03-POOLEDsearchKey000000", {
			workspaceId: "wrkspc_01SEARCHworkspace",
		});
		const modelRegistry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
		const model = buildModel({
			id: "claude-haiku-4-5",
			name: "Claude Haiku 4.5",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 16_384,
		});
		try {
			const cap = makeCaptureFetch();
			await searchAnthropic({
				query: "workspace scoped search",
				systemPrompt: "Use web search.",
				sessionId: "session-workspace",
				authStorage,
				modelRegistry,
				model,
				fetch: cap.fetch,
			});

			expect(cap.headers()?.get("x-api-key")).toBe("sk-ant-api03-POOLEDsearchKey000000");
			expect(cap.headers()?.get("anthropic-workspace-id")).toBe("wrkspc_01SEARCHworkspace");
		} finally {
			authStorage.close();
		}
	});

	it("names the stored workspace of a search key that is also a pooled key", async () => {
		const authStorage = createInMemoryAuthStorage();
		await authStorage.credentials.addApiKey("anthropic", "sk-ant-api03-SEARCHoverrideKey00000", {
			workspaceId: "wrkspc_01OVERRIDEworkspace",
		});
		const modelRegistry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
		const model = buildModel({
			id: "claude-haiku-4-5",
			name: "Claude Haiku 4.5",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 16_384,
		});
		const previous = Bun.env.ANTHROPIC_SEARCH_API_KEY;
		Bun.env.ANTHROPIC_SEARCH_API_KEY = "sk-ant-api03-SEARCHoverrideKey00000";
		try {
			const cap = makeCaptureFetch();
			await searchAnthropic({
				query: "override search",
				systemPrompt: "Use web search.",
				sessionId: "session-override",
				authStorage,
				modelRegistry,
				model,
				fetch: cap.fetch,
			});

			expect(cap.headers()?.get("x-api-key")).toBe("sk-ant-api03-SEARCHoverrideKey00000");
			expect(cap.headers()?.get("anthropic-workspace-id")).toBe("wrkspc_01OVERRIDEworkspace");
		} finally {
			if (previous === undefined) delete Bun.env.ANTHROPIC_SEARCH_API_KEY;
			else Bun.env.ANTHROPIC_SEARCH_API_KEY = previous;
			authStorage.close();
		}
	});
});
