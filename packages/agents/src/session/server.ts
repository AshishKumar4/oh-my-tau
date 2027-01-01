/**
 * Serves an agent's session on its own socket, as omp's terminal sessions serve theirs, and tells the service where it
 * is and what it does by a state file beside the socket. It joins no room: nothing of it reaches Omoi Agent sessions.
 */
import { IpcServer } from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import type { ExtensionFormDialogResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { ToldAgentSession } from "@oh-my-pi/pi-coding-agent/remote/agent-sessions";
import type { Question } from "../agent";
import { SessionClient } from "./client";
import { permissionAnswer, permissionChoice, questionAnswers, questionForm } from "./dialogs";
import type { Dialogs, PermissionAsk, Session } from "./session";

/** Where the session is found: its socket, and its state file, written whole at each change and gone when it ends. */
export interface SessionPlace {
	readonly endpoint: string;
	tell(state: ToldAgentSession): Promise<void>;
	forget(): Promise<void>;
}

/** Times one client is asked: again after an answer that does not fit, but not without end. */
const MAX_ASKS = 3;
const SEND_AGAIN = "Send it again";
const ARRIVED = "It arrived";
/** State changes this close together are written once. */
const TELL_DELAY_MS = 100;

export class SessionServer implements Dialogs {
	readonly #name: string;
	readonly #place: SessionPlace;
	readonly #project: string;
	readonly #clients = new Set<SessionClient>();
	/** Shows each open dialog on a client that connects while it is open. */
	readonly #dialogs = new Set<(client: SessionClient) => void>();
	#session: Session | undefined;
	#server: IpcServer | undefined;
	#telling: NodeJS.Timeout | undefined;
	#told: Promise<void> = Promise.resolve();
	#lastActivity = Date.now();
	#stopped = false;

	/** `name`: the agent's, as people know it; `project`: the canonical folder it works in. */
	constructor(name: string, place: SessionPlace, project: string) {
		this.#name = name;
		this.#place = place;
		this.#project = project;
	}

	/** Serves `session`: accepts clients and tells its state from now on. */
	async start(session: Session): Promise<void> {
		this.#session = session;
		const server = await IpcServer.listen(this.#place.endpoint, { framing: "raw" }, connection => {
			if (this.#stopped) return connection.destroy();
			const client = new SessionClient(session, this.#name, connection, () => this.#clients.delete(client));
			this.#clients.add(client);
			for (const present of this.#dialogs) present(client);
			// An answer nobody gave is asked again of whoever comes.
			session.askDoubts();
		});
		this.#server = server;
		const later = () => this.#tellLater();
		session.subscribe(event => {
			if (event.type === "agent_start" || event.type === "agent_end") {
				this.#lastActivity = Date.now();
				later();
			}
		});
		session.sessionManager.onSessionNameChanged(later);
		session.onStatusChanged(later);
		await this.#tell();
	}

	async stop(): Promise<void> {
		this.#stopped = true;
		clearTimeout(this.#telling);
		for (const client of this.#clients) client.close();
		await this.#server?.close();
		await this.#told;
		await this.#place.forget();
	}

	question(questions: readonly Question[], signal: AbortSignal): Promise<Record<string, string[]> | undefined> {
		const html = questionForm(this.#name, questions);
		return this.#ask(
			(client, settled) =>
				client.showForm(html, settled).then((result: ExtensionFormDialogResult | undefined) => {
					if (!result || result.timedOut) return undefined;
					return questionAnswers(questions, result.data);
				}),
			signal,
		);
	}

	doubt(label: string, signal: AbortSignal): Promise<"again" | "arrived" | undefined> {
		const title = `${this.#name} stopped while this message was on its way, and cannot tell whether it arrived: "${label}"`;
		return this.#ask(
			(client, settled) =>
				client
					.showSelect(title, [SEND_AGAIN, ARRIVED], settled)
					.then(choice => (choice === SEND_AGAIN ? "again" : choice === ARRIVED ? "arrived" : undefined)),
			signal,
		);
	}

	permission(ask: PermissionAsk, signal: AbortSignal): Promise<"allow" | "always" | "deny" | undefined> {
		const { title, options } = permissionChoice(this.#name, ask);
		return this.#ask(
			(client, settled) => client.showSelect(title, options, settled).then(permissionAnswer),
			signal,
		);
	}

	/**
	 * Shows a dialog on every client, and on those that connect while it is open. The first answer settles it, and
	 * closes it on the others; so does `signal`, with no answer.
	 */
	#ask<T>(show: (client: SessionClient, settled: AbortSignal) => Promise<T | undefined>, signal: AbortSignal) {
		const { promise, resolve } = Promise.withResolvers<T | undefined>();
		const settled = new AbortController();
		const settle = (answer: T | undefined): void => {
			if (settled.signal.aborted) return;
			signal.removeEventListener("abort", onAbort);
			this.#dialogs.delete(present);
			settled.abort();
			resolve(answer);
		};
		const onAbort = (): void => settle(undefined);
		const present = (client: SessionClient, asks = 1): void => {
			show(client, settled.signal).then(settle, () => {
				// The client left, or its answer did not fit the form: ask it again if it is still there.
				if (asks < MAX_ASKS && this.#clients.has(client) && !settled.signal.aborted) present(client, asks + 1);
			});
		};
		if (signal.aborted || this.#stopped) return Promise.resolve(undefined);
		signal.addEventListener("abort", onAbort, { once: true });
		this.#dialogs.add(present);
		for (const client of this.#clients) present(client);
		return promise;
	}

	#tellLater(): void {
		if (this.#stopped) return;
		this.#telling ??= setTimeout(() => {
			this.#telling = undefined;
			void this.#tell();
		}, TELL_DELAY_MS);
	}

	#tell(): Promise<void> {
		const session = this.#session;
		if (!session || this.#stopped) return this.#told;
		const status = session.status();
		const state: ToldAgentSession = {
			pid: process.pid,
			agent: session.kind,
			project: this.#project,
			sessionFile: session.sessionManager.getSessionFile() ?? null,
			sessionId: status.sessionId,
			cwd: status.cwd,
			status: session.isWorking ? "running" : "idle",
			lastActivity: this.#lastActivity,
			agents: [],
			title: status.title,
			...(session.problem !== undefined && { problem: session.problem }),
		};
		// One write at a time, in order: the last state is the one on disk.
		this.#told = this.#told
			.then(() => this.#place.tell(state))
			.catch(error => logger.warn("The agent session's state was not written", { error: String(error) }));
		return this.#told;
	}
}
