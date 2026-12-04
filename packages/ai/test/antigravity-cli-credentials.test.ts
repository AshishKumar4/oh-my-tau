import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	AGY_OAUTH_CLIENT_ID,
	agyHasSignedIn,
	agyHomeCredentials,
	agyHomeOf,
} from "../src/providers/antigravity-cli/credentials";
import { getOAuthApiKey } from "../src/registry/oauth";
import { AgyAuthUrlParser, agyAuthorizationCode } from "../src/registry/oauth/antigravity-cli";

const directories: string[] = [];
afterEach(async () => {
	await Promise.all(directories.splice(0).map(directory => fs.rm(directory, { recursive: true, force: true })));
});

const HOME = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
/** A grant an earlier OMP exported from agy and kept in its own store. */
const legacyKey = JSON.stringify({
	token: "ya29.legacy-access-secret",
	refreshToken: "1//legacy-refresh-secret",
	expiresAt: Date.now() + 3_600_000,
	email: "account@example.test",
});

// Contract: agy owns its sign-in. OMP stores only the id of the agy home where agy signed in and
// renews its token; that id, never a token, is what a request carries.
describe("Antigravity CLI account handles", () => {
	it("stores a home id with no secret and resolves it back from the request key", async () => {
		const credentials = agyHomeCredentials(HOME);
		expect(credentials).toEqual({
			access: `agy-home:${HOME}`,
			refresh: `agy-home:${HOME}`,
			expires: 8.64e15,
			accountId: HOME,
		});
		const resolved = await getOAuthApiKey("antigravity-cli", { "antigravity-cli": credentials });
		if (!resolved) throw new Error("Expected a request key for the stored handle");
		expect(agyHomeOf(resolved.apiKey)).toBe(HOME);
	});

	it("refuses a token stored by an earlier OMP, without echoing it", () => {
		let message = "";
		try {
			agyHomeOf(legacyKey);
		} catch (error) {
			message = String(error);
		}
		expect(message).toContain("/login antigravity-cli");
		expect(message).not.toContain("legacy-access-secret");
		expect(message).not.toContain("legacy-refresh-secret");
		expect(() => agyHomeOf("not json")).toThrow("/login antigravity-cli");
		expect(() => agyHomeCredentials("../escape")).toThrow();
	});

	it("detects agy's completed sign-in by the file's presence", async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "agy-home-"));
		directories.push(home);
		expect(await agyHasSignedIn(home)).toBe(false);
		await fs.mkdir(path.join(home, "antigravity-cli"), { recursive: true });
		await fs.writeFile(path.join(home, "antigravity-cli", "antigravity-oauth-token"), "{}");
		expect(await agyHasSignedIn(home)).toBe(true);
	});
});

describe("Antigravity CLI authorization output", () => {
	const url = `https://accounts.google.com/o/oauth2/v2/auth?client_id=${AGY_OAUTH_CLIENT_ID}&state=fixture&scope=a%20b`;

	it("waits for a complete URL at every possible chunk boundary", () => {
		for (let boundary = 0; boundary <= url.length; boundary++) {
			const parser = new AgyAuthUrlParser();
			expect(parser.push(`Sign in:\n${url.slice(0, boundary)}`)).toBeUndefined();
			expect(parser.push(url.slice(boundary))).toBeUndefined();
			expect(parser.push("\nPaste code: ")).toBe(url);
		}
	});

	it("handles EOF and ANSI delimiters but rejects a different OAuth client", () => {
		expect(new AgyAuthUrlParser().push(url, true)).toBe(url);
		expect(new AgyAuthUrlParser().push(`${url}\x1b[0m`)).toBe(url);
		expect(() => new AgyAuthUrlParser().push("https://accounts.google.com/auth?client_id=wrong\n")).toThrow(
			"unexpected OAuth client",
		);
		expect(() => new AgyAuthUrlParser().push("x".repeat(65 * 1024))).toThrow("limit");
	});

	it("accepts codes and callback URLs, not failed callbacks or multiline input", () => {
		expect(agyAuthorizationCode("  fixture-code  ")).toBe("fixture-code");
		expect(agyAuthorizationCode("http://localhost/callback?code=one%2Btwo&state=fixture")).toBe("one+two");
		expect(() => agyAuthorizationCode("http://localhost/callback?error=access_denied")).toThrow();
		expect(() => agyAuthorizationCode("one\ntwo")).toThrow();
	});
});

describe("Antigravity CLI login handoff", () => {
	it.skipIf(process.platform === "win32")(
		"adopts agy's own sign-in as the account home, returns no token, suppresses child errors and cancels",
		async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-login-"));
			directories.push(root);
			const executable = path.join(root, "fixture-agy");
			await fs.writeFile(
				executable,
				`#!${process.execPath}
import * as fs from "node:fs/promises";
import * as path from "node:path";
if (process.env.SSH_TTY !== "omp-agy-file-auth") process.exit(9);
const args = process.argv.slice(2);
const appData = args[args.indexOf("--app-data-dir") + 1];
process.stdout.write("https://accounts.google.com/o/oauth2/v2/auth?client_id=${AGY_OAUTH_CLIENT_ID}&state=fixture\\n");
const code = (await Bun.stdin.text()).trim();
if (code !== "fixture-code") process.exit(8);
if (process.env.FIXTURE_MODE === "failure") {
	process.stderr.write("secret-native-error-payload");
	process.exit(1);
}
await fs.mkdir(appData, {recursive: true, mode: 0o700});
await fs.writeFile(path.join(appData, "antigravity-oauth-token"), JSON.stringify({
	token: { access_token: "secret-agy-access", refresh_token: "secret-agy-refresh" }, auth_method: "consumer"
}), {mode: 0o600});
`,
				{ mode: 0o700 },
			);
			const moduleUrl = new URL("../src/registry/oauth/antigravity-cli.ts", import.meta.url).href;
			for (const mode of ["success", "failure", "cancel"]) {
				const runner = `
import { loginAntigravityCli } from ${JSON.stringify(moduleUrl)};
const controller = new AbortController();
try {
	const credentials = await loginAntigravityCli({
		signal: controller.signal,
		onAuth: () => { if (process.env.FIXTURE_MODE === "cancel") controller.abort("secret-cancel-reason"); },
		onPrompt: async () => process.env.FIXTURE_MODE === "cancel" ? new Promise(() => {}) : "fixture-code"
	});
	console.log(JSON.stringify({ credentials }));
} catch (error) {
	console.log(JSON.stringify({error: String(error)}));
}
`;
				const child = Bun.spawn([process.execPath, "--eval", runner], {
					env: {
						...process.env,
						HOME: root,
						USERPROFILE: root,
						PI_CONFIG_DIR: ".omp-fixture",
						PI_CODING_AGENT_DIR: path.join(root, "agent"),
						PI_AGY_PATH: executable,
						FIXTURE_MODE: mode,
					},
					stdout: "pipe",
					stderr: "pipe",
				});
				try {
					const text = await new Response(child.stdout).text();
					const stderr = await new Response(child.stderr).text();
					expect(await child.exited).toBe(0);
					expect(text + stderr).not.toContain("secret-");
					const result = JSON.parse(text);
					if (mode === "success") {
						const home = result.credentials.accountId;
						expect(result.credentials).toEqual({
							access: `agy-home:${home}`,
							refresh: `agy-home:${home}`,
							expires: 8.64e15,
							accountId: home,
						});
						// agy's sign-in stays where agy wrote it, in the home the handle names.
						const token = path.join(
							root,
							".omp-fixture",
							"antigravity-cli",
							"gemini",
							home,
							"antigravity-cli",
							"antigravity-oauth-token",
						);
						expect(await Bun.file(token).text()).toContain("secret-agy-access");
					} else expect(result.error).toContain(mode === "cancel" ? "cancelled" : "sign-in failed");
				} finally {
					child.kill("SIGKILL");
				}
			}
		},
		15_000,
	);
});
