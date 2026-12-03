import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseCodexRateLimitHeaders } from "@oh-my-pi/pi-ai";
import { type AuthCredentialStore, AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import type { AuthCredential } from "@oh-my-pi/pi-ai/auth/types";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth/types";
import type { UsageLimit, UsageProvider, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { removeWithRetries } from "../../utils/src/temp";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

const FIVE_HOUR_MS = 5 * HOUR_MS;
const STALE_BLOCK_GUARD_MS = 5 * 60_000 + 1;

function insertLegacyCodexSharedBlock(
	db: Database,
	credentialId: number,
	blockedUntilMs: number,
	updatedAtSec = Math.floor(Date.now() / 1000),
): void {
	db.prepare(
		"INSERT INTO auth_credential_blocks (credential_id, provider_key, block_scope, blocked_until_ms, updated_at) VALUES (?, ?, 'shared', ?, ?)",
	).run(credentialId, "openai-codex:oauth", blockedUntilMs, updatedAtSec);
}

function readLegacyCodexSharedBlock(db: Database, credentialId: number): number | undefined {
	const row = db
		.prepare(
			"SELECT blocked_until_ms FROM auth_credential_blocks WHERE credential_id = ? AND provider_key = 'openai-codex:oauth' AND block_scope = 'shared' AND blocked_until_ms > ?",
		)
		.get(credentialId, Date.now()) as { blocked_until_ms?: number } | undefined;
	return row?.blocked_until_ms;
}

type UsageWindowSpec = {
	usedFraction: number;
	resetInMs: number;
};

type UsageWindowConfig = {
	windowId: string;
	windowLabel: string;
	durationMs: number;
};

type CodexUsageMetadata = {
	accountId?: string;
	allowed?: boolean;
	limitReached?: boolean;
	planType?: string;
	email?: string;
};

function createLimit(args: {
	key: "primary" | "secondary";
	windowId: string;
	windowLabel: string;
	durationMs: number;
	usedFraction: number;
	resetInMs: number;
}): UsageLimit {
	const clamped = Math.min(Math.max(args.usedFraction, 0), 1);
	const used = clamped * 100;
	return {
		id: `openai-codex:${args.key}`,
		label: args.windowLabel,
		scope: {
			provider: "openai-codex",
			windowId: args.windowId,
			shared: true,
		},
		window: {
			id: args.windowId,
			label: args.windowLabel,
			durationMs: args.durationMs,
			resetsAt: Date.now() + args.resetInMs,
		},
		amount: {
			unit: "percent",
			used,
			limit: 100,
			remaining: 100 - used,
			usedFraction: clamped,
			remainingFraction: Math.max(0, 1 - clamped),
		},
		status: clamped >= 1 ? "exhausted" : clamped >= 0.9 ? "warning" : "ok",
	};
}

function createCodexUsageReport(args: {
	accountId: string;
	primary: UsageWindowSpec;
	secondary: UsageWindowSpec;
	primaryWindow?: UsageWindowConfig;
	secondaryWindow?: UsageWindowConfig;
	metadata?: CodexUsageMetadata;
}): UsageReport {
	const primaryWindow = args.primaryWindow ?? { windowId: "1h", windowLabel: "1 Hour", durationMs: HOUR_MS };
	const secondaryWindow = args.secondaryWindow ?? { windowId: "7d", windowLabel: "7 Day", durationMs: WEEK_MS };
	return {
		provider: "openai-codex",
		fetchedAt: Date.now(),
		limits: [
			createLimit({
				key: "primary",
				windowId: primaryWindow.windowId,
				windowLabel: primaryWindow.windowLabel,
				durationMs: primaryWindow.durationMs,
				usedFraction: args.primary.usedFraction,
				resetInMs: args.primary.resetInMs,
			}),
			createLimit({
				key: "secondary",
				windowId: secondaryWindow.windowId,
				windowLabel: secondaryWindow.windowLabel,
				durationMs: secondaryWindow.durationMs,
				usedFraction: args.secondary.usedFraction,
				resetInMs: args.secondary.resetInMs,
			}),
		],
		metadata: { accountId: args.accountId, ...args.metadata },
	};
}
function addSparkUsage(
	report: UsageReport,
	primaryUsedFraction: number,
	secondaryUsedFraction: number,
	meterState: { allowed: boolean; limitReached: boolean } = {
		allowed: primaryUsedFraction < 1 && secondaryUsedFraction < 1,
		limitReached: primaryUsedFraction >= 1 || secondaryUsedFraction >= 1,
	},
): UsageReport {
	const makeSparkLimit = (key: "primary" | "secondary", usedFraction: number): UsageLimit => {
		const limit = createLimit({
			key,
			windowId: key === "primary" ? "5h" : "7d",
			windowLabel: key === "primary" ? "5 Hours (Spark)" : "7 Days (Spark)",
			durationMs: key === "primary" ? FIVE_HOUR_MS : WEEK_MS,
			usedFraction,
			resetInMs: key === "primary" ? FIVE_HOUR_MS : WEEK_MS,
		});
		return {
			...limit,
			id: `openai-codex:spark:${key}`,
			scope: {
				provider: "openai-codex",
				windowId: limit.scope.windowId,
				tier: "spark",
				modelId: "gpt-5.3-codex-spark",
			},
		};
	};
	return {
		...report,
		limits: [
			...report.limits,
			makeSparkLimit("primary", primaryUsedFraction),
			makeSparkLimit("secondary", secondaryUsedFraction),
		],
		metadata: {
			...report.metadata,
			meterStates: {
				...(report.metadata?.meterStates as Record<string, unknown> | undefined),
				chat: {
					allowed: report.metadata?.allowed,
					limitReached: report.metadata?.limitReached,
				},
				spark: meterState,
			},
		},
	};
}

function createCredential(accountId: string, email: string): OAuthCredentials {
	return {
		access: `access-${accountId}`,
		refresh: `refresh-${accountId}`,
		expires: Date.now() + WEEK_MS,
		accountId,
		email,
	};
}

async function countApiKeySelections(
	authStorage: AuthStorage,
	provider: string,
	sessionPrefix: string,
	samples = 150,
	modelId?: string,
): Promise<Map<string, number>> {
	const counts = new Map<string, number>();
	for (let index = 0; index < samples; index += 1) {
		const apiKey = await authStorage.keys.get(
			provider,
			`${sessionPrefix}-${index}`,
			modelId === undefined ? undefined : { modelId },
		);
		if (!apiKey) continue;
		counts.set(apiKey, (counts.get(apiKey) ?? 0) + 1);
	}
	return counts;
}

function countFor(counts: Map<string, number>, apiKey: string): number {
	return counts.get(apiKey) ?? 0;
}

test("reserve-boundary routing respects priority, explicit pins, and manual holds", async () => {
	const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-reserve-boundary-"));
	const usedPercentByAccount = new Map([
		["acct-boundary", 70],
		["acct-above", 69.999999],
		["acct-sibling", 50],
	]);
	const usageFetch: typeof fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const url = new URL(input instanceof Request ? input.url : input.toString());
			if (url.pathname !== "/backend-api/wham/usage") return new Response(null, { status: 404 });
			const accountId = new Headers(init?.headers).get("ChatGPT-Account-Id");
			const usedPercent = accountId ? usedPercentByAccount.get(accountId) : undefined;
			if (usedPercent === undefined) return new Response(null, { status: 503 });
			return Response.json({
				plan_type: "plus",
				rate_limit: {
					allowed: true,
					limit_reached: false,
					primary_window: { used_percent: 10, limit_window_seconds: 18_000, reset_after_seconds: 18_000 },
					secondary_window: {
						used_percent: usedPercent,
						limit_window_seconds: 604_800,
						reset_after_seconds: 604_800,
					},
				},
			});
		},
		{ preconnect: fetch.preconnect },
	);
	let storage: AuthStorage | undefined;
	try {
		storage = await AuthStorage.create(path.join(tempDir, "agent.db"), {
			usageFetch,
			defaultReservePct: 30,
			accountPolicies: [
				{ provider: "openai-codex", account: { accountId: "acct-boundary" }, priority: 100 },
				{ provider: "openai-codex", account: { accountId: "acct-above" }, priority: 50, reservePct: 30 },
				{ provider: "openai-codex", account: { accountId: "acct-sibling" }, priority: 20, reservePct: 0 },
			],
		});
		await storage.credentials.set("openai-codex", [
			{ type: "oauth", ...createCredential("acct-boundary", "boundary@example.test") },
			{ type: "oauth", ...createCredential("acct-above", "above@example.test") },
			{ type: "oauth", ...createCredential("acct-sibling", "sibling@example.test") },
		]);
		expect(await storage.keys.get("openai-codex", "boundary-new-session")).toBe("access-acct-above");
		const health = await storage.health.model("openai-codex", { reserveFraction: 0.3 });
		expect(health.accounts.map(account => account.state)).toEqual(["reserve", "healthy", "healthy"]);

		const accounts = storage.oauth.accounts("openai-codex");
		const boundary = accounts.find(account => account.accountId === "acct-boundary");
		const above = accounts.find(account => account.accountId === "acct-above");
		const sibling = accounts.find(account => account.accountId === "acct-sibling");
		if (!boundary || !above || !sibling) throw new Error("expected all reserve accounts");
		storage.holdCredential("openai-codex", above.credentialId);
		expect(await storage.keys.get("openai-codex", "boundary-with-held-sibling")).toBe("access-acct-sibling");
		expect(storage.sessions.pin("openai-codex", "boundary-explicit-pin", boundary.credentialId)).toBe(true);
		expect(await storage.keys.get("openai-codex", "boundary-explicit-pin")).toBe("access-acct-boundary");

		storage.holdCredential("openai-codex", boundary.credentialId);
		expect(storage.oauth.identity("openai-codex", "boundary-explicit-pin")?.accountId).toBe("acct-sibling");
		expect(
			storage.oauth
				.accounts("openai-codex", "boundary-explicit-pin")
				.find(account => account.accountId === "acct-boundary")?.active,
		).toBe(false);
		expect(storage.sessions.pin("openai-codex", "boundary-held-pin", boundary.credentialId)).toBe(false);
		expect((await storage.oauth.accessById("openai-codex", boundary.credentialId))?.ok).toBe(false);
		expect(await storage.keys.get("openai-codex", "boundary-explicit-pin")).toBe("access-acct-sibling");
		storage.holdCredential("openai-codex", sibling.credentialId);
		expect(await storage.oauth.access("openai-codex", "boundary-all-held")).toBeUndefined();

		storage.releaseCredential("openai-codex", boundary.credentialId);
		expect(await storage.keys.get("openai-codex", "boundary-last-resort")).toBe("access-acct-boundary");
		storage.releaseCredential("openai-codex", above.credentialId);
		expect(await storage.keys.get("openai-codex", "boundary-released-sibling")).toBe("access-acct-above");
	} finally {
		storage?.close();
		await removeWithRetries(tempDir);
	}
});

function expectExclusivePreference(counts: Map<string, number>, preferred: string, fallback: string): void {
	expect(countFor(counts, preferred)).toBeGreaterThan(0);
	expect(countFor(counts, fallback)).toBe(0);
}

describe("AuthStorage codex oauth ranking", () => {
	// Set only by the reopen-persistence test, which needs a real file.
	let tempDir = "";
	let db: Database;
	let store: AuthCredentialStore | null = null;
	let authStorage: AuthStorage | null = null;
	const usageByAccount = new Map<string, UsageReport>();

	const usageProvider: UsageProvider = {
		id: "openai-codex",
		parseRateLimitHeaders: parseCodexRateLimitHeaders,
		async fetchUsage(params) {
			const accountId = params.credential.accountId;
			if (!accountId) return null;
			return usageByAccount.get(accountId) ?? null;
		},
	};

	beforeEach(async () => {
		db = new Database(":memory:");
		store = new SqliteAuthCredentialStore(db);
		authStorage = new AuthStorage(store, {
			usageProviderResolver: provider => (provider === "openai-codex" ? usageProvider : undefined),
		});
		usageByAccount.clear();
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (_provider, credentials) => {
			const credential = credentials["openai-codex"] as OAuthCredentials | undefined;
			if (!credential?.accountId) return null;
			return {
				apiKey: `api-${credential.accountId}`,
				newCredentials: credential,
			};
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		store?.close();
		store = null;
		authStorage = null;
		if (tempDir) {
			await removeWithRetries(tempDir);
			tempDir = "";
		}
	});

	test.each([
		{ reservePct: 30, usedFraction: 0.7, inReserve: true },
		{ reservePct: 30, usedFraction: 0.69, inReserve: false },
	])(
		"treats $usedFraction used against a $reservePct% reserve as inReserve=$inReserve",
		async ({ reservePct, usedFraction, inReserve }) => {
			if (!store) throw new Error("test setup failed");
			authStorage = new AuthStorage(store, {
				usageProviderResolver: provider => (provider === "openai-codex" ? usageProvider : undefined),
				accountPolicies: [
					{ provider: "openai-codex", account: { email: "protected@example.com" }, priority: 100, reservePct },
					{ provider: "openai-codex", account: { email: "drain@example.com" }, priority: 10, reservePct: 0 },
				],
			});
			await authStorage.credentials.set("openai-codex", [
				{ type: "oauth", ...createCredential("acct-protected", "protected@example.com") },
				{ type: "oauth", ...createCredential("acct-drain", "drain@example.com") },
			]);
			usageByAccount.set(
				"acct-protected",
				createCodexUsageReport({
					accountId: "acct-protected",
					primary: { usedFraction: 0.1, resetInMs: HOUR_MS },
					secondary: { usedFraction, resetInMs: WEEK_MS },
				}),
			);
			usageByAccount.set(
				"acct-drain",
				createCodexUsageReport({
					accountId: "acct-drain",
					primary: { usedFraction: 0.1, resetInMs: HOUR_MS },
					secondary: { usedFraction: 0.5, resetInMs: WEEK_MS },
				}),
			);

			const counts = await countApiKeySelections(authStorage, "openai-codex", `reserve-boundary-${reservePct}`);
			const health = await authStorage.health.model("openai-codex", { reserveFraction: 0 });

			if (inReserve) expectExclusivePreference(counts, "api-acct-drain", "api-acct-protected");
			else expectExclusivePreference(counts, "api-acct-protected", "api-acct-drain");
			expect(health.accounts.map(account => account.state)).toEqual([inReserve ? "reserve" : "healthy", "healthy"]);
		},
	);

	test.each([false, true])(
		"honors a blocked explicit pin after preflight reorder=%s without dispensing a held account",
		async reorder => {
			if (!authStorage || !store) throw new Error("test setup failed");
			const storage = authStorage;
			await storage.credentials.set("openai-codex", [
				{ type: "oauth", ...createCredential("acct-a", "a@example.com") },
				{ type: "oauth", ...createCredential("acct-b", "b@example.com") },
			]);
			const accounts = storage.oauth.accounts("openai-codex");
			const accountA = accounts.find(account => account.accountId === "acct-a");
			const accountB = accounts.find(account => account.accountId === "acct-b");
			if (!accountA || !accountB) throw new Error("Expected both accounts");
			const sessionId = "blocked-explicit-pin";
			await storage.limits.markReached("openai-codex", sessionId, {
				credentialId: accountB.credentialId,
				retryAfterMs: 4 * HOUR_MS,
			});
			expect(storage.sessions.pin("openai-codex", sessionId, accountB.credentialId)).toBe(true);
			expect(await storage.keys.get("openai-codex", sessionId)).toBe("api-acct-a");
			await storage.limits.markReached("openai-codex", sessionId, {
				credentialId: accountA.credentialId,
				retryAfterMs: HOUR_MS,
			});
			expect(storage.sessions.pin("openai-codex", sessionId, accountB.credentialId)).toBe(true);
			if (reorder) {
				const list = store.listAuthCredentials.bind(store);
				vi.spyOn(store, "listAuthCredentials").mockImplementation(provider => list(provider).reverse());
			}
			expect(await storage.keys.get("openai-codex", sessionId)).toBe("api-acct-b");
			storage.holdCredential("openai-codex", accountB.credentialId);
			expect(await storage.keys.get("openai-codex", sessionId)).toBe("api-acct-a");
		},
	);

	test("preserves an explicit account across concurrent token refresh and storage reorder", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");
		const storage = authStorage;
		const credentialStore = store;
		await storage.credentials.set("openai-codex", [
			{ type: "oauth", ...createCredential("acct-a", "a@example.com") },
			{ type: "oauth", ...createCredential("acct-b", "b@example.com") },
		]);
		const accounts = storage.oauth.accounts("openai-codex");
		const accountA = accounts.find(account => account.accountId === "acct-a");
		const accountB = accounts.find(account => account.accountId === "acct-b");
		if (!accountA || !accountB) throw new Error("Expected both accounts");
		const sessionId = "refresh-reorder";
		await storage.limits.markReached("openai-codex", sessionId, {
			credentialId: accountA.credentialId,
			retryAfterMs: HOUR_MS,
		});
		await storage.limits.markReached("openai-codex", sessionId, {
			credentialId: accountB.credentialId,
			retryAfterMs: 4 * HOUR_MS,
		});
		expect(storage.sessions.pin("openai-codex", sessionId, accountB.credentialId)).toBe(true);
		const started = Promise.withResolvers<void>();
		for (const row of credentialStore.listAuthCredentials("openai-codex")) {
			if (row.credential.type === "oauth") {
				credentialStore.updateAuthCredential(row.id, { ...row.credential, expires: Date.now() + 30_000 });
			}
		}
		await storage.credentials.reload();
		const release = Promise.withResolvers<void>();
		const refreshed = new Set<string>();
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async (_provider, credential) => {
			refreshed.add(credential.accountId ?? "missing");
			if (refreshed.size === 2) started.resolve();
			await release.promise;
			return { ...credential, access: `renewed-${credential.accountId}`, expires: Date.now() + WEEK_MS };
		});
		const resolving = storage.keys.get("openai-codex", sessionId);
		try {
			await started.promise;
			const list = credentialStore.listAuthCredentials.bind(credentialStore);
			vi.spyOn(credentialStore, "listAuthCredentials").mockImplementation(provider => list(provider).reverse());
			await storage.credentials.reload();
			release.resolve();
			expect(await resolving).toBe("api-acct-b");
			expect(refreshed).toEqual(new Set(["acct-a", "acct-b"]));
		} finally {
			release.resolve();
			await resolving;
		}
	});

	test.each([false, true])(
		"keeps a valid pinned account after a lower row is disabled, extra sibling=%s",
		async extra => {
			if (!authStorage || !store) throw new Error("test setup failed");
			const storage = authStorage;
			const fixtureCredentials: AuthCredential[] = [
				{ type: "oauth", ...createCredential("acct-a", "a@example.com") },
				{ type: "oauth", ...createCredential("acct-b", "b@example.com") },
			];
			if (extra) fixtureCredentials.push({ type: "oauth", ...createCredential("acct-c", "c@example.com") });
			await storage.credentials.set("openai-codex", fixtureCredentials);
			const accounts = storage.oauth.accounts("openai-codex");
			const doomed = accounts.find(account => account.accountId === "acct-a");
			const pinned = accounts.find(account => account.accountId === "acct-b");
			if (!doomed || !pinned) throw new Error("Expected fixture accounts");
			for (const account of accounts)
				await storage.limits.markReached("openai-codex", "disabled-lower", {
					credentialId: account.credentialId,
					retryAfterMs: HOUR_MS,
				});
			expect(storage.sessions.pin("openai-codex", "disabled-lower", pinned.credentialId)).toBe(true);
			const row = store.listAuthCredentials("openai-codex").find(row => row.id === doomed.credentialId);
			if (!row || row.credential.type !== "oauth") throw new Error("Expected doomed OAuth row");
			store.updateAuthCredential(row.id, { ...row.credential, expires: Date.now() + 30_000 });
			await storage.credentials.reload();
			vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async (_provider, credential) => {
				await Promise.resolve();
				if (credential.accountId === "acct-a") throw new Error("invalid_grant: revoked refresh token");
				return credential;
			});
			expect(await storage.keys.get("openai-codex", "disabled-lower")).toBe("api-acct-b");
			expect(storage.oauth.accounts("openai-codex").map(account => account.accountId)).not.toContain("acct-a");
			expect(await storage.keys.get("openai-codex", "disabled-lower")).toBe("api-acct-b");
		},
	);

	test.each(["hold", "remove"])(
		"does not transfer a quota report to a sibling when its row changes during usage: %s",
		async change => {
			if (!authStorage || !store) throw new Error("test setup failed");
			const storage = authStorage;
			await storage.credentials.set("openai-codex", [
				{ type: "oauth", ...createCredential("acct-a", "a@example.com") },
				{ type: "oauth", ...createCredential("acct-b", "b@example.com") },
			]);
			const accounts = storage.oauth.accounts("openai-codex");
			const accountA = accounts.find(account => account.accountId === "acct-a");
			const accountB = accounts.find(account => account.accountId === "acct-b");
			if (!accountA || !accountB) throw new Error("Expected fixture accounts");
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			vi.spyOn(usageProvider, "fetchUsage").mockImplementation(async params => {
				if (params.credential.accountId === "acct-a") {
					entered.resolve();
					await release.promise;
				}
				return createCodexUsageReport({
					accountId: params.credential.accountId ?? "missing",
					primary: { usedFraction: 0.1, resetInMs: 2 * HOUR_MS },
					secondary: {
						usedFraction: params.credential.accountId === "acct-a" ? (change === "remove" ? 1 : 0.1) : 0.2,
						resetInMs: WEEK_MS,
					},
				});
			});
			const resolving = storage.keys.get("openai-codex", "usage-race");
			try {
				await entered.promise;
				if (change === "hold") storage.holdCredential("openai-codex", accountA.credentialId);
				else {
					await store.deleteAuthCredential(accountA.credentialId, "fixture removed during usage");
					await storage.credentials.reload();
				}
				release.resolve();
				expect(await resolving).toBe("api-acct-b");
				if (!store.getCredentialBlock) throw new Error("Expected persisted block support");
				for (const scope of ["", "chat", "spark", "shared"]) {
					expect(store.getCredentialBlock(accountB.credentialId, "openai-codex:oauth", scope)).toBeUndefined();
				}
				expect(storage.sessions.pin("openai-codex", "verify-b", accountB.credentialId)).toBe(true);
				expect(await storage.keys.get("openai-codex", "verify-b")).toBe("api-acct-b");
			} finally {
				release.resolve();
				await resolving;
			}
		},
	);
	test.each([
		["gpt-5.6-sol", "free", "plus"],
		["gpt-5.6-luna", "go", "business"],
		["gpt-5.6-sol-pro", "free", "team"],
	])("%s routes away from a less-used %s account to an eligible %s account", async (modelId, freePlan, paidPlan) => {
		if (!authStorage) throw new Error("test setup failed");

		await authStorage.credentials.set("openai-codex", [
			{ type: "oauth", ...createCredential("acct-free", "free@example.com") },
			{ type: "oauth", ...createCredential("acct-paid", "paid@example.com") },
		]);

		usageByAccount.set(
			"acct-free",
			createCodexUsageReport({
				accountId: "acct-free",
				primary: { usedFraction: 0.01, resetInMs: 30 * 60 * 1000 },
				secondary: { usedFraction: 0.01, resetInMs: 6 * 24 * 60 * 60 * 1000 },
				metadata: { planType: freePlan, email: "free@example.com" },
			}),
		);
		usageByAccount.set(
			"acct-paid",
			createCodexUsageReport({
				accountId: "acct-paid",
				primary: { usedFraction: 0.8, resetInMs: 30 * 60 * 1000 },
				secondary: { usedFraction: 0.8, resetInMs: 6 * 24 * 60 * 60 * 1000 },
				metadata: { planType: paidPlan, email: "paid@example.com" },
			}),
		);

		const apiKey = await authStorage.keys.get("openai-codex", undefined, { modelId });
		expect(apiKey).toBe("api-acct-paid");
	});

	test.each([
		["gpt-5.6-terra", "free", "enterprise"],
		["gpt-5.6-terra-pro", "go", "pro"],
	])(
		"%s keeps a less-used %s account in ordinary ranking ahead of %s",
		async (modelId, lowUsagePlan, highUsagePlan) => {
			if (!authStorage) throw new Error("test setup failed");

			await authStorage.credentials.set("openai-codex", [
				{ type: "oauth", ...createCredential("acct-low-usage", "low-usage@example.com") },
				{ type: "oauth", ...createCredential("acct-high-usage", "high-usage@example.com") },
			]);

			usageByAccount.set(
				"acct-low-usage",
				createCodexUsageReport({
					accountId: "acct-low-usage",
					primary: { usedFraction: 0.01, resetInMs: 30 * 60 * 1000 },
					secondary: { usedFraction: 0.01, resetInMs: 6 * 24 * 60 * 60 * 1000 },
					metadata: { planType: lowUsagePlan, email: "low-usage@example.com" },
				}),
			);
			usageByAccount.set(
				"acct-high-usage",
				createCodexUsageReport({
					accountId: "acct-high-usage",
					primary: { usedFraction: 0.8, resetInMs: 30 * 60 * 1000 },
					secondary: { usedFraction: 0.8, resetInMs: 6 * 24 * 60 * 60 * 1000 },
					metadata: { planType: highUsagePlan, email: "high-usage@example.com" },
				}),
			);

			const apiKey = await authStorage.keys.get("openai-codex", undefined, { modelId });
			expect(apiKey).toBe("api-acct-low-usage");
		},
	);

	test.each([
		["gpt-5.6-sol", 0.06, 0.09, true, false, 1, 1, false, true, "spark"],
		["gpt-5.3-codex-spark", 1, 1, false, true, 0.06, 0.09, true, false, "chat"],
	] as const)(
		"reports %s healthy after splitting a legacy shared block when only its meter has headroom",
		async (
			modelId,
			chatPrimary,
			chatSecondary,
			chatAllowed,
			chatLimitReached,
			sparkPrimary,
			sparkSecondary,
			sparkAllowed,
			sparkLimitReached,
			remainingBlockScope,
		) => {
			if (!authStorage || !store?.listCredentialBlocks) throw new Error("test setup failed");
			await authStorage.credentials.set("openai-codex", [
				{ type: "oauth", ...createCredential("acct-legacy-meter", "legacy-meter@example.com") },
			]);
			const [row] = store.listAuthCredentials("openai-codex");
			if (!row) throw new Error("expected credential row");
			const blockedUntilMs = Date.now() + WEEK_MS;
			insertLegacyCodexSharedBlock(
				db,
				row.id,
				blockedUntilMs,
				Math.floor((Date.now() - STALE_BLOCK_GUARD_MS) / 1000),
			);
			usageByAccount.set(
				"acct-legacy-meter",
				addSparkUsage(
					createCodexUsageReport({
						accountId: "acct-legacy-meter",
						primary: { usedFraction: chatPrimary, resetInMs: FIVE_HOUR_MS },
						secondary: { usedFraction: chatSecondary, resetInMs: WEEK_MS },
						metadata: {
							allowed: chatAllowed,
							limitReached: chatLimitReached,
							planType: "pro",
							email: "legacy-meter@example.com",
							accountId: "acct-legacy-meter",
						},
					}),
					sparkPrimary,
					sparkSecondary,
					{ allowed: sparkAllowed, limitReached: sparkLimitReached },
				),
			);

			const health = await authStorage.health.model("openai-codex", {
				modelId,
				reserveFraction: 0.1,
			});

			expect(health).toMatchObject({
				state: "healthy",
				accounts: [
					{
						credentialId: row.id,
						credentialType: "oauth",
						state: "healthy",
					},
				],
			});
			expect(health.accounts[0]?.remainingFraction).toBeCloseTo(0.91, 10);
			expect(store.listCredentialBlocks([row.id]).map(block => [block.blockScope, block.blockedUntilMs])).toEqual([
				[remainingBlockScope, blockedUntilMs],
			]);
			expect(readLegacyCodexSharedBlock(db, row.id)).toBe(blockedUntilMs);
		},
	);
});

// ─────────────────────────────────────────────────────────────────────────────
// Claude (Anthropic) ranking tests
// ─────────────────────────────────────────────────────────────────────────────
