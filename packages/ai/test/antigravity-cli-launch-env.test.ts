import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AGY_AUTO_COMPACT_DEFAULT, agyLaunchEnv } from "../src/providers/antigravity-cli/binary";
import { AGY_OAUTH_CLIENT_ID } from "../src/providers/antigravity-cli/credentials";

const directories: string[] = [];
afterEach(async () => {
	for (const directory of directories.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

// Contract: every agy process OMP starts gets agy's own auto-compaction threshold through
// `AGY_CLI_AUTO_COMPACT_OVERRIDE` (stock agy supports it): `90%` by default, the user's value when
// they set one in OMP's environment.
describe("agy launch environment", () => {
	it("sets the auto-compaction override to 90% and leaves OMP's environment alone", () => {
		const base = { PATH: "/usr/bin", HOME: "/home/user" };
		const env = agyLaunchEnv(base);
		expect(AGY_AUTO_COMPACT_DEFAULT).toBe("90%");
		expect(env).toMatchObject({ PATH: "/usr/bin", HOME: "/home/user", AGY_CLI_AUTO_COMPACT_OVERRIDE: "90%" });
		expect(base).toEqual({ PATH: "/usr/bin", HOME: "/home/user" });
	});

	it.each(["700000", "800K", "0.5M", "80%"])("passes a user-set override (%s) through unchanged", value => {
		expect(agyLaunchEnv({ AGY_CLI_AUTO_COMPACT_OVERRIDE: value }).AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe(value);
	});

	it.skipIf(process.platform === "win32")(
		"reaches the agy process OMP spawns to sign in, with the user's value when set",
		async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-launch-env-"));
			directories.push(root);
			const record = path.join(root, "env.json");
			const executable = path.join(root, "fixture-agy");
			// Records its environment, offers agy's sign-in URL, then fails the sign-in.
			await fs.writeFile(
				executable,
				[
					`#!${process.execPath}`,
					`await Bun.write(${JSON.stringify(record)}, JSON.stringify({ override: process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE ?? null }));`,
					`process.stdout.write("https://accounts.google.com/o/oauth2/v2/auth?client_id=${AGY_OAUTH_CLIENT_ID}&state=fixture\\n");`,
					"await Bun.stdin.text();",
					"process.exit(3);",
				].join("\n"),
				{ mode: 0o700 },
			);
			const moduleUrl = new URL("../src/registry/oauth/antigravity-cli.ts", import.meta.url).href;
			const runner = `
import { loginAntigravityCli } from ${JSON.stringify(moduleUrl)};
await loginAntigravityCli({ onPrompt: async () => "unused" }).catch(() => {});
`;
			for (const [userValue, expected] of [
				[undefined, "90%"],
				["0.5M", "0.5M"],
			] as const) {
				await fs.rm(record, { force: true });
				const env: Record<string, string | undefined> = {
					...process.env,
					HOME: root,
					USERPROFILE: root,
					PI_CONFIG_DIR: ".omp-fixture",
					PI_CODING_AGENT_DIR: path.join(root, "agent"),
					PI_AGY_PATH: executable,
				};
				if (userValue === undefined) delete env.AGY_CLI_AUTO_COMPACT_OVERRIDE;
				else env.AGY_CLI_AUTO_COMPACT_OVERRIDE = userValue;
				const child = Bun.spawn([process.execPath, "--eval", runner], { env, stdout: "pipe", stderr: "pipe" });
				expect(await child.exited).toBe(0);
				expect(await Bun.file(record).json()).toEqual({ override: expected });
			}
		},
		15_000,
	);
});
