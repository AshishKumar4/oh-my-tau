import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { readModelCache, writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { fingerprintStaticModels } from "@oh-my-pi/pi-catalog/model-manager";
import * as catalogModels from "@oh-my-pi/pi-catalog/models";
import { mergeDiscoveredModel } from "@oh-my-pi/pi-coding-agent/config/model-patch";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

function fixtureModel(id = "merge-fixture"): Model<"openai-completions"> {
	return buildModel({
		id,
		name: "Merge fixture",
		api: "openai-completions",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 1024,
	});
}

describe("model merge reuse", () => {
	const tempDirs: TempDir[] = [];
	const authStorages: AuthStorage[] = [];
	const spies: Array<{ mockRestore: () => void }> = [];

	afterEach(async () => {
		for (const spy of spies.splice(0)) spy.mockRestore();
		for (const authStorage of authStorages.splice(0)) authStorage.close();
		await Promise.all(tempDirs.splice(0).map(tempDir => tempDir.remove()));
	});

	test("cached catalog reuse preserves explicit limits and refreshed model generations", async () => {
		using directory = TempDir.createSync("@model-merge-reuse-");
		const auth = createInMemoryAuthStorage();
		auth.keys.setRuntime("openai", "fixture-key");
		const existing = ["fallback", "explicit"].map(id => ({
			...fixtureModel(id),
			omitMaxOutputTokens: true,
			supportsTools: true,
		}));
		const bundled = spyOn(catalogModels, "getBundledModels").mockImplementation(provider =>
			provider === "openai" ? existing : [],
		);
		try {
			writeModelCache(
				"openai",
				Date.now(),
				[
					{ ...fixtureModel("fallback"), contextWindow: null, maxTokens: null },
					{
						...fixtureModel("explicit"),
						contextWindow: 4096,
						maxTokens: 512,
						omitMaxOutputTokens: false,
						supportsTools: false,
					},
				],
				false,
				fingerprintStaticModels(existing, { additive: true }),
				directory.join("models.db"),
			);
			const cached = readModelCache("openai", 60_000, Date.now, directory.join("models.db"));
			const explicit = cached?.models.find(model => model.id === "explicit");
			if (!explicit) throw new Error("Expected the cached explicit model");
			expect(mergeDiscoveredModel(explicit, fixtureModel("explicit"))).toBe(explicit);
			const registry = new ModelRegistry(auth, directory.join("models.yml"), { settings: Settings.isolated({}) });
			const before = registry.getAll().filter(model => model.provider === "openai");
			expect(registry.getAvailableForProviders(new Set(["openai"]))).toEqual(before);
			expect(registry.find("openai", "fallback")).toMatchObject({
				contextWindow: 8192,
				maxTokens: 1024,
				omitMaxOutputTokens: true,
				supportsTools: true,
			});
			expect(registry.find("openai", "explicit")).toMatchObject({
				contextWindow: 4096,
				maxTokens: 512,
				omitMaxOutputTokens: false,
				supportsTools: false,
			});
			expect(cached?.models[0]?.contextWindow).toBeNull();
			await Bun.write(
				directory.join("models.yml"),
				"providers:\n  openai:\n    modelOverrides:\n      explicit:\n        contextWindow: 2048\n",
			);
			await registry.refresh("offline");
			expect(registry.find("openai", "explicit")?.contextWindow).toBe(2048);
			expect(before.find(model => model.id === "explicit")?.contextWindow).toBe(4096);
			expect(
				registry.getAll().find(model => model.provider === "openai" && model.id === "explicit")?.contextWindow,
			).toBe(2048);
		} finally {
			bundled.mockRestore();
			auth.close();
		}
	});
});
