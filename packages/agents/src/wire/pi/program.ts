import { type FoundProgram, findProgram, type ProgramSpec } from "../find";

export const PI_PROGRAM: ProgramSpec = {
	name: "pi",
	command: "pi",
	// It tells a run's end, queued messages and retries included, as `agent_settled` from 0.80.4 on.
	minVersion: "0.80.4",
	install: "install it with `npm install -g @earendil-works/pi-coding-agent`, then run `pi` in a terminal to sign in.",
	update: "install it again with `npm install -g @earendil-works/pi-coding-agent`.",
	version: output => /^\s*(\d+\.\d+\.\d+)\s*$/m.exec(output)?.[1],
};

/** pi at `where` (a setting), or on PATH. */
export function findPi(options?: { where?: string; env?: Record<string, string | undefined> }): Promise<FoundProgram> {
	return findProgram(PI_PROGRAM, options);
}
