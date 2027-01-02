/**
 * Finding an agent's program: on PATH, or where a setting names it. Nothing is installed here; a program that is
 * missing or too old is told with the one sentence that says what to do.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { $whichAll, compareVersions, isEnoent } from "@oh-my-pi/pi-utils";
import { programsEnvironment } from "../environment";

/** The oldest version of a program that works with Omoi, how its version reads, and how it is updated. */
interface VersionCheck {
	/** The oldest version that works with Omoi. */
	readonly minVersion: string;
	/** What the user does to update it. */
	readonly update: string;
	/** The version in what `<command> --version` printed. */
	readonly version: (output: string) => string | undefined;
}

export type ProgramSpec = {
	/** What people call it: "Claude Code". */
	readonly name: string;
	/** Its command: `claude`. */
	readonly command: string;
	/** What the user does to get it: a sentence that ends the message. */
	readonly install: string;
	/** Where no version is known to be too old, any found one works and none is asked for. */
} & (VersionCheck | { readonly minVersion?: undefined });

export type FoundProgram =
	| { readonly found: true; readonly path: string; readonly version?: string }
	| {
			readonly found: false;
			readonly reason: "missing" | "too_old" | "broken";
			/** One sentence for the user: what is wrong and what to do. */
			readonly message: string;
			readonly path?: string;
			readonly version?: string;
	  };

/** Versions by program file, while the file stays the same. */
const versions = new Map<string, { stamp: string; version: string | undefined; output: string }>();

/**
 * Looks for the program at `where` (a setting), else on the PATH of `env`, and checks its version. Of several copies
 * on the PATH the first that works with Omoi is taken, whichever comes first; where none does, the first one's problem
 * is told. A found program's path is absolute, so the bytes checked are the ones started.
 */
export async function findProgram(
	spec: ProgramSpec,
	options: { where?: string; env?: Record<string, string | undefined> } = {},
): Promise<FoundProgram> {
	const env = options.env ?? (await programsEnvironment());
	if (options.where !== undefined) return checkProgram(spec, options.where, env);
	let first: FoundProgram | undefined;
	for (const candidate of $whichAll(spec.command, { PATH: env.PATH ?? "" })) {
		const checked = await checkProgram(spec, candidate, env);
		if (checked.found) return checked;
		first ??= checked;
	}
	return first ?? { found: false, reason: "missing", message: `${spec.name} is not installed: ${spec.install}` };
}

/** The program at `chosen`, as far as it works with Omoi. */
async function checkProgram(
	spec: ProgramSpec,
	chosen: string,
	env: Record<string, string | undefined>,
): Promise<FoundProgram> {
	const binary = path.resolve(chosen);
	const stat = await fs.stat(binary).catch(error => {
		if (isEnoent(error)) return undefined;
		throw error;
	});
	if (!stat?.isFile()) {
		return {
			found: false,
			reason: "missing",
			path: binary,
			message: `${spec.name} is not at ${binary}: ${spec.install}`,
		};
	}
	if (spec.minVersion === undefined) return { found: true, path: binary };
	const stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
	let known = versions.get(binary);
	if (known?.stamp !== stamp) {
		const output = await readVersion(binary, env);
		known = { stamp, version: spec.version(output), output };
		versions.set(binary, known);
	}
	const { version, output } = known;
	if (version === undefined) {
		const said = output.trim().split("\n").at(-1) ?? "";
		return {
			found: false,
			reason: "broken",
			path: binary,
			message: `${spec.name} at ${binary} did not tell its version${said ? ` (${said})` : ""}: ${spec.install}`,
		};
	}
	if (compareVersions(version, spec.minVersion) < 0) {
		return {
			found: false,
			reason: "too_old",
			path: binary,
			version,
			message: `${spec.name} ${version} is too old for Omoi, which needs ${spec.minVersion} or newer: ${spec.update}`,
		};
	}
	return { found: true, path: binary, version };
}

async function readVersion(binary: string, env: Record<string, string | undefined>): Promise<string> {
	const child = Bun.spawn([binary, "--version"], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
	try {
		const [stdout, stderr] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		await child.exited;
		return `${stdout}\n${stderr}`;
	} finally {
		clearTimeout(timer);
	}
}
