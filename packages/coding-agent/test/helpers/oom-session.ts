/**
 * A real session in a process of its own (`fixtures/oom-session.ts`), in a scope delegated to it whose memory and
 * swap end where the test says: what a memory test of a session must run in, so nothing it does reaches the machine.
 */
import * as path from "node:path";

const SESSION = path.join(import.meta.dir, "..", "fixtures", "oom-session.ts");
export const userManager =
	process.platform === "linux" && Bun.spawnSync(["systemctl", "--user", "show", "--property=Version"]).exitCode === 0;
/** Scopes have an OOM policy from systemd 253 on; before, a scope keeps running after an OOM kill. */
const scopesHavePolicy =
	userManager &&
	Bun.spawnSync(["systemctl", "--user", "show", "init.scope", "--property=OOMPolicy", "--value"])
		.stdout.toString()
		.trim() !== "";

export interface Told {
	scope?: string;
	cgroup?: string;
	first?: string;
	tool?: string;
	answer?: string;
	warnings?: string[];
	started?: boolean;
}

export interface OomSessionOptions {
	/** A command the session runs at once, before its placement settled. */
	first?: string;
	/** The scope's `MemoryMax`; 3G unless given. */
	memoryMax?: string;
}

export class OomSession implements AsyncDisposable {
	readonly #child: Bun.Subprocess<"pipe", "pipe", "inherit">;
	readonly #lines: AsyncIterator<string>;

	constructor(cwd: string, options: string | OomSessionOptions = {}) {
		const { first, memoryMax = "3G" } = typeof options === "string" ? { first: options } : options;
		this.#child = Bun.spawn(
			[
				"systemd-run",
				"--user",
				"--scope",
				"--quiet",
				"--property=Delegate=yes",
				`--property=MemoryMax=${memoryMax}`,
				"--property=MemorySwapMax=0",
				// The scope's own choice, kept as made: stopping it on any OOM kill would end the session too.
				...(scopesHavePolicy ? ["--property=OOMPolicy=continue"] : []),
				"--",
				process.execPath,
				SESSION,
				...(first === undefined ? [] : [first]),
			],
			{ cwd, stdin: "pipe", stdout: "pipe", stderr: "inherit" },
		);
		this.#lines = (async function* (stdout: ReadableStream<Uint8Array>) {
			const decoder = new TextDecoder();
			let buffered = "";
			for await (const chunk of stdout) {
				buffered += decoder.decode(chunk, { stream: true });
				const lines = buffered.split("\n");
				buffered = lines.pop()!;
				yield* lines;
			}
		})(this.#child.stdout);
	}

	async next(): Promise<Told> {
		const { value, done } = await this.#lines.next();
		if (done) throw new Error(`The session ended: ${this.#child.exitCode ?? this.#child.signalCode}`);
		return JSON.parse(value);
	}

	#request(request: object): void {
		this.#child.stdin.write(`${JSON.stringify(request)}\n`);
		this.#child.stdin.flush();
	}

	send(say: string): void {
		this.#request({ say });
	}

	async say(say: string): Promise<Told> {
		this.send(say);
		return this.next();
	}

	/** Start `command` beside what the session runs, in a shell of its own in the session's process; it runs on. */
	async long(command: string): Promise<Told> {
		this.#request({ long: command });
		return this.next();
	}

	async [Symbol.asyncDispose](): Promise<void> {
		this.#child.kill("SIGKILL");
		await this.#child.exited;
	}
}
