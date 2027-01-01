/**
 * A program started for one conversation, spoken to over its stdin and stdout. Nothing it prints goes into a log, an
 * error or a state as it printed it: what it may print is its own, secrets too. Its stderr is left unread.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import {
	filterChildShellEnv,
	getAgentDir,
	getConfigRootDir,
	isRecord,
	logger,
	parseEnvFile,
	readLines,
} from "@oh-my-pi/pi-utils";

/**
 * Variables that carry an agent's own sign-in. A program gets those of its own agent only, as the user's shell gives
 * them; one that runs on an account of Omoi Agent gets its token by its agent's own way in.
 */
const AGENT_SIGN_INS = ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", "CODEX_API_KEY"];

/**
 * The environment a program starts with: what the user's shell gives a command (Omoi Agent's rule for its own
 * commands: no project dotenv, no repository pins), without what Omoi read from its own `.env` files, which are its
 * secrets, and without other agents' sign-ins. `own`: the sign-in variables of the program's agent.
 */
export function programEnvironment(
	cwd: string,
	own: readonly string[] = [],
	env: Record<string, string | undefined> = Bun.env,
): Record<string, string> {
	const result = filterChildShellEnv(env, cwd);
	for (const file of [path.join(getConfigRootDir(), ".env"), path.join(getAgentDir(), ".env")]) {
		const values = parseEnvFile(file);
		for (const name in values) if (result[name] === values[name]) delete result[name];
	}
	for (const name of AGENT_SIGN_INS) if (!own.includes(name)) delete result[name];
	return result;
}

/** What a frame of the program lacked, in the schema's words: where, and what was expected; never what it wrote. */
export function frameProblem(errors: InstanceType<typeof type.errors>): string {
	return [...errors]
		.map(error => `${error.path.map(String).join(".") || "the frame"} must be ${error.expected}`)
		.join("; ");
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

	constructor(options: ProgramOptions) {
		const child = Bun.spawn([...options.command], {
			cwd: options.cwd,
			env: options.env,
			stdio: ["pipe", "pipe", "ignore", options.secret === undefined ? "ignore" : "pipe"],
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
