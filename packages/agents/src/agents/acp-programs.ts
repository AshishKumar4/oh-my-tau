/**
 * Agents that speak ACP as they are: the ones Omoi knows by name, and those the user names in `acp.json`. Each runs on
 * its own sign-in; what it can do is what it tells at ACP's `initialize`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { $which, getConfigRootDir, isEnoent, isRecord } from "@oh-my-pi/pi-utils";
import type { StartAgent } from "../agent";
import { type FoundProgram, findProgram } from "../wire/find";
import { frameProblem, programEnvironment } from "../wire/process";
import { programsEnvironment } from "../environment";

/** An agent that speaks ACP: its id, its name, the command that starts it in ACP, and how one signs in to it. */
export interface AcpProgram {
	readonly id: string;
	readonly name: string;
	/** The program, then its arguments. */
	readonly command: readonly [string, ...string[]];
	/** What the user does when it is not signed in: one sentence. */
	readonly signIn: string;
	/** What the user does when it is missing: one sentence. */
	readonly install: string;
}

/** The agents that speak ACP Omoi knows, as their own docs start them; offered where they are installed. */
export const ACP_PROGRAMS: readonly AcpProgram[] = [
	{
		id: "opencode",
		name: "OpenCode",
		command: ["opencode", "acp"],
		signIn: "OpenCode is not signed in to a provider: run `opencode auth login` in a terminal.",
		install: "install it from https://opencode.ai.",
	},
	{
		id: "cursor",
		name: "Cursor",
		// The registry of ACP agents starts Cursor's CLI by this name; `agent` is its other one.
		command: ["cursor-agent", "acp"],
		signIn: "Cursor's agent is not signed in: run `cursor-agent login` in a terminal.",
		install: "install Cursor's CLI from https://cursor.com/cli.",
	},
	{
		id: "gemini",
		name: "Gemini CLI",
		command: ["gemini", "--acp"],
		signIn: "Gemini CLI is not signed in: run `gemini` in a terminal and sign in.",
		install: "install it with `npm install -g @google/gemini-cli`.",
	},
];

/** The program of an agent that speaks ACP: on PATH, or where its command names it. */
export async function findAcpProgram(
	program: AcpProgram,
	given?: Record<string, string | undefined>,
): Promise<FoundProgram> {
	const env = given ?? (await programsEnvironment());
	const [command] = program.command;
	const where = path.isAbsolute(command) ? command : ($which(command, { PATH: env.PATH ?? "" }) ?? undefined);
	return findProgram({ name: program.name, command, install: program.install }, { ...(where && { where }), env });
}

/** What starts an agent that speaks ACP, at `binary`, on its own sign-in; ACP itself is loaded once it starts. */
export function startAcpProgram(program: AcpProgram, binary: string): StartAgent {
	return async start => {
		const { acpSignedOut, acpTool, startAcpAgent } = await import("./acp");
		return startAcpAgent(
			{
				kind: program.id,
				name: program.name,
				command: [binary, ...program.command.slice(1)],
				env: programEnvironment(start.cwd),
				tool: acpTool,
				// ACP has no way into a running turn: a prompt waits for the turn's end.
				steersByPrompt: false,
				isBusy: () => false,
				isSignedOut: acpSignedOut,
				signIn: program.signIn,
				turnNotice: () => undefined,
				movesAccounts: false,
			},
			start,
		);
	};
}

/** Where the user names agents that speak ACP: `{ "<id>": { "name": "...", "command": ["...", "..."] } }`. */
export function acpFile(root = getConfigRootDir()): string {
	return path.join(root, "agents", "acp.json");
}

/** An agent of `acp.json`, or what is wrong with its entry. */
export type NamedAcpAgent = { readonly id: string } & (
	| { readonly program: AcpProgram; readonly problem?: undefined }
	| { readonly program?: undefined; readonly name: string; readonly problem: string }
);

const namedEntry = type({ name: "string", command: "string[]" });

/** An id names folders and the agent's sign: lower-case letters, digits and dashes, from a letter. */
const AGENT_ID = /^[a-z][a-z0-9-]*$/;

/**
 * The agents the user named in `acp.json` (none without the file), read now. An entry that is wrong is told as that
 * agent's problem, and the ones Omoi knows keep their own: the others stand.
 */
export function namedAcpAgents(known: ReadonlySet<string>, file = acpFile()): NamedAcpAgent[] {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
	let entries: unknown;
	try {
		entries = JSON.parse(text);
	} catch (error) {
		return [{ id: "acp.json", name: "acp.json", problem: `${file} is not JSON: ${String(error)}` }];
	}
	if (!isRecord(entries)) return [{ id: "acp.json", name: "acp.json", problem: `${file} holds no agents by id` }];
	return Object.entries(entries).map(([id, value]): NamedAcpAgent => {
		const name = isRecord(value) && typeof value.name === "string" && value.name ? value.name : id;
		if (!AGENT_ID.test(id)) {
			return {
				id,
				name,
				problem: `${id} in ${file} is no id: lower-case letters, digits and dashes, from a letter`,
			};
		}
		// Under an id of its own, so that it hides nothing Omoi offers.
		if (known.has(id)) {
			return {
				id: `acp.json:${id}`,
				name,
				problem: `${id} in ${file} is an agent Omoi knows: name yours otherwise`,
			};
		}
		const entry = namedEntry(value);
		if (entry instanceof type.errors) return { id, name, problem: `${id} in ${file}: ${frameProblem(entry)}` };
		const [program, ...args] = entry.command;
		if (!program) return { id, name, problem: `${id} in ${file} names no command` };
		return {
			id,
			program: {
				id,
				name: entry.name,
				command: [program, ...args],
				signIn: `${entry.name} is not signed in: sign in with it in a terminal.`,
				install: `install it, or change its command in ${file}.`,
			},
		};
	});
}
