import * as os from "node:os";
import * as path from "node:path";
import { type FoundProgram, findProgram, type ProgramSpec } from "../find";
import { programEnvironment } from "../process";

/**
 * pi's own folder, with its sign-ins, settings and conversations: `PI_CODING_AGENT_DIR` as the user's shell gives it
 * (Omoi's own `.env` may set that name for Omoi), else `~/.pi/agent`.
 */
export function piAgentDir(cwd: string = os.homedir()): string {
	return programEnvironment(cwd).PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
}

/** Where pi keeps its conversations: `PI_CODING_AGENT_SESSION_DIR`, else the `sessions` of its folder. */
export function piSessionsDir(cwd: string = os.homedir()): string {
	return programEnvironment(cwd).PI_CODING_AGENT_SESSION_DIR ?? path.join(piAgentDir(cwd), "sessions");
}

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
