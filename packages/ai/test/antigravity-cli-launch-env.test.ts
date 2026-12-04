import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AGY_AUTO_COMPACT_DEFAULT, agyLaunchEnv } from "../src/providers/antigravity-cli/binary";
import { writeAgentDefinition } from "../src/providers/antigravity-cli/host";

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
		// agy runs on its normal login: OMP adds no storage override.
		expect(env.SSH_TTY).toBeUndefined();
	});

	it.each(["700000", "800K", "0.5M", "80%"])("passes a user-set override (%s) through unchanged", value => {
		expect(agyLaunchEnv({ AGY_CLI_AUTO_COMPACT_OVERRIDE: value }).AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe(value);
	});
});

// Contract: agy's home is the user's own. OMP creates its agent definition exclusively, uses an
// existing file only when it is exactly OMP's, and never modifies a file it did not write.
describe("OMP's agent definition in agy's shared config", () => {
	it("creates it once and declines any other file of that name, OMP-shaped or not", async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "agy-agent-def-"));
		try {
			const file = path.join(home, "config", "agents", "omp-bridge.md");
			await writeAgentDefinition(home);
			const written = await Bun.file(file).text();
			expect(written).toStartWith("---\nname: omp-bridge\n");
			await writeAgentDefinition(home);
			expect(await Bun.file(file).text()).toBe(written);
			// The user's own agent of that name, with the same header, stays as it was.
			for (const mine of ["---\nname: omp-bridge\ndescription: mine\n---\nmine\n", "---\nname: other\n---\n"]) {
				await Bun.write(file, mine);
				await expect(writeAgentDefinition(home)).rejects.toThrow("not OMP's");
				expect(await Bun.file(file).text()).toBe(mine);
			}
		} finally {
			await fs.rm(home, { recursive: true, force: true });
		}
	});
});
