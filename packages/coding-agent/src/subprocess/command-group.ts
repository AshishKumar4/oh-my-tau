/**
 * A cgroup of its own for a process the session runs outside its shell that runs the agent's code (an eval kernel):
 * systemd-oomd and the kernel end a whole cgroup, and the session must not go with it. Bun cannot start a process in
 * a cgroup, so it moves there right after the spawn, before it gets any of the agent's code. Where commands get no
 * groups (no systemd scope of the session's own, no cgroup v2, off Linux) nothing happens.
 */
import { type CommandGroup, commandGroup } from "@oh-my-pi/pi-natives";
import { errorMessage } from "@oh-my-pi/pi-utils";
import { noteGroupFailure } from "./session-scope";
import { formatEndedForMemory } from "../tools/details/bash";

/**
 * Moves the just started process `pid` into a group of its own; none where there are none, or where it cannot be made
 * (said once per session): it then runs in the session's cgroup, as before.
 */
export function joinCommandGroup(pid: number): CommandGroup | undefined {
	if (process.platform !== "linux") return undefined;
	const group = commandGroup() ?? undefined;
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
 * Once the process of `group` ended: the line that says the system ended `what` for its memory, if it did. Lets go
 * of the group, which is removed once nothing runs in it.
 */
export function settleCommandGroup(group: CommandGroup | undefined, what: string): string | undefined {
	if (!group) return undefined;
	const ender = group.endedFor();
	group.release();
	return ender ? formatEndedForMemory(ender, what) : undefined;
}
