import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { AGY_AUTO_COMPACT_DEFAULT, agyLaunchEnv, agySignInScope } from "../src/providers/antigravity-cli/binary";

const cleanup: string[] = [];
afterEach(async () => {
	for (const dir of cleanup.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A home where agy keeps its files, driven the way agy 1.6.2 writes them on sign-in, refresh and sign-out. */
async function agyHome() {
	const home = await mkdtemp(path.join(tmpdir(), "agy-sign-in-"));
	cleanup.push(home);
	const geminiDir = path.join(home, ".gemini");
	await mkdir(path.join(geminiDir, "antigravity-cli"), { recursive: true });
	const session = path.join(geminiDir, "antigravity-unified-session");
	const file = path.join(geminiDir, "antigravity-cli", "antigravity-oauth-token-unified");
	return {
		geminiDir,
		scope: () => agySignInScope(geminiDir),
		signIn: async (account: string, at: number, keyring = true) => {
			await writeFile(session, "");
			await utimes(session, at, at);
			if (!keyring) await writeFile(file, account);
		},
		refresh: () => writeFile(file, "refreshed"),
		signOut: async () => {
			for (const entry of [session, file]) await rm(entry, { force: true });
		},
	};
}

// Contract: every agy process OMP starts gets agy's own auto-compaction threshold through
// `AGY_CLI_AUTO_COMPACT_OVERRIDE` (stock agy supports it): `90%` by default, the user's value when
// they set one in OMP's environment. agy picks its sign-in store from SSH session variables, so
// OMP drops them: a tmux pane that once came through SSH still runs agy on this machine's sign-in.
describe("agy launch environment", () => {
	it("sets the auto-compaction override to 90%, drops SSH session variables, and leaves OMP's environment alone", async () => {
		const { geminiDir } = await agyHome();
		const base = {
			PATH: "/usr/bin",
			HOME: "/home/user",
			DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
			SSH_AUTH_SOCK: "/run/user/1000/gcr/ssh",
			SSH_CONNECTION: "127.0.0.1 55112 127.0.0.1 22",
			SSH_CLIENT: "127.0.0.1 55112 22",
			SSH_TTY: "/dev/pts/3",
		};
		const snapshot = { ...base };
		const env = agyLaunchEnv(geminiDir, base);
		expect(AGY_AUTO_COMPACT_DEFAULT).toBe("90%");
		expect(env).toEqual({
			PATH: "/usr/bin",
			HOME: "/home/user",
			DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
			SSH_AUTH_SOCK: "/run/user/1000/gcr/ssh",
			AGY_CLI_DISABLE_AUTO_UPDATE: "1",
			AGY_CLI_AUTO_COMPACT_OVERRIDE: "90%",
		});
		expect(base).toEqual(snapshot);
	});

	it.each(["700000", "800K", "0.5M", "80%"])("passes a user-set override (%s) through unchanged", async value => {
		const { geminiDir } = await agyHome();
		expect(agyLaunchEnv(geminiDir, { AGY_CLI_AUTO_COMPACT_OVERRIDE: value }).AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe(
			value,
		);
	});
});

// Contract: agy keeps its sign-in in the system keyring, or in a file when the agy that signed in could not reach
// the keyring, which then still holds the previous account. OMP runs agy on the newer copy, and tells one sign-in
// from the next, but never from a token refresh.
describe("agy's sign-in", () => {
	it("changes with every new sign-in and with no token refresh, and is undefined while signed out", async () => {
		const agy = await agyHome();
		expect(agy.scope()).toBeUndefined();
		await agy.signIn("alice", 1_000);
		const alice = agy.scope();
		expect(alice).toBeDefined();
		expect(agy.scope()).toBe(alice);

		await agy.signIn("bob", 1_000, false);
		const bob = agy.scope();
		expect(bob).not.toBe(alice);
		await agy.refresh();
		expect(agy.scope()).toBe(bob);

		await agy.signOut();
		expect(agy.scope()).toBeUndefined();
		// The same account signed in again: a process from before may still run on another one.
		await agy.signIn("bob", 2_000);
		expect(agy.scope()).toBeDefined();
		expect(agy.scope()).not.toBe(bob);
	});

	it.if(process.platform === "linux")("keeps agy off the keyring only while a sign-in file exists", async () => {
		const agy = await agyHome();
		const bus = { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" };
		const address = () => agyLaunchEnv(agy.geminiDir, bus).DBUS_SESSION_BUS_ADDRESS;
		await agy.signIn("alice", 1_000);
		expect(address()).toBe(bus.DBUS_SESSION_BUS_ADDRESS);
		await agy.signIn("bob", 1_000, false);
		expect(address()).toBe("unix:path=/nonexistent");
		await agy.signOut();
		await agy.signIn("carol", 2_000);
		expect(address()).toBe(bus.DBUS_SESSION_BUS_ADDRESS);
	});
});
