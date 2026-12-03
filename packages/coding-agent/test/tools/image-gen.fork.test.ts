import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import { type Api, type FetchImpl, type Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomToolContext, CustomToolResult } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { imageGenTool } from "@oh-my-pi/pi-coding-agent/tools/image-gen";
import { hasFsCode, removeWithRetries, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const generatedImagePaths: string[] = [];
const PNG_DATA = Buffer.from("catalog-image").toString("base64");

afterAll(async () => {
	await Promise.all(generatedImagePaths.map(imagePath => removeWithRetries(imagePath)));
});

function catalogModel(provider: string, id: string, api: Api, kind: "chat" | "image" = "image"): Model<Api> {
	return buildModel({
		id,
		name: `${provider}/${id}`,
		api,
		provider,
		baseUrl: `https://${provider}.example/v1`,
		kind,
		reasoning: false,
		input: kind === "image" ? ["text", "image"] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
	});
}

function createRegistry(models: Model<Api>[], credentials: Record<string, string | undefined> = {}): ModelRegistry {
	const authStorage = createInMemoryAuthStorage();
	for (const model of models) {
		const credential = credentials[model.provider];
		if (credential !== undefined) authStorage.keys.setRuntime(model.provider, credential);
		else if (!(model.provider in credentials)) authStorage.keys.setRuntime(model.provider, `key-${model.provider}`);
	}
	const registry = new ModelRegistry(authStorage);
	registry.getAvailable = (kind = "chat") =>
		kind === "all" ? [...models] : models.filter(model => modelKind(model) === kind);
	registry.getAll = () => [...models];
	registry.find = (provider, modelId) => models.find(model => model.provider === provider && model.id === modelId);
	return registry;
}

function createContext(options: {
	models: Model<Api>[];
	settings: Settings;
	fetch: FetchImpl;
	activeModel?: Model<Api>;
	credentials?: Record<string, string | undefined>;
}): CustomToolContext {
	return {
		fetch: options.fetch,
		sessionManager: SessionManager.inMemory("/tmp"),
		modelRegistry: createRegistry(options.models, options.credentials),
		model: options.activeModel,
		settings: options.settings,
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
	};
}

function imageResponse(mediaType = "image/png"): Response {
	return new Response(JSON.stringify({ data: [{ b64_json: PNG_DATA, media_type: mediaType }] }), {
		status: 200,
		headers: { "content-type": "application/json" },
	});
}

function collectPaths(result: CustomToolResult<{ imagePaths: string[] }>): void {
	generatedImagePaths.push(...(result.details?.imagePaths ?? []));
}

describe("imageGenTool catalog routing", () => {
	afterEach(() => vi.restoreAllMocks());

	it("refuses a special image target before provider dispatch and still accepts a regular input", async () => {
		using directory = TempDir.createSync("@pi-image-file-guard-");
		const input = directory.join("input.png");
		await Bun.write(
			input,
			Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6ZQAAAABJRU5ErkJggg==",
				"base64",
			),
		);
		const stat = await fsPromises.stat(input);
		const fileKind = vi.spyOn(stat, "isFile").mockReturnValue(false);
		const fifoKind = vi.spyOn(stat, "isFIFO").mockReturnValue(true);
		const statCall = vi.spyOn(fsPromises, "stat").mockResolvedValue(stat);
		let requests = 0;
		const selected = catalogModel("openrouter", "guarded-image", "openrouter-images");
		const ctx = createContext({
			models: [selected],
			settings: Settings.isolated({ modelRoles: { image: "openrouter/guarded-image" } }),
			fetch: async () => {
				requests++;
				return imageResponse();
			},
		});
		try {
			await expect(
				imageGenTool.execute("refused", { subject: "edit", input: [{ path: input }] }, undefined, ctx),
			).rejects.toThrow("FIFO");
			expect(requests).toBe(0);
			statCall.mockRestore();
			fifoKind.mockRestore();
			fileKind.mockRestore();
			const result = await imageGenTool.execute(
				"regular",
				{ subject: "edit", input: [{ path: input }] },
				undefined,
				ctx,
			);
			collectPaths(result);
			expect(result.details?.model).toBe("guarded-image");
			expect(requests).toBe(1);
		} finally {
			statCall.mockRestore();
			fifoKind.mockRestore();
			fileKind.mockRestore();
			ctx.modelRegistry.authStorage.close();
		}
	});
	it.skipIf(process.platform === "win32")(
		"rejects a FIFO image input before reading or contacting the provider",
		async () => {
			// Real kernel FIFO I/O cannot be driven by fake timers; the race proves the async read rejects boundedly.
			const tempDir = TempDir.createSync("@omp-image-special-file-");
			const fifo = path.join(tempDir.path(), "input.png");
			try {
				expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
				let fetchCalls = 0;
				const model = catalogModel("deepinfra", "test-image", "openai-images");
				const ctx = createContext({
					models: [model],
					settings: Settings.isolated(),
					fetch: async () => {
						fetchCalls++;
						return imageResponse();
					},
				});
				const loading = imageGenTool
					.execute(
						"special-image",
						{ subject: "edit", model: "deepinfra/test-image", input: [{ path: fifo }] },
						undefined,
						ctx,
					)
					.then(
						() => undefined,
						error => error,
					);
				const outcome = await Promise.race([loading, Bun.sleep(1_500).then(() => "HUNG" as const)]);
				if (outcome === "HUNG") {
					try {
						fs.closeSync(fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
					} catch (error) {
						if (!hasFsCode(error, "ENXIO")) throw error;
					}
					await loading;
				}
				expect(outcome).toBeInstanceOf(Error);
				expect(outcome).toHaveProperty(
					"message",
					`Cannot load '${fifo}': it is a FIFO, not a regular file or directory.`,
				);
				expect(fetchCalls).toBe(0);
			} finally {
				tempDir.removeSync();
			}
		},
		10_000,
	);
});
