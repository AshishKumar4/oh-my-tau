import { type FoundProgram, findProgram, type ProgramSpec } from "../find";

export const CLAUDE_PROGRAM: ProgramSpec = {
	name: "Claude Code",
	command: "claude",
	// Older ones drop a reply that holds only thinking when a conversation resumes at it, which rewind does.
	minVersion: "2.1.326",
	install: "install it from https://code.claude.com/docs/en/setup, then run `claude` in a terminal to sign in.",
	update: "run `claude update`.",
	// "2.1.354 (Claude Code)"
	version: output => /(\d+\.\d+\.\d+)\s*\(Claude Code\)/.exec(output)?.[1],
};

/** Claude Code at `where` (a setting), or on PATH. */
export function findClaude(options?: {
	where?: string;
	env?: Record<string, string | undefined>;
}): Promise<FoundProgram> {
	return findProgram(CLAUDE_PROGRAM, options);
}
