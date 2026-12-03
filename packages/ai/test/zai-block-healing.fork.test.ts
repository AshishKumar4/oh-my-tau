import { afterEach, describe, expect, it } from "bun:test";
import { type AuthCredentialStore, AuthStorage, type StoredAuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import type { UsageLimit, UsageProvider, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { zaiRankingStrategy } from "@oh-my-pi/pi-ai/usage/zai";

function creditLimit(windowId: string, fraction: number): UsageLimit {
	return {
		id: `zai:credits:${windowId}`,
		label: `${windowId} credits`,
		scope: { provider: "zai", shared: true, windowId },
		window: { id: windowId, label: windowId, resetsAt: Date.now() + 4 * 24 * 60 * 60_000 },
		amount: { usedFraction: fraction, unit: "credits" },
		status: fraction >= 1 ? "exhausted" : "ok",
	};
}

function report(weeklyFraction: number, fetchedAt = Date.now()): UsageReport {
	return {
		provider: "zai",
		fetchedAt,
		limits: [creditLimit("5h", 0.032), creditLimit("1w", weeklyFraction)],
		metadata: { accountId: "account-1" },
	};
}

describe("ZAI usage-block healing", () => {
	const storages: AuthStorage[] = [];
	afterEach(() => {
		for (const storage of storages) storage.close();
		storages.length = 0;
	});

	it("does not let a healthy pooled key's report heal a blocked identity-less subscription", async () => {
		// An OAuth row with no account identity, blocked on exhausted credits, and a
		// pooled API key whose own report is healthy.
		const rows: StoredAuthCredential[] = [
			{
				id: 1,
				provider: "zai",
				credential: {
					type: "oauth",
					access: "zai-access",
					refresh: "zai-refresh",
					expires: Date.now() + 3_600_000,
				},
				disabledCause: null,
			},
			{
				id: 2,
				provider: "zai",
				credential: { type: "api_key", key: "zai-key", source: "login" },
				disabledCause: null,
			},
		];
		const blocks = new Map([["1:zai:oauth:", Date.now() + 4 * 24 * 60 * 60_000]]);
		const store: AuthCredentialStore = {
			close() {},
			listAuthCredentials: provider => (provider === undefined || provider === "zai" ? rows : []),
			updateAuthCredential() {},
			async deleteAuthCredential() {
				return false;
			},
			tryDisableAuthCredentialIfMatches: () => false,
			replaceAuthCredentials: async () => rows,
			upsertAuthCredential: async () => rows,
			async deleteAuthCredentials() {},
			getCredentialBlock: (id, providerKey, blockScope) => blocks.get(`${id}:${providerKey}:${blockScope}`),
			upsertCredentialBlock: block => {
				blocks.set(`${block.credentialId}:${block.providerKey}:${block.blockScope}`, block.blockedUntilMs);
			},
			deleteCredentialBlock: (id, providerKey, blockScope) => {
				blocks.delete(`${id}:${providerKey}:${blockScope}`);
			},
			getCache: () => null,
			setCache() {},
			cleanExpiredCache() {},
		};
		const usageProvider: UsageProvider = {
			id: "zai",
			fetchUsage: async params => (params.credential.type === "api_key" ? report(0.013) : report(1)),
		};
		const storage = new AuthStorage(store, {
			usageProviderResolver: provider => (provider === "zai" ? usageProvider : undefined),
			rankingStrategyResolver: provider => (provider === "zai" ? zaiRankingStrategy : undefined),
			configValueResolver: async value => value,
		});
		storages.push(storage);
		await storage.credentials.reload();

		await storage.health.model("zai", { modelId: "glm-5.3", reserveFraction: 0.1 });

		expect(blocks.has("1:zai:oauth:")).toBe(true);
	});
});
