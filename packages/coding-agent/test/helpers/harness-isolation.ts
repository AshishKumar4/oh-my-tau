import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// A recorded harness capture replaces block 0 of every profiled system prompt,
// so a suite that builds sessions would read the developer's real captures.
// Point the cache at an empty temp dir for the whole test process; suites that
// serve fixtures still opt in at runtime via withHarnessCacheDir.
if (!process.env.OMP_HARNESS_CACHE_DIR) {
	process.env.OMP_HARNESS_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omp-harness-cache-isolated-"));
}

// A session takes the name of the tmux window it runs in, which would be the developer's own.
delete process.env.TMUX;
delete process.env.TMUX_PANE;

// A tmux command of a test that names no server of its own, by `-S` or by a lab's TMUX_TMPDIR, would reach the
// developer's in /tmp, where tmux looks too once TMUX_TMPDIR is not there. Here it is, and the folder tmux keeps the
// sockets in is a file: such a command fails.
const tmuxFolder = fs.mkdtempSync(path.join(os.tmpdir(), "omp-tmux-isolated-"));
fs.writeFileSync(path.join(tmuxFolder, `tmux-${process.getuid?.()}`), "");
process.env.TMUX_TMPDIR = tmuxFolder;

// Bun gives a program spawned without `env` the environment this process started with, `TMUX` of the developer's
// server too, not process.env as changed above, which node's child_process and Bun.$ give. Bun.spawn gives it as well.
type Spawning = [command: unknown, options?: unknown];
function withEnvironment([command, options]: Spawning): Spawning {
	return Array.isArray(command) ? [command, environed(options)] : [environed(command)];
}
/** `options` with process.env where they give no `env`, or an `env` of undefined. */
function environed(options: unknown): object {
	const given: { env?: unknown } = { ...(options as object | undefined) };
	given.env ??= process.env;
	return given;
}
const spawning = {
	spawn: Bun.spawn as (...args: Spawning) => unknown,
	spawnSync: Bun.spawnSync as (...args: Spawning) => unknown,
};
Bun.spawn = ((...args: Spawning) => spawning.spawn(...withEnvironment(args))) as typeof Bun.spawn;
Bun.spawnSync = ((...args: Spawning) => spawning.spawnSync(...withEnvironment(args))) as typeof Bun.spawnSync;
