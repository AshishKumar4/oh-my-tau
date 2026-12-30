/**
 * The tmux servers of a test, each watched while it runs. A client that waits for a channel nobody signals holds no
 * session and keeps no server up. tmux wakes such waiters on every exit of its own, killed or out of sessions, and the
 * client ends well; it ends otherwise only when its server died. A test of what Home or the service sends a server
 * fails when one did.
 */
const CHANNEL = "omoi-test-watch";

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
		if (!this.#hasTmux(label)) return Promise.resolve();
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
		const waiter = this.#spawn(label, ["wait-for", "-S", ready, ";", "wait-for", CHANNEL]);
		const said = new Response(waiter.stderr).text();
		const signalled = this.#spawn(label, ["wait-for", ready]);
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

	/**
	 * Ends the servers `labels`, and those watched before, as the test ends: throws if one died while it ran. Each waiting
	 * client is woken first by its channel, which a server that runs answers at once; then the servers end. How they end
	 * is not watched: tmux 3.4 aborts in `kill-server` itself while a window is zoomed, which 3.5 fixed.
	 */
	async end(labels: Iterable<string>): Promise<void> {
		const ending = [...labels];
		for (const label of ending) await this.watch(label);
		const watched = [...this.#watched.keys()];
		await Promise.all(watched.map(label => this.#spawn(label, ["wait-for", "-S", CHANNEL]).exited));
		const died = (await Promise.all(this.#ended)).filter(Boolean);
		const servers = [...new Set([...ending, ...watched])].filter(label => this.#hasTmux(label));
		await Promise.all(servers.map(label => this.#spawn(label, ["kill-server"]).exited));
		if (died.length > 0) throw new Error(died.join("; "));
	}

	#hasTmux(label: string): boolean {
		return Bun.which(this.#tmux(label)[0]!, { PATH: this.#env.PATH }) !== null;
	}

	#spawn(label: string, args: readonly string[]) {
		return Bun.spawn([...this.#tmux(label), ...args], { env: this.#env, stdout: "ignore", stderr: "pipe" });
	}
}
