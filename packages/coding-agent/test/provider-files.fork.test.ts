import { describe, expect, spyOn, test } from "bun:test";
import type { Api, Context, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ProviderFileCache } from "@oh-my-pi/pi-coding-agent/blob-broker/provider-file-types";
import { ProviderFileManager } from "@oh-my-pi/pi-coding-agent/blob-broker/provider-files";
import { TempDir } from "@oh-my-pi/pi-utils";

function testModel<TApi extends Api>(api: TApi, provider: string, baseUrl: string): Model<TApi> {
	return buildModel({
		id: `${provider}-vision-test`,
		name: `${provider} vision test`,
		api,
		provider,
		baseUrl,
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
	});
}

const anthropicModel = testModel("anthropic-messages", "anthropic", "https://api.anthropic.com");

describe("ProviderFileManager", () => {
	function contextWithRepeatedImage(): Context {
		return {
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "first" },
						{ type: "image", data: "AQID", mimeType: "image/png" },
					],
					timestamp: 1,
				},
				{
					role: "developer",
					content: [{ type: "image", data: "AQID", mimeType: "image/png" }],
					timestamp: 2,
				},
				{
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "screenshot",
					content: [{ type: "image", data: "AQID", mimeType: "image/png" }],
					isError: false,
					timestamp: 3,
				},
			],
		};
	}

	test("uploads with the workspace of the credential that resolved", async () => {
		using tempDir = TempDir.createSync("@omp-provider-file-workspace-");
		const cache = new ProviderFileCache(tempDir.join("provider-files.json"), { saveDebounceMs: 60_000 });
		const uploads: Headers[] = [];
		const anthropicFiles = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			uploads.push(new Headers(init?.headers));
			expect(String(input)).toBe("https://api.anthropic.com/v1/files");
			return Response.json({ id: "file_workspace", mime_type: "image/png", size_bytes: 3, expires_at: null });
		};
		using _fetch = spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(anthropicFiles, { preconnect: globalThis.fetch.preconnect }),
		);
		const manager = new ProviderFileManager(cache, async () => ({
			apiKey: "sk-ant-api03-POOLEDfilesKey0000000",
			credentialScope: { workspaceId: "wrkspc_01FILESworkspace" },
		}));

		await manager.decorateContext(contextWithRepeatedImage(), anthropicModel);

		expect(uploads.map(headers => [headers.get("x-api-key"), headers.get("anthropic-workspace-id")])).toEqual([
			["sk-ant-api03-POOLEDfilesKey0000000", "wrkspc_01FILESworkspace"],
		]);
	});
});
