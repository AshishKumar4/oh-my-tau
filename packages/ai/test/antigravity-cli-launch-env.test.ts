import { describe, expect, it } from "bun:test";
import { AGY_AUTO_COMPACT_DEFAULT, agyLaunchEnv } from "../src/providers/antigravity-cli/binary";

// Contract: every agy process OMP starts gets agy's own auto-compaction threshold through
// `AGY_CLI_AUTO_COMPACT_OVERRIDE` (stock agy supports it): `90%` by default, the user's value when
// they set one in OMP's environment. agy picks its sign-in store from SSH session variables, so
// OMP drops them: a tmux pane that once came through SSH still runs agy on this machine's sign-in.
describe("agy launch environment", () => {
	it("sets the auto-compaction override to 90%, drops SSH session variables, and leaves OMP's environment alone", () => {
		const base = {
			PATH: "/usr/bin",
			HOME: "/home/user",
			SSH_AUTH_SOCK: "/run/user/1000/gcr/ssh",
			SSH_CONNECTION: "127.0.0.1 55112 127.0.0.1 22",
			SSH_CLIENT: "127.0.0.1 55112 22",
			SSH_TTY: "/dev/pts/3",
		};
		const snapshot = { ...base };
		const env = agyLaunchEnv(base);
		expect(AGY_AUTO_COMPACT_DEFAULT).toBe("90%");
		expect(env).toEqual({
			PATH: "/usr/bin",
			HOME: "/home/user",
			SSH_AUTH_SOCK: "/run/user/1000/gcr/ssh",
			AGY_CLI_DISABLE_AUTO_UPDATE: "1",
			AGY_CLI_AUTO_COMPACT_OVERRIDE: "90%",
		});
		expect(base).toEqual(snapshot);
	});

	it.each(["700000", "800K", "0.5M", "80%"])("passes a user-set override (%s) through unchanged", value => {
		expect(agyLaunchEnv({ AGY_CLI_AUTO_COMPACT_OVERRIDE: value }).AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe(value);
	});
});
