/**
 * Serves a live terminal session to remote clients of the same user, over the RPC protocol of headless mode
 * (docs/rpc.md). The terminal stays in charge: prompts, session switches and dialogs go through its own code, so
 * both sides see one session. `omp remote` connects here on behalf of the phone.
 *
 * A session nobody connects to pays for one listening socket: the client half loads on the first connection.
 */
import { IpcServer } from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import type { CollabUiRequestDraft } from "@oh-my-pi/pi-wire";
import type { CollabGuestUiResult, GuestDialogHost } from "../collab/host";
import type { ExtensionFormDialogResult } from "../extensibility/extensions";
import type { InteractiveModeContext } from "../modes/types";
import { RpcSubagentRegistry } from "../modes/rpc/rpc-subagents";
import { bindSupervised, type Terminal, unbindSupervised } from "../supervisor/supervised";
import type { SessionClient } from "./session-client";
import { sessionEndpoint } from "./session-endpoint";

/** Times one client is asked: again after an answer that does not fit, but not without end. */
const MAX_ASKS = 3;

type DialogResult<T> = { kind: "answered"; value: T | undefined } | { kind: "unavailable" };

/** Shows a dialog of the terminal on `client` and settles it with the client's answer. */
type PresentDialog = (client: SessionClient) => void;

export class SessionServer implements GuestDialogHost {
	readonly #ctx: InteractiveModeContext;
	readonly #clients = new Set<SessionClient>();
	readonly #dialogs = new Set<PresentDialog>();
	/** Runs from the start of the session, so a client that connects later still learns of running subagents. */
	readonly #subagents: RpcSubagentRegistry | undefined;
	#server: IpcServer | undefined;
	#stopped = false;
	/** When the owner last changed their draft. */
	#typedAt = Number.NEGATIVE_INFINITY;
	/** What the terminal tells of its owner: a supervisor's message waits while they write. */
	readonly #terminal: Terminal;
	readonly #unbind: (() => void)[];

	/** `ownerQuietMs`: how long nothing of a supervisor's goes in after the owner wrote or typed here. */
	constructor(ctx: InteractiveModeContext, options: { ownerQuietMs?: number } = {}) {
		this.#ctx = ctx;
		this.#subagents = ctx.subagentEventBus && new RpcSubagentRegistry(ctx.subagentEventBus, () => {});
		const { quietMs } = bindSupervised(ctx.session, options.ownerQuietMs);
		// A draft left alone for the owner's quiet time is no longer writing.
		this.#terminal = {
			// The draft only: a suggested next message shown in an empty composer is no writing of theirs.
			writingUntil: () =>
				ctx.composer.text().trim() !== "" && Date.now() - this.#typedAt < quietMs
					? this.#typedAt + quietMs
					: undefined,
			// A submission of the terminal stays pending through the turn it starts: only before that turn does it wait.
			pending: () => ctx.hasPendingSubmission() && !ctx.session.isStreaming,
		};
		this.#unbind = [
			ctx.composer.addEditListener(() => {
				this.#typedAt = Date.now();
			}),
			() => unbindSupervised(ctx.session),
		];
	}

	/** Accept clients. A session without its socket works as before, so a failure is only logged. */
	async start(): Promise<void> {
		try {
			const server = await IpcServer.listen(sessionEndpoint(process.pid), { framing: "raw" }, connection => {
				void import("./session-client").then(({ SessionClient }) => {
					if (this.#stopped) return connection.destroy();
					const client = new SessionClient(this.#ctx, connection, this.#subagents, this.#terminal, () =>
						this.#clients.delete(client),
					);
					this.#clients.add(client);
					for (const present of this.#dialogs) present(client);
				});
			});
			server.unref();
			if (this.#stopped) await server.close();
			else this.#server = server;
		} catch (error) {
			logger.warn("Remote access to this session is unavailable", { error: String(error) });
		}
	}

	stop(): void {
		this.#stopped = true;
		for (const unbind of this.#unbind.splice(0)) unbind();
		for (const client of this.#clients) client.close();
		this.#subagents?.dispose();
		void this.#server?.close();
	}

	requestGuestUi(request: CollabUiRequestDraft, signal?: AbortSignal): Promise<CollabGuestUiResult> | null {
		return this.#ask((client, settled) => client.showDialog(request, settled), signal);
	}

	requestGuestForm(html: string, signal?: AbortSignal): Promise<DialogResult<ExtensionFormDialogResult>> | null {
		return this.#ask((client, settled) => client.showForm(html, settled), signal);
	}

	/**
	 * Show a dialog of the terminal on every client, and on those that connect while it is open. The first answer
	 * settles it; that, or `signal`, closes it on the others.
	 */
	#ask<T>(
		show: (client: SessionClient, settled: AbortSignal) => Promise<T | undefined>,
		signal: AbortSignal | undefined,
	): Promise<DialogResult<T>> | null {
		if (this.#stopped || signal?.aborted) return null;
		const { promise, resolve } = Promise.withResolvers<DialogResult<T>>();
		const settled = new AbortController();
		const settle = (result: DialogResult<T>): void => {
			if (settled.signal.aborted) return;
			signal?.removeEventListener("abort", onAbort);
			this.#dialogs.delete(present);
			settled.abort();
			resolve(result);
		};
		const onAbort = (): void => settle({ kind: "unavailable" });
		const present = (client: SessionClient, asks = 1): void => {
			show(client, settled.signal).then(
				value => settle({ kind: "answered", value }),
				() => {
					// The client left, or its answer did not fit the form: ask it again if it is still there.
					if (asks < MAX_ASKS && this.#clients.has(client) && !settled.signal.aborted) present(client, asks + 1);
				},
			);
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		this.#dialogs.add(present);
		for (const client of this.#clients) present(client);
		return promise;
	}
}
