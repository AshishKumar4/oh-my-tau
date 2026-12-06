import { describe, expect, it } from "bun:test";
import { AGY_AUTO_COMPACT_DEFAULT, agyLaunchEnv } from "../src/providers/antigravity-cli/binary";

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
