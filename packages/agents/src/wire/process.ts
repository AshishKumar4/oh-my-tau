/**
 * A program started for one conversation, spoken to over its stdin and stdout. Its stderr is kept, the last part of
 * it, to say why it failed.
 */
import * as fs from "node:fs";
import { isRecord, logger, readLines } from "@oh-my-pi/pi-utils";

const STDERR_KEPT = 16 * 1024;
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
	readonly #stderrStream: ReadableStream<Uint8Array>;
	readonly #decoder = new TextDecoder();
	#stderr = "";
	#writes: Promise<void> = Promise.resolve();
	/** Resolves with the exit code once the program ended and all it wrote to stderr is read. */
	readonly exited: Promise<number>;

	constructor(options: ProgramOptions) {
		const child = Bun.spawn([...options.command], {
			cwd: options.cwd,
			env: options.env,
			stdio: ["pipe", "pipe", "pipe", options.secret === undefined ? "ignore" : "pipe"],
		});
		if (!child.stdin || typeof child.stdin === "number" || !child.stdout || typeof child.stdout === "number") {
			throw new Error("The agent program started without pipes");
		}
		if (!child.stderr || typeof child.stderr === "number")
			throw new Error("The agent program started without stderr");
		this.#child = child;
		this.#stdin = child.stdin;
		this.#stdout = child.stdout;
		this.#stderrStream = child.stderr;
		const secretFd = child.stdio[3];
		if (options.secret !== undefined && typeof secretFd === "number") {
			fs.writeSync(secretFd, options.secret);
			fs.closeSync(secretFd);
		}
		this.exited = Promise.all([this.#child.exited, this.#keepStderr()]).then(([code]) => code);
	}

	get pid(): number {
		return this.#child.pid;
	}

	/** The end of what the program wrote to stderr. */
	get stderr(): string {
		return this.#stderr.trim();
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

	/** Each JSON object the program writes on stdout, one per line; other lines are logged and left. */
	async *lines(): AsyncGenerator<Record<string, unknown>> {
		for await (const bytes of readLines(this.#stdout)) {
			const line = this.#decoder.decode(bytes).replace(/\r$/, "");
			if (!line.trim()) continue;
			let value: unknown;
			try {
				value = JSON.parse(line);
			} catch {
				logger.debug("Agent program wrote a line that is not JSON", { pid: this.pid, line: line.slice(0, 200) });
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

	async #keepStderr(): Promise<void> {
		const decoder = new TextDecoder();
		for await (const chunk of this.#stderrStream) {
			this.#stderr = (this.#stderr + decoder.decode(chunk, { stream: true })).slice(-STDERR_KEPT);
		}
	}
}
