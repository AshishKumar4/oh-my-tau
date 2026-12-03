import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { OAuthCredential, UsageReport } from "@oh-my-pi/pi-ai";
import { resolveApiKeyOnce } from "@oh-my-pi/pi-ai/auth-retry";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { credentialPinHash } from "@oh-my-pi/pi-coding-agent/session/credential-pin";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

function oauthCredential(suffix: string): OAuthCredential {
	return {
		type: "oauth",
		access: `access-${suffix}`,
		refresh: `refresh-${suffix}`,
		expires: Date.now() + 60 * 60_000,
		accountId: `account-${suffix}`,
		email: `${suffix}@example.com`,
	};
}

function claudeUsage(accountId: string, usedFraction: number): UsageReport {
	const used = usedFraction * 100;
	return {
		provider: "anthropic",
		fetchedAt: Date.now(),
		metadata: { accountId },
		limits: [
			{
				id: "anthropic:5h",
				label: "Claude 5 Hour",
				scope: { provider: "anthropic", windowId: "5h", shared: true },
				window: {
					id: "5h",
					label: "Claude 5 Hour",
					durationMs: 5 * 60 * 60_000,
					resetsAt: Date.now() + 60 * 60_000,
				},
				amount: {
					unit: "percent",
					used,
					limit: 100,
					remaining: 100 - used,
					usedFraction,
					remainingFraction: 1 - usedFraction,
				},
				status: "ok",
			},
		],
	};
}

/** With a reserve, B is 70% used; only an explicit pin keeps it over A's 20% usage. */
function revivalAuthStorage(reserveB = false): AuthStorage {
	const usedFractionByAccount: Record<string, number> = { "account-a": 0.2, "account-b": reserveB ? 0.7 : 0.2 };
	return new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")), {
		usageProviderResolver: provider =>
			provider === "anthropic"
				? {
						id: "anthropic",
						async fetchUsage({ credential }) {
							const accountId = credential.accountId;
							const usedFraction = accountId ? usedFractionByAccount[accountId] : undefined;
							return accountId && usedFraction !== undefined ? claudeUsage(accountId, usedFraction) : null;
						},
					}
				: undefined,
		accountPolicies: reserveB ? [{ provider: "anthropic", account: { accountId: "account-b" }, reservePct: 50 }] : [],
	});
}

function metadataUserId(metadata: Record<string, unknown> | undefined): {
	session_id: unknown;
	account_uuid: unknown;
} {
	const encoded = metadata?.user_id;
	if (typeof encoded !== "string") throw new Error("Expected encoded user metadata");
	const decoded: unknown = JSON.parse(encoded);
	if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
		throw new Error("Expected user metadata object");
	}
	return {
		session_id: "session_id" in decoded ? decoded.session_id : undefined,
		account_uuid: "account_uuid" in decoded ? decoded.account_uuid : undefined,
	};
}

afterEach(() => {
	vi.restoreAllMocks();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

describe("task subagent OAuth pin inheritance", () => {
	// A parked subagent is revived by re-running createAgentSession with its spawn options
	// (credentialSourceSessionId included) over its reopened transcript. The child's earlier
	// run pinned `childAccount` there; the parent was pinned to `parentAccount` after.
	async function reviveChildKey(
		authStorage: AuthStorage,
		childAccount: string,
		parentAccount: string,
		parentPinOptions?: { restoredAtMs: number },
		hold?: "child" | "parent",
		oauthAccountPools?: Record<string, string[]>,
	): Promise<string | undefined> {
		const tempDir = TempDir.createSync("@pi-subagent-revive-pin-");
		let child: AgentSession | undefined;
		try {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected bundled test model");
			await authStorage.credentials.set("anthropic", [oauthCredential("a"), oauthCredential("b")]);
			const childTranscript = SessionManager.inMemory(tempDir.path());
			const childHash = credentialPinHash("anthropic", {
				accountId: `account-${childAccount}`,
				email: `${childAccount}@example.com`,
			});
			if (!childHash) throw new Error("Expected a pin hash");
			childTranscript.appendCredentialPin("anthropic", childHash);

			const parentProviderSessionId = "parent-provider-session";
			const parentCredential = authStorage.oauth
				.accounts("anthropic", parentProviderSessionId)
				.find(account => account.accountId === `account-${parentAccount}`);
			if (!parentCredential) throw new Error("Expected the parent's account");
			expect(
				authStorage.sessions.pin(
					"anthropic",
					parentProviderSessionId,
					parentCredential.credentialId,
					parentPinOptions,
				),
			).toBe(true);

			if (hold) {
				const heldAccount = hold === "child" ? childAccount : parentAccount;
				const held = authStorage.oauth
					.accounts("anthropic")
					.find(account => account.accountId === `account-${heldAccount}`);
				if (!held) throw new Error("Expected held account");
				authStorage.holdCredential("anthropic", held.credentialId);
			}

			({ session: child } = await createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				sessionManager: childTranscript,
				authStorage,
				modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
				settings: Settings.isolated({ "async.enabled": false, "compaction.enabled": false }),
				model,
				credentialSourceSessionId: parentProviderSessionId,
				oauthAccountPools,
				taskDepth: 1,
				parentTaskPrefix: "0-Revived",
				agentId: "0-Revived",
				toolNames: ["read"],
				disableExtensionDiscovery: true,
			}));
			const childGetApiKey = child.agent.getApiKey;
			if (!childGetApiKey) throw new Error("Expected child credential resolver");
			const key = await resolveApiKeyOnce(await childGetApiKey(model));
			expect(metadataUserId(child.agent.metadataForProvider("anthropic")).account_uuid).toBe(
				key === "access-b" ? "account-b" : "account-a",
			);
			return key;
		} finally {
			await child?.dispose();
			authStorage.close();
			tempDir.removeSync();
		}
	}

	it("does not revive onto a held transcript account", async () => {
		expect(await reviveChildKey(revivalAuthStorage(), "b", "a", { restoredAtMs: Date.now() }, "child")).toBe(
			"access-a",
		);
	});

	it("does not inherit a held explicit parent pin", async () => {
		expect(await reviveChildKey(revivalAuthStorage(), "b", "a", undefined, "parent")).toBe("access-b");
	});
});
