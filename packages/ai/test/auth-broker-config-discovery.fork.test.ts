import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { loadAuthAccountPolicyConfig } from "@oh-my-pi/pi-ai/auth-broker";
import { type AuthAccountPolicies, DEFAULT_USAGE_RESERVE_PCT } from "@oh-my-pi/pi-ai/auth-storage";
import { removeWithRetries } from "../../utils/src/temp";

describe("resolveAuthBrokerConfig config discovery", () => {
	let agentDir = "";

	beforeEach(async () => {
		agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-auth-broker-config-"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		if (agentDir) {
			await removeWithRetries(agentDir);
			agentDir = "";
		}
	});

	test("loads account policy config with the configured or default global reserve and pool order", async () => {
		const accountPolicies = [
			{
				provider: "anthropic",
				account: { email: "policy@example.com" },
				reservePct: 25,
				reclaimAbovePct: 60,
			},
		] satisfies AuthAccountPolicies;
		await Bun.write(
			path.join(agentDir, "config.yml"),
			[
				"auth:",
				`  accountPolicies: ${JSON.stringify(accountPolicies)}`,
				"  poolOrder:",
				"    anthropic: api-keys-first",
				"retry:",
				"  usageReservePct: 17",
				"",
			].join("\n"),
		);

		await expect(loadAuthAccountPolicyConfig({ agentDir })).resolves.toEqual({
			accountPolicies,
			defaultReservePct: 17,
			poolOrders: { anthropic: "api-keys-first" },
		});

		await Bun.write(path.join(agentDir, "config.yml"), "auth: {}\n");
		await expect(loadAuthAccountPolicyConfig({ agentDir })).resolves.toEqual({
			accountPolicies: [],
			defaultReservePct: DEFAULT_USAGE_RESERVE_PCT,
			poolOrders: {},
		});

		await Bun.write(path.join(agentDir, "config.yml"), "auth:\n  poolOrder:\n    anthropic: keys-first\n");
		await expect(loadAuthAccountPolicyConfig({ agentDir })).rejects.toThrow(
			"auth.poolOrder.anthropic must be one of subscription-first, api-keys-first",
		);
	});
});
