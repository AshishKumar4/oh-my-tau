import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { authPolicyFor } from "@oh-my-pi/pi-catalog/compat/auth";
import { AuthStorage, maskApiKey, SqliteAuthCredentialStore } from "../src/auth-storage";
import { AGY_PROVIDER_MARKER } from "../src/providers/antigravity-cli/credentials";

const directories: string[] = [];
afterEach(async () => {
	await Promise.all(directories.splice(0).map(directory => fs.rm(directory, { recursive: true, force: true })));
});

// Contract: agy keeps its own sign-in in its normal home. OMP stores no Antigravity credential:
// `/login antigravity-cli` returns a local marker key, runs nothing to sign in unless the user adds
// an account, and the marker never reaches the broker or an export.
describe("Antigravity CLI provider marker", () => {
	it("is a device-bound, non-refreshing local key", () => {
		expect(AGY_PROVIDER_MARKER).toBe("agy");
		const policy = authPolicyFor("antigravity-cli");
		expect(policy?.deviceBound).toBe(true);
		expect(policy?.apiKeyFormat).toBe("bearer");
	});

	it("never reaches the auth broker's snapshot", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-marker-"));
		directories.push(dir);
		const store = await SqliteAuthCredentialStore.open(path.join(dir, "agent.db"));
		const storage = new AuthStorage(store);
		try {
			await storage.credentials.set("antigravity-cli", [
				{ type: "api_key", key: AGY_PROVIDER_MARKER, source: "login" },
			]);
			await storage.credentials.set("anthropic", [{ type: "api_key", key: "sk-ant-other" }]);
			expect(storage.credentials.snapshot().credentials.map(entry => entry.provider)).toEqual(["anthropic"]);
		} finally {
			storage.close();
		}
	});

	it.skipIf(process.platform === "win32")(
		"login points the user at agy's own sign-in, stores the marker, and never runs agy",
		async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-login-"));
			directories.push(root);
			const ran = path.join(root, "ran");
			const executable = path.join(root, "fixture-agy");
			await fs.writeFile(executable, `#!${process.execPath}\nawait Bun.write(${JSON.stringify(ran)}, "ran");\n`, {
				mode: 0o700,
			});
			const moduleUrl = new URL("../src/registry/oauth/antigravity-cli.ts", import.meta.url).href;
			const runner = `
import { loginAntigravityCli } from ${JSON.stringify(moduleUrl)};
const prompts = [];
const credentials = await loginAntigravityCli({ onPrompt: async prompt => { prompts.push(prompt); return ""; } });
console.log(JSON.stringify({ credentials, prompts }));
`;
			const child = Bun.spawn([process.execPath, "--eval", runner], {
				env: {
					...process.env,
					HOME: root,
					USERPROFILE: root,
					PI_CONFIG_DIR: ".omp-fixture",
					PI_AGY_PATH: executable,
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			const text = await new Response(child.stdout).text();
			expect(await child.exited).toBe(0);
			const result = JSON.parse(text);
			expect(result.credentials).toBe(AGY_PROVIDER_MARKER);
			expect(result.prompts).toHaveLength(1);
			// The prompt names the agy OMP resolved, the one whose sign-in OMP runs on.
			expect(result.prompts[0].message).toContain(`\`${executable}\``);
			expect(result.prompts[0].allowEmpty).toBe(true);
			expect(await Bun.file(ran).exists()).toBe(false);
		},
		15_000,
	);

	it("rotates between the stored accounts when one runs out of quota, and stores no other key", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-accounts-"));
		directories.push(dir);
		const storage = new AuthStorage(await SqliteAuthCredentialStore.open(path.join(dir, "agent.db")));
		try {
			for (const key of ["agy", "agy:bob@example.com", "agy:../../evil", "ya29.secret", "agy:bob@example.com"]) {
				await storage.credentials.addApiKey("antigravity-cli", key).catch(() => undefined);
			}
			const keys = storage.credentials
				.pooledApiKeys("antigravity-cli")
				.map(row => row.credential.key)
				.sort();
			expect(keys).toEqual(["agy", "agy:bob@example.com"]);
			expect(keys.map(maskApiKey)).toEqual(["agy's own sign-in", "bob@example.com"]);

			const first = await storage.keys.get("antigravity-cli", "session");
			expect(await storage.keys.get("antigravity-cli", "session")).toBe(first);
			await storage.limits.rotate("antigravity-cli", "session", {
				apiKey: first,
				error: Object.assign(
					new Error("Antigravity CLI rate limited: Individual quota reached. Resets in 66h35m0s."),
					{ status: 429 },
				),
			});
			const second = await storage.keys.get("antigravity-cli", "session");
			expect([first, second].sort()).toEqual(keys);
			const [block] = storage.blocks.list(storage.credentials.list("antigravity-cli").map(row => row.id));
			expect((block?.blockedUntilMs ?? 0) - Date.now()).toBeGreaterThan(66 * 3_600_000);
		} finally {
			storage.close();
		}
	});

	it("lifts agy's own spent quota for every reader once agy is signed in to another account, and keeps a manual hold", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-switch-"));
		directories.push(root);
		const url = (file: string) => JSON.stringify(new URL(`../src/${file}`, import.meta.url).href);
		// Each step reads the blocks as the usage report and the phone do, before any session picks a key.
		const runner = `
import * as fs from "node:fs";
import { AuthStorage, SqliteAuthCredentialStore } from ${url("auth-storage.ts")};
const signIn = at => { fs.writeFileSync(process.env.HOME + "/.gemini/antigravity-unified-session", ""); fs.utimesSync(process.env.HOME + "/.gemini/antigravity-unified-session", at, at); };
fs.mkdirSync(process.env.HOME + "/.gemini");
const now = Date.now() / 1000;
signIn(now - 3600);
const store = await SqliteAuthCredentialStore.open(process.env.HOME + "/agent.db");
const storage = new AuthStorage(store);
const { id } = await storage.credentials.addApiKey("antigravity-cli", "agy");
const refused = () => storage.limits.rotate("antigravity-cli", "s", { apiKey: "agy", error: Object.assign(new Error("Individual quota reached. Resets in 66h35m0s."), { status: 429 }) });
const seen = () => ({
	blocks: storage.blocks.list([id]).map(block => block.blockScope),
	usageLimits: storage.blocks.usageLimitBlocks("antigravity-cli").length,
});
const steps = [seen()];
await refused();
steps.push(seen());
// Signed in to another account: nothing of the first one's limit is left, and the next request takes it.
signIn(now + 5);
steps.push({ ...seen(), key: await storage.keys.get("antigravity-cli", "s") });
// Back to the first account, which is still out of quota: its next refusal blocks it again. (A sign-in is the
// time on agy's marker file; any other time is another sign-in, and this one comes before the refusal.)
signIn(now - 1800);
await refused();
steps.push(seen());
// A limit the store could not take is known here alone, and ends with the sign-in all the same.
store.upsertCredentialBlock = () => { throw new Error("disk full"); };
signIn(now + 7);
await refused();
steps.push(seen());
signIn(now + 8);
steps.push(seen());
delete store.upsertCredentialBlock;
storage.holdCredential("antigravity-cli", id);
signIn(now + 10);
steps.push(seen());
storage.close();
console.log(JSON.stringify(steps));
`;
		const child = Bun.spawn([process.execPath, "--eval", runner], {
			env: { ...process.env, HOME: root, USERPROFILE: root, PI_CONFIG_DIR: ".omp-fixture" },
			stdout: "pipe",
			stderr: "inherit",
		});
		expect(JSON.parse(await new Response(child.stdout).text())).toEqual([
			{ blocks: [], usageLimits: 0 },
			{ blocks: [""], usageLimits: 1 },
			{ blocks: [], usageLimits: 0, key: "agy" },
			{ blocks: [""], usageLimits: 1 },
			{ blocks: [], usageLimits: 1 },
			{ blocks: [], usageLimits: 0 },
			{ blocks: ["hold"], usageLimits: 0 },
		]);
	}, 15_000);

	it.skipIf(process.platform === "win32")(
		"adds an account through agy's own login, in a home that shares the user's conversations and rules",
		async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-add-"));
			directories.push(root);
			const executable = path.join(root, "fixture-agy");
			// agy's login: it prints a link, reads the code, keeps the sign-in in the home it was given, names the account.
			await fs.writeFile(
				executable,
				`#!${process.execPath}
import * as fs from "node:fs";
const home = process.argv[process.argv.indexOf("--gemini-dir") + 1];
if (!process.argv.includes("--login") || process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== "1") process.exit(3);
console.log("Open this link in a browser to log in with Google:\\n\\n  https://accounts.google.com/o/oauth2/auth?x=1\\n");
const code = await new Promise(resolve => process.stdin.once("data", data => resolve(String(data).trim())));
if (code !== "good-code") { console.log("Error: bad code"); process.exit(1); }
fs.writeFileSync(home + "/antigravity-cli/antigravity-oauth-token", "agy's");
console.log("Logged in as Bob@example.com.");
process.exit(0);
`,
				{ mode: 0o700 },
			);
			const gemini = path.join(root, ".gemini");
			await fs.mkdir(gemini);
			await fs.writeFile(path.join(gemini, "AGENTS.md"), "my rules");
			const url = (file: string) => JSON.stringify(new URL(`../src/${file}`, import.meta.url).href);
			const runner = `
import * as fs from "node:fs";
import { loginAntigravityCli } from ${url("registry/oauth/antigravity-cli.ts")};
import { agyAccountHome, removeAgyAccount } from ${url("providers/antigravity-cli/accounts.ts")};
import { agyAccountsDir } from ${url("providers/antigravity-cli/binary.ts")};
const links = [];
const login = code => loginAntigravityCli({
	onPrompt: async () => "add",
	onAuth: info => links.push(info.url),
	onManualCodeInput: async () => code,
});
const failure = await login("bad-code").catch(error => String(error));
const marker = await login("good-code");
const home = agyAccountHome(marker);
fs.writeFileSync(home + "/antigravity-cli/conversations/one.db", "conversation");
const added = { homes: fs.readdirSync(agyAccountsDir()), rules: fs.readFileSync(home + "/AGENTS.md", "utf8") };
await removeAgyAccount(marker);
console.log(JSON.stringify({ failure, marker, links, added, left: fs.readdirSync(agyAccountsDir()) }));
`;
			const child = Bun.spawn([process.execPath, "--eval", runner], {
				env: {
					...process.env,
					HOME: root,
					USERPROFILE: root,
					PI_CONFIG_DIR: ".omp-fixture",
					PI_AGY_PATH: executable,
				},
				stdout: "pipe",
				stderr: "inherit",
			});
			const result = JSON.parse(await new Response(child.stdout).text());
			expect(await child.exited).toBe(0);
			expect(result).toEqual({
				failure: expect.stringContaining("agy could not sign in: Error: bad code"),
				marker: "agy:bob@example.com",
				links: Array(2).fill("https://accounts.google.com/o/oauth2/auth?x=1"),
				added: { homes: ["bob@example.com"], rules: "my rules" },
				left: [],
			});
			// Removing the account leaves the conversation it shares.
			expect(await fs.readdir(path.join(gemini, "antigravity-cli", "conversations"))).toEqual(["one.db"]);
		},
		20_000,
	);
});
