import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { authPolicyFor } from "@oh-my-pi/pi-catalog/compat/auth";
import { AuthStorage, SqliteAuthCredentialStore } from "../src/auth-storage";
import { AGY_PROVIDER_MARKER } from "../src/providers/antigravity-cli/credentials";

const directories: string[] = [];
afterEach(async () => {
	await Promise.all(directories.splice(0).map(directory => fs.rm(directory, { recursive: true, force: true })));
});

// Contract: agy keeps its own sign-in in its normal home. OMP stores no Antigravity credential:
// `/login antigravity-cli` returns a local marker key and runs nothing to sign in, and the marker
// never reaches the broker or an export.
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
});
