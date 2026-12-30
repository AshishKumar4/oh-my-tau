/**
 * A supervisor's line to one session's own socket (`remote/session-server.ts`), for one exchange: `ready` tells
 * whether the session serves supervision; each command is answered by its id. The session sends its events too, which
 * nobody here reads.
 */
import { createConnection, type Socket } from "node:net";
import { isRecord } from "@oh-my-pi/pi-utils";
import { lineReader, type MeshPeer } from "../irc/mesh-protocol";
import type { SupervisorSayPasses } from "../modes/rpc/wire/rpc-wire.generated";
import { sessionEndpoint } from "../remote/session-endpoint";
import { ToolError } from "../tools/tool-errors";
import type { Admission } from "./supervised";

type Frame = Record<string, unknown>;

/** The answer to a command: `success`, and `data` or `error`. */
export interface LinkAnswer {
	success: boolean;
	data?: unknown;
	error?: string;
}

export class SessionLink implements Disposable {
	readonly #socket: Socket;
	readonly #ready = Promise.withResolvers<{ supportsSupervision: boolean }>();
	readonly #waiting = new Map<string, PromiseWithResolvers<LinkAnswer>>();
	#calls = 0;

	/** A line to the session of process `pid`. */
	constructor(pid: number) {
		this.#socket = createConnection(sessionEndpoint(pid));
		// Asked for or not: a line closed before `ready` is told to whoever asks.
		this.#ready.promise.catch(() => {});
		this.#socket.on(
			"data",
			lineReader(frame => {
				if (!isRecord(frame)) return;
				if (frame.type === "ready")
					this.#ready.resolve({ supportsSupervision: frame.supportsSupervision === true });
				else if (frame.type === "response" && typeof frame.id === "string") this.#answered(frame.id, frame);
			}),
		);
		// A session without a socket, or one that ended: `close` tells it.
		this.#socket.on("error", () => {});
		this.#socket.on("close", () => {
			const closed = new Error(`The session of process ${pid} closed its socket`);
			this.#ready.reject(closed);
			for (const waiting of this.#waiting.values()) waiting.reject(closed);
			this.#waiting.clear();
		});
	}

	/** What the session's `ready` tells: whether it serves supervision. */
	ready(): Promise<{ supportsSupervision: boolean }> {
		return this.#ready.promise;
	}

	/** Sends `command` and waits for its answer. */
	call(command: Frame & { type: string }): Promise<LinkAnswer> {
		const id = `supervisor-${++this.#calls}`;
		const waiting = Promise.withResolvers<LinkAnswer>();
		this.#waiting.set(id, waiting);
		this.#socket.write(`${JSON.stringify({ ...command, id })}\n`);
		return waiting.promise;
	}

	#answered(id: string, frame: Frame): void {
		const waiting = this.#waiting.get(id);
		if (!waiting) return;
		this.#waiting.delete(id);
		waiting.resolve({
			success: frame.success === true,
			data: frame.data,
			error: typeof frame.error === "string" ? frame.error : undefined,
		});
	}

	[Symbol.dispose](): void {
		this.#socket.destroy();
	}
}

/** A supervisor's message, as the supervised session lets it in (`supervisor_say`). */
export interface SayRequest extends Admission {
	/** The supervisor's own conversation, which the session's record names. */
	supervisor: string;
	token: string;
	message: string;
	/** Its number: the supervised session keeps it, and an answer to it is known by it. */
	submission: string;
}

/** A session's answer that refuses what a supervisor asked, with its reason. */
export class Refused extends ToolError {
	/** How it passes by itself, when it does: with the session's next answer, or at a time. */
	readonly passes: SupervisorSayPasses | undefined;

	constructor(message: string, passes?: SupervisorSayPasses) {
		super(message);
		this.passes = passes;
	}
}

/**
 * How a supervisor reaches the sessions it owns. A refusal of theirs is {@link Refused}; any other failure means no
 * answer came. `current` tells, right before anything is sent, whether it is still to be sent: once it is not, nothing
 * goes, as a refusal.
 */
export interface Courier {
	/**
	 * Asks `peer` to take the conversation `supervisor` as the supervisor of its conversation `conversation`, in place
	 * of `prior`; its token, and since when, come back.
	 */
	assign(
		peer: MeshPeer,
		request: { supervisor: string; conversation: string; prior: string | null },
		current: () => boolean,
	): Promise<{ token: string; since: number }>;
	/** Lets go of `conversation` in `peer`, whose token is `token`. */
	release(
		peer: MeshPeer,
		request: { supervisor: string; conversation: string; token: string },
		current: () => boolean,
	): Promise<void>;
	/** Writes a message into `peer`, as the owner would, marked as the supervisor's by `peer` itself. */
	say(peer: MeshPeer, request: SayRequest, current: () => boolean): Promise<void>;
}

/** Through each session's own socket. */
export const socketCourier: Courier = {
	async assign(peer, request, current) {
		const data = await exchange(peer, { type: "supervise_assign", ...request }, current);
		if (!isRecord(data) || typeof data.token !== "string" || typeof data.since !== "number") {
			throw new ToolError("It gave no token.");
		}
		return { token: data.token, since: data.since };
	},
	async release(peer, request, current) {
		await exchange(peer, { type: "supervise_release", ...request }, current);
	},
	async say(peer, request, current) {
		const data = await exchange(peer, { type: "supervisor_say", ...request }, current);
		if (isRecord(data) && typeof data.refused === "string") throw new Refused(data.refused, passesOf(data.passes));
	},
};

/**
 * Tells the session of process `pid` that the owner has it supervise `conversation` too, or no longer; `prior` is the
 * supervisor they saw it under.
 */
export async function askToSupervise(
	pid: number,
	request: { supervisor: string; conversation: string; owned: boolean; prior: string | null },
): Promise<void> {
	await exchange({ pid }, { type: "supervise_own", ...request }, () => true);
}

async function exchange(
	peer: { pid: number },
	command: Frame & { type: string },
	current: () => boolean,
): Promise<unknown> {
	using link = new SessionLink(peer.pid);
	const { supportsSupervision } = await link.ready();
	if (!supportsSupervision) {
		throw new Refused("It runs an older version, without supervision, until it is restarted.");
	}
	// Asked right before it goes: what changed while the line opened sends nothing.
	if (!current()) throw new Refused("The supervision changed meanwhile: nothing was sent.");
	const answer = await link.call(command);
	if (!answer.success) throw new Refused(`${answer.error}`);
	return answer.data;
}

function passesOf(value: unknown): SupervisorSayPasses | undefined {
	if (!isRecord(value)) return undefined;
	return typeof value.at === "number" ? { at: value.at } : {};
}
