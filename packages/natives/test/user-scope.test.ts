import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const PROBE = path.join(import.meta.dir, "fixtures", "user-scope-probe.ts");
const userManager =
	process.platform === "linux" && Bun.spawnSync(["systemctl", "--user", "show", "--property=Version"]).exitCode === 0;
/** Scopes have an OOM policy from systemd 253 on; before, a scope keeps running after an OOM kill. */
const scopesHavePolicy =
	userManager &&
	Bun.spawnSync(["systemctl", "--user", "show", "init.scope", "--property=OOMPolicy", "--value"])
		.stdout.toString()
		.trim() !== "";
/** How a scope made here reads: one that keeps running after an OOM kill. */
const continues = scopesHavePolicy ? "continue" : "";

let runs = 0;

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

/** Runs the probe in a scope of the user manager with `oomPolicy` where scopes have one, the way tmux runs a pane. */
async function inScope(call: "enter" | "leave", oomPolicy: "stop" | "continue") {
	const id = `${process.pid}-${++runs}`;
	const outer = `omp-test-pane-${id}.scope`;
	const name = `omp-test-${id}.scope`;
	const report = await probe([
		"systemd-run",
		"--user",
		"--scope",
		"--quiet",
		`--unit=${outer}`,
		...(scopesHavePolicy ? [`--property=OOMPolicy=${oomPolicy}`] : []),
		"--",
		process.execPath,
		PROBE,
		call,
		name,
	]);
	return { outer, name, report };
}

describe.skipIf(process.platform !== "linux")("systemd user scopes", () => {
	test.skipIf(!scopesHavePolicy)(
		"a session leaves a scope that stops on an OOM kill, with what it started, during the move too",
		async () => {
			const { outer, name, report } = await inScope("leave", "stop");
			expect(report).toEqual({
				entry: "entered",
				before: outer,
				own: name,
				child: name,
				strays: 0,
				oomPolicy: "continue",
			});
		},
		30_000,
	);

	test.skipIf(!userManager)(
		"a session stays in a scope that keeps running after an OOM kill",
		async () => {
			const { outer, report } = await inScope("leave", "continue");
			expect(report).toEqual({
				entry: "unneeded",
				before: outer,
				own: outer,
				child: outer,
				strays: 0,
				oomPolicy: continues,
			});
		},
		30_000,
	);

	test.skipIf(!userManager)(
		"the daemon always leaves, into a scope that keeps running after an OOM kill",
		async () => {
			const { outer, name, report } = await inScope("enter", "continue");
			expect(report).toEqual({
				entry: "entered",
				before: outer,
				own: name,
				child: name,
				strays: 0,
				oomPolicy: continues,
			});
		},
		30_000,
	);

	test.each(["enter", "leave"] as const)(
		"%s stays where it is when the session bus accepts and never answers",
		async call => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-silent-bus-"));
			const socket = path.join(dir, "bus");
			const silent = Bun.listen({ unix: socket, socket: { data() {} } });
			try {
				const report = await probe([process.execPath, PROBE, call, `omp-test-silent-${process.pid}.scope`], {
					...process.env,
					DBUS_SESSION_BUS_ADDRESS: `unix:path=${socket}`,
				});
				expect(report.entry).toBe("unavailable");
				expect(report.own).toBe(report.before);
				expect(report.child).toBe(report.before);
			} finally {
				silent.stop(true);
				fs.rmSync(dir, { recursive: true, force: true });
			}
		},
		30_000,
	);
});
