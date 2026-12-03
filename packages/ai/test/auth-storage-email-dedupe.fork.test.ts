import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, type OAuthCredential, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { removeWithRetries } from "../../utils/src/temp";

describe("AuthStorage persistent session stickiness", () => {
	let tempDir = "";
	let dbPath = "";

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-auth-test-"));
		dbPath = path.join(tempDir, "auth.db");
	});

	afterEach(async () => {
		await removeWithRetries(tempDir);
	});

	it("keeps a persisted session on its own account, by row id, after a lower-index credential is removed", async () => {
		const provider = "unit-sticky-invalidation";
		const mk = (suffix: string): OAuthCredential => ({
			type: "oauth",
			refresh: `refresh-${suffix}`,
			access: `access-${suffix}`,
			expires: Date.now() + 3600_000,
			projectId: `project-${suffix}`,
			email: `user-${suffix}@example.com`,
		});
		const initialCredentials = [mk("a"), mk("b"), mk("c"), mk("d")];
		const remainingCredentials = initialCredentials.slice(1);

		let authStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(dbPath)));
		await authStorage.credentials.set(provider, initialCredentials);
		let rows = authStorage.credentials.list(provider);

		const control = new AuthStorage(
			new SqliteAuthCredentialStore(new Database(path.join(tempDir, "sticky-control.db"))),
		);
		await control.credentials.set(provider, remainingCredentials);
		let session: string | undefined;
		let stuckId = -1;
		let stuckIndex = -1;
		let stuckToken: string | undefined;
		let freshToken: string | undefined;
		try {
			for (let i = 0; i < 256 && session === undefined; i++) {
				const candidate = `sticky-probe-${i}`;
				const token = await authStorage.keys.get(provider, candidate);
				const expectedFreshToken = await control.keys.get(provider, candidate);
				const index = rows.findIndex(row => (row.credential as OAuthCredential).access === token);
				if (index >= 1 && index <= rows.length - 2 && token !== expectedFreshToken) {
					session = candidate;
					stuckIndex = index;
					stuckId = rows[index].id;
					stuckToken = token;
					freshToken = expectedFreshToken;
				}
			}
		} finally {
			control.close();
		}
		expect(session).toBeDefined();
		expect(freshToken).toBeDefined();

		expect(await authStorage.credentials.removeById(provider, rows[0].id)).toBe(true);
		authStorage.close();

		authStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(dbPath)));
		await authStorage.credentials.reload();
		rows = authStorage.credentials.list(provider);
		expect(rows.findIndex(row => row.id === stuckId)).toBe(stuckIndex - 1);
		// The account now at the pin's old index: where an index-only pin would wrongly land.
		const shifted = rows[stuckIndex]?.credential;
		const shiftedToken = shifted?.type === "oauth" ? shifted.access : undefined;
		expect(shiftedToken).toBeDefined();

		const resolved = await authStorage.keys.get(provider, session);
		authStorage.close();
		// Removing another account leaves the warm session on its own account, found by row id.
		expect(resolved).toBe(stuckToken);
		expect(resolved).not.toBe(shiftedToken);
		expect(resolved).not.toBe(freshToken);
	});
});
