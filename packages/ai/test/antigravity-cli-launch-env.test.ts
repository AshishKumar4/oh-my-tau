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

// Contract: agy's home is the user's own, so OMP writes its agent definition under OMP's name and
// never replaces a file of that name it did not write.
describe("OMP's agent definition in agy's shared config", () => {
	it("writes once, updates its own file, and refuses to replace the user's", async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "agy-agent-def-"));
		try {
			const file = path.join(home, "config", "agents", "omp-bridge.md");
			await writeAgentDefinition(home);
			const written = await Bun.file(file).text();
			expect(written).toStartWith("---\nname: omp-bridge\n");
			// An older OMP definition is OMP's own, so it is updated.
			await Bun.write(file, "---\nname: omp-bridge\ndescription: older\n---\n");
			await writeAgentDefinition(home);
			expect(await Bun.file(file).text()).toBe(written);
			// A file of that name the user wrote stays as it was.
			await Bun.write(file, "---\nname: something-else\n---\nmine\n");
			await expect(writeAgentDefinition(home)).rejects.toThrow("belongs to you");
			expect(await Bun.file(file).text()).toBe("---\nname: something-else\n---\nmine\n");
		} finally {
			await fs.rm(home, { recursive: true, force: true });
		}
	});
});
