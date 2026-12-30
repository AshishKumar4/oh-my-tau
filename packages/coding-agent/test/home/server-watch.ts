/**
 * The tmux servers of a test, each watched while it runs. A client that waits for a channel nobody signals holds no
 * session and keeps no server up: it ends with its server, and tmux tells it "server exited unexpectedly" only when the
 * server crashed, never when it was killed or ran out of sessions. A test of what Home or the service sends a server
 * fails when one crashed.
 */
export class ServerWatch {
	readonly #tmux: (label: string) => readonly string[];
	readonly #env: Record<string, string>;
	/** The servers watched now, by label. */
	readonly #watched = new Set<string>();
	/** What each watching client was told as it ended: of a crash, or nothing. */
	readonly #told: Promise<string>[] = [];

	/** Watches with `tmux`, the command that reaches the server of a label, in `env`. */
	constructor(tmux: (label: string) => readonly string[], env: Record<string, string>) {
		this.#tmux = tmux;
		this.#env = env;
	}

	/** Watches the server `label` from now on, if one runs and nothing watches it. */
	watch(label: string): void {
		if (this.#watched.has(label)) return;
		this.#watched.add(label);
		const child = Bun.spawn([...this.#tmux(label), "wait-for", "omoi-test-watch"], {
			env: this.#env,
			stdout: "ignore",
			stderr: "pipe",
		});
		this.#told.push(
			new Response(child.stderr).text().then(async text => {
				await child.exited;
				this.#watched.delete(label);
				return text.includes("server exited unexpectedly") ? `the tmux server ${label} crashed` : "";
			}),
		);
	}

	/** Once each server ended, as the test ends them all: throws if one crashed meanwhile. */
	async check(): Promise<void> {
		const crashed = (await Promise.all(this.#told)).filter(Boolean);
		if (crashed.length > 0) throw new Error(crashed.join("; "));
	}
}
