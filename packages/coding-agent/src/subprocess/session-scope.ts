/**
 * Where the session runs so its commands get cgroups of their own (natives `enterSessionScope`): systemd-oomd and the
 * kernel end a whole cgroup, and a session sharing one with the command that ran away goes with it. The placement
 * runs once at startup without holding it up; a command or eval kernel started before it settled would stay in the
 * session's cgroup, so each waits for it ({@link sessionScopePlaced}), which costs nothing once it settled.
 */
import { errorMessage, logger } from "@oh-my-pi/pi-utils";

let placed: Promise<void> = Promise.resolve();
let failureTold = false;

/**
 * Start placing this session, before its transcript loads, since memory stays charged to the cgroup it was allocated
 * in. Every session mode runs commands, a session the daemon started included.
 */
export function enterSessionScope(): void {
	placed = import("@oh-my-pi/pi-natives")
		.then(natives => natives.enterSessionScope(`omp-session-${process.pid}.scope`, "omp session"))
		.then(
			scope => logger.debug("Session scope", { scope }),
			error =>
				logger.warn("The session's commands could not get cgroups of their own", { error: errorMessage(error) }),
		);
}

/** Settles once the session's placement did, whichever way: commands and eval kernels start after it. */
export function sessionScopePlaced(): Promise<void> {
	return placed;
}

/**
 * A command's cgroup could not be made (the scope's limits, its permissions, a container), so the command ran in the
 * session's, as it did before commands had their own: said once per session, with the reason.
 */
export function noteGroupFailure(reason: string | undefined): void {
	if (!reason || failureTold) return;
	failureTold = true;
	logger.warn("Commands run in the session's cgroup: one of their own could not be made", { reason });
}
