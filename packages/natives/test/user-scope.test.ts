import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const PROBE = path.join(import.meta.dir, "fixtures", "user-scope-probe.ts");
const userManager =
	process.platform === "linux" && Bun.spawnSync(["systemctl", "--user", "show", "--property=Version"]).exitCode === 0;

async function probe(command: string[], env: Record<string, string | undefined> = process.env) {
	const child = Bun.spawn(command, { stdout: "pipe", stderr: "pipe", env });
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
	return JSON.parse(stdout);
}

describe.skipIf(process.platform !== "linux")("enterUserScope", () => {
	test.skipIf(!userManager)("moves a process with the children it started before the call resolves", async () => {
		const name = `omp-test-${process.pid}.scope`;
		// Started in a scope of its own, as a session's daemon starts in the session's.
		const report = await probe([
			"systemd-run",
			"--user",
			"--scope",
			"--quiet",
			`--unit=omp-test-parent-${process.pid}.scope`,
			"--",
			process.execPath,
			PROBE,
			name,
		]);
		expect(report).toEqual({ entered: true, before: `omp-test-parent-${process.pid}.scope`, own: name, child: name });
	});

	test("stays where it is when the session bus accepts and never answers", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-silent-bus-"));
		const socket = path.join(dir, "bus");
		const silent = Bun.listen({ unix: socket, socket: { data() {} } });
		try {
			const report = await probe([process.execPath, PROBE, `omp-test-silent-${process.pid}.scope`], {
				...process.env,
				DBUS_SESSION_BUS_ADDRESS: `unix:path=${socket}`,
			});
			expect(report.entered).toBe(false);
			expect(report.own).toBe(report.before);
			expect(report.child).toBe(report.before);
		} finally {
			silent.stop(true);
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);
});
