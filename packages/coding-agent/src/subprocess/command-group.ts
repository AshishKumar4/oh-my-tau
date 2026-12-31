/**
 * A cgroup of its own for a process started outside the shell that runs the agent's code (an eval kernel) or a unit of
 * the daemon's (a service, a language server): systemd-oomd and the kernel end a whole cgroup, and the session or the
 * daemon must not go with it. A daemon unit is born there (`spawnRaw`, `spawnDetached` take its group); an eval
 * kernel, which Bun starts, moves there right after the spawn, before it gets any of the agent's code. Where there are
 * no groups (no systemd scope of this process's own, no cgroup v2, off Linux) nothing happens.
 */
import { type CommandGroup, commandGroup, commandGroupOf } from "@oh-my-pi/pi-natives";
import { errorMessage } from "@oh-my-pi/pi-utils";
import { noteGroupFailure } from "./process-scope";
import type { MemoryEnder } from "../tools/details/bash";

/**
 * Moves the just started process `pid` into a group of its own; none where there are none, or where it cannot be made
 * (said once per session): it then runs in the session's cgroup, as before.
 */
export function joinCommandGroup(pid: number, kind: "eval" | "unit" = "eval"): CommandGroup | undefined {
	if (process.platform !== "linux") return undefined;
	const group = commandGroup(kind) ?? undefined;
	try {
		group?.adopt(pid);
		return group;
	} catch (error) {
		// It runs where it started, in the session's cgroup, as before commands had their own.
		noteGroupFailure(errorMessage(error));
		group?.release();
		return undefined;
	}
}

/**
 * Once the process of `group` ended: who ended it for its memory, if anyone did (its line:
 * `formatEndedForMemory`). Lets go of the group, which is removed once nothing runs in it.
 */
export function settleCommandGroup(group: CommandGroup | undefined): MemoryEnder | undefined {
	if (!group) return undefined;
	const ender = group.endedFor() ?? undefined;
	group.release();
	return ender;
}

/** A group for a daemon unit's process to be born in, its spawn's to make; none where there are none. */
export function unitGroup(): CommandGroup | undefined {
	return process.platform === "linux" ? (commandGroup("unit") ?? undefined) : undefined;
}

/**
 * Once a unit's process `group` was born in started: says once, as for a command, when it runs in the daemon's cgroup
 * instead (its group could not be made or joined).
 */
export function noteUnitGroup(group: CommandGroup | undefined): void {
	noteGroupFailure(group?.failure() ?? undefined);
}

/**
 * The group of a unit's process `pid` this daemon kept (`commandGroupOf`): the one it runs in, or one it moves into
 * with its tree from the daemon's leaf; none for one that runs anywhere else, left there. The daemon's placement
 * settled before.
 */
export function keptCommandGroup(pid: number): CommandGroup | undefined {
	return process.platform === "linux" ? (commandGroupOf(pid) ?? undefined) : undefined;
}
