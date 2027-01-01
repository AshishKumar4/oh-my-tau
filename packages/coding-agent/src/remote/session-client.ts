/** One remote client of a live terminal session (see `session-server.ts`). */
import { Writable } from "node:stream";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { IpcConnection } from "@oh-my-pi/pi-natives";
import { isRecord, logger, toError } from "@oh-my-pi/pi-utils";
import type { CollabUiRequestDraft, CollabUiResponseValue } from "@oh-my-pi/pi-wire";
import type { ExtensionFormDialogResult } from "../extensibility/extensions";
import { agentMesh } from "../irc/mesh";
import { MAX_RPC_FRAME_BYTES, MAX_RPC_REASSEMBLED_BYTES, RpcFrameEncoder } from "../modes/rpc/rpc-frame";
import { readRpcInputFrames } from "../modes/rpc/rpc-input";
import {
	INVALID_FORM_FORMAT_ERROR,
	isRpcFormFormat,
	requestRpcEditor,
	requestRpcFormDialog,
	requestRpcSelect,
	resolveRpcSessionPath,
	RpcInputDispatcher,
	RpcPendingExtensionRequests,
	RpcUserInputGate,
} from "../modes/rpc/rpc-mode";
import { RpcOutputWriter, streamDeltaOf } from "../modes/rpc/rpc-output";
import { assertPromptSession } from "../modes/rpc/rpc-prompt-session";
import {
	fitRemoveQueuedMessageResponse,
	isRpcSessionCommand,
	rpcError,
	RpcSessionCommands,
	rpcSuccess,
} from "../modes/rpc/rpc-session-commands";
import { RpcSessionEventForwarder } from "../modes/rpc/rpc-session-events";
import { RpcSubagentRegistry } from "../modes/rpc/rpc-subagents";
import type { RpcCommand, RpcFormFormat, RpcResponse } from "../modes/rpc/rpc-types";
import { invokeSkillCommandFromText, isKnownSkillCommand } from "../modes/skill-command";
import type { InteractiveModeContext } from "../modes/types";
import { USER_INTERRUPT_LABEL } from "../session/messages";
import { EMPTY_MESSAGE_REFUSAL } from "../session/queued-messages";
import { executeAcpBuiltinSlashCommand } from "../slash-commands/acp-builtins";
import { lookupBuiltinSlashCommand } from "../slash-commands/builtin-registry";
import { parseSlashCommand } from "../slash-commands/helpers/parse";
import { supervisorOf } from "../supervisor";
import { idEnd, sessionName } from "../supervisor/names";
import { type Supervised, supervisedOf, type Terminal } from "../supervisor/supervised";
import { Follower, phoneStatus, SubagentRows } from "./follower";

type StreamingBehavior = "steer" | "followUp";

function connectionSink(connection: IpcConnection): Writable {
	return new Writable({
		write(chunk: Uint8Array, _encoding, done) {
			if (connection.send(chunk)) done();
			else connection.drained().then(() => done(), done);
		},
	});
}

const NO_SUBMISSION = "submission must be the number the message was sent with";

/**
 * Whether a client named a message by its number. Unnumbered messages have none, so a missing one would find the
 * first of them.
 */
function isSubmission(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

export class SessionClient {
	readonly #ctx: InteractiveModeContext;
	readonly #connection: IpcConnection;
	readonly #encoder = new RpcFrameEncoder();
	readonly #writer: RpcOutputWriter;
	readonly #commands: RpcSessionCommands;
	readonly #events: RpcSessionEventForwarder;
	#follower: Follower | undefined;
	readonly #subagents: RpcSubagentRegistry | undefined;
	readonly #dialogs = new RpcPendingExtensionRequests();
	readonly #gate = new RpcUserInputGate();
	readonly #unsubscribe: (() => void)[];
	readonly #onClose: () => void;
	/** What the terminal tells of its owner, for a supervisor's message. */
	readonly #terminal: Terminal;
	#formFormat: RpcFormFormat = "html";
	#closed = false;
	/**
	 * Answers to a message this client sent that the session took, and what lets go of it once the answer went out:
	 * a message dropped before that leaves `taken` only after the answer (CONTRACT 3c).
	 */
	readonly #answers = new WeakMap<object, () => void>();
	/** What lets go of the messages whose answers did not go out yet: all of it, when the client leaves. */
	readonly #unanswered = new Set<() => void>();

	constructor(
		ctx: InteractiveModeContext,
		connection: IpcConnection,
		running: RpcSubagentRegistry | undefined,
		terminal: Terminal,
		onClose: () => void,
	) {
		this.#ctx = ctx;
		this.#connection = connection;
		this.#terminal = terminal;
		this.#onClose = onClose;
		this.#writer = new RpcOutputWriter(connectionSink(connection), () => this.close());
		const events = new RpcSessionEventForwarder(this.#output);
		this.#events = events;
		this.#subagents = ctx.subagentEventBus && new RpcSubagentRegistry(ctx.subagentEventBus, this.#output, running);
		this.#commands = new RpcSessionCommands(ctx.session, {
			subagents: this.#subagents,
			events,
			maxIntactFrameBytes: () => this.#encoder.maxIntactFrameBytes,
			// The terminal starts goal turns itself, shortly after the last one ended.
			goal: { settled: async () => {}, turnScheduled: () => ctx.goalModeEnabled && !ctx.goalModePaused },
		});
		this.#output({
			type: "ready",
			protocolVersion: 1,
			supportedProtocolVersions: [1, 2],
			maxFrameBytes: MAX_RPC_FRAME_BYTES,
			maxReassembledFrameBytes: MAX_RPC_REASSEMBLED_BYTES,
			supportsBashExcludeFromContext: true,
			supportsSupervision: true,
			supportsEditQueuedMessage: true,
			supportsRemoveWaitingMessage: true,
			supportsNaming: true,
		});
		this.#unsubscribe = [
			ctx.session.subscribe(event => events.forward(event)),
			ctx.session.registerSessionChangeCallback(() => {
				this.#subagents?.clear();
				this.#sendSessionInfo();
			}),
			ctx.sessionManager.onSessionNameChanged(() => this.#sendSessionInfo()),
		];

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
			frame => dispatcher.dispatch(frame),
			message => this.#output(rpcError(undefined, "parse", message)),
		)
			.catch(error => logger.warn("Remote client input failed", { error: String(error) }))
			.finally(() => this.close());
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		for (const unsubscribe of this.#unsubscribe) unsubscribe();
		this.#follower?.stop();
		for (const release of this.#unanswered) release();
		this.#unanswered.clear();
		this.#subagents?.dispose();
		this.#dialogs.rejectAll("Remote client disconnected");
		this.#connection.destroy();
		this.#onClose();
	}

	/** Resolves with the client's answer, or undefined when the client cancels; rejects when it disconnects. */
	showDialog(request: CollabUiRequestDraft, signal: AbortSignal): Promise<CollabUiResponseValue> {
		if (request.kind === "editor") {
			return requestRpcEditor(this.#dialogs, this.#output, request.title, request.prefill, { signal });
		}
		const { title, options, initialIndex, selectionMarker, checkedIndices, markableCount } = request;
		return requestRpcSelect(this.#dialogs, this.#output, title, options, {
			signal,
			initialIndex,
			selectionMarker,
			checkedIndices,
			markableCount,
		});
	}

	/** As {@link showDialog}; rejects too when the answer does not fit the form. */
	showForm(html: string, signal: AbortSignal): Promise<ExtensionFormDialogResult | undefined> {
		const { maxIntactFrameBytes } = this.#encoder;
		return requestRpcFormDialog(this.#dialogs, this.#output, maxIntactFrameBytes, html, { signal }, this.#formFormat);
	}

	#output = (frame: object): void => {
		const encode = (value: object) => this.#encoder.encodeFrames(value);
		const delta = streamDeltaOf(frame, encode);
		if (delta) this.#writer.writeDelta(delta);
		else this.#writer.write(encode(frame));
		this.#answers.get(frame)?.();
		if (isRecord(frame) && frame.type === "response" && frame.command === "negotiate_protocol" && frame.success)
			this.#encoder.setProtocolVersion(2);
	};

	#sendSessionInfo(): void {
		const { sessionManager } = this.#ctx;
		this.#output({
			type: "session_info_update",
			title: sessionManager.getSessionName(),
			sessionId: sessionManager.getSessionId(),
		});
	}

	async #handle(command: RpcCommand): Promise<RpcResponse> {
		if (isRpcSessionCommand(command)) return this.#commands.handle(command);
		const { session } = this.#ctx;
		const { id } = command;
		switch (command.type) {
			case "negotiate_protocol":
				if (command.protocolVersion !== 2)
					return rpcError(id, command.type, `Unsupported RPC protocol version: ${command.protocolVersion}`);
				return rpcSuccess(id, command.type, { protocolVersion: 2 });

			case "follow":
				// From here on the client gets compact changes in place of session events.
				this.#events.setFilter([]);
				this.#follower ??= new Follower(
					session,
					() => phoneStatus(this.#commands.status()),
					this.#subagents && new SubagentRows(this.#subagents),
					this.#output,
				);
				return rpcSuccess(id, command.type, this.#follower.snapshot(command.after, command.limit));

			case "set_form_dialog":
				if (!isRpcFormFormat(command.format)) return rpcError(id, command.type, INVALID_FORM_FORMAT_ERROR);
				this.#formFormat = command.format;
				return rpcSuccess(id, command.type, { format: command.format });

			case "prompt":
				return this.#submit(command, command.streamingBehavior ?? "steer");
			case "steer":
				return this.#submit(command, "steer");
			case "follow_up":
				return this.#submit(command, "followUp");
			case "edit_queued_message":
				return this.#edit(command);
			case "remove_waiting_message":
				if (!isSubmission(command.submission)) return rpcError(id, command.type, NO_SUBMISSION);
				return this.#removeNumbered(id, command.submission);

			case "supervise_assign": {
				// The room as it is at each check, before and after the file is there.
				const held = await this.#supervised(command).assign(
					command,
					conversation =>
						agentMesh()
							?.peers({ allProjects: true })
							.find(peer => peer.sessionId === conversation)?.supervisedBy?.supervisor,
				);
				agentMesh()?.republish();
				this.#ctx.showStatus(`Supervised by ${this.#nameOf(command.supervisor)} from now on.`);
				return rpcSuccess(id, command.type, held);
			}
			case "supervise_release":
				if (await this.#supervised(command).release(command)) {
					agentMesh()?.republish();
					// As quiet as its start.
					this.#ctx.showStatus(`No longer supervised by ${this.#nameOf(command.supervisor)}.`);
				}
				return rpcSuccess(id, command.type);
			case "supervise_own": {
				const supervisor = supervisorOf(session);
				if (!supervisor) return rpcError(id, command.type, "This session cannot supervise");
				await supervisor.change(command);
				const name = this.#nameOf(command.conversation);
				this.#ctx.showStatus(command.owned ? `Supervising ${name} too.` : `No longer supervising ${name}.`);
				return rpcSuccess(id, command.type);
			}
			case "supervisor_say":
				return this.#supervisorSay(command);

			case "abort":
				await session.abort({ reason: USER_INTERRUPT_LABEL });
				return rpcSuccess(id, command.type);

			case "abort_and_deliver_queue": {
				const aborted = await this.#gate.enqueue(async () => {
					if (!this.#gate.isCurrent(command) || !session.isStreaming || !session.hasInterruptibleInput)
						return false;
					await session.abort({ reason: USER_INTERRUPT_LABEL, deliverQueuedMessages: true, detachTools: true });
					this.#ctx.updatePendingMessagesDisplay();
					return true;
				});
				return rpcSuccess(id, command.type, { aborted });
			}

			case "resume": {
				const admitted = Promise.withResolvers<void>();
				const resuming = session.resume({ onAdmitted: admitted.resolve });
				await Promise.race([resuming, admitted.promise]);
				resuming.catch(error => this.#output(rpcError(id, command.type, toError(error).message)));
				return rpcSuccess(id, command.type);
			}

			case "clear_context": {
				const before = session.messages.length;
				await this.#ctx.handleResetContextCommand();
				return rpcSuccess(id, command.type, { droppedCount: before - session.messages.length });
			}

			case "new_session":
				if (command.sessionId !== undefined || command.parentSession !== undefined)
					return rpcError(id, command.type, "A terminal session starts new sessions without options");
				return this.#changeSession(command, () => this.#ctx.handleNewCommand());
			case "switch_session": {
				const target = await resolveRpcSessionPath(this.#ctx.sessionManager, command);
				return this.#changeSession(command, () =>
					this.#ctx.handleResumeSession(target, { followContinuation: true }),
				);
			}
			case "fork":
				if (command.entryId !== undefined)
					return rpcError(id, command.type, "A terminal session forks from its latest message only");
				return this.#changeSession(command, () => this.#ctx.handleForkCommand());

			default:
				return rpcError(id, command.type, `${command.type} is not available in a terminal session`);
		}
	}

	/** The session of `conversation` as the room names it among the others. */
	#nameOf(conversation: string): string {
		const peers = agentMesh()?.peers({ allProjects: true }) ?? [];
		const peer = peers.find(each => each.sessionId === conversation);
		return peer ? sessionName(peer, peers) : idEnd({ sessionId: conversation });
	}

	#supervised(command: RpcCommand): Supervised {
		const supervised = supervisedOf(this.#ctx.session);
		if (!supervised) throw new Error(`${command.type}: this session takes no supervisor`);
		return supervised;
	}

	/**
	 * A supervisor's message: let in by the session in one step with its going in, as plain words that never run as a
	 * command or a skill, marked as the supervisor's (`sentBy`) by the session itself.
	 */
	#supervisorSay(command: Extract<RpcCommand, { type: "supervisor_say" }>): Promise<RpcResponse> {
		return this.#gate.enqueue(async () => {
			const { id, type, message, submission } = command;
			if (!message.trim()) return rpcError(id, type, "An empty message has nothing to say");
			const supervised = this.#supervised(command);
			// One the session took, on its way or written: the same answer, and nothing more (CONTRACT 3c). One let in
			// whose delivery failed is neither, and is let in anew.
			if (this.#ctx.session.taken.knows(submission)) return rpcSuccess(id, type, {});
			const admitted = supervised.admit(command, this.#terminal);
			// Not now, and whether it passes by itself: an answer, not a failure.
			if ("refused" in admitted) return rpcSuccess(id, type, admitted);
			// Taken as a numbered message is (CONTRACT 3c): on its way until its entry is written, or it is dropped.
			const release = this.#ctx.session.taken.take(submission, message);
			let answer: RpcResponse;
			try {
				await this.#deliver(message, undefined, "steer", { submission, sentBy: admitted.supervisor });
				answer = rpcSuccess(id, type, {});
			} catch (error) {
				answer = rpcError(id, type, toError(error).message);
			}
			this.#letGoOnAnswer(answer, release);
			return answer;
		});
	}

	/** Run a session change as the terminal's own command. It reports a refusal on screen and keeps its session. */
	async #changeSession(
		command: Extract<RpcCommand, { type: "new_session" | "switch_session" | "fork" }>,
		change: () => Promise<void>,
	): Promise<RpcResponse> {
		const before = this.#ctx.sessionManager.getSessionFile();
		await change();
		const cancelled = this.#ctx.sessionManager.getSessionFile() === before;
		if (!cancelled) this.#gate.commitSessionChange(command);
		return rpcSuccess(command.id, command.type, { cancelled });
	}

	/** Answers once the message is in the session or its queue. One the client numbered goes by {@link #take}. */
	#submit(
		command: Extract<RpcCommand, { type: "prompt" | "steer" | "follow_up" }>,
		behavior: StreamingBehavior,
	): Promise<RpcResponse> {
		return this.#gate.enqueue(async () => {
			const { id, type, message, images, submission } = command;
			if (submission !== undefined) return this.#take(command, submission, behavior);
			assertPromptSession(command, this.#ctx.sessionManager.getSessionId());
			if (!this.#gate.isCurrent(command) || (!message.trim() && !images?.length)) return rpcSuccess(id, type);
			agentMesh()?.noteUserInput();
			const parsed = parseSlashCommand(message);
			const builtin = parsed && lookupBuiltinSlashCommand(parsed.name);
			if (builtin && !builtin.handle) {
				if (!builtin.handleRemote) return rpcError(id, type, `/${builtin.name} works only in the terminal`);
				await builtin.handleRemote(parsed, this.#ctx);
				return rpcSuccess(id, type, { agentInvoked: this.#ctx.session.isStreaming });
			}
			const result = builtin && (await this.#runBuiltin(message));
			if (result && !("prompt" in result))
				return rpcSuccess(id, type, { agentInvoked: result.agentInvoked === true });
			await this.#deliver(result ? result.prompt : message, images, behavior);
			return rpcSuccess(id, type);
		});
	}

	/**
	 * A message the client numbered (CONTRACT 3c), which the session takes once: a resend of one it has, in the
	 * conversation or on its way there, gets the same answer and nothing more. It is in `taken` before its answer goes
	 * out. Only messages have numbers: what begins with "/", and what the terminal reads as a skill wherever its
	 * `/skill:` stands, goes without one.
	 */
	async #take(
		command: Extract<RpcCommand, { type: "prompt" | "steer" | "follow_up" }>,
		submission: string,
		behavior: StreamingBehavior,
	): Promise<RpcResponse> {
		const { id, type, message, images } = command;
		const { taken } = this.#ctx.session;
		const refusal =
			this.#numberedRefusal(message) ?? (!message.trim() && !images?.length ? EMPTY_MESSAGE_REFUSAL : undefined);
		if (refusal) return rpcError(id, type, refusal);
		if (taken.knows(submission)) return rpcSuccess(id, type);
		// An interrupt or a session change sent after it came first: it is not taken, and never will be.
		if (!this.#gate.isCurrent(command)) return rpcSuccess(id, type, { cancelled: true });
		assertPromptSession(command, this.#ctx.sessionManager.getSessionId());
		agentMesh()?.noteUserInput();
		const release = taken.take(submission, message);
		let answer: RpcResponse;
		try {
			await this.#deliver(message, images, behavior, { submission });
			answer = rpcSuccess(id, type);
		} catch (error) {
			answer = rpcError(id, type, toError(error).message);
		}
		this.#letGoOnAnswer(answer, release);
		return answer;
	}

	/** Why `message` cannot go with a number; undefined when it can. */
	#numberedRefusal(message: string): string | undefined {
		if (message.startsWith("/") || isKnownSkillCommand(this.#ctx, message))
			return "A command, a template or a skill goes without a number";
		return undefined;
	}

	/**
	 * Changes a numbered message while it waits for the agent (CONTRACT 3e), after the input sent before it, by the
	 * rules of {@link #take} for its text: `edited` is false once the agent has it.
	 */
	#edit(command: Extract<RpcCommand, { type: "edit_queued_message" }>): Promise<RpcResponse> {
		return this.#gate.enqueue(async () => {
			const { id, type, submission, message, images } = command;
			if (!isSubmission(submission)) return rpcError(id, type, NO_SUBMISSION);
			const refusal = this.#numberedRefusal(message);
			if (refusal) return rpcError(id, type, refusal);
			// Text alone may go: the message keeps its pictures unless `images` says otherwise.
			const edited = await this.#ctx.session.editQueuedMessage(submission, message, images);
			if (edited) this.#ctx.updatePendingMessagesDisplay();
			return rpcSuccess(id, type, { edited });
		});
	}

	/**
	 * Takes a numbered message out of the line (CONTRACT 3e), after the input sent before it: `removed` is false once
	 * the agent has it.
	 */
	#removeNumbered(id: string | undefined, submission: string): Promise<RpcResponse> {
		return this.#gate.enqueue(async () => {
			const removed = await this.#ctx.session.removeWaitingMessage(submission);
			if (removed) this.#ctx.updatePendingMessagesDisplay();
			return fitRemoveQueuedMessageResponse(
				id,
				removed,
				this.#encoder.maxIntactFrameBytes,
				"remove_waiting_message",
			);
		});
	}

	/** Lets go of a taken message once `answer` went out, or the client left before. */
	#letGoOnAnswer(answer: object, release: () => void): void {
		const once = () => {
			this.#unanswered.delete(once);
			release();
		};
		this.#unanswered.add(once);
		this.#answers.set(answer, once);
	}

	#runBuiltin(text: string) {
		const { session, sessionManager, mcpManager } = this.#ctx;
		return executeAcpBuiltinSlashCommand(text, {
			session,
			sessionManager,
			settings: session.settings,
			cwd: sessionManager.getCwd(),
			output: commandOutput => this.#output({ type: "command_output", text: commandOutput }),
			refreshCommands: () => this.#ctx.refreshSlashCommandState(),
			reloadPlugins: () => this.#ctx.refreshSlashCommandState(),
			mcpManager,
		});
	}

	/**
	 * `from`: the client's number of the message, and the supervisor that writes it in the user's voice; what a
	 * supervisor writes is plain words, never a skill or a command.
	 */
	async #deliver(
		text: string,
		images: ImageContent[] | undefined,
		behavior: StreamingBehavior,
		from: { submission?: string; sentBy?: string } = {},
	): Promise<void> {
		const { submission, sentBy } = from;
		const ctx = this.#ctx;
		if (sentBy === undefined && isKnownSkillCommand(ctx, text)) {
			await invokeSkillCommandFromText(ctx, text, behavior, { images, propagateErrors: true });
			return;
		}
		// An idle terminal waits for input: hand it over as a submission that leaves the draft in its composer alone.
		if (!ctx.session.isStreaming && ctx.onInputCallback) {
			ctx.onInputCallback(
				ctx.startPendingSubmission(
					{ text, images, submission, ...(sentBy !== undefined && { sentBy }) },
					{ preserveDraft: true },
				),
			);
			return;
		}
		const admitted = Promise.withResolvers<void>();
		const prompting = ctx.withLocalSubmission(
			text,
			() =>
				ctx.session.prompt(text, {
					images,
					streamingBehavior: behavior,
					onPromptAdmitted: admitted.resolve,
					submission,
					sentBy,
				}),
			{ imageCount: images?.length },
		);
		await Promise.race([prompting, admitted.promise]);
		prompting.catch(error => logger.warn("Remote prompt failed", { error: String(error) }));
		ctx.updatePendingMessagesDisplay();
	}
}
