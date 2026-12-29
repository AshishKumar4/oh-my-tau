/**
 * The windows of one tmux server, watched without asking again and again: a client in control mode, which by itself
 * changes nothing, and two subscriptions tmux checks once a second and reports only when they differ. One says that
 * windows came, went or changed; the other gives the time each window last wrote. A server that does not run is
 * looked for once a second, as tmux checks the subscriptions.
 */
import * as fs from "node:fs";
import { commands, TmuxControl } from "./tmux-control";
import { quote, type Server } from "./tmux-server";

const LISTED = "omoi-listed";
const ACTIVITY = "omoi-activity";
const LOOK_MS = 1_000;

/** What may have changed of the windows: any of them, or the activity of some, as epoch ms by window id. */
export type WindowsChange = { readonly windows: true } | { readonly activeAt: ReadonlyMap<string, number> };

export class ServerWatch {
	readonly #binary: string;
	readonly #server: Server;
	/** What tmux formats of each pane for {@link LISTED}: whatever the list shows but the activity. */
	readonly #listed: string;
	readonly #changed: (change: WindowsChange) => void;
	#control: TmuxControl | undefined;
	#looking: NodeJS.Timeout | undefined;
	#closed = false;

	constructor(binary: string, server: Server, listed: string, changed: (change: WindowsChange) => void) {
		this.#binary = binary;
		this.#server = server;
		this.#listed = listed;
		this.#changed = changed;
		this.#begin();
	}

	async close(): Promise<void> {
		this.#closed = true;
		clearInterval(this.#looking);
		await this.#control?.close();
	}

	/** Attaches to the server, if it runs; else waits for its socket. */
	#begin(): void {
		if (this.#closed) return;
		if (!fs.existsSync(this.#server.socket)) return this.#awaitSocket();
		// -N: a server that does not run is not started, as attach-session would, with the user's configuration.
		const control = new TmuxControl(
			[this.#binary, "-u", "-N", ...this.#server.flags, "-C", "attach-session", "-f", "ignore-size,no-output"],
			{ ...Bun.env, TMUX: undefined, TMUX_PANE: undefined },
			{ output: () => {}, notice: line => this.#notice(line) },
		);
		this.#control = control;
		// Any session does: the formats go over all of them.
		const listed = `#{S:#{W:#{P:${this.#listed};}}}`;
		const activity = "#{pid} #{S:#{W:#{window_id}=#{window_activity};}}";
		const attached = control
			.send(
				`refresh-client -B ${quote(`${LISTED}::${listed}`)} ; refresh-client -B ${quote(`${ACTIVITY}::${activity}`)}`,
				commands(2),
			)
			.then(
				() => true,
				() => false,
			);
		void control.ended.then(async () => {
			if (this.#control !== control || this.#closed) return;
			this.#control = undefined;
			this.#changed({ windows: true });
			// Its session ended and others are left, or the server ended: attach again, or wait for it to come back. One
			// that never let it attach, as a server without sessions, is waited for.
			if (await attached) this.#begin();
			else this.#awaitSocket(fs.statSync(this.#server.socket, { throwIfNoEntry: false }));
		});
	}

	/**
	 * Until the socket appears, or one that is `stale`, of a server that does not run, is made anew. A look is one stat
	 * of the socket: a watch of its folder would take one of the few inotify instances a user has.
	 */
	#awaitSocket(stale?: fs.Stats): void {
		this.#looking = setInterval(() => {
			const socket = fs.statSync(this.#server.socket, { throwIfNoEntry: false });
			if (!socket || (stale && socket.ino === stale.ino && socket.ctimeMs === stale.ctimeMs)) return;
			clearInterval(this.#looking);
			this.#looking = undefined;
			this.#begin();
		}, LOOK_MS).unref();
	}

	#notice(line: string): void {
		if (!line.startsWith("%subscription-changed ")) return;
		const name = line.split(" ", 2)[1];
		const value = line.slice(line.indexOf(" : ") + 3);
		if (name === LISTED) this.#changed({ windows: true });
		else if (name === ACTIVITY) {
			const [pid = "", windows = ""] = value.split(" ");
			const activeAt = new Map<string, number>();
			for (const entry of windows.split(";")) {
				const [window = "", seconds = ""] = entry.split("=");
				if (window) activeAt.set(`${this.#server.name}.${pid}${window}`, Number(seconds) * 1000);
			}
			this.#changed({ activeAt });
		}
	}
}
