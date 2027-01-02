/**
 * A client of pi's RPC mode (`pi --mode rpc`, or an omp's): one process per conversation, its commands answered by
 * id, its events in order.
 */
import { type } from "@oh-my-pi/omptype";
import { RpcFrameDecoder } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-frame";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { AgentProgram, frameProblem, programEnvironment } from "../process";
import {
	isKnownEvent,
	type PiEvent,
	type PiUiRequest,
	type PiUiResponse,
	piEvent,
	piResponse,
	uiRequest,
} from "./protocol";

/** A frame pi wrote that this client knows by its type but could not read. */
export interface PiFault {
	type: "fault";
	frame: string;
	problem: string;
}

/** The program ended; nothing follows. */
export interface PiExit {
	type: "exit";
	code: number;
}

export type PiClientEvent = PiEvent | PiFault | PiExit;

export interface PiStartOptions {
	/** The program: pi, or an omp that is not Omoi. */
	binary: string;
	/** Its name, for what is told of it. */
	name: string;
	cwd: string;
	/** Arguments after `--mode rpc`: the session, the model. */
	args?: readonly string[];
	/** Asks for the lossless framing of omp's protocol 2, whose large frames come in chunks. */
	framing?: "v2";
	/** What runs it on an account of Omoi Agent, over the user's environment; its own sign-in without. */
	account?: Record<string, string>;
	onEvent(event: PiClientEvent): void;
	/** An extension's dialog; answer it with {@link PiClient.answer}. Notices come here too, to be told. */
	onUiRequest(request: PiUiRequest): void;
}

interface Pending {
	resolve(data: unknown): void;
	reject(error: Error): void;
}

/** The program answered a command with an error, in its own words: it did not do it. */
export class CommandRefused extends Error {
	override readonly name = "CommandRefused";
}

export class PiClient {
	readonly #program: AgentProgram;
	readonly #options: PiStartOptions;
	readonly #pending = new Map<string, Pending>();
	#ended = false;
	/** Joins a large frame's chunks; every other frame passes as it is. */
	readonly #frames = new RpcFrameDecoder();
	readonly closed: Promise<void>;

	constructor(options: PiStartOptions) {
		this.#options = options;
		this.#program = new AgentProgram({
			command: [options.binary, "--mode", "rpc", ...(options.args ?? [])],
			cwd: options.cwd,
			env: { ...programEnvironment(options.cwd, { onAccount: options.account !== undefined }), ...options.account },
		});
		this.closed = this.#read();
		if (options.framing === "v2") {
			void this.request({ type: "negotiate_protocol", protocolVersion: 2 }).catch(error =>
				logger.debug("The agent keeps protocol 1", { error: String(error) }),
			);
		}
	}

	get pid(): number {
		return this.#program.pid;
	}

	/** Sends a command under `id` and resolves with its answer's data; rejects with its error. */
	request(command: { type: string } & Record<string, unknown>, id: string = crypto.randomUUID()): Promise<unknown> {
		if (this.#ended) return Promise.reject(this.#exitError());
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		this.#pending.set(id, { resolve, reject });
		this.#program.writeLine({ ...command, id }).catch(async () => {
			await this.closed;
			this.#pending.delete(id);
			reject(this.#exitError());
		});
		return promise;
	}

	/** Answers an extension's dialog. */
	answer(request: string, response: PiUiResponse): Promise<void> {
		return this.#program.writeLine({ type: "extension_ui_response", id: request, ...response });
	}

	async close(): Promise<void> {
		await this.#program.close();
		await this.closed;
	}

	async #read(): Promise<void> {
		try {
			for await (const line of this.#program.lines()) {
				const frame = this.#frames.push(line);
				if (isRecord(frame)) this.#receive(frame);
			}
		} catch (error) {
			logger.warn("Reading an RPC agent's output failed", { name: this.#options.name, error: String(error) });
		} finally {
			const code = await this.#program.exited;
			this.#ended = true;
			for (const pending of this.#pending.values()) pending.reject(this.#exitError());
			this.#pending.clear();
			this.#options.onEvent({ type: "exit", code });
		}
	}

	#receive(frame: Record<string, unknown>): void {
		if (frame.type === "response") {
			const response = piResponse(frame);
			if (response instanceof type.errors) return this.#fault(frame, frameProblem(response));
			const pending = response.id === undefined ? undefined : this.#pending.get(response.id);
			if (!pending || response.id === undefined) return;
			this.#pending.delete(response.id);
			if (response.success) pending.resolve(response.data);
			else pending.reject(new CommandRefused(response.error ?? `${this.#options.name} refused ${response.command}`));
			return;
		}
		if (frame.type === "extension_ui_request") {
			const request = uiRequest(frame);
			if (request instanceof type.errors) return this.#fault(frame, frameProblem(request));
			this.#options.onUiRequest(request);
			return;
		}
		if (!isKnownEvent(frame)) return;
		const event = piEvent(frame);
		if (event instanceof type.errors) return this.#fault(frame, frameProblem(event));
		this.#options.onEvent(event);
	}

	#fault(frame: Record<string, unknown>, problem: string): void {
		this.#options.onEvent({ type: "fault", frame: String(frame.type), problem });
	}

	#exitError(): Error {
		return new Error(`${this.#options.name} ended`);
	}
}
