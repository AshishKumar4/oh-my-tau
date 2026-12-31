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

/** Runs the probe in a scope of the user manager with `properties`, the way tmux runs a pane or `systemd-run` a command. */
async function inScope(call: "enter" | "session" | "relaunch", properties: string[], unit?: string) {
	const id = `${process.pid}-${++runs}`;
	const outer = unit ?? `omp-test-pane-${id}.scope`;
	const name = `omp-test-${id}.scope`;
	const report = await probe([
		"systemd-run",
		"--user",
		"--scope",
		"--quiet",
		`--unit=${outer}`,
		...properties.map(property => `--property=${property}`),
		"--",
		process.execPath,
		PROBE,
		call,
		name,
	]);
	return { outer, name, report };
}

/** A pane's scope: one that stops on an OOM kill, where scopes have a policy. */
const pane = scopesHavePolicy ? ["OOMPolicy=stop"] : [];

describe.skipIf(process.platform !== "linux")("systemd user scopes", () => {
	test.skipIf(!userManager)(
		"a session leaves a pane's scope for one delegated to it, in a leaf of its own with what it started",
		async () => {
			const { name, report } = await inScope("session", pane);
			expect(report).toMatchObject({
				entry: "groups",
				unit: name,
				own: "omp",
				child: "omp",
				strays: 0,
				oomPolicy: continues,
				delegate: "yes",
				memory: true,
				adopted: { group: "eval-N", removed: true },
				commands: ["cmd-N", "cmd-N", "cmd-N", "pty-N"],
				unmade: {
					output: "omp",
					failure: "Permission denied (os error 13)",
					pty: { output: "omp", failure: "Permission denied (os error 13)" },
				},
			});
		},
		30_000,
	);

	test.skipIf(!scopesHavePolicy)(
		"a session leaves a scope that keeps running after an OOM kill too: its commands need groups",
		async () => {
			const { name, report } = await inScope("session", ["OOMPolicy=continue"]);
			expect(report).toMatchObject({ entry: "groups", unit: name, own: "omp", child: "omp", strays: 0 });
		},
		30_000,
	);

	test.skipIf(!scopesHavePolicy)(
		"a session leaves a scope delegated to it that stops on an OOM kill, unless the scope limits memory",
		async () => {
			const left = await inScope("session", ["Delegate=yes", "OOMPolicy=stop"]);
			expect(left.report).toMatchObject({ entry: "groups", unit: left.name, own: "omp", oomPolicy: continues });
			const kept = await inScope("session", ["Delegate=yes", "OOMPolicy=kill", "MemoryMax=8G"]);
			expect(kept.report).toMatchObject({
				entry: "groups-for-oomd",
				unit: kept.outer,
				own: "omp",
				oomPolicy: "kill",
				unmade: { output: "omp", failure: "Permission denied (os error 13)" },
			});
		},
		30_000,
	);

	test.skipIf(!userManager)(
		"a session never escapes a memory limit set on its scope",
		async () => {
			const { outer, report } = await inScope("session", [...pane, "MemoryMax=8G"]);
			expect(report).toMatchObject({
				entry: "stays",
				before: outer,
				unit: outer,
				own: outer,
				child: outer,
				strays: 0,
			});
		},
		30_000,
	);

	test.skipIf(!userManager)(
		"a session arranges a scope delegated to it in place, and a process of it started later finds it arranged",
		async () => {
			const { outer, report } = await inScope("relaunch", ["Delegate=yes", "MemoryMax=8G"]);
			expect(report).toMatchObject({
				entry: "groups",
				before: outer,
				unit: outer,
				own: "omp",
				child: "omp",
				strays: 0,
				delegate: "yes",
				memory: true,
				relaunched: { entry: "groups", before: "omp", unit: outer, own: "omp" },
			});
		},
		30_000,
	);

	test.skipIf(!userManager)(
		"the daemon always leaves, into a scope delegated to it that keeps running after an OOM kill, where its units get groups",
		async () => {
			const { outer, report } = await inScope("enter", scopesHavePolicy ? ["OOMPolicy=continue"] : []);
			expect(report).toMatchObject({
				entry: "entered",
				before: outer,
				unit: `omp-daemon-${report.pid}.scope`,
				own: "omp",
				child: "omp",
				strays: 0,
				oomPolicy: continues,
				delegate: "yes",
				memory: true,
				adopted: { group: "unit-N", removed: true },
				commands: ["cmd-N", "cmd-N", "cmd-N", "pty-N"],
				again: {
					entry: "entered",
					unit: `omp-daemon-${report.pid}.scope`,
					kept: { group: "one", leader: "unit-N", worker: "unit-N", zombies: 1 },
					away: { group: null, runs: "elsewhere" },
				},
			});
		},
		30_000,
	);

	test.skipIf(!userManager)(
		"a session relaunched in an older session's scope of its name, not delegated, leaves it for one beside it",
		async () => {
			// `exec`: systemd-run, then the probe, run as the shell's process, whose pid names the scope.
			const report = await probe([
				"sh",
				"-c",
				`exec systemd-run --user --scope --quiet --unit=omp-test-session-$$.scope -- ${process.execPath} ${PROBE} session omp-test-session-$$.scope`,
			]);
			expect(report).toMatchObject({
				entry: "groups",
				before: `omp-test-session-${report.pid}.scope`,
				unit: `omp-test-session-${report.pid}-1.scope`,
				own: "omp",
				child: "omp",
				strays: 0,
				delegate: "yes",
			});
		},
		30_000,
	);

	test.skipIf(!userManager)(
		"a daemon re-executed in an older daemon's scope, not delegated, leaves it for one beside it, with what it kept",
		async () => {
			// `exec`: systemd-run, then the probe, run as the shell's process, whose pid names the scope.
			const report = await probe([
				"sh",
				"-c",
				`exec systemd-run --user --scope --quiet --unit=omp-daemon-$$.scope -- ${process.execPath} ${PROBE} enter -`,
			]);
			expect(report).toMatchObject({
				entry: "entered",
				before: `omp-daemon-${report.pid}.scope`,
				unit: `omp-daemon-${report.pid}-1.scope`,
				own: "omp",
				child: "omp",
				strays: 0,
				delegate: "yes",
				memory: true,
				again: { entry: "entered", unit: `omp-daemon-${report.pid}-1.scope` },
			});
		},
		30_000,
	);

	test.skipIf(!userManager)(
		"a session the daemon started leaves the daemon's scope for one of its own",
		async () => {
			const { name, report } = await inScope(
				"session",
				["Delegate=yes"],
				`omp-daemon-test-${process.pid}-${runs}.scope`,
			);
			expect(report).toMatchObject({ entry: "groups", unit: name, own: "omp", child: "omp", strays: 0 });
		},
		30_000,
	);

	test.each(["enter", "session"] as const)(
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
