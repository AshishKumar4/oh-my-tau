/**
 * A program started for one conversation, spoken to over its stdin and stdout. Nothing it prints goes into a log, an
 * error or a state as it printed it: what it may print is its own, secrets too. Of its stderr only the last line is
 * kept, for a program that ends before it speaks: that line is all it said of why (the session cuts the secrets it
 * handed over out of whatever it tells).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { providerEntries } from "@oh-my-pi/pi-catalog/compat/providers";
import {
	filterChildShellEnv,
	getAgentDir,
	getConfigRootDir,
	isRecord,
	logger,
	parseEnvFile,
	readLines,
} from "@oh-my-pi/pi-utils";
import { programsEnvironmentNow } from "../environment";

/** Variables that carry an agent's own sign-in, which no other agent's program gets. */
const AGENT_SIGN_INS = ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", "CODEX_API_KEY"];

/**
 * Every variable a credential to a provider goes in: those Omoi's catalog of providers names, and Anthropic's tokens
 * beside its key.
 */
const PROVIDER_CREDENTIALS = new Set([
	...Object.values(providerEntries()).flatMap(provider => provider.envVars ?? []),
	"ANTHROPIC_AUTH_TOKEN",
	"ANTHROPIC_OAUTH_TOKEN",
]);

export interface ProgramEnvironmentOptions {
	/** The sign-in variables of the program's own agent: they stay as the user's shell gives them. */
	readonly own?: readonly string[];
	/**
	 * The program runs on an account of Omoi Agent, by a token it gets its own way: no credential of the shell
	 * stays beside it, so the account that runs is the one chosen.
	 */
	readonly onAccount?: boolean;
	/** The environment to start from; the one programs are started in (see `programsEnvironment`). */
	readonly env?: Record<string, string | undefined>;
}

/**
 * The environment a program starts with: what the user's shell gives a command (Omoi Agent's rule for its own
 * commands: no project dotenv, no repository pins), without what Omoi read from its own `.env` files, which are its
 * secrets, and without other agents' sign-ins; on an account of Omoi Agent, without any credential of the shell.
 */
export function programEnvironment(cwd: string, options: ProgramEnvironmentOptions = {}): Record<string, string> {
	const result = filterChildShellEnv(options.env ?? programsEnvironmentNow(), cwd);
	for (const file of [path.join(getConfigRootDir(), ".env"), path.join(getAgentDir(), ".env")]) {
		const values = parseEnvFile(file);
		for (const name in values) if (result[name] === values[name]) delete result[name];
	}
	for (const name of AGENT_SIGN_INS) if (options.onAccount || !options.own?.includes(name)) delete result[name];
	if (options.onAccount) for (const name of PROVIDER_CREDENTIALS) delete result[name];
	return result;
}

/** What a frame of the program lacked, in the schema's words: where, and what was expected; never what it wrote. */
export function frameProblem(errors: InstanceType<typeof type.errors>): string {
	return [...errors]
		.map(error => `${error.path.map(String).join(".") || "the frame"} must be ${error.expected}`)
		.join("; ");
}

/**
 * `env` for the program at `binary`: its folder first on PATH, so that what it starts of itself by name (a helper of
 * its own) is the same copy, whichever comes first on the PATH it was given.
 */
function withOwnFolderFirst(
	binary: string | undefined,
	env: Record<string, string | undefined>,
): Record<string, string | undefined> {
	if (binary === undefined || !path.isAbsolute(binary)) return env;
	const folder = path.dirname(binary);
	const rest = (env.PATH ?? "").split(path.delimiter).filter(dir => dir && dir !== folder);
	return { ...env, PATH: [folder, ...rest].join(path.delimiter) };
}

/** How long a program has to exit after its input ends, then after SIGTERM, before it is killed. */
const EXIT_GRACE_MS = 5_000;

export interface ProgramOptions {
	command: readonly string[];
	cwd: string;
	env: Record<string, string | undefined>;
	/**
	 * Written to the program's file descriptor 3, which is then closed: a secret it reads there stays out of its
	 * environment, its arguments and every file.
	 */
	secret?: string;
}

export class AgentProgram {
	readonly #child: Bun.Subprocess;
	readonly #stdin: Bun.FileSink;
	readonly #stdout: ReadableStream<Uint8Array>;
	readonly #decoder = new TextDecoder();
	#writes: Promise<void> = Promise.resolve();
	/** Resolves with the exit code once the program ended. */
	readonly exited: Promise<number>;
	readonly #errorsRead: Promise<void>;
	#lastWords: string | undefined;

	constructor(options: ProgramOptions) {
		const child = Bun.spawn([...options.command], {
			cwd: options.cwd,
			env: withOwnFolderFirst(options.command[0], options.env),
			stdio: ["pipe", "pipe", "pipe", options.secret === undefined ? "ignore" : "pipe"],
		});
		if (!child.stdin || typeof child.stdin === "number" || !child.stdout || typeof child.stdout === "number") {
			throw new Error("The agent program started without pipes");
		}
		this.#child = child;
		this.#stdin = child.stdin;
		this.#stdout = child.stdout;
		const secretFd = child.stdio[3];
		if (options.secret !== undefined && typeof secretFd === "number") {
			fs.writeSync(secretFd, options.secret);
			fs.closeSync(secretFd);
		}
		this.exited = this.#child.exited;
		const stderr = child.stderr;
		if (!stderr || typeof stderr === "number") throw new Error("The agent program started without pipes");
		this.#errorsRead = this.#readErrors(stderr);
	}

	/** Each line the program prints on stderr is read, so that it never waits on a full pipe; the last one is kept. */
	async #readErrors(stderr: ReadableStream<Uint8Array>): Promise<void> {
		for await (const bytes of readLines(stderr)) {
			const line = this.#decoder.decode(bytes).trim();
			if (line) this.#lastWords = line;
		}
	}

	/** The last line the program printed on stderr, once it ended: what it said as it ended. */
	async lastWords(): Promise<string | undefined> {
		await this.exited;
		await this.#errorsRead;
		return this.#lastWords;
	}

	get pid(): number {
		return this.#child.pid;
	}

	/** The program's stdout, for a framing of its own (ACP). Not to be used beside {@link lines}. */
	get stdout(): ReadableStream<Uint8Array> {
		return this.#stdout;
	}

	/** Writes raw bytes, in order with every other write. */
	write(bytes: Uint8Array | string): Promise<void> {
		const stdin = this.#stdin;
		const write = this.#writes.then(async () => {
			stdin.write(bytes);
			await stdin.flush();
		});
		this.#writes = write.catch(() => {});
		return write;
	}

	/** Writes one JSON line. */
	writeLine(message: object): Promise<void> {
		return this.write(`${JSON.stringify(message)}\n`);
	}

	/** Each JSON object the program writes on stdout, one per line; other lines are left. */
	async *lines(): AsyncGenerator<Record<string, unknown>> {
		for await (const bytes of readLines(this.#stdout)) {
			const line = this.#decoder.decode(bytes).replace(/\r$/, "");
			if (!line.trim()) continue;
			let value: unknown;
			try {
				value = JSON.parse(line);
			} catch {
				logger.debug("Agent program wrote a line that is not JSON", { pid: this.pid, length: line.length });
				continue;
			}
			if (isRecord(value)) yield value;
		}
	}

	/** Ends the program's input and waits for it to exit; a program that does not is signalled, then killed. */
	async close(): Promise<number> {
		await this.#writes;
		await Promise.resolve()
			.then(() => this.#stdin.end())
			.catch(error =>
				logger.debug("Agent program input was closed already", { pid: this.pid, error: String(error) }),
			);
		for (const signal of ["SIGTERM", "SIGKILL"] as const) {
			const code = await Promise.race([this.exited, Bun.sleep(EXIT_GRACE_MS).then(() => undefined)]);
			if (code !== undefined) return code;
			this.#child.kill(signal);
		}
		return this.exited;
	}
}
