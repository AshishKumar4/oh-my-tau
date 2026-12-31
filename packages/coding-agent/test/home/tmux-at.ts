/**
 * The tmux the tests find on the PATH, and what it can do in Home. A test that needs more of tmux than any version has
 * says so by what it takes from here: it runs from the version that has it, and is skipped on an older one. Which tmux
 * that was is said once; each test skipped is told to the test runner when it asks (`OMP_TEST_SKIPPED`, a file it
 * sums), so that a run that tested less says how much less, green or not.
 */
import { it } from "bun:test";
import * as fs from "node:fs";
import { CONTROL_FROM, isFrom } from "../../src/home/tmux-server";
import { KEYS_FROM } from "../../src/home/tmux-window";

const said = Bun.which("tmux") ? Bun.spawnSync(["tmux", "-V"]).stdout.toString().trim() : "";
const version = /(\d+)\.(\d+)/.exec(said);

/** The version of the tmux on the PATH; undefined without one. */
export const tmuxAt: readonly [number, number] | undefined = version
	? [Number(version[1]), Number(version[2])]
	: undefined;

const isAt = (from: readonly [number, number]) => tmuxAt !== undefined && isFrom(tmuxAt, from);
const why = `${said || "No tmux"} on the PATH: Home's windows need tmux ${CONTROL_FROM.join(".")}, the user's keys and commands ${KEYS_FROM.join(".")}`;
if (!isAt(KEYS_FROM)) console.warn(`${why}; the tests that need them are skipped.`);

/** Tells the test runner of tests skipped, when it asks. */
function tell(tests: number): void {
	const file = Bun.env.OMP_TEST_SKIPPED;
	if (file) fs.appendFileSync(file, `${JSON.stringify({ why, tests })}\n`);
}

type Test = ((...test: Parameters<typeof it>) => void) & Pick<typeof it, "each" | "skipIf">;

/** `it` where the tmux on the PATH is `from` the version given, else a skip that is told. */
function testFrom(from: readonly [number, number]): Test {
	if (isAt(from)) return it;
	const skip = (...test: Parameters<typeof it>) => {
		tell(1);
		it.skip(...test);
	};
	const each = ((table: readonly unknown[]) => {
		tell(table.length);
		return it.skip.each(table);
	}) as typeof it.each;
	// Skipped for another reason too: not told as one for tmux.
	const skipIf = ((condition: boolean) => (condition ? it.skip : skip)) as typeof it.skipIf;
	return Object.assign(skip, { each, skipIf });
}

/** A test that opens a window in Home, or a terminal of it on the phone: from tmux {@link CONTROL_FROM} on. */
export const windowsTest = testFrom(CONTROL_FROM);

/** A test of the user's keys, or of a command run as they would run it: from tmux {@link KEYS_FROM} on. */
export const keysTest = testFrom(KEYS_FROM);

/**
 * Whether `capture-pane` writes every cell of a row. tmux 3.3 stops at the last cell written to, and leaves out what an
 * erase left after it, its background too; 3.4 writes it again (`-T` asks for 3.3's way).
 */
export const capturesWholeRows = !(tmuxAt?.[0] === 3 && tmuxAt[1] === 3);
