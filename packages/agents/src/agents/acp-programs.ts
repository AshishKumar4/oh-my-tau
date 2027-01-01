/**
 * Agents that speak ACP as they are: the ones Omoi knows by name, and those the user names in `acp.json`. Each runs on
 * its own sign-in, or, where it takes one as its docs say (OpenCode, Gemini CLI), on a key of Omoi Agent's store; what
 * it can do is what it tells at ACP's `initialize`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { compareVersions, getConfigRootDir, isEnoent, isRecord } from "@oh-my-pi/pi-utils";
import type { StartAgent } from "../agent";
import { type FoundProgram, findProgram, type ProgramSpec } from "../wire/find";
import { frameProblem, programEnvironment } from "../wire/process";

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
	/** Where some of its versions do not work, or start ACP otherwise: which, read from `<command> --version`. */
	readonly versions?: AcpVersions;
	/** The keys of Omoi Agent's store it takes in place of its own sign-in, as its docs say it takes them. */
	readonly keys?: AcpProgramKeys;
}

/** How an agent that speaks ACP takes a key of the store (see `AcpKeys`); `folder` is Omoi's own for it. */
export interface AcpProgramKeys {
	provider(model: string): string | undefined;
	env(key: string, folder: string): Promise<Record<string, string>>;
}

/** The versions of an agent that speaks ACP that work with Omoi, and how an older one starts it. */
export interface AcpVersions {
	/** The oldest version that speaks ACP as Omoi does. */
	readonly minVersion: string;
	/** What the user does to update it: one sentence. */
	readonly update: string;
	/** The version in what `<command> --version` printed. */
	readonly version: (output: string) => string | undefined;
	/** A version before `before` starts ACP with `args` in place of the command's own, speaking the same ACP. */
	readonly older?: { readonly before: string; readonly args: readonly string[] };
}

/** The agents that speak ACP Omoi knows, as their own docs start them; offered where they are installed. */
export const ACP_PROGRAMS: readonly AcpProgram[] = [
	{
		id: "opencode",
		name: "OpenCode",
		command: ["opencode", "acp"],
		signIn: "OpenCode is not signed in to a provider: run `opencode auth login` in a terminal.",
		install: "install it from https://opencode.ai.",
		// Its models are `<provider>/<model>`; Zen's (`opencode`) and Go's take the key OpenCode's console gives, in
		// OPENCODE_API_KEY.
		keys: {
			provider: model => OPENCODE_KEYS[model.slice(0, model.indexOf("/"))],
			env: async key => ({ OPENCODE_API_KEY: key }),
		},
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
		versions: {
			// 0.1.21 is its first to speak ACP 1; `--acp` came in 0.33.0, `--experimental-acp` before it.
			minVersion: "0.1.21",
			update:
				"update it with `npm install -g @google/gemini-cli@latest`, or `brew upgrade gemini-cli` where Homebrew installed it.",
			version: output => /^\s*(\d+\.\d+\.\d+)\s*$/m.exec(output)?.[1],
			older: { before: "0.33.0", args: ["--experimental-acp"] },
		},
		// Every model of it is Google's.
		keys: { provider: () => "google", env: geminiKeyEnv },
	},
];

/** The providers of Omoi Agent's store whose keys OpenCode takes, by its own name of each. */
const OPENCODE_KEYS: Readonly<Record<string, string>> = { opencode: "opencode-zen", "opencode-go": "opencode-go" };

/**
 * Gemini CLI on a key of Omoi Agent's: it takes it from GEMINI_API_KEY once its settings choose that way in. The
 * system's settings go over the user's, and `GEMINI_CLI_SYSTEM_SETTINGS_PATH` names where they are: a file of Omoi's
 * own holds the system's with that choice, so no file of the user's changes. The system's defaults stay where they are.
 */
async function geminiKeyEnv(key: string, folder: string): Promise<Record<string, string>> {
	const system =
		Bun.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH ??
		(process.platform === "darwin"
			? "/Library/Application Support/GeminiCli/settings.json"
			: process.platform === "win32"
				? "C:\\ProgramData\\gemini-cli\\settings.json"
				: "/etc/gemini-cli/settings.json");
	let settings: Record<string, unknown> = {};
	try {
		const held: unknown = Bun.JSONC.parse(await Bun.file(system).text());
		if (!isRecord(held)) throw new Error(`Gemini CLI's system settings at ${system} hold no settings`);
		settings = held;
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	const security = isRecord(settings.security) ? settings.security : {};
	const auth = isRecord(security.auth) ? security.auth : {};
	const own = path.join(folder, "system-settings.json");
	await Bun.write(
		own,
		JSON.stringify({ ...settings, security: { ...security, auth: { ...auth, selectedType: "gemini-api-key" } } }),
	);
	return {
		GEMINI_API_KEY: key,
		GEMINI_CLI_SYSTEM_SETTINGS_PATH: own,
		GEMINI_CLI_SYSTEM_DEFAULTS_PATH:
			Bun.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH ?? path.join(path.dirname(system), "system-defaults.json"),
	};
}

/** The program of an agent that speaks ACP: on PATH, or where its command names it. */
export async function findAcpProgram(
	program: AcpProgram,
	env?: Record<string, string | undefined>,
): Promise<FoundProgram> {
	const [command] = program.command;
	const { versions } = program;
	const named = { name: program.name, command, install: program.install };
	const spec: ProgramSpec = versions
		? { ...named, minVersion: versions.minVersion, update: versions.update, version: versions.version }
		: named;
	return findProgram(spec, { ...(path.isAbsolute(command) && { where: command }), ...(env && { env }) });
}

/** The command that starts `program`'s ACP at `binary`, of `version` where it is known. */
export function acpCommand(program: AcpProgram, binary: string, version: string | undefined): string[] {
	const older = program.versions?.older;
	const args = older && version !== undefined && compareVersions(version, older.before) < 0 ? older.args : undefined;
	return [binary, ...(args ?? program.command.slice(1))];
}

/**
 * What starts an agent that speaks ACP found at `found`, on the store's key where it takes one, else on its own
 * sign-in; `folder`: Omoi's own for it. ACP itself is loaded once it starts.
 */
export function startAcpProgram(
	program: AcpProgram,
	found: { path: string; version?: string },
	folder: string,
): StartAgent {
	const { keys } = program;
	return async start => {
		const { acpSignedOut, acpTool, startAcpAgent } = await import("./acp");
		return startAcpAgent(
			{
				kind: program.id,
				name: program.name,
				command: acpCommand(program, found.path, found.version),
				env: programEnvironment(start.cwd),
				tool: acpTool,
				// ACP has no way into a running turn: a prompt waits for the turn's end.
				steersByPrompt: false,
				isBusy: () => false,
				isSignedOut: acpSignedOut,
				signIn: program.signIn,
				turnNotice: () => undefined,
				movesAccounts: false,
				...(keys && { keys: { provider: keys.provider, env: (key: string) => keys.env(key, folder) } }),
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
