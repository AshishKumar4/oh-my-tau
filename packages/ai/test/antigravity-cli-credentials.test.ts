import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { agyProviderMarker } from "../src/providers/antigravity-cli/credentials";
import { getOAuthApiKey } from "../src/registry/oauth";

const directories: string[] = [];
afterEach(async () => {
	await Promise.all(directories.splice(0).map(directory => fs.rm(directory, { recursive: true, force: true })));
});

// Contract: agy keeps its own sign-in in its normal home. OMP stores no Antigravity credential:
// `/login antigravity-cli` stores one fixed marker row and runs nothing to sign in.
describe("Antigravity CLI provider marker", () => {
	it("is a fixed, secret-free row that resolves to a request key", async () => {
		const marker = agyProviderMarker();
		expect(marker).toEqual({ access: "agy", refresh: "agy", expires: 8.64e15, accountId: "agy" });
		const resolved = await getOAuthApiKey("antigravity-cli", { "antigravity-cli": marker });
		expect(resolved?.apiKey).toBeString();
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
			expect(result.credentials).toEqual(agyProviderMarker());
			expect(result.prompts).toHaveLength(1);
			expect(result.prompts[0].message).toContain(`run \`${executable}\` in a terminal`);
			expect(result.prompts[0].allowEmpty).toBe(true);
			expect(await Bun.file(ran).exists()).toBe(false);
		},
		15_000,
	);
});
