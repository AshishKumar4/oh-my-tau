import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type AuthCredential, AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";

const directories: string[] = [];
afterEach(async () => {
	for (const directory of directories.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

// Contract: a hold lives in its row's own namespace, so hold, resolve, release and hold again
// behave alike for an OAuth login and for an API key such as agy's local marker.
describe("credential holds by row type", () => {
	it.each([
		[
			"an OAuth login",
			"anthropic",
			{
				type: "oauth",
				access: "sk-ant-oat01-hold-cycle",
				refresh: "sk-ant-ort01-hold-cycle",
				expires: Date.now() + 3_600_000,
				accountId: "acct-hold",
				email: "hold@example.test",
			},
			"sk-ant-oat01-hold-cycle",
		],
		["an API key (agy's marker)", "antigravity-cli", { type: "api_key", key: "agy", source: "login" }, "agy"],
	] satisfies [string, string, AuthCredential, string][])(
		"holds, releases and holds again %s",
		async (_label, provider, credential, key) => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "auth-hold-cycle-"));
			directories.push(dir);
			const store = await SqliteAuthCredentialStore.open(path.join(dir, "agent.db"));
			const storage = new AuthStorage(store, { usageProviderResolver: () => undefined });
			try {
				await storage.credentials.set(provider, [credential]);
				const [row] = store.listAuthCredentials(provider);
				if (!row) throw new Error("Expected a stored row");
				const resolve = (session: string) => storage.keys.get(provider, session);
				expect(await resolve("free")).toBe(key);
				storage.holdCredential(provider, row.id);
				expect(await resolve("held")).toBeUndefined();
				storage.releaseCredential(provider, row.id);
				expect(await resolve("released")).toBe(key);
				storage.holdCredential(provider, row.id);
				expect(await resolve("held-again")).toBeUndefined();
			} finally {
				storage.close();
			}
		},
	);
});
