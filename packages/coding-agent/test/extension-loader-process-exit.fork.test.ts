/**
 * Regression test for #3680: third-party extension / hook modules that call
 * `process.exit()` at the top level must not terminate the host OMP process.
 *
 * The harness intercepts the load via `withHostGuard`; this test pins that the
 * intercepted error surfaces as a per-module load failure (so OMP keeps going)
 * instead of crashing the test runner.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { markHostStdinListener } from "@oh-my-pi/pi-tui/host-stdin";
import { withHostGuard } from "@oh-my-pi/pi-coding-agent/extensibility/utils";
import { TempDir } from "@oh-my-pi/pi-utils";

describe("extension/hook loader process.exit guard (#3680)", () => {
	let project: TempDir | undefined;

	beforeEach(() => {
		project = TempDir.createSync("@omp-exit-guard-");
	});

	afterEach(() => {
		project?.removeSync();
		project = undefined;
	});

	const writeModule = (relativePath: string, source: string): string => {
		expect(project).toBeDefined();
		const filePath = path.join(project!.path(), relativePath);
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		fs.writeFileSync(filePath, source);
		return filePath;
	};

	const runProbe = async (probe: string, preload: string[] = []) => {
		const preloadArgs = preload.flatMap(file => ["--preload", file]);
		const proc = Bun.spawn([process.execPath, ...preloadArgs, "-e", probe], {
			cwd: path.resolve(import.meta.dir, "../../.."),
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		// Real process signals cannot use fake timers; this only bounds a wedged child.
		// 2 s SIGKILLed healthy children (exit 137) on loaded CI runners.
		const watchdog = setTimeout(() => {
			try {
				proc.kill("SIGKILL");
			} catch {}
		}, 20_000);
		try {
			const [exitCode, stdout, stderr] = await Promise.all([
				proc.exited,
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
			]);
			return { exitCode, stdout, stderr };
		} finally {
			clearTimeout(watchdog);
		}
	};

	const runGuardedShutdownProbe = (trigger: "sigint" | "fatal") => {
		const action =
			trigger === "sigint"
				? 'process.kill(process.pid, "SIGINT");'
				: 'void Promise.reject(new Error("probe fatal"));';
		return runProbe(`
import { postmortem } from "@oh-my-pi/pi-utils";
import { withHostGuard } from "@oh-my-pi/pi-coding-agent/extensibility/utils";
postmortem.installProcessHandlers();

postmortem.register("probe-cleanup", reason => {
	process.stdout.write(\`cleanup:\${reason}\\n\`);
});
void withHostGuard(async () => {
	process.stdout.write("guard-active\\n");
	${action}
	// Keep the real child event loop alive so the platform can deliver SIGINT.
	await Bun.sleep(10_000);
});
`);
	};

	// Windows cannot deliver a catchable SIGINT via process.kill: libuv terminates the process outright.
	it.skipIf(process.platform === "win32")(
		"lets host SIGINT exit once while a guarded callback remains pending",
		async () => {
			const { exitCode, stdout, stderr } = await runGuardedShutdownProbe("sigint");

			expect(exitCode).toBe(130);
			expect(stdout).toBe("guard-active\ncleanup:sigint\n");
			expect(stderr).not.toContain("[Unhandled Rejection]");
			expect(stderr).not.toContain("ExtensionExitError");
		},
	);

	// Windows has no SIGHUP delivery: process.kill(pid, "SIGHUP") fails with ENOSYS.
	it.skipIf(process.platform === "win32")(
		"exits cleanly on host SIGHUP when postmortem initialized inside a guard window (#7393)",
		async () => {
			// Mirror the shipped bundle: install handlers while the preload guards
			// process.reallyExit, then restore it before the SIGHUP exit path resolves
			// the native primitive.
			const preload = writeModule(
				"guard-init-preload.ts",
				"globalThis.__ompNativeReallyExit = process.reallyExit;\n" +
					'process.reallyExit = (() => { throw new Error("guarded during init"); });\n',
			);
			const { exitCode, stdout, stderr } = await runProbe(
				`
import { postmortem } from "@oh-my-pi/pi-utils";
postmortem.installProcessHandlers();
postmortem.register("probe", reason => process.stdout.write(\`cleanup:\${reason}\\n\`));
process.reallyExit = globalThis.__ompNativeReallyExit;
process.stdout.write("armed\\n");
process.kill(process.pid, "SIGHUP");
// Keep the real child event loop alive so the platform can deliver SIGHUP;
// real signal delivery cannot be driven by fake timers.
await Bun.sleep(10_000);
`,
				[preload],
			);

			expect(exitCode).toBe(129);
			expect(stdout).toBe("armed\ncleanup:sighup\n");
			expect(stderr).not.toContain("ExtensionExitError");
			expect(stderr).not.toContain("Unhandled Rejection");
		},
	);

	it("keeps a host stdin consumer attached inside the guard window", async () => {
		// The TUI re-attaches its stdin reader on resume, dialogs, and MCP
		// reconnects, so an attach can land while a guard window is open. The
		// guard must strip only what the guarded module added, never a host
		// consumer registered during the window: dropping it leaves the process
		// reading nothing while it keeps rendering — a TUI that answers no
		// keyboard or mouse input until it is killed.
		const stdin = process.stdin;
		const hostListener = () => {};
		const hijackListener = () => {};
		const wasPaused = stdin.isPaused();

		try {
			await withHostGuard(async () => {
				stdin.on("data", markHostStdinListener(hostListener));
				stdin.on("data", hijackListener);
			});

			const after = stdin.rawListeners("data");
			expect(after).toContain(hostListener);
			expect(after).not.toContain(hijackListener);
			expect(stdin.isPaused()).toBe(wasPaused);
		} finally {
			stdin.removeListener("data", hostListener);
			stdin.removeListener("data", hijackListener);
			if (wasPaused && !stdin.isPaused()) stdin.pause();
		}
	});
});
