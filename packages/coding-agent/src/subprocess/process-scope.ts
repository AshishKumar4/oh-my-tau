/**
 * Where this process runs so what it starts gets cgroups of its own: systemd-oomd and the kernel end a whole cgroup,
 * and a session or the daemon sharing one with a command or service that ran away goes with it. A session runs in a
 * scope delegated to it (natives `enterSessionScope`), the daemon in its own (`enterDaemonScope`). The placement runs
 * once at startup without holding it up; a command, eval kernel or unit started before it settled would stay in this
 * process's cgroup, so each waits for it ({@link scopePlaced}), which costs nothing once it settled.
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

/**
 * Every session shares the daemon, so it must not share the fate of the one that started it: whatever stops or kills
 * that session's cgroup would take the daemon down too. It moves into a systemd user scope of its own with the units
 * it restored, and each unit's process gets a group there, so a service that runs away ends alone; without a user
 * manager that answers in time it stays. Clients never wait for the move; launches do ({@link scopePlaced}).
 */
export function enterDaemonScope(): Promise<void> {
	placed = import("@oh-my-pi/pi-natives")
		.then(async natives => {
			if ((await natives.enterDaemonScope("omp daemon")) === natives.ScopeEntry.Unavailable) {
				logger.debug("No systemd user manager answered: the daemon stays in the cgroup it started in");
			}
		})
		.catch(error => logger.warn("The daemon could not run in a scope of its own", { error: errorMessage(error) }));
	return placed;
}

/** Settles once this process's placement did, whichever way: what it starts for commands and units starts after it. */
export function scopePlaced(): Promise<void> {
	return placed;
}

/**
 * A command's cgroup could not be made (the scope's limits, its permissions, a container), so the command ran in this
 * process's, as it did before commands had their own: said once per process, with the reason.
 */
export function noteGroupFailure(reason: string | undefined): void {
	if (!reason || failureTold) return;
	failureTold = true;
	logger.warn("Commands run in this process's cgroup: one of their own could not be made", { reason });
}
