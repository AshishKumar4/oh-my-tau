/**
 * A client of any ACP agent program (agy, or one the user names) over its stdio, through the ACP connection omp
 * already has. The connection carries the requests; this owns the process, its startup and its end.
 */
import { logger, VERSION } from "@oh-my-pi/pi-utils";
import {
	ClientSideConnection,
	type CreateElicitationRequest,
	type CreateElicitationResponse,
	type InitializeResponse,
	ndJsonStream,
	type RequestPermissionRequest,
	RequestError,
	type RequestPermissionResponse,
	type SessionNotification,
} from "@oh-my-pi/pi-utils/acp";
import { AgentProgram } from "../process";

export interface AcpStartOptions {
	command: readonly string[];
	cwd: string;
	env: Record<string, string | undefined>;
	/** Every session update, in the order the agent told it. */
	onUpdate(notification: SessionNotification): void;
	/** `signal` aborts when the agent withdraws the request. */
	onPermission(request: RequestPermissionRequest, signal: AbortSignal | undefined): Promise<RequestPermissionResponse>;
	/** A form the agent puts to the user; `signal` aborts when the agent withdraws it. */
	onElicitation(
		request: CreateElicitationRequest,
		signal: AbortSignal | undefined,
	): Promise<CreateElicitationResponse>;
	/** The program ended. Nothing follows. */
	onExit(code: number): void;
}

export class AcpClient {
	readonly #program: AgentProgram;
	readonly connection: ClientSideConnection;
	#info: InitializeResponse | undefined;
	#closing = false;

	private constructor(options: AcpStartOptions) {
		this.#program = new AgentProgram({ command: options.command, cwd: options.cwd, env: options.env });
		const program = this.#program;
		const input = new WritableStream<Uint8Array>({ write: chunk => program.write(chunk) });
		this.connection = new ClientSideConnection(
			() => ({
				requestPermission: (request, extra) => options.onPermission(request, extra?.signal),
				sessionUpdate: notification => options.onUpdate(notification),
				unstable_createElicitation: (request, extra) => options.onElicitation(request, extra?.signal),
			}),
			ndJsonStream(input, program.stdout),
		);
		void program.exited.then(code => {
			if (!this.#closing) options.onExit(code);
		});
	}

	/** Starts the program and initializes ACP; rejects with what it wrote when it cannot. */
	static async start(options: AcpStartOptions): Promise<AcpClient> {
		const client = new AcpClient(options);
		const initialized = client.connection
			.initialize({
				protocolVersion: 1,
				// Forms carry the agent's questions; Omoi serves no files or terminals of its own.
				clientCapabilities: {
					fs: { readTextFile: false, writeTextFile: false },
					terminal: false,
					elicitation: { form: {} },
				},
				clientInfo: { name: "omoi", title: "Omoi", version: VERSION },
			})
			.then(
				info => ({ info }),
				(error: unknown) => ({ error }),
			);
		const ended = client.#program.exited.then(code => ({ code }));
		const first = await Promise.race([initialized, ended]);
		if ("info" in first) {
			client.#info = first.info;
			return client;
		}
		// Its answer to `initialize`, an error, says what is wrong; anything else is its end (its output closed as it
		// ended), and what it printed last says why.
		if ("error" in first && first.error instanceof RequestError) {
			await client.close();
			throw first.error;
		}
		const code = await client.close();
		const said = await client.#program.lastWords();
		throw new Error(`The agent exited with code ${code} as it started${said ? `: ${said}` : ""}`);
	}

	/** What the agent said of itself at start: its capabilities, how it signs in. */
	get info(): InitializeResponse {
		if (!this.#info) throw new Error("The ACP agent has not started");
		return this.#info;
	}

	get pid(): number {
		return this.#program.pid;
	}

	/** Stops the program; no exit is told for it. Resolves with its exit code. */
	async close(): Promise<number> {
		this.#closing = true;
		const code = await this.#program.close();
		logger.debug("ACP agent closed", { pid: this.pid, code });
		return code;
	}
}
