/**
 * A client of the unmodified `claude` program over its stream-json protocol: one process per conversation, started on
 * an account's config folder. Claude Code's permission prompts, its questions and its MCP servers' questions come to
 * the host as control requests; the host interrupts, changes model, effort and permission mode the same way.
 */
import { type } from "@oh-my-pi/omptype";
import { logger } from "@oh-my-pi/pi-utils";
import { AgentProgram, frameProblem, programEnvironment } from "../process";
import {
	type ClaudeContextUsage,
	type ClaudeEffort,
	type ClaudeElicitationRequest,
	type ClaudeElicitationResult,
	type ClaudeInitializeResponse,
	type ClaudeInterruptResult,
	type ClaudeMessage,
	type ClaudePermissionMode,
	type ClaudePermissionRequest,
	type ClaudePermissionResult,
	type ClaudeRewindResult,
	type ClaudeUserInput,
	claudeMessage,
	contextUsageResponse,
	controlCancel,
	controlRequest,
	controlResponse,
	elicitationRequest,
	initializeResponse,
	interruptResponse,
	isKnownMessage,
	isKnownStreamEvent,
	permissionRequest,
	rewindFilesResponse,
	setPermissionModeResponse,
	streamEnvelope,
	streamEvent,
} from "./protocol";

/**
 * Variables a Claude Code session exports to the commands it runs. A claude started with them would act as part of
 * that session (its id, messaging socket, effort), so they are dropped when Omoi itself runs inside Claude Code.
 */
const HOST_SESSION_VARIABLES = [
	"CLAUDECODE",
	"CLAUDE_CODE_ENTRYPOINT",
	"CLAUDE_CODE_SESSION_ID",
	"CLAUDE_CODE_HOST_SESSION_ID",
	"CLAUDE_CODE_CHILD_SESSION",
	"CLAUDE_CODE_SESSION_ATTENDED",
	"CLAUDE_CODE_MESSAGING_SOCKET",
	"CLAUDE_CODE_MESSAGING_TOKEN",
	"CLAUDE_CODE_EXECPATH",
	"CLAUDE_EFFORT",
	"CLAUDE_PID",
	"CLAUDE_AGENT_SDK_VERSION",
];

/** Credentials Claude Code would take from its environment before a token the host gives. */
const OTHER_CREDENTIALS = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];

/** A frame Claude Code wrote that this client knows by its type but could not read: that Claude Code changed it. */
export interface ClaudeFault {
	type: "fault";
	frame: string;
	problem: string;
}

/** The program ended; nothing follows. */
export interface ClaudeExit {
	type: "exit";
	code: number;
}

export type ClaudeEvent = ClaudeMessage | ClaudeFault | ClaudeExit;

export interface ClaudeStartOptions {
	/** The `claude` program (see {@link findClaude}). */
	binary: string;
	cwd: string;
	/** The account's `CLAUDE_CONFIG_DIR`; Claude Code's own folder when undefined. */
	configDir?: string;
	/** The environment the program starts from; Omoi's own when undefined. */
	env?: Record<string, string | undefined>;
	/** Go on with this conversation. */
	resume?: string;
	/** With `resume`: keep the conversation up to this message (a uuid Claude told) and drop what follows. */
	resumeAt?: string;
	/** With `resume`: go on in a new conversation, a copy of the old one, which stays as it was. */
	fork?: boolean;
	/** With `resume`: the conversation may go on in another account than the one it began on. */
	allowAccountSwitch?: boolean;
	/** The id of the new conversation (a UUID): a new one, or the copy `fork` makes. */
	sessionId?: string;
	model?: string;
	effort?: ClaudeEffort;
	permissionMode?: ClaudePermissionMode;
	/** Lets {@link ClaudeClient.setPermissionMode} switch to `bypassPermissions` later. */
	allowBypassPermissions?: boolean;
	/** Claude keeps a copy of each file it changes, so {@link ClaudeClient.rewindFiles} can put them back. */
	fileCheckpoints?: boolean;
	/**
	 * The account's OAuth access token to run on, in place of Claude Code's own sign-in. It reaches the program on a
	 * file descriptor it reads once: no environment, argument or file holds it, and no command Claude runs sees it.
	 */
	oauthToken?: string;
	/** A fresh token when Claude Code's is refused or runs out; null when there is none. */
	onTokenRefresh?(): Promise<string | null>;
	/** Every event, in the order Claude Code told it. */
	onEvent(event: ClaudeEvent): void;
	/** Whether a tool call may run. `signal` aborts when Claude withdraws the request (its turn was interrupted). */
	onPermission(request: ClaudePermissionRequest, signal: AbortSignal): Promise<ClaudePermissionResult>;
	/** An MCP server's question; declined when undefined. */
	onElicitation?(request: ClaudeElicitationRequest, signal: AbortSignal): Promise<ClaudeElicitationResult>;
}

interface Pending {
	resolve(response: Record<string, unknown>): void;
	reject(error: Error): void;
}

export class ClaudeClient {
	readonly #program: AgentProgram;
	readonly #options: ClaudeStartOptions;
	readonly #pending = new Map<string, Pending>();
	/** Claude's requests still being answered, by request id. */
	readonly #answering = new Map<string, AbortController>();
	#info: ClaudeInitializeResponse = {};
	#ended = false;
	/** Resolves once the program ended and its last event was told. */
	readonly closed: Promise<void>;

	private constructor(options: ClaudeStartOptions) {
		this.#options = options;
		this.#program = new AgentProgram({
			command: [options.binary, ...claudeArguments(options)],
			cwd: options.cwd,
			env: claudeEnvironment(options),
			...(options.oauthToken !== undefined && { secret: options.oauthToken }),
		});
		this.closed = this.#read();
	}

	/** Starts the program and its protocol; rejects with what it wrote when it cannot start. */
	static async start(options: ClaudeStartOptions): Promise<ClaudeClient> {
		const client = new ClaudeClient(options);
		try {
			const response = await client.#request({ subtype: "initialize" });
			client.#info = decode(initializeResponse, response, "initialize");
		} catch (error) {
			await client.close();
			throw error;
		}
		return client;
	}

	/** What Claude Code said when it started: its models, the account it runs on, its version. */
	get info(): ClaudeInitializeResponse {
		return this.#info;
	}

	get pid(): number {
		return this.#program.pid;
	}

	/**
	 * Sends a message of the user. While a turn runs Claude Code folds it in as its priority says; otherwise it
	 * starts a turn.
	 */
	send(input: ClaudeUserInput): Promise<void> {
		// Plain text runs a slash command or a skill that opens it, as typed in Claude's own prompt.
		const images = input.images ?? [];
		const content = images.length
			? [
					...images.map(image => ({
						type: "image" as const,
						source: { type: "base64" as const, media_type: image.mimeType, data: image.data },
					})),
					// Pictures alone go without words.
					...(input.text ? [{ type: "text" as const, text: input.text }] : []),
				]
			: input.text;
		return this.#program.writeLine({
			type: "user",
			message: { role: "user", content },
			parent_tool_use_id: null,
			...(input.uuid && { uuid: input.uuid }),
			...(input.priority && { priority: input.priority }),
			...(input.verbatim && { client_composed: true }),
		});
	}

	/**
	 * Has Claude write the conversation as it stands now, without a turn: a fork's copy, or the point `resumeAt` went
	 * back to. Claude saves neither before a message comes; this one is empty and asks the model nothing. Its `result`
	 * (with no turns) follows.
	 */
	keep(): Promise<void> {
		return this.#program.writeLine({
			type: "user",
			message: { role: "user", content: [] },
			parent_tool_use_id: null,
			shouldQuery: false,
		});
	}

	/**
	 * Stops the running turn; its `result` follows. With `cancelQueued`, messages sent during the turn that it has not
	 * taken are dropped too, and the answer names them.
	 */
	async interrupt(cancelQueued = false): Promise<ClaudeInterruptResult> {
		const response = await this.#request({ subtype: "interrupt", ...(cancelQueued && { cancel_queued: true }) });
		return decode(interruptResponse, response, "interrupt");
	}

	/** The model of the next turns; Claude Code's default when undefined. */
	async setModel(model: string | undefined): Promise<void> {
		await this.#request({ subtype: "set_model", model: model ?? "default" });
	}

	/** The effort of the next turns; the model's default when undefined. */
	async setEffort(effort: ClaudeEffort | undefined): Promise<void> {
		await this.#request({ subtype: "apply_flag_settings", settings: { effortLevel: effort ?? null } });
	}

	/** Answers the mode now in effect, which Claude Code may choose otherwise than asked. */
	async setPermissionMode(mode: ClaudePermissionMode): Promise<string | undefined> {
		const response = await this.#request({ subtype: "set_permission_mode", mode });
		return decode(setPermissionModeResponse, response, "set_permission_mode").mode;
	}

	/** Puts back the files Claude changed since the user's message `uuid` (with `fileCheckpoints`). */
	async rewindFiles(uuid: string, dryRun = false): Promise<ClaudeRewindResult> {
		const response = await this.#request({ subtype: "rewind_files", user_message_id: uuid, dry_run: dryRun });
		return decode(rewindFilesResponse, response, "rewind_files");
	}

	/** What the conversation fills of the model's window now. */
	async contextUsage(): Promise<ClaudeContextUsage> {
		const response = await this.#request({ subtype: "get_context_usage", detail: "summary" });
		return decode(contextUsageResponse, response, "get_context_usage");
	}

	/** Stops one of Claude's background tasks: a subagent or a command. */
	async stopTask(taskId: string): Promise<void> {
		await this.#request({ subtype: "stop_task", task_id: taskId });
	}

	/** Ends the program's input; Claude Code saves the conversation and exits. */
	async close(): Promise<void> {
		for (const controller of this.#answering.values()) controller.abort();
		await this.#program.close();
		await this.closed;
	}

	#request(request: { subtype: string } & Record<string, unknown>): Promise<Record<string, unknown>> {
		if (this.#ended) return Promise.reject(this.#exitError());
		const id = crypto.randomUUID();
		const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
		this.#pending.set(id, { resolve, reject });
		// A write fails when the program ended: what it wrote says why.
		this.#program.writeLine({ type: "control_request", request_id: id, request }).catch(async () => {
			await this.closed;
			this.#pending.delete(id);
			reject(this.#exitError());
		});
		return promise;
	}

	async #read(): Promise<void> {
		try {
			for await (const frame of this.#program.lines()) this.#receive(frame);
		} catch (error) {
			logger.warn("Reading Claude Code's output failed", { pid: this.pid, error: String(error) });
		} finally {
			const code = await this.#program.exited;
			this.#ended = true;
			const error = this.#exitError();
			for (const pending of this.#pending.values()) pending.reject(error);
			this.#pending.clear();
			for (const controller of this.#answering.values()) controller.abort();
			this.#options.onEvent({ type: "exit", code });
		}
	}

	#receive(frame: Record<string, unknown>): void {
		switch (frame.type) {
			case "control_response": {
				const decoded = controlResponse(frame);
				if (decoded instanceof type.errors) return this.#fault(frame, frameProblem(decoded));
				const { response } = decoded;
				const pending = this.#pending.get(response.request_id);
				if (!pending) return;
				this.#pending.delete(response.request_id);
				if (response.subtype === "success") pending.resolve(response.response ?? {});
				else pending.reject(new Error(response.error ?? "Claude Code refused the request"));
				return;
			}
			case "control_request": {
				const decoded = controlRequest(frame);
				if (decoded instanceof type.errors) return this.#fault(frame, frameProblem(decoded));
				void this.#answer(decoded);
				return;
			}
			case "control_cancel_request": {
				const decoded = controlCancel(frame);
				if (decoded instanceof type.errors) return this.#fault(frame, frameProblem(decoded));
				this.#answering.get(decoded.request_id)?.abort();
				return;
			}
			case "stream_event": {
				const envelope = streamEnvelope(frame);
				if (envelope instanceof type.errors) return this.#fault(frame, frameProblem(envelope));
				if (!isKnownStreamEvent(envelope.event)) return;
				const event = streamEvent(envelope.event);
				if (event instanceof type.errors) return this.#fault(frame, frameProblem(event));
				this.#options.onEvent({ ...envelope, event });
				return;
			}
		}
		if (!isKnownMessage(frame)) {
			logger.debug("Claude Code told a kind of frame this client does not read", {
				type: frame.type,
				subtype: frame.subtype,
			});
			return;
		}
		const message = claudeMessage(frame);
		if (message instanceof type.errors) return this.#fault(frame, frameProblem(message));
		this.#options.onEvent(message);
	}

	#fault(frame: Record<string, unknown>, problem: string): void {
		const name = typeof frame.subtype === "string" ? `${String(frame.type)}/${frame.subtype}` : String(frame.type);
		this.#options.onEvent({ type: "fault", frame: name, problem });
	}

	async #answer(frame: { request_id: string; request: Record<string, unknown> }): Promise<void> {
		const controller = new AbortController();
		this.#answering.set(frame.request_id, controller);
		let reply: { subtype: "success"; response: object } | { subtype: "error"; error: string };
		try {
			reply = { subtype: "success", response: await this.#handle(frame.request, controller.signal) };
		} catch (error) {
			reply = { subtype: "error", error: error instanceof Error ? error.message : String(error) };
		} finally {
			this.#answering.delete(frame.request_id);
		}
		if (this.#ended) return;
		await this.#program
			.writeLine({ type: "control_response", response: { ...reply, request_id: frame.request_id } })
			.catch(error => logger.debug("Claude Code ended before its request was answered", { error: String(error) }));
	}

	async #handle(request: Record<string, unknown>, signal: AbortSignal): Promise<object> {
		switch (request.subtype) {
			case "can_use_tool": {
				const asked = decode(permissionRequest, request, "can_use_tool");
				return { ...(await this.#options.onPermission(asked, signal)), toolUseID: asked.tool_use_id };
			}
			case "oauth_token_refresh":
				if (!this.#options.onTokenRefresh) throw new Error("Omoi gave Claude Code no token to renew");
				return { accessToken: await this.#options.onTokenRefresh() };
			case "elicitation": {
				const asked = decode(elicitationRequest, request, "elicitation");
				return this.#options.onElicitation ? this.#options.onElicitation(asked, signal) : { action: "decline" };
			}
			default:
				// Omit hooks, SDK MCP servers and dialogs at initialize, so Claude Code sends none of their requests.
				throw new Error(`Omoi does not serve ${String(request.subtype)} requests`);
		}
	}

	#exitError(): Error {
		return new Error("Claude Code ended");
	}
}

/** Decodes what Claude Code sent for one request, or throws with what does not fit. */
function decode<T>(schema: (data: unknown) => T | InstanceType<typeof type.errors>, data: unknown, what: string): T {
	const decoded = schema(data);
	if (decoded instanceof type.errors)
		throw new Error(`Claude Code's ${what} did not read as expected: ${frameProblem(decoded)}`);
	return decoded;
}

function claudeArguments(options: ClaudeStartOptions): string[] {
	const args = [
		"-p",
		"--input-format",
		"stream-json",
		"--output-format",
		"stream-json",
		"--verbose",
		"--include-partial-messages",
		"--permission-prompt-tool=stdio",
	];
	if (options.model) args.push("--model", options.model);
	if (options.effort) args.push("--effort", options.effort);
	if (options.permissionMode && options.permissionMode !== "default") {
		args.push("--permission-mode", options.permissionMode);
	}
	if (options.allowBypassPermissions) args.push("--allow-dangerously-skip-permissions");
	if (options.resume) {
		args.push("--resume", options.resume);
		if (options.resumeAt) args.push("--resume-session-at", options.resumeAt);
		if (options.fork) args.push("--fork-session");
		if (options.allowAccountSwitch) args.push("--allow-account-switch");
	}
	if (options.sessionId) args.push("--session-id", options.sessionId);
	return args;
}

function claudeEnvironment(options: ClaudeStartOptions): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = programEnvironment(
		options.cwd,
		["CLAUDE_CODE_OAUTH_TOKEN"],
		options.env,
	);
	for (const name of HOST_SESSION_VARIABLES) delete env[name];
	if (options.configDir) env.CLAUDE_CONFIG_DIR = options.configDir;
	if (options.fileCheckpoints) env.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING = "true";
	if (options.oauthToken !== undefined) {
		// The account the host chose is the one that runs: no other credential of the environment goes first.
		for (const name of OTHER_CREDENTIALS) delete env[name];
		env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR = "3";
	}
	if (options.onTokenRefresh) env.CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH = "1";
	return env;
}
