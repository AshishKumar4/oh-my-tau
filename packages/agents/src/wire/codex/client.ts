/**
 * A client of the unmodified `codex app-server` over its stdio: requests with their answers, Codex's notifications in
 * the order it wrote them, and its requests to the client (approvals, questions), which the host answers.
 */
import { type Type, type } from "@oh-my-pi/omptype";
import { logger, VERSION } from "@oh-my-pi/pi-utils";
import { AgentProgram, frameProblem, programEnvironment } from "../process";
import { initializeResult } from "./protocol";

/** What Codex needs longest to answer `initialize`, on a slow first start. */
const INITIALIZE_DEADLINE_MS = 30_000;
/** Notifications this client never reads: whole diffs of a turn, which the file changes carry already. */
const OPT_OUT = ["turn/diff/updated"];

export interface CodexStartOptions {
	/** The `codex` program (see {@link findCodex}). */
	readonly binary: string;
	readonly cwd: string;
	/** The account's `CODEX_HOME`; Codex's own (`~/.codex`) when undefined. */
	readonly home?: string;
	/** Variables beside the user's environment (see {@link programEnvironment}). */
	readonly env?: Record<string, string>;
	/** Options of `codex app-server`. */
	readonly args?: readonly string[];
	/** It runs on an account of Omoi Agent's: no other sign-in of the user's shell reaches it. */
	readonly onAccount?: boolean;
	readonly onNotification: (method: string, params: unknown) => void;
	/** Answers a request of Codex's; a rejection answers it with an error. */
	readonly onRequest: (method: string, params: unknown, id: string | number) => Promise<object>;
	/** The program ended; nothing follows. */
	readonly onExit: (code: number) => void;
}

/** An error Codex answered a request with. */
export class CodexError extends Error {
	readonly code: number;
	/** Codex's own words. */
	readonly said: string;
	constructor(method: string, code: number, message: string) {
		super(`Codex refused ${method}: ${message}`);
		this.name = "CodexError";
		this.code = code;
		this.said = message;
	}
}

const responseFrame = type({
	id: "string | number",
	"result?": "unknown",
	"error?": { code: "number", message: "string" },
});

interface Pending {
	method: string;
	resolve(result: unknown): void;
	reject(error: Error): void;
}

export class CodexClient {
	readonly #program: AgentProgram;
	readonly #options: CodexStartOptions;
	readonly #pending = new Map<number, Pending>();
	#nextId = 0;
	#ended: Error | undefined;
	/** Codex's version, from its user agent. */
	version: string | undefined;

	/** Starts `codex app-server`; {@link initialize} introduces this client before anything else is asked. */
	constructor(options: CodexStartOptions) {
		this.#options = options;
		this.#program = new AgentProgram({
			command: [options.binary, "app-server", ...(options.args ?? [])],
			cwd: options.cwd,
			env: {
				...programEnvironment(options.cwd, { own: ["CODEX_API_KEY"], onAccount: options.onAccount }),
				...options.env,
				...(options.home !== undefined && { CODEX_HOME: options.home }),
			},
		});
		void this.#read();
	}

	/** Introduces this client; the program is closed when Codex does not take it. */
	async initialize(): Promise<void> {
		try {
			const introduced = this.request(
				"initialize",
				{
					clientInfo: { name: "omoi", title: "Omoi", version: VERSION },
					capabilities: { experimentalApi: true, optOutNotificationMethods: OPT_OUT },
				},
				initializeResult,
			);
			const late = Promise.withResolvers<never>();
			const timer = setTimeout(
				() =>
					late.reject(
						new Error(`Codex did not answer within ${INITIALIZE_DEADLINE_MS / 1000} seconds of its start`),
					),
				INITIALIZE_DEADLINE_MS,
			);
			const { userAgent } = await Promise.race([introduced, late.promise]).finally(() => clearTimeout(timer));
			this.version = userAgent && /\/(\S+)/.exec(userAgent)?.[1];
			await this.#program.writeLine({ method: "initialized" });
		} catch (error) {
			await this.close();
			throw error;
		}
	}

	/** Sends a request and answers its result as `schema` reads it. */
	request<T>(method: string, params: object, schema: Type<T>): Promise<T> {
		if (this.#ended) return Promise.reject(this.#ended);
		const id = ++this.#nextId;
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		this.#pending.set(id, { method, resolve, reject });
		this.#program.writeLine({ id, method, params }).catch(error => {
			this.#pending.delete(id);
			reject(error);
		});
		return promise.then(result => {
			const decoded = schema(result);
			if (decoded instanceof type.errors)
				throw new Error(`Codex answered ${method} in a form Omoi does not read: ${frameProblem(decoded)}`);
			return decoded;
		});
	}

	/** Ends the program's input and waits for it to exit. */
	async close(): Promise<void> {
		await this.#program.close();
	}

	async #read(): Promise<void> {
		try {
			for await (const frame of this.#program.lines()) this.#dispatch(frame);
		} catch (error) {
			logger.warn("Codex's output could not be read", { error: String(error) });
		}
		const code = await this.#program.exited;
		this.#ended = new Error(`Codex ended (exit code ${code})`);
		// Its end is told before anything that waited on it hears so.
		this.#options.onExit(code);
		for (const pending of this.#pending.values()) pending.reject(this.#ended);
		this.#pending.clear();
	}

	#dispatch(frame: Record<string, unknown>): void {
		const { method, id } = frame;
		if (typeof method === "string") {
			if (typeof id === "string" || typeof id === "number") void this.#answer(method, frame.params, id);
			else this.#options.onNotification(method, frame.params);
			return;
		}
		const response = responseFrame(frame);
		if (response instanceof type.errors) {
			logger.debug("Codex wrote a message this client does not read", { problem: frameProblem(response) });
			return;
		}
		const pending = typeof response.id === "number" ? this.#pending.get(response.id) : undefined;
		if (!pending || typeof response.id !== "number") return;
		this.#pending.delete(response.id);
		if (response.error) pending.reject(new CodexError(pending.method, response.error.code, response.error.message));
		else pending.resolve(response.result ?? {});
	}

	async #answer(method: string, params: unknown, id: string | number): Promise<void> {
		let answer: object;
		try {
			answer = { id, result: await this.#options.onRequest(method, params, id) };
		} catch (error) {
			answer = { id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } };
		}
		await this.#program.writeLine(answer).catch(error => {
			logger.debug("An answer to Codex was not written", { method, error: String(error) });
		});
	}
}
