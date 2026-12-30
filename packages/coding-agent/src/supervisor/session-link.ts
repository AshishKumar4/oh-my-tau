/**
 * A supervisor's line to one session's own socket (`remote/session-server.ts`), for one exchange: `ready` tells
 * whether the session takes `sentBy`; each command is answered by its id. The session sends its events too, which
 * nobody here reads.
 */
import { createConnection, type Socket } from "node:net";
import { isRecord } from "@oh-my-pi/pi-utils";
import { lineReader } from "../irc/mesh-protocol";
import { sessionEndpoint } from "../remote/session-endpoint";
import { ToolError } from "../tools/tool-errors";

type Frame = Record<string, unknown>;

/** The answer to a command: `success`, and `data` or `error`. */
export interface LinkAnswer {
	success: boolean;
	data?: unknown;
	error?: string;
}

export class SessionLink implements Disposable {
	readonly #socket: Socket;
	readonly #ready = Promise.withResolvers<{ supportsSentBy: boolean }>();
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
				if (frame.type === "ready") this.#ready.resolve({ supportsSentBy: frame.supportsSentBy === true });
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

	/** What the session's `ready` tells: whether it takes `sentBy`. */
	ready(): Promise<{ supportsSentBy: boolean }> {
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

/** How a supervisor's words reach an owned session. */
export interface Courier {
	/** Writes `message` into the session of process `pid`, called `name`, as the owner would, marked `sentBy`. */
	send(pid: number, name: string, message: string, sentBy: string): Promise<void>;
}

/** Through the session's own socket, as a prompt that steers a running turn; refused where `sentBy` is not kept. */
export const socketCourier: Courier = {
	async send(pid, name, message, sentBy) {
		using link = new SessionLink(pid);
		const { supportsSentBy } = await link.ready();
		if (!supportsSentBy) {
			throw new ToolError(
				`${name} runs an omp that cannot tell your messages from the owner's: it is read only for you.`,
			);
		}
		const answer = await link.call({ type: "prompt", message, streamingBehavior: "steer", sentBy });
		if (!answer.success) throw new ToolError(`${name} did not take it: ${answer.error}`);
	},
};
