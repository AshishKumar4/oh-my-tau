/**
 * Runs the tests of what Home and the service send to tmux against each tmux they serve, real ones built from tmux's
 * own tags: 3.2a and 3.4, as Ubuntu 22.04 and 24.04 have them, 3.3a, whose options read as flags, and 3.6.
 *
 *   bun scripts/tmux-versions.ts [version…] [-- test paths…]
 *
 * Each version, a tag of tmux such as `3.4`, is built once in a checkout of its own in the folder of temporary files
 * and installed into `$OMOI_TMUX_BUILDS` (`~/.cache/omoi-tmux`), which needs git, a C compiler,
 * autoconf, automake, bison, pkg-config and the development files of libevent and ncurses. The tests run with that
 * tmux first on `PATH`; each test fails when a server it used crashed.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";

const VERSIONS = ["3.2a", "3.3a", "3.4", "3.6"];
/** A tag of tmux's releases: a version, and nothing a path could take for another folder. */
const TAG = /^\d+\.\d+[a-z]?$/;
const TESTS = ["test/home", "test/remote"];
const SOURCE = "https://github.com/tmux/tmux";

const builds = Bun.env.OMOI_TMUX_BUILDS ?? path.join(os.homedir(), ".cache", "omoi-tmux");
const split = process.argv.indexOf("--");
const asked = process.argv.slice(2, split < 0 ? undefined : split);
const versions = asked.length > 0 ? asked : VERSIONS;
for (const version of versions) if (!TAG.test(version)) throw new Error(`${version} is no tag of tmux, such as 3.4`);
const tests = split < 0 ? TESTS : process.argv.slice(split + 1);

/** The folder of tmux `version`'s binary, built from its tag unless it was before. */
async function binOf(version: string): Promise<string> {
	const prefix = path.join(builds, version);
	const bin = path.join(prefix, "bin");
	if (fs.existsSync(path.join(bin, "tmux"))) return bin;
	const checkout = fs.mkdtempSync(path.join(os.tmpdir(), "omoi-tmux-"));
	try {
		const source = path.join(checkout, "tmux");
		await $`git clone --quiet --depth 1 --branch ${version} ${SOURCE} ${source}`;
		await $`sh autogen.sh`.cwd(source).quiet();
		await $`./configure --prefix=${prefix}`.cwd(source).quiet();
		await $`make -j${os.availableParallelism()}`.cwd(source).quiet();
		await $`make install`.cwd(source).quiet();
	} finally {
		fs.rmSync(checkout, { recursive: true, force: true });
	}
	return bin;
}

// Nothing of these runs reaches the tmux server this one runs in, as the tests' own preload sees to as well.
const { TMUX: _server, TMUX_PANE: _pane, ...outside } = Bun.env;
const failed: string[] = [];
for (const version of versions) {
	const bin = await binOf(version);
	const env = { ...outside, PATH: `${bin}:${Bun.env.PATH}` };
	const running = (await $`tmux -V`.env(env).text()).trim();
	console.log(`\n=== ${running}`);
	const run = Bun.spawn(["bun", "test", ...tests], {
		cwd: path.join(import.meta.dir, ".."),
		env,
		stdout: "inherit",
		stderr: "inherit",
	});
	if ((await run.exited) !== 0) failed.push(running);
}
if (failed.length > 0) {
	console.error(`\nFailed with ${failed.join(", ")}`);
	process.exit(1);
}
