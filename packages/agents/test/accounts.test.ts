/**
 * The accounts a session's program runs on, from a store of Omoi Agent's kind in the test's home: one account picked
 * for each turn is the one the program gets, the store's holds count, and while the store keeps accounts of the
 * provider the program never falls back to its own sign-in.
 */
import { describe, expect, it } from "bun:test";
import { AuthStorage, type OAuthCredential } from "@oh-my-pi/pi-ai";
import { handover } from "../src/accounts/handover";
import { home, stops, useHomes } from "./harness";

/** A sign-in of the store, far from running out, so that nothing renews it. */
function signIn(name: string): OAuthCredential {
	return { type: "oauth", access: `access-${name}`, refresh: `refresh-${name}`, expires: Date.now() + 86_400_000, email: `${name}@example.test` };
}

/** The access token the store keeps for the account in row `id`. */
function accessOf(auth: AuthStorage, id: number | undefined): string | undefined {
	const credential = auth.credentials.list("anthropic").find(row => row.id === id)?.credential;
	return credential?.type === "oauth" ? credential.access : undefined;
}

async function store(): Promise<AuthStorage> {
	const auth = await AuthStorage.create(home.join("agent.db"));
	stops.push(async () => auth.close());
	return auth;
}

describe("the accounts of a session", () => {
	useHomes();

	it("hands the program the account picked for the turn, moves off a held one, and never its own sign-in", async () => {
		const auth = await store();
		await auth.credentials.set("anthropic", [signIn("first"), signIn("second")]);
		const accounts = handover("claude", auth, "session-1");
		const { credentials } = await accounts.start();
		if (!credentials) throw new Error("Claude gets its token by asking");
		const token = await credentials.oauthToken("anthropic");
		const running = accounts.current;
		expect(token).toBe(accessOf(auth, running?.id));
		expect(await accounts.serves("claude-model")).toBe("same");

		// The owner holds that account: the next turn runs on the other, and asking again does not pick anew.
		if (!running) throw new Error("No account picked");
		auth.holdCredential("anthropic", running.id);
		expect(await accounts.serves("claude-model")).toBe("other");
		const moved = await credentials.oauthToken("anthropic");
		expect(accounts.current?.id).not.toBe(running.id);
		expect(moved).toBe(accessOf(auth, accounts.current?.id));

		// All held: no turn, and the program is not left on a sign-in of its own.
		for (const row of auth.credentials.list("anthropic")) auth.holdCredential("anthropic", row.id);
		expect(await accounts.serves("claude-model")).toBe("none");
		await expect(credentials.oauthToken("anthropic")).rejects.toThrow();
		expect(accounts.secrets).toContain(String(token));
	});

	it("leaves a program its own sign-in where the store keeps no account of its provider", async () => {
		const auth = await store();
		const accounts = handover("codex", auth, "session-2");
		expect(await accounts.start()).toEqual({});
		expect(accounts.current).toBeUndefined();
		expect(await accounts.serves("gpt-5.5")).toBe("same");
	});
});
