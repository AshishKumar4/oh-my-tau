import { resolveHarnessProfile } from "@oh-my-pi/pi-catalog/compat/harness";
import { describe, expect, test } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { buildTransformedCodexRequestBody } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import type { Context, Model, ModelSpec, Tool } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

function model<TApi extends "openai-responses" | "openai-codex-responses">(
	api: TApi,
	id = "gpt-5.4",
	supportsComputerUse?: boolean,
): Model<TApi> {
	return buildModel({
		id,
		name: id,
		api,
		provider: api === "openai-responses" ? "openai" : "openai-codex",
		baseUrl: api === "openai-responses" ? "https://api.openai.com/v1" : "https://chatgpt.com/backend-api",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400_000,
		maxTokens: 128_000,
		...(supportsComputerUse !== undefined ? { supportsComputerUse } : {}),
	} as ModelSpec<TApi>);
}

const computerTool: Tool = {
	name: "computer",
	description: "Control the host desktop",
	parameters: type({}),
	native: { type: "computer" },
};

describe("OpenAI GA computer contract", () => {
	const namespacedTools: Tool[] = [
		computerTool,
		{ name: "read", description: "read", parameters: type({ path: "string" }) },
		{
			name: "task",
			description: "delegate",
			parameters: type({ prompt: "string" }),
			namespace: { name: "collaboration", description: "Delegation" },
		},
	];

	interface AdditionalToolsSurface {
		type: string;
		role: string;
		tools: Array<{ type: string; name?: string; tools?: Array<{ type: string; name?: string }> }>;
	}

	async function codexToolSurface(profiled: Model<"openai-codex-responses">): Promise<AdditionalToolsSurface> {
		const context: Context = {
			messages: [{ role: "user", content: "capture the screen", timestamp: 1 }],
			tools: namespacedTools,
		};
		const body = await buildTransformedCodexRequestBody(profiled, context, { responsesLite: false });
		expect(body.tools).toBeUndefined();
		return JSON.parse(JSON.stringify(body.input?.[0])) as AdditionalToolsSurface;
	}

	test("keeps a codex-profile native computer opt-in beside the namespace groups", async () => {
		const astra = model("openai-codex-responses", "gpt-6-astra", true);
		expect(resolveHarnessProfile(astra)).toBe("codex");

		const surface = await codexToolSurface(astra);

		expect(surface).toMatchObject({ type: "additional_tools", role: "developer" });
		expect(surface.tools[0]).toEqual({ type: "computer" });
		expect(surface.tools.filter(entry => entry.type === "namespace").map(entry => entry.name)).toEqual([
			"functions",
			"collaboration",
		]);
		for (const group of surface.tools.filter(entry => entry.type === "namespace")) {
			expect(group.tools?.map(entry => entry.type)).not.toContain("computer");
		}
		expect(surface.tools.find(entry => entry.name === "functions")?.tools?.map(entry => entry.name)).toEqual([
			"read",
		]);
	});

	test("groups a codex-profile computer fallback inside the functions namespace", async () => {
		const astra = model("openai-codex-responses", "gpt-6-astra");
		expect(resolveHarnessProfile(astra)).toBe("codex");
		expect(astra.supportsComputerUse).toBe(false);

		const surface = await codexToolSurface(astra);

		expect(surface.tools.map(entry => entry.type)).toEqual(["namespace", "namespace"]);
		expect(surface.tools.find(entry => entry.name === "functions")?.tools).toMatchObject([
			{ type: "function", name: "computer" },
			{ type: "function", name: "read" },
		]);
		expect(surface.tools.find(entry => entry.name === "collaboration")?.tools).toMatchObject([
			{ type: "function", name: "task" },
		]);
	});
});
