/**
 * A cgroup of its own for a process started outside the shell that runs the agent's code (an eval kernel) or a unit of
 * the daemon's (a service, a language server): systemd-oomd and the kernel end a whole cgroup, and the session or the
 * daemon must not go with it. Bun cannot start a process in a cgroup, so it moves there right after the spawn, before
 * it gets any of the agent's code. Where there are no groups (no systemd scope of this process's own, no cgroup v2,
 * off Linux) nothing happens.
 */
import { type CommandGroup, commandGroup, commandGroupOf } from "@oh-my-pi/pi-natives";
import { errorMessage } from "@oh-my-pi/pi-utils";
import { noteGroupFailure, scopePlaced } from "./process-scope";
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

/** {@link joinCommandGroup} once this process's placement settled: a unit of the daemon's, which never waits for it. */
export async function joinCommandGroupWhenPlaced(pid: number): Promise<CommandGroup | undefined> {
	await scopePlaced();
	return joinCommandGroup(pid, "unit");
}

/** The group process `pid` runs in already, one this process made before it re-executed; none elsewhere. */
export async function keptCommandGroup(pid: number): Promise<CommandGroup | undefined> {
	if (process.platform !== "linux") return undefined;
	await scopePlaced();
	return commandGroupOf(pid) ?? undefined;
}
