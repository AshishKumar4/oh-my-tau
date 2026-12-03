import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type AuthCredential, AuthStorage, type OAuthCredential, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { CREDENTIAL_FAMILY_HOLD_PREFIX } from "@oh-my-pi/pi-ai/auth/types";
import type { UsageProvider } from "@oh-my-pi/pi-ai/usage";
import { removeWithRetries } from "../../utils/src/temp";

const PROVIDER = "anthropic";
const FUTURE_BLOCK_MS = 1_899_999_999_000;
const FABLE = "claude-fable-5";

function oauthCredential(suffix: string): OAuthCredential {
	return {
		type: "oauth",
		access: `access-${suffix}`,
		refresh: `refresh-${suffix}`,
		expires: Date.now() + 3_600_000,
		accountId: `account-${suffix}`,
		email: `${suffix}@example.com`,
	};
}

/** Every account reports a fresh, barely used five-hour window. */
const healthyUsage: UsageProvider = {
	id: PROVIDER,
	fetchUsage: async () => ({
		provider: PROVIDER,
		fetchedAt: Date.now(),
		limits: [
			{
				id: "anthropic:5h",
				label: "5h",
				scope: { provider: PROVIDER, windowId: "5h", shared: true },
				window: { id: "5h", label: "5h", resetsAt: Date.now() + 3_600_000 },
				amount: { usedFraction: 0.1, unit: "percent" },
				status: "ok",
			},
		],
	}),
};

// Contract: a model-family hold (`hold:family:<family>`) takes an account out of every path that
// judges it for that model, as request selection does: usage health and rotation siblings too.
describe("model-family holds beyond request selection", () => {
	let dir: string;
	const storages: AuthStorage[] = [];

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "auth-family-holds-"));
	});

	afterEach(async () => {
		for (const storage of storages.splice(0)) storage.close();
		await removeWithRetries(dir);
	});

	async function open(credentials: AuthCredential[]) {
		const store = await SqliteAuthCredentialStore.open(path.join(dir, "agent.db"));
		const storage = new AuthStorage(store, { usageProviderResolver: () => healthyUsage });
		storages.push(storage);
		await storage.credentials.set(PROVIDER, credentials);
		const rows = store.listAuthCredentials(PROVIDER);
		const holdForFable = (index: number): void => {
			const row = rows[index];
			if (!row) throw new Error(`Missing credential ${index}`);
			storage.blocks.upsert({
				credentialId: row.id,
				providerKey: `${PROVIDER}:${row.credential.type}`,
				blockScope: `${CREDENTIAL_FAMILY_HOLD_PREFIX}fable`,
				blockedUntilMs: FUTURE_BLOCK_MS,
			});
		};
		return { storage, holdForFable };
	}

	it("reports a pool held whole for the model as unavailable, without probing it", async () => {
		const { storage, holdForFable } = await open([oauthCredential("one"), oauthCredential("two")]);
		holdForFable(0);
		holdForFable(1);

		expect(await storage.keys.get(PROVIDER, "session", { modelId: FABLE })).toBeUndefined();
		expect(await storage.health.model(PROVIDER, { modelId: FABLE, reserveFraction: 0.1 })).toEqual({
			state: "depleted",
			accounts: [],
		});
		// Another family still reads the accounts' own usage.
		const opus = await storage.health.model(PROVIDER, { modelId: "claude-opus-5-5", reserveFraction: 0.1 });
		expect(opus.state).toBe("healthy");
		expect(opus.accounts).toHaveLength(2);
	});

	it("counts only the accounts selection may serve for the model", async () => {
		const { storage, holdForFable } = await open([oauthCredential("held"), oauthCredential("free")]);
		holdForFable(0);

		const health = await storage.health.model(PROVIDER, { modelId: FABLE, reserveFraction: 0.1 });
		expect(health.state).toBe("healthy");
		expect(health.accounts).toHaveLength(1);
	});

	it("rotates a spent pooled key to an unheld account when the only listed one is held", async () => {
		const { storage, holdForFable } = await open([
			oauthCredential("listed"),
			oauthCredential("unlisted"),
			{ type: "api_key", key: "paid-key", source: "login" },
		]);
		holdForFable(0);
		// Selection drops the held listed account before applying the model's account list, so the
		// entitlement filter does not engage and the unlisted account serves.
		expect(await storage.keys.get(PROVIDER, "selection", { modelId: FABLE, accountIds: ["account-listed"] })).toBe(
			"access-unlisted",
		);

		const mark = await storage.limits.markReached(PROVIDER, "spent", {
			apiKey: "paid-key",
			modelId: FABLE,
			accountIds: ["account-listed"],
			retryAfterMs: 60_000,
		});
		expect(mark.switched).toBe(true);
	});
});
