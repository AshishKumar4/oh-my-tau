/**
 * The tmux servers of a test, each watched while it runs. A client that waits for a channel nobody signals holds no
 * session and keeps no server up. tmux wakes such waiters on every exit of its own, killed or out of sessions, and the
 * client ends well; it ends otherwise only when its server died. A test of what Home or the service sends a server
 * fails when one did.
 */
export class ServerWatch {
	readonly #tmux: (label: string) => readonly string[];
	readonly #env: Record<string, string>;
	/** The servers watched now, by label: settles once the waiting client is there, or there is no server to watch. */
	readonly #watched = new Map<string, Promise<void>>();
	/** How each waiting client ended, once it was there: of a server that died, what it said; else nothing. */
	readonly #ended: Promise<string>[] = [];
	#count = 0;

	/** Watches with `tmux`, the command that reaches the server of a label, in `env`. */
	constructor(tmux: (label: string) => readonly string[], env: Record<string, string>) {
		this.#tmux = tmux;
		this.#env = env;
	}

	/** Watches the server `label` from now on, if one runs: settles once its waiting client is there. */
	watch(label: string): Promise<void> {
		// Where there is no tmux there is no server to watch.
		if (!Bun.which(this.#tmux(label)[0]!, { PATH: this.#env.PATH })) return Promise.resolve();
		const watched = this.#watched.get(label) ?? this.#start(label);
		this.#watched.set(label, watched);
		return watched;
	}

	/**
	 * A client that signals a channel of its own, then waits: once that signal came, it waits in the server, and how it
	 * ends tells how the server did. One that ended before, of no server, watches nothing, and the next call tries again.
	 */
	async #start(label: string): Promise<void> {
		const ready = `omoi-test-ready-${process.pid}-${++this.#count}`;
		const spawn = (args: readonly string[]) =>
			Bun.spawn([...this.#tmux(label), ...args], { env: this.#env, stdout: "ignore", stderr: "pipe" });
		const waiter = spawn(["wait-for", "-S", ready, ";", "wait-for", "omoi-test-watch"]);
		const said = new Response(waiter.stderr).text();
		const signalled = spawn(["wait-for", ready]);
		const isThere = await Promise.race([signalled.exited.then(code => code === 0), waiter.exited.then(() => false)]);
		signalled.kill();
		if (!isThere) {
			this.#watched.delete(label);
			return;
		}
		this.#ended.push(
			waiter.exited.then(async code => {
				this.#watched.delete(label);
				return code === 0 ? "" : `the tmux server ${label} died: ${(await said).trim()}`;
			}),
		);
	}

	/** Once each server ended, as the test ends them all: throws if one died meanwhile. */
	async check(): Promise<void> {
		const died = (await Promise.all(this.#ended)).filter(Boolean);
		if (died.length > 0) throw new Error(died.join("; "));
	}
}
