/** Adding an account as a phone does, in a home of its own: a made-up provider's sign-in, a key, and the hub's acts. */
import { expect, it } from "bun:test";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { CLI, Home, Wire } from "./wire";

const source = (file: string) => JSON.stringify(new URL(`../../src/${file}`, import.meta.url).pathname);
const oauthRegistry = JSON.stringify(new URL("../../../ai/src/registry/oauth/index.ts", import.meta.url).pathname);

const RUNNER = `
import { registerOAuthProvider } from ${oauthRegistry};
import { discoverAuthStorage } from ${source("sdk.ts")};
import { SignIn, listProviders, runAddKey, runSignIn } from ${source("remote/accounts.ts")};
let logins = 0;
registerOAuthProvider({
	id: "stand-in",
	name: "Stand-in",
	login: async callbacks => {
		logins += 1;
		callbacks.onAuth({ url: "https://sign-in.example.test/" + logins });
		// What a phone pastes: the address its browser ended on, the PC's localhost it could not reach.
		const pasted = await callbacks.onManualCodeInput();
		if (!pasted.includes("code=good")) throw new Error("The code was not accepted");
		return { access: "secret-token-" + logins, refresh: "secret-refresh-" + logins, expires: Date.now() + 3_600_000, email: "stand-in-" + logins + "@example.test" };
	},
});
const steps = [];
const flow = pasted => {
	const signIn = new SignIn((n, step) => {
		steps.push(step);
		if (step.kind === "paste") signIn.reply(n, pasted);
	});
	return signIn;
};
const stored = async () => {
	const auth = await discoverAuthStorage();
	const rows = auth.credentials.list("stand-in").map(row => row.credential.email);
	auth.close();
	return rows;
};
const seen = {};
seen.offered = (await listProviders()).find(provider => provider.id === "stand-in");
await runSignIn(flow("http://localhost:1455/callback?code=good"), "stand-in", { accepted: true, own: false });
await runSignIn(flow("http://localhost:1455/callback?code=bad"), "stand-in", { accepted: true, own: false });
// Given up while it waits for the paste: it ends at once, and stores nothing.
const givenUp = new SignIn((n, step) => {
	steps.push(step);
	if (step.kind === "paste") givenUp.cancel();
});
await runSignIn(givenUp, "stand-in", { accepted: true, own: false });
seen.stored = await stored();
await runAddKey(flow(""), "openai", "sk-secret-key-0123456789");
seen.steps = steps.map(step => (step.kind === "done" ? [step.kind, step.account.label] : step.kind === "failed" ? [step.kind, step.reason] : [step.kind]));
seen.leaked = JSON.stringify(steps).match(/secret-token|secret-refresh|sk-secret-key/g);
console.log(JSON.stringify(seen));
process.exit(0);
`;

it("adds an account through /login's own sign-in as steps, and a key, and gives a sign-in up", async () => {
	using home = TempDir.createSync("@pi-remote-accounts-");
	const child = Bun.spawn([process.execPath, "--eval", RUNNER], {
		cwd: home.path(),
		env: { PATH: Bun.env.PATH, HOME: home.path(), PI_TEST_RUNTIME: "1" },
		stdout: "pipe",
		stderr: "inherit",
	});
	expect(JSON.parse((await new Response(child.stdout).text()).trim().split("\n").at(-1)!)).toEqual({
		offered: { id: "stand-in", name: "Stand-in", signIn: true, key: false },
		stored: ["stand-in-1@example.test"],
		steps: [
			["open"],
			["paste"],
			["done", "stand-in-1@example.test"],
			["open"],
			["paste"],
			["failed", "The code was not accepted"],
			["open"],
			["paste"],
			["failed", "The sign-in was given up"],
			["done", "API key"],
		],
		leaked: null,
	});
}, 120_000);

it("adds keys over the hub, and `use` and `hold` do what they did", async () => {
	await using home = new Home();
	await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env, true);
	// The keys of the usage rows: their row and whether they are held.
	const keys = async () => {
		const { data } = await wire.ask("usage");
		if (!isRecord(data) || !Array.isArray(data.accounts)) throw new Error("No usage came");
		return data.accounts
			.filter(isRecord)
			.filter(row => row.provider === "openai")
			.map(row => ({ id: Number(row.credentialId), held: row.hold !== undefined }));
	};
	const add = async (fields: Record<string, unknown>) => {
		const { data } = await wire.ask("add", fields);
		if (!isRecord(data) || typeof data.signIn !== "string") throw new Error("The adding did not start");
		return data.signIn;
	};
	expect((await wire.next(frame => frame.t === "ready")).features).toContain("accounts");
	expect((await wire.ask("providers")).data).toContainEqual(
		expect.objectContaining({ id: "anthropic", signIn: true }),
	);
	for (const key of ["sk-wire-first-0123456789", "sk-wire-second-0123456789"]) {
		const signIn = await add({ provider: "openai", how: "key", key });
		expect(await wire.next(frame => frame.t === "signIn" && frame.signIn === signIn)).toMatchObject({
			n: 1,
			step: { kind: "done" },
		});
	}
	const [first, second] = await keys();
	// `use` lets sessions use this account and holds the provider's others, as it always has.
	await wire.ask("use", { provider: "openai", credentialId: second!.id });
	expect(await keys()).toEqual([
		{ id: first!.id, held: true },
		{ id: second!.id, held: false },
	]);
	await wire.ask("hold", { provider: "openai", credentialId: second!.id, held: true });
	expect((await keys()).every(row => row.held)).toBe(true);
	await wire.ask("hold", { provider: "openai", credentialId: first!.id, held: false });
	expect((await keys()).map(row => row.held)).toEqual([false, true]);
	// An adding that ended takes no more answers, and cannot be given up again.
	const over = await add({ provider: "openai", how: "key", key: "sk-wire-third-0123456789" });
	await wire.next(frame => frame.t === "signIn" && frame.signIn === over);
	expect((await wire.ask("signInCancel", { signIn: over })).error).toBe("This sign-in is over. Start again.");
	// What usage shows of a key is its mask; the key itself never comes back.
	expect(JSON.stringify(wire.log.filter(entry => entry.from === "hub"))).not.toMatch(/sk-wire-\w+-0123456789/);
}, 120_000);
