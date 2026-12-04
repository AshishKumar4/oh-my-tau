import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type AuthCredential, AuthStorage, type OAuthCredential, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { BROKER_TOKEN, startBrokerFixture } from "./helpers/tai9";

const directories: string[] = [];
afterEach(async () => {
	for (const directory of directories.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

const LEGACY: OAuthCredential = {
	type: "oauth",
	access: "ya29.legacy-access-secret",
	refresh: "1//legacy-refresh-secret",
	expires: Date.now() + 3_600_000,
	accountId: "116995161130188458418",
};
const MARKER: AuthCredential = { type: "api_key", key: "agy", source: "login" };

async function scratch(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-no-token-"));
	directories.push(dir);
	return dir;
}

function rawRows(dbPath: string): unknown[] {
	const db = new Database(dbPath, { readonly: true });
	try {
		return db.query("SELECT provider, credential_type, data FROM auth_credentials").all();
	} finally {
		db.close();
	}
}

// Contract: no `antigravity-cli` row holds a token after any write or recovery, and the broker
// neither accepts nor echoes one.
describe("no stored Antigravity token", () => {
	it("stores any write for agy as its one marker row", async () => {
		const dbPath = path.join(await scratch(), "agent.db");
		const store = await SqliteAuthCredentialStore.open(dbPath);
		try {
			await store.upsertAuthCredential("antigravity-cli", LEGACY);
			await store.upsertAuthCredential("antigravity-cli", { ...LEGACY, accountId: "another" });
			await store.replaceAuthCredentials("antigravity-cli", [LEGACY]);
			expect(store.listAuthCredentials("antigravity-cli").map(row => row.credential)).toEqual([MARKER]);
		} finally {
			store.close();
		}
		expect(JSON.stringify(rawRows(dbPath))).not.toContain("legacy-");
	});

	it("keeps a held marker row when a legacy login is set over it, with no token anywhere", async () => {
		const dbPath = path.join(await scratch(), "agent.db");
		const store = await SqliteAuthCredentialStore.open(dbPath);
		const storage = new AuthStorage(store, { usageProviderResolver: () => undefined });
		try {
			await storage.credentials.set("antigravity-cli", [MARKER]);
			const [held] = store.listAuthCredentials("antigravity-cli");
			if (!held) throw new Error("Expected the marker row");
			storage.holdCredential("antigravity-cli", held.id);

			await storage.credentials.set("antigravity-cli", [LEGACY]);

			const rows = storage.credentials.list("antigravity-cli");
			expect(rows.map(row => ({ id: row.id, credential: row.credential }))).toEqual([
				{ id: held.id, credential: MARKER },
			]);
			expect(storage.credentials.all()["antigravity-cli"]).toEqual(MARKER);
			expect(await storage.keys.get("antigravity-cli", "session")).toBeUndefined();
			const seen = JSON.stringify([rows, storage.credentials.all(), rawRows(dbPath)]);
			expect(seen).not.toContain("legacy-");
		} finally {
			storage.close();
		}
	});

	it("refuses to hold or release a row that is not stored, writing no block", async () => {
		const dbPath = path.join(await scratch(), "agent.db");
		const store = await SqliteAuthCredentialStore.open(dbPath);
		const storage = new AuthStorage(store, { usageProviderResolver: () => undefined });
		try {
			// A row written by another process is durable before this pool loads it.
			const [row] = await store.upsertAuthCredential("antigravity-cli", MARKER);
			if (!row) throw new Error("Expected the marker row");
			storage.holdCredential("antigravity-cli", row.id);
			expect(store.listCredentialBlocks([row.id]).map(block => block.providerKey)).toEqual([
				"antigravity-cli:api_key",
			]);
			storage.releaseCredential("antigravity-cli", row.id);
			expect(store.listCredentialBlocks([row.id])).toEqual([]);
			expect(() => storage.holdCredential("antigravity-cli", 999)).toThrow(
				"No stored antigravity-cli credential 999",
			);
			expect(() => storage.releaseCredential("antigravity-cli", 999)).toThrow(
				"No stored antigravity-cli credential 999",
			);
			expect(store.listCredentialBlocks([999])).toEqual([]);
		} finally {
			storage.close();
		}
	});

	it("scrubs agy rows a quarantined-database recovery restores", async () => {
		const dir = await scratch();
		// The quarantined store an older build wrote, its agy row still carrying tokens.
		const quarantined = path.join(dir, "agent.db.corrupt");
		const old = await SqliteAuthCredentialStore.open(quarantined);
		old.close();
		const raw = new Database(quarantined);
		const { type: _type, ...data } = LEGACY;
		raw.run(
			"INSERT INTO auth_credentials (provider, credential_type, data, identity_key, created_at, updated_at) VALUES ('antigravity-cli', 'oauth', ?, 'account:1169', 0, 0)",
			[JSON.stringify(data)],
		);
		raw.close();
		const dbPath = path.join(dir, "agent.db");
		const store = await SqliteAuthCredentialStore.open(dbPath);
		try {
			expect(store.salvageQuarantinedCredentials(quarantined)).toBe(1);
			expect(store.listAuthCredentials("antigravity-cli").map(row => row.credential)).toEqual([MARKER]);
		} finally {
			store.close();
		}
		expect(JSON.stringify(rawRows(dbPath))).not.toContain("legacy-");
	});

	it("refuses an agy upload to the broker and stores nothing", async () => {
		const broker = await startBrokerFixture();
		try {
			const response = await fetch(`${broker.handle.url}/v1/credential`, {
				method: "POST",
				headers: { Authorization: `Bearer ${BROKER_TOKEN}`, "content-type": "application/json" },
				body: JSON.stringify({ provider: "antigravity-cli", credential: LEGACY }),
			});
			expect(response.status).toBe(400);
			expect(await response.text()).not.toContain("legacy-");
			expect(broker.store.listAuthCredentials("antigravity-cli")).toEqual([]);
		} finally {
			await broker.close();
		}
	});
});
