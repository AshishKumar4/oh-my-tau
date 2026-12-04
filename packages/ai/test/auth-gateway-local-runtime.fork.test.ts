import { describe, expect, test } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { GW_TOKEN, startGateway } from "./helpers/tai7";

const agy = getBundledModel("antigravity-cli", "gemini-4-carbon") as Model<Api>;
const other = createMockModel({ provider: "anthropic", id: "served-model" }) as Model<Api>;
const headers = { authorization: `Bearer ${GW_TOKEN}`, "content-type": "application/json" };

// Contract (Antigravity terms §6(b)): the gateway never serves agy, a local agent runtime on the
// host's own sign-in, as a raw model API: not in `/v1/models`, not on a chat route, whatever the
// host's resolver or model list returns.
describe("gateway and the local Antigravity runtime", () => {
	test("lists and serves other models but never antigravity-acp", async () => {
		await using gw = await startGateway({
			keys: { "antigravity-cli": "agy" },
			// A custom resolver that would hand back the agy model.
			resolveModel: id => [agy, other].find(model => id === `${model.provider}/${model.id}`),
			listModels: () => [agy, other],
		});
		const listed = (await (await fetch(`${gw.url}/v1/models`, { headers })).json()) as { data: { id: string }[] };
		expect(listed.data.map(row => row.id)).toEqual(["anthropic/served-model"]);

		for (const [route, body] of [
			[
				"/v1/chat/completions",
				{ model: "antigravity-cli/gemini-4-carbon", messages: [{ role: "user", content: "hi" }] },
			],
			[
				"/v1/messages",
				{ model: "antigravity-cli/gemini-4-carbon", max_tokens: 8, messages: [{ role: "user", content: "hi" }] },
			],
			["/v1/responses", { model: "antigravity-cli/gemini-4-carbon", input: "hi" }],
		] as const) {
			const response = await fetch(`${gw.url}${route}`, { method: "POST", headers, body: JSON.stringify(body) });
			expect({ route, status: response.status }).toEqual({ route, status: 404 });
		}
	});
});
