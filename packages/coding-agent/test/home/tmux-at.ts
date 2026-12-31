/**
 * The tmux the tests find on the PATH, and what it can do in Home. A test that needs more than the oldest tmux Home
 * opens a window in says so by what it takes from here: it runs from the version that has it, and is skipped on an
 * older one, which is said once, by the version found.
 */
import { it } from "bun:test";
import type { CellAttributes } from "@oh-my-pi/pi-utils/vterm";
import { isFrom } from "../../src/home/tmux-server";
import { KEYS_FROM } from "../../src/home/tmux-window";

const said = Bun.which("tmux") ? Bun.spawnSync(["tmux", "-V"]).stdout.toString().trim() : "";
const version = /(\d+)\.(\d+)/.exec(said);

/** The version of the tmux on the PATH; undefined without one. */
export const tmuxAt: readonly [number, number] | undefined = version
	? [Number(version[1]), Number(version[2])]
	: undefined;

/** Whether the user's keys, and commands from the phone and the apps, run in Home with this tmux. */
export const keysRun = tmuxAt !== undefined && isFrom(tmuxAt, KEYS_FROM);

if (tmuxAt && !keysRun) {
	console.warn(
		`${said} on the PATH: the tests of the user's keys and of commands need tmux ${KEYS_FROM.join(".")}, and are skipped.`,
	);
}

/** A test of the user's keys, or of a command run as they would run it: from tmux {@link KEYS_FROM} on. */
export const keysTest = keysRun ? it : it.skip;

/** `capture-pane -e` writes an underline's style and colour from tmux 3.3 on; before, a plain underline at most. */
const UNDERLINES_FROM = [3, 3] as const;

/** A cell's attributes as far as `capture-pane -e` of the tmux on the PATH writes them, to compare with its capture. */
export function asCaptured(attrs: Readonly<CellAttributes>): Readonly<CellAttributes> {
	if (tmuxAt === undefined || isFrom(tmuxAt, UNDERLINES_FROM)) return attrs;
	return { ...attrs, underline: attrs.underline ? 1 : 0, ulMode: 0, ul: 0 };
}
