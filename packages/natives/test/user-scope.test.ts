import { expect, test } from "bun:test";
import * as path from "node:path";

const PROBE = path.join(import.meta.dir, "fixtures", "user-scope-probe.ts");
const userManager =
	process.platform === "linux" && Bun.spawnSync(["systemctl", "--user", "show", "--property=Version"]).exitCode === 0;

test.skipIf(!userManager)(
	"a process enters its scope with the children it started, before the call returns",
	async () => {
		const name = `omp-test-${process.pid}.scope`;
		// Started in a scope of its own, as a session's daemon starts in the session's.
		const child = Bun.spawn(
			[
				"systemd-run",
				"--user",
				"--scope",
				"--quiet",
				`--unit=omp-test-parent-${process.pid}.scope`,
				"--",
				process.execPath,
				PROBE,
				name,
			],
			{ stdout: "pipe", stderr: "pipe" },
		);
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
		expect(JSON.parse(stdout)).toEqual({ entered: true, own: name, child: name });
	},
);
