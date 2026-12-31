/**
 * The terminals of this computer, for the clients that asked for them: all at once, then what differs. While a client
 * follows them, the windows are read once a second. tmux tells only an attached client what changes, and an attached
 * client is one the user sees (`(attached)`, `#{session_attached}`), and one whose leaving can end a session of
 * `destroy-unattached`. Nothing is read while no client follows them.
 *
 *   client {id, op:"terminals"}                            answers Terminal[], then {t:"terminals", changed?, gone?}
 *          {id, op:"terminal", do:"start", cwd}            answers {terminal}
 *          {id, op:"terminal", do:"rename", terminal, name}  an empty name gives it back to tmux's own naming
 *          {id, op:"terminal", do:"close", terminal, panes} only while it has exactly those panes, with their pids
 *          {id, op:"terminal", do:"bindings", terminal}    the prefix and key table of the terminal's tmux server
 *          {id, op:"terminal", do:"command", pane, command} goes to the client's view of the pane (hub.ts, view.ts)
 *
 * A pane is always named with its process, `{id, pid}`: tmux keeps the id when another program takes the pane over.
 */
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type { TmuxWorkspace } from "../home/tmux";
import { readBindings } from "../home/tmux-keys";
import type { TerminalPane, TerminalWindow } from "../home/workspace";

/** What the terminals ask of the user's tmux servers. */
export type TerminalsWorkspace = Pick<TmuxWorkspace, "windows" | "start" | "rename" | "close" | "target">;

/** A pane as a client names it, `{id, pid}`; undefined for anything else. */
export function paneNamed(value: unknown): Pick<TerminalPane, "id" | "pid"> | undefined {
	if (!isRecord(value) || typeof value.id !== "string" || !Number.isInteger(value.pid) || Number(value.pid) <= 0)
		return undefined;
	return { id: value.id, pid: Number(value.pid) };
}

/** How often the windows are read while a client follows them. */
const LOOK_MS = 1_000;
/** A window came, went or changed: soon, and what comes with it in one frame. */
const CHANGE_DELAY_MS = 150;
/** A window that writes has a new activity every second; a list shows its age in minutes. */
const ACTIVITY_DELAY_MS = 5_000;

export interface TerminalsClient {
	send(frame: object): void;
}

export class Terminals {
	readonly #workspace: TerminalsWorkspace;
	readonly #clients = new Set<TerminalsClient>();
	/** Clients whose first list is being read: one that leaves meanwhile does not follow. */
	readonly #joining = new Set<TerminalsClient>();
	#windows = new Map<string, TerminalWindow>();
	/** JSON of each terminal as the clients have it. */
	#sent = new Map<string, string>();
	#look: NodeJS.Timeout | undefined;
	#reading: Promise<void> | undefined;
	#unread = false;
	#timer: NodeJS.Timeout | undefined;
	#due = 0;

	constructor(workspace: TerminalsWorkspace) {
		this.#workspace = workspace;
	}

	/** Every terminal, and what differs from now on, for `client`. */
	async follow(client: TerminalsClient): Promise<TerminalWindow[]> {
		this.#joining.add(client);
		try {
			await this.#read();
		} catch (error) {
			this.#joining.delete(client);
			throw error;
		}
		if (!this.#joining.delete(client)) return [];
		// The others first: from here on all have the same.
		this.#publish();
		this.#clients.add(client);
		this.#look ??= setTimeout(() => this.#lookAgain(), LOOK_MS);
		return [...this.#sent.values()].map(json => JSON.parse(json));
	}

	leave(client: TerminalsClient): void {
		this.#joining.delete(client);
		if (!this.#clients.delete(client) || this.#clients.size > 0) return;
		clearTimeout(this.#look);
		clearTimeout(this.#timer);
		this.#look = undefined;
		this.#timer = undefined;
		this.#sent.clear();
	}

	async act(request: Record<string, unknown>): Promise<object> {
		const text = (key: string): string => {
			const value = request[key];
			if (typeof value !== "string" || !value) throw new Error(`Name the ${key}`);
			return value;
		};
		switch (request.do) {
			case "start": {
				const { id } = await this.#workspace.start(text("cwd"));
				await this.#read();
				this.#publish();
				const terminal = this.#windows.get(id);
				if (!terminal) throw new Error("The terminal ended as it started");
				return { terminal };
			}
			case "rename": {
				if (typeof request.name !== "string") throw new Error("Name the name");
				await this.#workspace.rename(text("terminal"), request.name.trim());
				return this.#done();
			}
			// Two names: one that does not know the second closes nothing, not the pane that stays.
			case "close":
			case "closeOthers": {
				const panes = Array.isArray(request.panes) ? request.panes.map(paneNamed) : [];
				if (panes.length === 0 || !panes.every(pane => pane !== undefined))
					throw new Error("Name the panes the terminal has, each with its pid");
				await this.#workspace.close(
					text("terminal"),
					panes,
					request.do === "closeOthers" ? text("keep") : undefined,
				);
				return this.#done();
			}
			case "bindings": {
				const { prefix, prefix2, repeatTime, keys } = await readBindings(this.#workspace.target(text("terminal")));
				return {
					prefix,
					...(prefix2 ? { prefix2 } : {}),
					repeatTime,
					keys: [...keys].map(([key, { command, repeat }]) => ({ key, command, repeat })),
				};
			}
			default:
				throw new Error(`Unknown terminal request: ${String(request.do)}`);
		}
	}

	/** What a request changed goes out before its answer. */
	async #done(): Promise<object> {
		await this.#read();
		this.#publish();
		return {};
	}

	/** Reads the windows, and tells the clients soon of what came, went or changed, of activity alone later. */
	async #lookAgain(): Promise<void> {
		this.#look = undefined;
		const before = this.#windows;
		await this.#read();
		if (this.#clients.size === 0) return;
		const shape = ({ activeAt: _, ...rest }: TerminalWindow) => JSON.stringify(rest);
		const after = [...this.#windows.values()];
		const moved =
			after.length !== before.size ||
			after.some(window => {
				const was = before.get(window.id);
				return !was || shape(was) !== shape(window);
			});
		if (moved) this.#later(CHANGE_DELAY_MS);
		else if (after.some(window => before.get(window.id)?.activeAt !== window.activeAt))
			this.#later(ACTIVITY_DELAY_MS);
		this.#look ??= setTimeout(() => this.#lookAgain(), LOOK_MS);
	}

	/** Reads the windows anew, after a reading on its way: what changed meanwhile is in the next one. */
	#read(): Promise<void> {
		this.#unread = true;
		this.#reading ??= (async () => {
			try {
				while (this.#unread) {
					this.#unread = false;
					const windows = await this.#workspace.windows();
					this.#windows = new Map(windows.map(window => [window.id, window]));
				}
			} catch (error) {
				logger.warn("Could not list the terminals", { error: String(error) });
			} finally {
				this.#reading = undefined;
			}
		})();
		return this.#reading;
	}

	/** Tells the clients what differs within `delay`, or sooner when something else is due sooner. */
	#later(delay: number): void {
		if (this.#clients.size === 0) return;
		const at = Date.now() + delay;
		if (this.#timer && this.#due <= at) return;
		clearTimeout(this.#timer);
		this.#due = at;
		this.#timer = setTimeout(() => this.#publish(), delay);
	}

	#publish(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		const now = new Map([...this.#windows].map(([id, window]) => [id, JSON.stringify(window)]));
		const changed = [...now].filter(([id, json]) => this.#sent.get(id) !== json);
		const gone = [...this.#sent.keys()].filter(id => !now.has(id));
		this.#sent = now;
		if (changed.length === 0 && gone.length === 0) return;
		const frame = {
			t: "terminals",
			...(changed.length > 0 ? { changed: changed.map(([, json]) => JSON.parse(json)) } : {}),
			...(gone.length > 0 ? { gone } : {}),
		};
		for (const client of this.#clients) client.send(frame);
	}
}
