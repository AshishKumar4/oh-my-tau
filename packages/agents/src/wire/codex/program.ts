import { type FoundProgram, findProgram, type ProgramSpec } from "../find";

export const CODEX_PROGRAM: ProgramSpec = {
	name: "Codex",
	command: "codex",
	// The protocol this client was written against: `turn/steer`, `thread/revert`, and the id of the user's message kept in the thread.
	minVersion: "0.177.1",
	install: "install it with `npm install -g @openai/codex`, then run `codex` in a terminal to sign in.",
	update: "run `npm install -g @openai/codex@latest`.",
	// "codex-cli 0.177.1"
	version: output => /codex-cli\s+(\d+\.\d+\.\d+)/.exec(output)?.[1],
};

/** Codex at `where` (a setting), or on PATH. */
export function findCodex(options?: {
	where?: string;
	env?: Record<string, string | undefined>;
}): Promise<FoundProgram> {
	return findProgram(CODEX_PROGRAM, options);
}
