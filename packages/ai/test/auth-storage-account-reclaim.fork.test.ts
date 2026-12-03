import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type AuthAccountPolicies, AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth/types";
import type { UsageLimit, UsageProvider, UsageReport } from "@oh-my-pi/pi-ai/usage";

// Running sessions with a warm automatic pin and `reclaimAbovePct` on the
// preferred account. The clock advances in short steps so Anthropic pins stay
// warm (idle < 1 h); without reclaim they would stay on the backup.

const MIN = 60_000;
const HOUR = 60 * MIN;
const WEEK = 7 * 24 * HOUR;

type Provider = "anthropic" | "openai-codex";

function limit(provider: Provider, windowId: "5h" | "7d", used: number, resetsAt: number): UsageLimit {
	return {
		// Codex's strategy finds its windows by the `primary`/`secondary` id suffix.
		id: `${provider}:${provider === "openai-codex" ? (windowId === "5h" ? "primary" : "secondary") : windowId}`,
		label: windowId,
		scope: { provider, windowId, shared: true },
		window: { id: windowId, label: windowId, durationMs: windowId === "5h" ? 5 * HOUR : WEEK, resetsAt },
		amount: {
			unit: "percent",
			used: used * 100,
			limit: 100,
			remaining: 100 - used * 100,
			usedFraction: used,
			remainingFraction: 1 - used,
		},
		status: used >= 1 ? "exhausted" : used >= 0.9 ? "warning" : "ok",
	};
}

let tempDir = "";
let store: SqliteAuthCredentialStore | null = null;
const usage = new Map<string, UsageReport>();
const base = Date.now();
let clock = 0;

/** Report for `accountId` with its 5h window at `fiveUsed` and weekly window at `weekUsed`. */
function setUsage(provider: Provider, accountId: string, fiveUsed: number, weekUsed: number): void {
	const exhausted = fiveUsed >= 1 || weekUsed >= 1;
	usage.set(accountId, {
		provider,
		fetchedAt: Date.now(),
		limits: [
			limit(provider, "5h", fiveUsed, Date.now() + 3 * HOUR),
			limit(provider, "7d", weekUsed, Date.now() + 5 * 24 * HOUR),
		],
		metadata: {
			accountId,
			...(provider === "openai-codex" ? { allowed: !exhausted, limitReached: exhausted } : {}),
		},
	});
}

async function setup(provider: Provider, policies: AuthAccountPolicies, accounts: string[]): Promise<AuthStorage> {
	if (!store) throw new Error("test setup failed");
	const usageProvider: UsageProvider = {
		id: provider,
		async fetchUsage(params) {
			const id = params.credential.accountId;
			return id ? (usage.get(id) ?? null) : null;
		},
	};
	const auth = new AuthStorage(store, {
		usageProviderResolver: p => (p === provider ? usageProvider : undefined),
		accountPolicies: policies,
	});
	await auth.credentials.set(
		provider,
		accounts.map(accountId => {
			const credential: OAuthCredentials = {
				access: `access-${accountId}`,
				refresh: `refresh-${accountId}`,
				expires: Date.now() + WEEK,
				accountId,
				email: `${accountId}@example.com`,
			};
			return { type: "oauth" as const, ...credential };
		}),
	);
	return auth;
}

async function advance(auth: AuthStorage, provider: Provider, ms: number): Promise<void> {
	clock += ms;
	await auth.usage.invalidate(provider);
}

beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-account-reclaim-"));
	store = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
	usage.clear();
	clock = 0;
	vi.spyOn(Date, "now").mockImplementation(() => base + clock);
	vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, all) => {
		const credential = all[provider] as OAuthCredentials | undefined;
		return credential?.accountId ? { apiKey: `api-${credential.accountId}`, newCredentials: credential } : null;
	});
});

afterEach(async () => {
	vi.restoreAllMocks();
	store?.close();
	store = null;
	await fs.rm(tempDir, { recursive: true, force: true });
});

describe("accountPolicies reclaimAbovePct", () => {
	const A = "anthropic" as const;

	test("an account outside the request's entitlement never evicts a warm pin", async () => {
		const auth = await setup(
			A,
			[
				{ provider: A, account: { accountId: "b" }, priority: 20, reclaimAbovePct: 40 },
				{ provider: A, account: { accountId: "a" }, priority: 10 },
				{ provider: A, account: { accountId: "c" }, priority: 10, reservePct: 15 },
			],
			["a", "b", "c"],
		);
		const entitled = { accountIds: ["a", "c"] };
		// C starts inside its reserve, so S1 lands on A.
		setUsage(A, "a", 0.3, 0.3);
		setUsage(A, "b", 0.1, 0.1);
		setUsage(A, "c", 0.9, 0.2);
		expect((await auth.keys.get(A, "S1", entitled))?.replace(/^api-/, "")).toBe("a");
		// C recovers and ranks ahead of A; B, which the request may not use, qualifies to reclaim.
		await advance(auth, A, 10 * MIN);
		setUsage(A, "c", 0.05, 0.05);
		expect((await auth.keys.get(A, "S1", entitled))?.replace(/^api-/, "")).toBe("a");
	});
});
