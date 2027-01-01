/**
 * One client of an agent's session on its socket, speaking the RPC of omp's sessions (`remote/session-client.ts`):
 * the hub and every app that opens the session come through here, and see it as they see an omp session.
 */
import { Writable } from "node:stream";
import { type } from "@oh-my-pi/omptype";
import type { IpcConnection } from "@oh-my-pi/pi-natives";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type { ExtensionFormDialogResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { MAX_RPC_FRAME_BYTES, MAX_RPC_REASSEMBLED_BYTES, RpcFrameEncoder } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-frame";
import { readRpcInputFrames } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-input";
import { pageRpcHistory } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-messages";
import { DEFAULT_MODEL_PICKER_LIMIT } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-model-picker";
import {
	INVALID_FORM_FORMAT_ERROR,
	isRpcFormFormat,
	requestRpcFormDialog,
	requestRpcSelect,
	RpcInputDispatcher,
	RpcPendingExtensionRequests,
	RpcUserInputGate,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { RpcOutputWriter, streamDeltaOf } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-output";
import { assertPromptSession } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-session";
import {
	fitRemoveQueuedMessageResponse,
	rpcError,
	rpcSuccess,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-session-commands";
import type {
	RpcAvailableSlashCommand,
	RpcCommand,
	RpcFormFormat,
	RpcResponse,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { readRpcSubagentTranscript } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import { compactEntry, isCompactable } from "@oh-my-pi/pi-coding-agent/remote/compact";
import { Follower } from "@oh-my-pi/pi-coding-agent/remote/follower";
import { EMPTY_MESSAGE_REFUSAL } from "@oh-my-pi/pi-coding-agent/session/queued-messages";
import type { Session } from "./session";

const NO_SUBMISSION = "submission must be the number the message was sent with";

/** `set_agent_mode`: how the agent works from its next turn on; a field left out stays as it is. */
const setAgentMode = type({
	"id?": "string",
	type: "'set_agent_mode'",
	"approval?": "'yolo' | 'ask'",
	"plan?": "boolean",
});

/** One the client numbered names it by a number; an unnumbered one has none. */
function isSubmission(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function connectionSink(connection: IpcConnection): Writable {
	return new Writable({
		write(chunk: Uint8Array, _encoding, done) {
			if (connection.send(chunk)) done();
			else connection.drained().then(() => done(), done);
		},
	});
}

export class SessionClient {
	readonly #session: Session;
	readonly #name: string;
	readonly #connection: IpcConnection;
	readonly #encoder = new RpcFrameEncoder();
	readonly #writer: RpcOutputWriter;
	readonly #dialogs = new RpcPendingExtensionRequests();
	readonly #gate = new RpcUserInputGate();
	readonly #onClose: () => void;
	#follower: Follower | undefined;
	readonly #stopCommands: () => void;
	#formFormat: RpcFormFormat = "html";
	#closed = false;

	/** `name`: the agent's, as people know it. */
	constructor(session: Session, name: string, connection: IpcConnection, onClose: () => void) {
		this.#session = session;
		this.#name = name;
		this.#connection = connection;
		this.#onClose = onClose;
		// The agent's commands changed: the client hears the list anew, as omp's clients do.
		this.#stopCommands = session.onCommandsChanged(() => {
			void this.#commands().then(
				commands => this.#output({ type: "available_commands_update", commands }),
				error => logger.warn("The agent did not tell its commands", { error: String(error) }),
			);
		});
		this.#writer = new RpcOutputWriter(connectionSink(connection), () => this.close());
		this.#output({
			type: "ready",
			protocolVersion: 1,
			supportedProtocolVersions: [1, 2],
			maxFrameBytes: MAX_RPC_FRAME_BYTES,
			maxReassembledFrameBytes: MAX_RPC_REASSEMBLED_BYTES,
			supportsEditQueuedMessage: true,
			supportsRemoveWaitingMessage: true,
			supportsNaming: true,
			agent: session.kind,
		});
		const unavailable = (): void => {};
		const dispatcher = new RpcInputDispatcher({
			deps: {
				handleCommand: command => this.#handle(command),
				output: this.#output,
				errorResponse: rpcError,
				pendingExtensionRequests: this.#dialogs,
				onHostToolResult: unavailable,
				onHostToolUpdate: unavailable,
				onHostUriResult: unavailable,
			},
			acceptInput: command => this.#gate.accept(command),
		});
		const input = new ReadableStream<Uint8Array>({
			start: controller =>
				connection.startRaw(
					chunk => controller.enqueue(chunk),
					() => controller.close(),
				),
		});
		void readRpcInputFrames(
			input,
			frame => {
				if (!this.#agentCommand(frame)) dispatcher.dispatch(frame);
			},
			message => this.#output(rpcError(undefined, "parse", message)),
		)
			.catch(error => logger.warn("An agent session client's input failed", { error: String(error) }))
			.finally(() => this.close());
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#stopCommands();
		this.#follower?.stop();
		this.#dialogs.rejectAll("The client left");
		this.#connection.destroy();
		this.#onClose();
	}

	/** Resolves with the client's choice, or undefined when it cancels; rejects when it leaves. */
	showSelect(title: string, options: string[], signal: AbortSignal): Promise<string | undefined> {
		return requestRpcSelect(this.#dialogs, this.#output, title, options, { signal });
	}

	/** As {@link showSelect}; rejects too when the answer does not fit the form. */
	showForm(html: string, signal: AbortSignal): Promise<ExtensionFormDialogResult | undefined> {
		const format = this.#formFormat;
		return requestRpcFormDialog(this.#dialogs, this.#output, this.#encoder.maxIntactFrameBytes, html, { signal }, format);
	}

	#output = (frame: object): void => {
		const encode = (value: object) => this.#encoder.encodeFrames(value);
		const delta = streamDeltaOf(frame, encode);
		if (delta) this.#writer.writeDelta(delta);
		else this.#writer.write(encode(frame));
		if (isRecord(frame) && frame.type === "response" && frame.command === "negotiate_protocol" && frame.success)
			this.#encoder.setProtocolVersion(2);
	};

	async #handle(command: RpcCommand): Promise<RpcResponse> {
		const session = this.#session;
		const { id } = command;
		switch (command.type) {
			case "negotiate_protocol":
				if (command.protocolVersion !== 2)
					return rpcError(id, command.type, `Unsupported RPC protocol version: ${command.protocolVersion}`);
				return rpcSuccess(id, command.type, { protocolVersion: 2 });
			case "set_form_dialog":
				if (!isRpcFormFormat(command.format)) return rpcError(id, command.type, INVALID_FORM_FORMAT_ERROR);
				this.#formFormat = command.format;
				return rpcSuccess(id, command.type, { format: command.format });
			case "follow":
				// What the session tells is what it settled after a crash: it answers once it did.
				await session.ready;
				this.#follower ??= new Follower(
					session,
					() => session.status(),
					{
						rows: () => session.agentRows(),
						get onChange() {
							return session.onAgentsChange;
						},
						set onChange(listener) {
							session.onAgentsChange = listener;
						},
					},
					this.#output,
				);
				return rpcSuccess(id, command.type, this.#follower.snapshot(command.after, command.limit));
			case "get_status":
			case "get_state":
				return rpcSuccess(id, command.type, this.#state());
			case "prompt":
				return this.#submit(command, command.streamingBehavior ?? "steer");
			case "steer":
				return this.#submit(command, "steer");
			case "follow_up":
				return this.#submit(command, "followUp");
			case "edit_queued_message":
				return this.#gate.enqueue(async () => {
					if (!isSubmission(command.submission)) return rpcError(id, command.type, NO_SUBMISSION);
					await session.ready;
					const refusal = numberedRefusal(command.message);
					if (refusal) return rpcError(id, command.type, refusal);
					return rpcSuccess(id, command.type, {
						edited: await session.edit(command.submission, command.message, command.images),
					});
				});
			case "remove_waiting_message":
				return this.#gate.enqueue(async () => {
					if (!isSubmission(command.submission)) return rpcError(id, command.type, NO_SUBMISSION);
					await session.ready;
					const removed = await session.remove(command.submission);
					return fitRemoveQueuedMessageResponse(
						id,
						removed,
						this.#encoder.maxIntactFrameBytes,
						"remove_waiting_message",
					);
				});
			case "abort":
				await session.abort();
				return rpcSuccess(id, command.type);
			case "get_history_page": {
				const page = pageRpcHistory(session.sessionManager, { before: command.before, limit: command.limit });
				const entries = page.entries.map(entry => session.taken.published(entry));
				return rpcSuccess(id, command.type, {
					...page,
					entries: command.compact ? entries.map(entry => compactEntry(entry)) : entries,
				});
			}
			case "get_subagent_messages": {
				const file = command.subagentId === undefined ? undefined : await session.subagentFile(command.subagentId);
				if (!file) return rpcError(id, command.type, `No subagent ${command.subagentId ?? ""} in this session`);
				if (command.fromByte !== undefined && !Number.isFinite(command.fromByte))
					return rpcError(id, command.type, "fromByte must be a finite number");
				const transcript = await readRpcSubagentTranscript(file, command.fromByte);
				return rpcSuccess(
					id,
					command.type,
					command.compact
						? { ...transcript, entries: transcript.entries.filter(isCompactable).map(entry => compactEntry(entry)), messages: [] }
						: transcript,
				);
			}
			case "get_entry": {
				const entry = session.sessionManager.getEntry(command.entryId);
				if (!entry) return rpcError(id, command.type, `Entry ${command.entryId} not found`, "entry_not_found");
				return rpcSuccess(id, command.type, { entry: session.taken.published(entry) });
			}
			case "get_model_picker": {
				const limit = command.limit ?? DEFAULT_MODEL_PICKER_LIMIT;
				if (!Number.isInteger(limit) || limit < 1) return rpcError(id, command.type, "`limit` must be a positive integer.");
				await session.refreshModels();
				return rpcSuccess(id, command.type, session.modelPicker(command.query ?? "", limit));
			}
			case "get_available_commands":
				return rpcSuccess(id, command.type, { commands: await this.#commands() });
			case "compact":
				return rpcSuccess(id, command.type, (await session.compact()) ?? null);
			case "set_model": {
				const model = session.models.find(candidate => candidate.id === command.modelId);
				if (command.provider !== session.kind || !model)
					return rpcError(id, command.type, `Model not found: ${command.provider}/${command.modelId}`);
				const effort = command.thinkingLevel && model.efforts.includes(command.thinkingLevel) ? command.thinkingLevel : undefined;
				await session.setModel(model.id, effort);
				return rpcSuccess(id, command.type, { provider: session.kind, id: model.id, name: model.name });
			}
			case "get_available_thinking_levels": {
				const model = session.models.find(candidate => candidate.id === session.settings.model);
				return rpcSuccess(id, command.type, { levels: model?.efforts ?? [] });
			}
			case "set_thinking_level": {
				const model = session.models.find(candidate => candidate.id === session.settings.model);
				if (!model?.efforts.includes(command.level))
					return rpcError(id, command.type, `${this.#name} does not take the effort ${command.level} here`);
				await session.setEffort(command.level);
				return rpcSuccess(id, command.type);
			}
			case "set_session_name":
			case "name_session": {
				const name = command.name.trim();
				if (!name || !(await session.sessionManager.setSessionName(name, "user")))
					return rpcError(id, command.type, "Session name cannot be empty");
				return rpcSuccess(id, command.type);
			}
			default:
				return rpcError(id, command.type, `${command.type} is not available in a ${this.#name} session`);
		}
	}

	/**
	 * A command of agent sessions alone, which omp's own command list does not name: `set_agent_mode`. True when
	 * `frame` is one, and it is answered.
	 */
	#agentCommand(frame: unknown): boolean {
		const mode = setAgentMode(frame);
		if (mode instanceof type.errors) return false;
		const { id, approval, plan } = mode;
		void this.#session
			.setMode({ ...(approval !== undefined && { approval }), ...(plan !== undefined && { plan }) })
			.then(
				() => ({ id, type: "response", command: mode.type, success: true, data: this.#session.status().mode }),
				error => rpcError(id, mode.type, error instanceof Error ? error.message : String(error)),
			)
			.then(this.#output);
		return true;
	}

	/** The agent's own commands, as omp's list names them: each is the agent's, as the session is. */
	async #commands(): Promise<RpcAvailableSlashCommand[]> {
		const commands = await this.#session.commands();
		return commands.map(entry => ({
			name: entry.name,
			...(entry.description !== undefined && { description: entry.description }),
			source: entry.kind === "skill" ? "skill" : "custom",
		}));
	}

	/** Where the session is and what it does, as `get_status` answers for an omp session. */
	#state(): Record<string, unknown> {
		const session = this.#session;
		const status = session.status();
		return {
			sessionId: status.sessionId,
			sessionFile: session.sessionManager.getSessionFile(),
			sessionName: status.title,
			cwd: status.cwd,
			agent: session.kind,
			model: status.model,
			thinkingLevel: status.thinkingLevel,
			isStreaming: session.isWorking,
			isCompacting: status.compacting === true,
			queuedMessages: { steering: status.steering ?? [], followUp: status.followUp ?? [], liveSteered: 0 },
			todoPhases: status.todos ?? [],
		};
	}

	/**
	 * Takes a message into the session's line, in the order the client sent it, and answers once it is on disk. A
	 * numbered one goes once (CONTRACT 3c): the session answers a resend of one it has as success and takes nothing.
	 * One an abort sent after it reached first is not taken.
	 */
	#submit(
		command: Extract<RpcCommand, { type: "prompt" | "steer" | "follow_up" }>,
		behavior: "steer" | "followUp",
	): Promise<RpcResponse> {
		return this.#gate.enqueue(async () => {
			const { id, type, message, images, submission } = command;
			// A message is taken only once the session settled what it had: a resend of one it had is then known.
			await this.#session.ready;
			if (submission !== undefined) {
				const refusal = numberedRefusal(message) ?? (!message.trim() && !images?.length ? EMPTY_MESSAGE_REFUSAL : undefined);
				if (refusal) return rpcError(id, type, refusal);
				if (this.#session.taken.knows(submission)) return rpcSuccess(id, type);
				if (!this.#gate.isCurrent(command)) return rpcSuccess(id, type, { cancelled: true });
			} else if (!this.#gate.isCurrent(command) || (!message.trim() && !images?.length)) {
				return rpcSuccess(id, type);
			}
			assertPromptSession(command, this.#session.sessionManager.getSessionId());
			await this.#session.submit({ text: message, images: images?.length ? images : undefined, submission, behavior });
			return rpcSuccess(id, type);
		});
	}
}

/** Why `message` cannot go with a number; undefined when it can. */
function numberedRefusal(message: string): string | undefined {
	return message.startsWith("/") || message.includes("/skill:")
		? "A command, a template or a skill goes without a number"
		: undefined;
}
