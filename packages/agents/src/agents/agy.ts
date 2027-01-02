/**
 * Antigravity CLI (agy) as an agent, over ACP: the same program and the same homes Omoi Agent runs agy in, so an
 * account added there is agy's account here too. agy runs its own tools; Omoi adds nothing to its prompt.
 */
import * as path from "node:path";
import {
	agyAccountsDir,
	agyGeminiDir,
	agyLaunchEnv,
	agySignInHint,
	resolveAgyBinary,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/binary";
import { nativeCall } from "@oh-my-pi/pi-ai/providers/antigravity-cli/native-tools";
import { getAntigravityCliDir } from "@oh-my-pi/pi-utils";
import { RequestError } from "@oh-my-pi/pi-utils/acp";
import type { Agent, AgentStart, StartAgent } from "../agent";
import { type FoundProgram, findProgram, type ProgramSpec } from "../wire/find";
import { programEnvironment } from "../wire/process";
import { type AcpTurnNotice, startAcpAgent } from "./acp";
import { programsEnvironment } from "../environment";

export const AGY_PROGRAM: ProgramSpec = {
	name: "Antigravity CLI",
	command: "agy",
	// From 1.5.14 agy ends a failed turn with one warning line instead of streaming its retries as text.
	minVersion: "1.5.14",
	install: "install it from https://antigravity.google/cli, then run `agy` in a terminal to sign in with Google.",
	update: "run `agy update`, or install it again.",
	version: output => /^\s*(\d+\.\d+\.\d+)\s*$/m.exec(output)?.[1],
};

/**
 * agy where Omoi Agent finds it: `PI_AGY_PATH`, the user's `agy` on PATH, or the release Omoi Agent installed. One it
 * has not installed is missing here: starting an agent installs nothing.
 */
export async function findAgy(given?: Record<string, string | undefined>): Promise<FoundProgram> {
	const env = given ?? (await programsEnvironment());
	if (env.PI_AGY_PATH) return findProgram(AGY_PROGRAM, { where: env.PI_AGY_PATH, env });
	const onPath = await findProgram(AGY_PROGRAM, { env });
	if (onPath.found || onPath.path !== undefined) return onPath;
	const installed = await Bun.file(path.join(getAntigravityCliDir(), "bin", "install.json")).exists();
	return installed ? findProgram(AGY_PROGRAM, { env, where: await resolveAgyBinary() }) : onPath;
}

// The official heads of agy's final quota warning; its other final errors are failures, not an exhausted quota.
const QUOTA_HEADS = ["RESOURCE_EXHAUSTED (code 429): ", "Individual quota reached.", "Third-party quota reached."];

/** agy ends a turn that failed with one line: "⚠ <error>". A quota's line says when it resets: "Resets in 1h2m3s." */
function turnNotice(line: string): AcpTurnNotice | undefined {
	const notice = /^\s*⚠\uFE0F?\s*(.+?)\s*$/.exec(line)?.[1];
	if (!notice) return undefined;
	if (!QUOTA_HEADS.some(head => notice.startsWith(head))) return { kind: "failed", message: notice };
	const reset = /Resets in (?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/.exec(notice);
	const seconds = reset ? Number(reset[1] ?? 0) * 3600 + Number(reset[2] ?? 0) * 60 + Number(reset[3] ?? 0) : 0;
	return { kind: "limit", message: notice, ...(seconds > 0 && { until: Date.now() + seconds * 1000 }) };
}

export const startAgy: StartAgent = async start => {
	const found = await findAgy();
	if (!found.found) throw new Error(found.message);
	return agyAgent(start, found.path);
};

/** agy at `program`, found beforehand, in the home `start` names or agy's own. */
export function agyAgent(start: AgentStart, program: string): Promise<Agent> {
	const home = start.home ?? agyGeminiDir();
	// An account Omoi Agent added: its sign-in in its home, no credential of the shell beside it.
	const onAccount = path.dirname(home) === agyAccountsDir();
	return startAcpAgent(
		{
			kind: "agy",
			name: "Antigravity CLI",
			command: [program, "acp", "--gemini-dir", home],
			env: agyLaunchEnv(home, programEnvironment(start.cwd, { onAccount })),
			tool: update => {
				const { call } = nativeCall(update);
				return { tool: call.name, args: call.arguments };
			},
			steersByPrompt: true,
			// agy refuses a prompt while the running one waits for a permission or question answer.
			isBusy: error =>
				error instanceof Error && error.message.includes("waiting for a permission or question answer"),
			isSignedOut: error =>
				error instanceof RequestError &&
				/not logged in|unauthenticated|authentication required/i.test(error.message),
			// In Omoi Agent's words: an added account signs in again there, agy's own in agy.
			signIn: onAccount
				? `Antigravity CLI is not signed in to ${path.basename(home)}. Add that account again with /login antigravity-cli.`
				: `Antigravity CLI is not signed in. ${agySignInHint(program)}`,
			turnNotice,
			// agy's homes share its conversations (Omoi Agent's agy accounts).
			movesAccounts: true,
		},
		start,
	);
}
