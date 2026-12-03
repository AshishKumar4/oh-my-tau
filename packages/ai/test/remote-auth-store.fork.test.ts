import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { AuthStorage, REMOTE_REFRESH_SENTINEL, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { resolveApiKeyOnce, resolveRetryKey } from "@oh-my-pi/pi-ai/auth-retry";
import {
	AuthBrokerClient,
	type AuthBrokerServerHandle,
	type CredentialBlockResponse,
	RemoteAuthCredentialStore,
	type SnapshotResponse,
	startAuthBroker,
} from "@oh-my-pi/pi-ai/auth-broker";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import type { UsageProvider, UsageReport } from "@oh-my-pi/pi-ai/usage";
import * as claudeUsage from "@oh-my-pi/pi-ai/usage/claude";

const ANTHROPIC_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"] as const;
const savedEnv: Partial<Record<(typeof ANTHROPIC_ENV)[number], string | undefined>> = {};

describe("RemoteAuthCredentialStore + AuthStorage integration", () => {
	let serverStore: SqliteAuthCredentialStore | undefined;
	let serverStorage: AuthStorage | undefined;
	let handle: AuthBrokerServerHandle | undefined;
	const token = "remote-bearer";
	let testUsageProviders: Map<string, UsageProvider> | undefined;

	beforeEach(async () => {
		testUsageProviders = undefined;
		for (const key of ANTHROPIC_ENV) {
			savedEnv[key] = process.env[key];
			delete process.env[key];
		}
		serverStore = new SqliteAuthCredentialStore(new Database(":memory:"));
		await serverStore.saveOAuth("anthropic", {
			access: "server-access-1",
			refresh: "server-refresh-1",
			expires: Date.now() - 60_000, // expired so refresh is forced
			accountId: "account-1",
			email: "a@example.com",
		});
		serverStorage = new AuthStorage(serverStore, {
			usageProviderResolver: provider =>
				testUsageProviders
					? testUsageProviders.get(provider)
					: provider === "anthropic"
						? claudeUsage.claudeUsageProvider
						: undefined,
		});
		await serverStorage.credentials.reload();
		handle = startAuthBroker({
			storage: serverStorage,
			bind: "127.0.0.1:0",
			bearerTokens: [token],
			disableRefresher: true,
		});
	});

	afterEach(async () => {
		testUsageProviders = undefined;
		vi.restoreAllMocks();
		await handle?.close();
		serverStorage?.close();
		serverStore?.close();
		for (const key of ANTHROPIC_ENV) {
			if (savedEnv[key] === undefined) delete process.env[key];
			else process.env[key] = savedEnv[key];
		}
	});

	test.each([
		["logout", undefined],
		["re-login", "server-access-relogin"],
	] as const)("a refresh reply delayed past a broker %s cannot overwrite the newer state", async (_, relogin) => {
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockResolvedValue({
			access: "server-access-rotated",
			refresh: "server-refresh-rotated",
			expires: Date.now() + 120_000,
			accountId: "account-1",
			email: "a@example.com",
		});
		const brokerClient = new AuthBrokerClient({ url: handle!.url, token });
		const initial = await brokerClient.fetchSnapshot();
		if (initial.status !== 200) throw new Error("expected snapshot");
		const entry = initial.snapshot.credentials[0];
		if (entry?.credential.type !== "oauth") throw new Error("expected OAuth credential");
		const streaming = Promise.withResolvers<void>();
		const remoteStore = new RemoteAuthCredentialStore({
			client: brokerClient,
			initialSnapshot: initial.snapshot,
			onSnapshot: () => streaming.resolve(),
		});
		const replyParked = Promise.withResolvers<void>();
		const releaseReply = Promise.withResolvers<void>();
		const refresh = brokerClient.refreshCredential.bind(brokerClient);
		vi.spyOn(brokerClient, "refreshCredential").mockImplementation(async (...args) => {
			const reply = await refresh(...args);
			replyParked.resolve();
			await releaseReply.promise;
			return reply;
		});
		const otherClient = new AuthBrokerClient({ url: handle!.url, token });
		const accessTokens = () =>
			remoteStore
				.listAuthCredentials("anthropic")
				.map(row => row.credential.type === "oauth" && row.credential.access);
		const expected = relogin ? [relogin] : [];
		try {
			await streaming.promise;
			const outcome = remoteStore.refreshOAuthCredential("anthropic", entry.id, entry.credential).then(
				credential => credential.access,
				() => "rejected",
			);
			await replyParked.promise;
			if (relogin) {
				await otherClient.uploadCredential("anthropic", {
					type: "oauth",
					access: relogin,
					refresh: "server-refresh-relogin",
					expires: Date.now() + 120_000,
					accountId: "account-1",
					email: "a@example.com",
				});
			} else {
				await otherClient.disableCredential(entry.id, "logout");
			}
			await remoteStore.refreshSnapshot();
			expect(accessTokens()).toEqual(expected);

			releaseReply.resolve();
			expect(await outcome).toBe(relogin ?? "rejected");
			expect(accessTokens()).toEqual(expected);
		} finally {
			releaseReply.resolve();
			remoteStore.close();
		}
	});

	test.each(["provider", "aggregate"])(
		"a failed usage scope does not hide a fresh successful %s report",
		async successfulScope => {
			const client = new AuthBrokerClient({ url: handle!.url, token });
			const initial = await client.fetchSnapshot();
			if (initial.status !== 200) throw new Error("expected snapshot");
			const credential = initial.snapshot.credentials[0]!.credential;
			if (credential.type !== "oauth") throw new Error("expected OAuth credential");
			const report: UsageReport = {
				provider: "anthropic",
				fetchedAt: Date.now(),
				limits: [],
				metadata: { accountId: credential.accountId },
			};
			vi.spyOn(client, "fetchUsage").mockImplementation(async options => {
				const scope = options?.provider === undefined ? "aggregate" : "provider";
				if (scope !== successfulScope) throw new Error("Usage scope unavailable");
				return { generatedAt: Date.now(), reports: [report] };
			});
			const remote = new RemoteAuthCredentialStore({
				client,
				initialSnapshot: initial.snapshot,
				streamSnapshots: false,
			});
			try {
				await remote.getUsageReport("anthropic", credential);
				await remote.fetchUsageReports();
				expect(await remote.getUsageReport("anthropic", credential)).toEqual(report);
			} finally {
				remote.close();
			}
		},
	);

	test.each([undefined, "anthropic"])("usage failure keeps the 15s cache TTL (%s)", async provider => {
		const brokerClient = new AuthBrokerClient({ url: handle!.url, token });
		const remoteStore = new RemoteAuthCredentialStore({
			client: brokerClient,
			initialSnapshot: {
				generation: 0,
				generatedAt: 0,
				serverNowMs: 0,
				refresher: { enabled: false, intervalMs: 0, skewMs: 0, nextSweepInMs: Number.MAX_SAFE_INTEGER },
				credentials: [],
			},
		});

		const fetchSpy = vi.spyOn(brokerClient, "fetchUsage").mockRejectedValue(new Error("broker offline"));

		const nowSpy = vi.spyOn(Date, "now");
		nowSpy.mockReturnValue(1_000_000);

		// First sequential failure caches null.
		const first = await remoteStore.fetchUsageReports(undefined, provider);
		expect(first).toBeNull();
		expect(fetchSpy).toHaveBeenCalledTimes(1);

		// Second call within 15s TTL is served from the cached null — no new fetch.
		nowSpy.mockReturnValue(1_000_000 + 14_999);
		const second = await remoteStore.fetchUsageReports(undefined, provider);
		expect(second).toBeNull();
		expect(fetchSpy).toHaveBeenCalledTimes(1);

		// getUsageReport shares the same negative cache.
		const cred = {
			type: "oauth" as const,
			access: "ax",
			refresh: REMOTE_REFRESH_SENTINEL,
			expires: Date.now() + 60_000,
			email: "a@example.com",
		};
		const perCred = await remoteStore.getUsageReport("anthropic", cred);
		expect(perCred).toBeNull();
		expect(fetchSpy).toHaveBeenCalledTimes(1);

		// After the documented 15s TTL expires, the client retries once and hits the broker again.
		nowSpy.mockReturnValue(1_000_000 + 15_000 + 1);
		const retried = await remoteStore.fetchUsageReports(undefined, provider);
		expect(retried).toBeNull();
		expect(fetchSpy).toHaveBeenCalledTimes(2);

		remoteStore.close();
	});

	test("an invalid pooled API key rotates to the next key through the broker", async () => {
		for (const key of ["pooled-key-revoked", "pooled-key-working"]) {
			await serverStorage!.credentials.addApiKey("custom-host", key);
		}
		const brokerClient = new AuthBrokerClient({ url: handle!.url, token });
		const initial = await brokerClient.fetchSnapshot();
		if (initial.status !== 200) throw new Error("expected snapshot");
		const clientStorage = new AuthStorage(
			new RemoteAuthCredentialStore({ client: brokerClient, initialSnapshot: initial.snapshot }),
		);
		await clientStorage.credentials.reload();
		const resolve = clientStorage.keys.resolver("custom-host", { sessionId: "s1" });
		const first = await resolveApiKeyOnce(resolve);
		const invalidKey = Object.assign(new Error("401 invalid x-api-key"), { status: 401 });

		const next = await resolveRetryKey(resolve, true, invalidKey, undefined, first);

		expect(next).toBeDefined();
		expect(next).not.toBe(first);
		clientStorage.close();
	});

	test.each(["", "tier:fable"])("scoped block deletion removes only the exact broker row (%s)", async blockScope => {
		const credential = serverStore!.listAuthCredentials("anthropic")[0];
		if (!credential) throw new Error("expected credential");
		const providerKey = "anthropic:oauth";
		const scopes = ["", "tier:fable", "model-account-policy:claude-test"];
		const blockedUntilMs = Date.now() + 60_000;
		for (const scope of scopes) {
			serverStorage!.blocks.upsert({
				credentialId: credential.id,
				providerKey,
				blockScope: scope,
				blockedUntilMs,
			});
		}
		const brokerClient = new AuthBrokerClient({ url: handle!.url, token });
		const initial = await brokerClient.fetchSnapshot();
		if (initial.status !== 200) throw new Error("expected snapshot");
		const remoteStore = new RemoteAuthCredentialStore({
			client: brokerClient,
			initialSnapshot: initial.snapshot,
			streamSnapshots: false,
		});
		const propagated = Promise.withResolvers<void>();
		const removeBlock = brokerClient.deleteCredentialBlock.bind(brokerClient);
		vi.spyOn(brokerClient, "deleteCredentialBlock").mockImplementation(async (...args) => {
			try {
				return await removeBlock(...args);
			} finally {
				propagated.resolve();
			}
		});
		try {
			remoteStore.deleteCredentialBlock(credential.id, providerKey, blockScope);
			expect(remoteStore.getCredentialBlock(credential.id, providerKey, blockScope)).toBeUndefined();
			for (const scope of scopes.filter(scope => scope !== blockScope)) {
				expect(remoteStore.getCredentialBlock(credential.id, providerKey, scope)).toBe(blockedUntilMs);
			}
			await propagated.promise;
			expect(serverStore!.getCredentialBlock(credential.id, providerKey, blockScope)).toBeUndefined();
			for (const scope of scopes.filter(scope => scope !== blockScope)) {
				expect(serverStore!.getCredentialBlock(credential.id, providerKey, scope)).toBe(blockedUntilMs);
			}

			const observer = new AuthBrokerClient({ url: handle!.url, token });
			const updated = await observer.fetchSnapshot();
			if (updated.status !== 200) throw new Error("expected snapshot");
			expect(
				updated.snapshot.credentials
					.find(entry => entry.id === credential.id)
					?.blocks?.map(block => block.blockScope)
					.sort(),
			).toEqual(scopes.filter(scope => scope !== blockScope).sort());

			const malformed = await fetch(`${handle!.url}/v1/credential/${credential.id}/block`, {
				method: "DELETE",
				headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
				body: JSON.stringify({ providerKey }),
			});
			expect(malformed.status).toBe(400);
			for (const scope of scopes.filter(scope => scope !== blockScope)) {
				expect(serverStore!.getCredentialBlock(credential.id, providerKey, scope)).toBe(blockedUntilMs);
			}
		} finally {
			remoteStore.close();
		}
	});

	test("bulk block deletion keeps a manual hold locally and on the broker, including one still in flight", async () => {
		await serverStore!.saveOAuth("anthropic", {
			access: "server-access-2",
			refresh: "server-refresh-2",
			expires: Date.now() + 3_600_000,
			accountId: "account-2",
			email: "b@example.com",
		});
		const [held, racing] = serverStore!.listAuthCredentials("anthropic");
		if (!held || !racing) throw new Error("expected two credentials");
		await serverStorage!.credentials.reload();
		const providerKey = "anthropic:oauth";
		const holdUntilMs = Date.UTC(2200, 0, 1);
		for (const blockScope of ["", "tier:fable"]) {
			for (const credential of [held, racing]) {
				serverStorage!.blocks.upsert({
					credentialId: credential.id,
					providerKey,
					blockScope,
					blockedUntilMs: Date.now() + 60_000,
				});
			}
		}
		serverStorage!.holdCredential("anthropic", held.id);

		const brokerClient = new AuthBrokerClient({ url: handle!.url, token });
		const initial = await brokerClient.fetchSnapshot();
		if (initial.status !== 200) throw new Error("expected snapshot");
		const remoteStore = new RemoteAuthCredentialStore({
			client: brokerClient,
			initialSnapshot: initial.snapshot,
			streamSnapshots: false,
		});
		// The racing hold's broker write has not landed when the bulk delete runs.
		const holdWrite = Promise.withResolvers<CredentialBlockResponse>();
		vi.spyOn(brokerClient, "upsertCredentialBlock").mockReturnValue(holdWrite.promise);
		const propagated = Promise.withResolvers<void>();
		const removeBlocks = brokerClient.deleteCredentialBlocks.bind(brokerClient);
		vi.spyOn(brokerClient, "deleteCredentialBlocks").mockImplementation(async (...args) => {
			try {
				return await removeBlocks(...args);
			} finally {
				propagated.resolve();
			}
		});
		try {
			remoteStore.upsertCredentialBlock({
				credentialId: racing.id,
				providerKey,
				blockScope: "hold",
				blockedUntilMs: holdUntilMs,
			});
			for (const credential of [held, racing]) remoteStore.deleteCredentialBlocks(credential.id);
			for (const credential of [held, racing]) {
				expect(remoteStore.listCredentialBlocks([credential.id]).map(block => block.blockScope)).toEqual(["hold"]);
			}
			await propagated.promise;
			await remoteStore.refreshSnapshot();
			for (const credential of [held, racing]) {
				expect(remoteStore.listCredentialBlocks([credential.id]).map(block => block.blockScope)).toEqual(["hold"]);
				expect(remoteStore.getCredentialBlock(credential.id, providerKey, "hold")).toBe(holdUntilMs);
			}
			expect(serverStore!.listCredentialBlocks([held.id]).map(block => block.blockScope)).toEqual(["hold"]);
		} finally {
			holdWrite.resolve({ ok: true });
			remoteStore.close();
		}
	});

	test.each([undefined, "anthropic"])(
		"invalidated broker usage flights serialize one fresh successor (%s)",
		async provider => {
			const brokerClient = new AuthBrokerClient({ url: handle!.url, token });
			const initialSnapshot = await brokerClient.fetchSnapshot();
			if (initialSnapshot.status !== 200) throw new Error("expected snapshot");
			const release = Promise.withResolvers<void>();
			const started = Promise.withResolvers<void>();
			const stale: UsageReport = {
				provider: "anthropic",
				fetchedAt: 1,
				limits: [],
				metadata: { accountId: "account-1" },
			};
			const fresh: UsageReport = { ...stale, fetchedAt: 2 };
			let calls = 0;
			let active = 0;
			let peak = 0;
			vi.spyOn(brokerClient, "fetchUsage").mockImplementation(async () => {
				calls += 1;
				active += 1;
				peak = Math.max(peak, active);
				try {
					if (calls !== 1) return { generatedAt: 2, reports: [fresh] };
					started.resolve();
					await release.promise;
					return { generatedAt: 1, reports: [stale] };
				} finally {
					active -= 1;
				}
			});
			vi.spyOn(brokerClient, "notifyUsageStale").mockResolvedValue({ ok: true });
			const remoteStore = new RemoteAuthCredentialStore({
				client: brokerClient,
				initialSnapshot: initialSnapshot.snapshot,
				streamSnapshots: false,
			});
			try {
				const initial = remoteStore.fetchUsageReports(undefined, provider);
				await started.promise;
				await remoteStore.invalidateUsageCache();
				const refreshed = remoteStore.fetchUsageReports(undefined, provider);
				await remoteStore.invalidateUsageCache();
				const peer = remoteStore.fetchUsageReports(undefined, provider);
				release.resolve();
				expect(await Promise.all([initial, refreshed, peer])).toEqual([[fresh], [fresh], [fresh]]);
				expect(calls).toBe(2);
				expect(peak).toBe(1);
			} finally {
				release.resolve();
				remoteStore.close();
			}
		},
	);

	test.each([undefined, "openai-codex"])("sizes usage timeout before account-pool filtering (%s)", async provider => {
		vi.useFakeTimers();
		const now = Date.now();
		const credentials: SnapshotResponse["credentials"] = [];
		for (let index = 0; index < 6; index += 1) {
			const accountId = `account-${index}`;
			credentials.push({
				id: index + 1,
				provider: "openai-codex",
				credential: {
					type: "oauth",
					access: `access-${index}`,
					refresh: REMOTE_REFRESH_SENTINEL,
					expires: now + 120_000,
					accountId,
					email: `${index}@example.com`,
				},
				identityKey: `email:${index}@example.com`,
				rotatesInMs: null,
			});
		}
		const visible = credentials[0];
		if (!visible?.identityKey) throw new Error("expected visible account identity");
		const initialSnapshot: SnapshotResponse = {
			generation: 1,
			generatedAt: now,
			serverNowMs: now,
			refresher: { enabled: false, intervalMs: 0, skewMs: 0, nextSweepInMs: Number.MAX_SAFE_INTEGER },
			credentials,
		};
		const response = Promise.withResolvers<Response>();
		const snapshotResponse = Promise.withResolvers<Response>();
		let usageSignal: AbortSignal | undefined;
		const fetchImpl: typeof fetch = Object.assign(
			async (input: string | URL | Request, init?: RequestInit) => {
				const pathname = new URL(String(input)).pathname;
				if (pathname === "/v1/snapshot") return snapshotResponse.promise;
				if (pathname !== "/v1/usage") throw new Error(`unexpected path ${pathname}`);
				const signal = init?.signal;
				if (signal) usageSignal = signal;
				return response.promise;
			},
			{ preconnect: fetch.preconnect },
		);
		const brokerClient = new AuthBrokerClient({
			url: "http://broker.invalid",
			token: "unused",
			timeoutMs: 10_000,
			maxRetries: 0,
			fetchImpl,
		});
		const remoteStore = new RemoteAuthCredentialStore({
			client: brokerClient,
			streamSnapshots: false,
			accountPool: new Map([["openai-codex", new Set([visible.identityKey])]]),
			initialSnapshot,
		});
		try {
			const usage = remoteStore.fetchUsageReports(undefined, provider);
			await Promise.resolve();
			const oneAccountBudget = AbortSignal.timeout(20_000);
			vi.advanceTimersByTime(20_001);
			await Promise.resolve();
			expect(oneAccountBudget.aborted).toBe(true);
			expect(usageSignal?.aborted).toBe(false);

			response.resolve(
				Response.json({
					generatedAt: Date.now(),
					reports: [
						{
							provider: "openai-codex",
							fetchedAt: Date.now(),
							limits: [],
							metadata: { accountId: "account-0", email: "0@example.com" },
						},
					],
				}),
			);
			expect(await usage).toHaveLength(1);
		} finally {
			remoteStore.close();
			snapshotResponse.resolve(new Response(null, { status: 304, headers: { ETag: '"1"' } }));
			vi.useRealTimers();
		}
	});
});
