/**
 * One stateful agy ACP conversation across omp's per-step stream calls.
 * MCP tool calls park between steps. A deadline cancels and drains the ACP
 * prompt before releasing its MCP response; the actual late result is sent
 * only in a subsequent prompt. Failed drains kill the process and reseed.
 */
import * as path from "node:path";
import { $which, isRecord, logger, prompt, stableStringifyJson, untilAborted, VERSION } from "@oh-my-pi/pi-utils";
import {
	type ContentBlock,
	ClientSideConnection,
	type CreateElicitationRequest,
	type CreateElicitationResponse,
	ndJsonStream,
	type PromptResponse,
	RequestError,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionConfigOption,
	type SessionNotification,
} from "@oh-my-pi/pi-utils/acp";
import { ProviderDisabledError } from "../../error/auth";
import { ProviderHttpError } from "../../error/classes";
import { attach, create, Flag } from "../../error/flags";
import { ProviderResponseError } from "../../error/provider";
import { isProviderDisabled, onDisabledProvidersChange } from "../../registry/oauth";
import type {
	AntigravityCliPayload,
	Context,
	LiveSteering,
	Message,
	Model,
	ProviderSessionState,
	StreamOptions,
	Tool,
	ToolResultMessage,
} from "../../types";
import { normalizeSchemaForMCP, toolWireSchema } from "../../utils/schema";
import { type JsonSchemaValidationResult, validateJsonSchemaValue } from "../../utils/schema/json-schema-validator";
import { agyAccountsDir, agyLaunchEnv, agySignInHint, agySignInScope, resolveAgyBinary } from "./binary";
import { CallUsageLog } from "./call-usage";
import { AGY_PROVIDER } from "./credentials";
import { type McpCallHandler, McpBridge, type McpToolDefinition, type McpToolOutput } from "./mcp-bridge";
import {
	isSettled,
	MCP_TOOL_TITLE,
	NATIVE_EQUIVALENTS,
	type NativeCall,
	nativeCall,
	nativeResult,
	permissionResponse,
	updateNativeCall,
} from "./native-tools";
import {
	type InputMessage,
	inputBlocks,
	inputPrompts,
	PROMPT_BUDGET_BYTES,
	textBytes,
	isRestated,
	promptInput,
	type Ledger,
	owedInput,
	ledgerInput,
	receivedInput,
	type ReceivedInput,
	lateToolResultPrompt,
	CONTINUE_PROMPT,
	besideInputOf,
	partitionTaken,
	promptTexts,
	type SentBlocks,
	sentAfter,
	sentBySaved,
	ledgerDrift,
	ledgerEntries,
	planTurn,
	type TurnPlan,
	handoffPrompt,
	toolResultImagesPrompt,
	messageDigest,
	savedCopy,
	updatePrompt,
} from "./reconcile";
import type { StepWriter } from "./step-writer";
import systemPromptAppendTemplate from "./system-prompt-append.md" with { type: "text" };
import toolResultImageReferenceTemplate from "./tool-result-image-reference.md" with { type: "text" };

/** Added to agy's own system prompt: agy waits for its work's events, since each check costs a model call. */
const systemPromptAppend = prompt.render(systemPromptAppendTemplate, {});
const STARTUP_TIMEOUT_MS = 60_000;
const ANNOUNCEMENT_TIMEOUT_MS = 2_000;
// Leave enough time to force-stop a process that never acknowledges cancellation.
const HOLD_LIMIT_MS = 165_000;
const CANCEL_TIMEOUT_MS = 5_000;
/**
 * Pauses before agy's conversation continues past agy's own error in a step that already has output. Seen on
 * 2026-12-18: a 403 asking to verify the account cleared within a minute, and the model catalog agy refreshes every
 * 6 minutes lacked the selected model until its next refresh. Past the last pause, the error fails the step.
 */
const FAILED_TURN_PAUSES_MS = [30_000, 60_000, 120_000, 240_000];
// agy <1.5.14 streams its own retry attempts as a line of agent text; anchored so prose mentioning an API error stays text.
const RETRY_NOTICE = /(?:^|\n)[^\S\n]*(?:⚠\uFE0F?[^\S\n]*)?API error \(attempt \d+\):[^\S\n]*([^\n]+)/;
// agy ≥1.5.14 retries silently and ends a turn that failed with one "⚠ <error>" line. That line follows the last
// `usage_update`, which closes every model reply; a warning line the model wrote comes before it.
const FINAL_NOTICE = /^\s*⚠\uFE0F?[^\S\n]*([^\n]+?)\s*$/;
// A trailing warning line, withheld until the model's reply closes, the turn continues, or the turn ends on it.
const TRAILING_WARNING = /(?<=^|\n)[^\S\n]*⚠[^\n]*\s*$/;
const QUOTA_EXHAUSTED = /\bRESOURCE_EXHAUSTED\b|\bcode 429\b|\b[Qq]uota reached\b/;
const NOTICE_MARK = /^[^\S\n]*(?:⚠\uFE0F?[^\S\n]*)?/;
const NOTICE_HEAD = "API error (attempt ";
const NOTICE_ATTEMPT = /^\d*$|^\d+\)(?::.*)?$/;
// The official heads of agy's final quota warning; agy's other final errors are failures, not exhausted quota.
const TERMINAL_QUOTA_HEADS = [
	"RESOURCE_EXHAUSTED (code 429): ",
	"Individual quota reached.",
	"Third-party quota reached.",
];

/** Per-step request settings. */
export interface AgyStepOptions {
	cwd?: string;
	reasoning?: string;
	signal?: AbortSignal;
	/**
	 * Receives the result of each tool agy ran itself, while the step's assistant message is still open; the
	 * agent places the results after that message. Without it the native calls stay unpaired.
	 */
	onToolResult?: (result: ToolResultMessage) => unknown;
	/**
	 * The user's input queued while this step runs. agy (1.5.0 on) reads a prompt sent during its turn as a
	 * steer, so it reaches agy between two model replies instead of waiting for a turn that may last hours.
	 */
	liveSteering?: LiveSteering;
	/** Puts agy's questions (`ask_question`, sent as form elicitations) to the user; see {@link StreamOptions.elicit}. */
	elicit?: StreamOptions["elicit"];
	/** Home of the agy account to run on, whose conversations are the host's; the host's own home without one. */
	accountHome?: string;
	/**
	 * Called when the account cannot serve the step (its quota ran out, or it is signed out) with that error: the
	 * home of another account to continue on, or undefined when none is left.
	 */
	nextAccountHome?: (error: Error) => Promise<string | undefined>;
	/** Continue agy's conversation or throw: see {@link StreamOptions.continueConversation}. */
	continueConversation?: boolean;
}

/** ACP operations required by the host; injectable without module or environment mutation. */
export type AgyConnection = Pick<
	ClientSideConnection,
	| "initialize"
	| "newSession"
	| "loadSession"
	| "closeSession"
	| "setSessionConfigOption"
	| "prompt"
	| "cancel"
	| "signal"
>;

/** Owned process/connection resources. close must terminate the transport and is idempotent. */
export interface AgyTransport {
	connection: AgyConnection;
	exited: Promise<number>;
	close(): void;
}

/** Arguments for the production transport or an isolated test transport. */
export interface AgyTransportOptions {
	geminiDir: string;
	cwd: string;
	tools: readonly McpToolDefinition[];
	signal: AbortSignal;
	onCall: McpCallHandler;
	onUpdate(notification: SessionNotification): void;
	onPermission(request: RequestPermissionRequest): RequestPermissionResponse;
	/** `signal` aborts when agy cancels the elicitation. */
	onElicitation(
		request: CreateElicitationRequest,
		signal: AbortSignal | undefined,
	): Promise<CreateElicitationResponse>;
}

/** A scheduled host deadline; cancellation must be idempotent. */
export interface AgyTimer {
	cancel(): void;
}

/** Clock seam keeps lifecycle tests isolated from global timers. */
export type AgyScheduler = (delayMs: number, callback: () => void) => AgyTimer;

/** Dependency seam for deterministic ACP lifecycle tests, not an alternative inference API. */
export interface AgyHostOptions {
	startTransport?: (options: AgyTransportOptions) => Promise<AgyTransport>;
	holdLimitMs?: number;
	cancelTimeoutMs?: number;
	announcementTimeoutMs?: number;
	startupTimeoutMs?: number;
	schedule?: AgyScheduler;
	/** The sign-in agy has now in one of its homes (see {@link agySignInScope}). */
	signInScope?: (geminiDir: string) => string | undefined;
}

interface AgyProcess extends AgyTransport {
	token: object;
	toolsKey: string;
	tools: ReadonlyMap<string, McpToolDefinition>;
	cwd: string;
	/** Home of the account this process runs on. */
	accountHome: string;
	/** The sign-in agy had there when this process started; the process keeps its account. */
	signInScope: string | undefined;
	onClosed(): void;
	/** Session `_meta` carrying OMP's system-prompt addition, when this agy accepts one. */
	sessionMeta?: Record<string, unknown>;
}

interface Conversation {
	id: string;
	loaded: boolean;
	/** Text blocks the conversation has received, as each step's payload records them. */
	sent: SentBlocks;
	/** omp model id the conversation was last configured for. */
	model?: string;
	/** `model` value last sent to agy; differs from `model` for effort-suffixed rosters. */
	agyModel?: string;
	/** `model` values agy advertises; undefined when it reported none. */
	agyModels?: string[];
	effort?: string;
	defaultEffort?: string;
	requestedEffort?: string;
}

interface ActiveStep {
	writer: StepWriter;
	model: Model;
	effort: string | undefined;
	messages: readonly Message[];
	/** Names of the OMP tools this request offers; they decide which of agy's own tool calls may run. */
	offered: ReadonlySet<string>;
	onToolResult: AgyStepOptions["onToolResult"];
	elicit: AgyStepOptions["elicit"];
	liveSteering: LiveSteering | undefined;
	/** What this step told agy of the conversation without it does not hold all ({@link AgyHost.#lostContext}). */
	briefed: boolean;
	/** Home of the account this step runs on; it changes when that account's quota runs out. */
	accountHome: string;
	nextAccountHome: AgyStepOptions["nextAccountHome"];
	/** agy's own tool calls in this step, by ACP tool call id. */
	native: Map<string, NativeCall>;
	done: PromiseWithResolvers<void>;
	interrupted: PromiseWithResolvers<never>;
	controller: AbortController;
	aborted: boolean;
	/** The abort cancelled agy's turn in place; the process and conversation stay live. */
	cancelledInPlace: boolean;
	/** The input agy took while this step ran; OMP records it after the step. */
	steered: InputMessage[];
	/** Restated words this step held back: agy ended its turn and nothing else went to it. */
	withheld: readonly Message[];
	/** agy's own errors this step paused on before its conversation continued. */
	failedTurns: number;
	/** The pause before the conversation continues past agy's error; input steered meanwhile continues it instead. */
	pause?: AgyTimer;
}

/**
 * agy's turn running on between two OMP requests: a step ended where agy took live input, and the next request
 * continues the turn. What agy reports in between waits here for that request.
 */
interface Bridge {
	updates: SessionNotification[];
	/** agy ended the turn before the next request took it over. */
	ended?: PromptResponse;
	/** The ended step's tools; agy's permission requests in between are answered from them. */
	offered: ReadonlySet<string>;
	/** Resolves when the next request takes the turn over; rejects when the turn is dropped. */
	attached: PromiseWithResolvers<void>;
}

interface PendingCall {
	id: string;
	state: "parked" | "cancelling" | "detached";
	settle(output: McpToolOutput): void;
	expiry: AgyTimer;
	drain?: Promise<void>;
}

interface Turn {
	conversationId: string;
	response: PromiseWithResolvers<PromptResponse>;
	stopped: PromiseWithResolvers<never>;
	cancelling: boolean;
	cancellation?: Promise<void>;
	stopWatching?: () => void;
}

/** A prompt sent to steer a running turn, which agy may refuse (see {@link isBusyRefusal}). */
interface SteerSend {
	running: Turn;
	/** Resolves when agy refuses the prompt and keeps running `running`. */
	refused: PromiseWithResolvers<void>;
}

/**
 * agy 1.5.25 refuses a prompt that arrives while the running one waits for a permission or question answer, keeps
 * running that prompt, and asks for the new one again after the answer: "Can't add this prompt to session …: the
 * running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this
 * prompt again". OMP answers permissions at once, so this is a request crossing a steer in flight.
 */
function isBusyRefusal(error: unknown): boolean {
	return error instanceof Error && error.message.includes("waiting for a permission or question answer");
}

/** The session-state map entry holding a host, so the host can drop itself when its session is released. */
export interface AgyHostSession {
	id: string;
	key: string;
	states: Map<string, ProviderSessionState>;
}

/** Owns one ACP process and its live ledger; callers must retain it between tool steps. */
export class AgyHost implements ProviderSessionState {
	readonly #geminiDir: string;
	readonly #options: Required<AgyHostOptions>;
	readonly #session: AgyHostSession | undefined;
	readonly #exits = new Set<Promise<number>>();
	#process: AgyProcess | undefined;
	#conversation: Conversation | undefined;
	/**
	 * Per-call usage of the conversation; see {@link CallUsageLog}. A reload of the same conversation (another account,
	 * a restore after a failure) keeps it, so what agy logged meanwhile still reaches the next step.
	 */
	#callUsage: CallUsageLog | undefined;
	#ledger: Ledger | undefined;
	#pending: PendingCall | undefined;
	#step: ActiveStep | undefined;
	#bridge: Bridge | undefined;
	#turn: Turn | undefined;
	readonly #turns = new Set<Turn>();
	/**
	 * Between a prompt and the `usage_update` that ends each of agy's model replies. A steer waits for the reply
	 * to close, so agy reads it at its next model call rather than in the middle of one.
	 */
	#replyOpen = false;
	/** Counts reply openings and closings agy reported; a refused steer restores the reply state only when unchanged. */
	#replyEpoch = 0;
	/** Questions agy has open with the user; live steering waits for their answers. */
	#asking = 0;
	readonly #steerWakers = new Set<() => void>();
	/** A load in progress, collecting the text blocks agy replays from the saved conversation. */
	#loading: string[] | undefined;
	/** What the conversation was sent before the steer that is on its way, which agy may still refuse. */
	#sentBeforeSteer: SentBlocks | undefined;
	/** A steer whose turn failed before agy told that it took it: its queue brings it again with a later request. */
	#unconfirmed: readonly InputMessage[] = [];
	/** Input agy took between two steps, which the transcript may not show yet. */
	#tookLate: InputMessage[] = [];
	/** An in-place cancellation still settling; the next step waits for it. Never rejects. */
	#cancelling: Promise<void> | undefined;
	#contextTokens = 0;
	/** Trailing line of streamed text withheld because it may still become a quota retry notice. */
	#held: { kind: "text" | "thinking"; text: string } | undefined;
	#announced = new Map<string, number>();
	#announcementWaiters = new Set<{ name: string; finish(announced: boolean): void }>();

	/**
	 * geminiDir is agy's configuration and conversation directory: its normal home, shared with the user's agy. Every
	 * account's home links to the conversations there.
	 */
	constructor(geminiDir: string, options: AgyHostOptions = {}, session?: AgyHostSession) {
		this.#geminiDir = geminiDir;
		this.#session = session;
		this.#options = {
			startTransport: options.startTransport ?? startTransport,
			holdLimitMs: options.holdLimitMs ?? HOLD_LIMIT_MS,
			cancelTimeoutMs: options.cancelTimeoutMs ?? CANCEL_TIMEOUT_MS,
			announcementTimeoutMs: options.announcementTimeoutMs ?? ANNOUNCEMENT_TIMEOUT_MS,
			startupTimeoutMs: options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS,
			schedule: options.schedule ?? scheduleTimer,
			signInScope: options.signInScope ?? agySignInScope,
		};
		if (
			this.#options.holdLimitMs <= 0 ||
			this.#options.cancelTimeoutMs <= 0 ||
			this.#options.holdLimitMs + this.#options.cancelTimeoutMs >= 180_000
		) {
			throw new Error("Antigravity CLI cancellation must finish before its 180s MCP deadline");
		}
	}

	/** Stable identity for retaining a host when a caller omitted providerSessionState. */
	get conversationId(): string | undefined {
		return this.#conversation?.id;
	}

	/** True while this host runs a request, rather than only holding a parked tool call. */
	get hasActiveStep(): boolean {
		return this.#step !== undefined;
	}

	/** True while inference or an unresolved tool result still belongs to this host. */
	get hasPendingTurn(): boolean {
		return this.#turn !== undefined || this.#pending !== undefined || this.#step !== undefined;
	}

	/** Emit one assistant step, parking at a tool call or finishing at the ACP turn end. */
	async step(model: Model, context: Context, options: AgyStepOptions, writer: StepWriter): Promise<void> {
		if (this.#step) throw new Error("Antigravity CLI is already running a request for this session");
		// A request aborted before it starts changes nothing.
		if (options.signal?.aborted) throw new Error("Request was aborted");
		assertAdmitted();
		// The whole transcript: what agy keeps itself is read below only where reconciling needs it.
		const transcript = context.held ? [...context.held, ...context.messages] : context.messages;
		const step: ActiveStep = {
			writer,
			model,
			effort: options.reasoning,
			messages: transcript,
			offered: new Set((context.tools ?? []).map(tool => tool.name)),
			onToolResult: options.onToolResult,
			elicit: options.elicit,
			liveSteering: options.liveSteering,
			briefed: false,
			accountHome: options.accountHome ?? this.#geminiDir,
			nextAccountHome: options.nextAccountHome,
			native: new Map(),
			done: Promise.withResolvers<void>(),
			interrupted: Promise.withResolvers<never>(),
			controller: new AbortController(),
			aborted: false,
			cancelledInPlace: false,
			steered: this.#takenMeanwhile(transcript),
			withheld: [],
			failedTurns: 0,
		};
		step.done.promise.catch(() => undefined);
		step.interrupted.promise.catch(() => undefined);
		this.#step = step;
		// agy can compact between two steps, where no step could tell the session.
		if (this.#callUsage?.compacted) step.liveSteering?.contextLost?.();
		const stopSteering = new AbortController();
		const onAbort = () => {
			step.aborted = true;
			this.#interrupt(step);
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });
		try {
			if (this.#cancelling) await this.#setup(this.#cancelling);
			const cwd = options.cwd ?? process.cwd();
			// agy runs its own tools for what OMP's file, shell, search and web tools do; MCP carries the rest.
			const tools = (context.tools ?? []).filter(tool => !NATIVE_EQUIVALENTS.has(tool.name)).map(toMcpTool);
			const toolsKey = stableStringifyJson(tools);
			const agy = this.#process;
			// A process keeps the account it started on, so one that agy signed out of moves like a changed tool set.
			const moved = !agy
				? undefined
				: agy.accountHome !== step.accountHome
					? "another account serves the session"
					: this.#signedInElsewhere(agy)
						? "agy signed in to another account"
						: agy.toolsKey !== toolsKey || agy.cwd !== cwd
							? "its tools or folder changed"
							: undefined;
			const processMoves = !agy || moved !== undefined;
			if (moved) logger.debug("Antigravity CLI moves to a new process", { reason: moved });
			let plan = planTurn(transcript, this.#ledger);
			const pendingBeforeSetup = this.#pending;
			const parked = pendingBeforeSetup !== undefined && pendingBeforeSetup.state !== "detached";
			// A live conversation that cannot take this request in place resyncs from agy's saved copy below.
			if (plan.kind === "resume") {
				const reason = !this.#conversation
					? "no live conversation"
					: parked && moved
						? `the parked turn's process moves: ${moved}`
						: this.#bridge && moved
							? `the running turn's process moves: ${moved}`
							: plan.toolResult && !this.#pending
								? "the parked call is gone"
								: undefined;
				if (reason) plan = { kind: "fresh", replay: [...transcript], reason };
			}
			if (plan.kind === "resume" && this.#ledger) {
				const drift = ledgerDrift(transcript, this.#ledger);
				// agy keeps what it received; a rewrite of its last message is rare enough to name.
				if (drift) {
					const report = drift.lastMessage.length > 0 ? logger.warn : logger.debug;
					report("Antigravity CLI continues past messages OMP rewrote", { ...drift });
				}
			}
			if (plan.kind !== "resume") await this.#setup(this.#abandonTurn());
			// Abandoning a turn stops a process that would not cancel it.
			if (processMoves || !this.#process) {
				if (plan.kind === "resume") await this.#setup(this.#unloadConversation());
				await this.#startProcess(tools, toolsKey, cwd, step);
			}
			let loadId: string | undefined;
			if (plan.kind === "resume") {
				const conversation = this.#conversation;
				if (!conversation) throw new Error("Antigravity CLI conversation was lost");
				if (!conversation.loaded) loadId = conversation.id;
			}
			if (loadId) {
				try {
					const replayed = await this.#setup(this.#loadConversation(loadId, cwd));
					const ledger = this.#ledger;
					if (plan.kind === "resume" && ledger) {
						const conversationId = loadId;
						const unsaved = this.#unsaved(() => ledgerInput(transcript, ledger, conversationId), replayed);
						if (unsaved) plan = { ...plan, input: [...unsaved, ...plan.input] };
						else {
							const reason = "agy's saved conversation holds input the transcript lacks";
							plan = { kind: "fresh", replay: [...transcript], reason, diverged: true };
						}
					}
				} catch (error) {
					if (step.controller.signal.aborted) throw error;
					// A store can outlive an incompatible native CLI version. Do not reuse a partial load.
					this.#stopProcess();
					await this.#startProcess(tools, toolsKey, cwd, step);
					plan = { kind: "fresh", replay: [...transcript], reason: "agy could not load its conversation" };
				}
			}
			// Whatever stopped the live conversation (an OMP restart, a failed turn, a process that had to move),
			// agy's saved copy resumes when it still matches this transcript; only otherwise does agy start over.
			if (plan.kind === "fresh" && !plan.diverged) {
				const restored = await this.#setup(this.#restore(transcript, cwd));
				if (restored) plan = restored;
			}
			if (plan.kind === "fresh" && options.continueConversation) {
				throw new Error(`Antigravity CLI cannot continue its conversation: ${plan.reason}`);
			}
			if (plan.kind === "fresh") {
				if (this.#conversation) {
					logger.warn("Antigravity CLI starts a new conversation with a handoff", {
						replaced: this.#conversation.id,
						reason: plan.reason,
					});
				}
				await this.#setup(this.#unloadConversation());
				const agy = this.#requireProcess();
				const created = await this.#setup(
					agy.connection.newSession({ cwd, mcpServers: [], _meta: agy.sessionMeta }),
				);
				this.#conversation = {
					id: created.sessionId,
					loaded: true,
					sent: NOTHING_SENT,
					agyModels: modelValues(created.configOptions),
					defaultEffort: thoughtLevel(created.configOptions),
				};
				this.#callUsage = new CallUsageLog(this.#geminiDir, created.sessionId);
				this.#contextTokens = 0;
			}
			// A live turn keeps the model and effort it started with.
			if (!this.#turn) await this.#setup(this.#configure(model, options.reasoning));
			step.controller.signal.throwIfAborted();
			if (plan.kind === "resume") {
				const pending = this.#pending;
				if (pending?.drain) await this.#setup(pending.drain);
				const fresh = plan.input.filter(message => !isRestated(message));
				const update = updatePrompt(plan.foreign, fresh.flatMap(inputBlocks));
				if (plan.foreign.length > 0) {
					logger.debug("Antigravity CLI syncs what the conversation gained without it", {
						messages: plan.foreign.length,
						omitted: update.omitted,
					});
				}
				if (update.lost) this.#lostContext(step);
				// A detached call, or one a previous OMP process left parked, gets its result as a late result.
				if (plan.toolResult && (pending === undefined || pending.state === "detached")) {
					this.#releasePending();
					const beside = [...lateToolResultPrompt(plan.toolResult), ...update.blocks];
					const { send, withheld } = promptInput(plan.input, beside);
					step.withheld = withheld;
					for (const blocks of inputPrompts(beside, send)) await this.#send(step, blocks);
				} else {
					pending?.expiry.cancel();
					const beside = [...(plan.toolResult ? toolResultImagesPrompt(plan.toolResult) : []), ...update.blocks];
					const bridge = this.#bridge;
					// Restated words never start a turn of agy's: one it ended meanwhile keeps them for the next input.
					const alone =
						bridge?.ended !== undefined && !plan.toolResult && beside.length === 0 && fresh.length === 0;
					const { send, withheld } = alone ? { send: [], withheld: plan.input } : promptInput(plan.input, beside);
					step.withheld = withheld;
					const steer = [...beside, ...send.flatMap(inputBlocks)];
					const owesReply = !bridge && beside.length === 0 && fresh.length === 0 && !plan.toolResult;
					if (bridge) this.#attach(bridge, steer.length > 0);
					// agy holds everything this request carries, yet owes it a reply: an exit or a failure cut its turn off.
					else if (owesReply) this.#prompt([...steer, { type: "text", text: CONTINUE_PROMPT }]);
					// The old prompt settling proves agy accepted the steer before the held tool resumes.
					if (!owesReply) for (const blocks of inputPrompts(beside, send)) await this.#send(step, blocks);
					if (pending?.drain) await this.#setup(pending.drain);
					if (plan.toolResult) {
						if (this.#pending !== pending || !pending || pending.state !== "parked")
							throw new Error("Antigravity CLI tool continuation was interrupted");
						assertAdmitted();
						this.#releasePending()?.settle(toMcpOutput(plan.toolResult));
					}
				}
			} else {
				const { blocks, omitted } = handoffPrompt(plan.replay);
				if (blocks.length === 0) throw new Error("Antigravity CLI has nothing new to send for this request");
				this.#prompt(blocks);
				if (omitted > 0) {
					logger.warn("Antigravity CLI handoff leaves out the earliest messages to fit its budget", { omitted });
					this.#lostContext(step);
				}
			}
			if (options.liveSteering) void this.#steer(step, options.liveSteering, stopSteering.signal);
			await step.done.promise;
		} catch (error) {
			if (!step.cancelledInPlace) this.#fail(error);
			throw step.aborted ? new Error("Request was aborted") : mapAgyError(error, step.accountHome);
		} finally {
			stopSteering.abort();
			step.pause?.cancel();
			options.signal?.removeEventListener("abort", onAbort);
			if (this.#step === step) this.#step = undefined;
		}
	}

	/**
	 * Deliver queued input (the user's steering, peer messages, background notices) into agy's running turn: once
	 * the step has a reply and the reply in flight closes, send the input as a new prompt. agy 1.5.25 answers the
	 * prompt it replaces end_turn as soon as it takes the new one and carries the turn on under it; the step ends
	 * there, so what agy does next starts the next request's message, after the input. The input is accepted once
	 * agy takes it ({@link #steerInto}), so the next request skips it. A step parked on an OMP tool call, or one that
	 * is ending, refuses it, and the agent loop sends it with the next request. Input queued later waits for the
	 * next request's step.
	 */
	async #steer(step: ActiveStep, source: LiveSteering, signal: AbortSignal): Promise<void> {
		try {
			while (!signal.aborted) {
				await source.wait(signal);
				while (
					(this.#replyOpen || this.#asking > 0 || step.writer.output.content.length === 0) &&
					!signal.aborted
				) {
					await this.#steerWake(signal);
				}
				if (signal.aborted) return;
				const claim = await source.claim(signal);
				if (!claim) {
					await Bun.sleep(STEER_CLAIM_BACKOFF_MS);
					continue;
				}
				const blocks = claim.messages.flatMap(inputBlocks);
				const deliverable = () =>
					this.#step === step && !step.aborted && !step.writer.done && this.#pending === undefined;
				const turn = this.#turn;
				// More than agy reads of one prompt goes with the next request, in several.
				const whole = blocks.length > 0 && textBytes(blocks) <= PROMPT_BUDGET_BYTES;
				if ((!turn && !step.pause) || !whole || !deliverable()) {
					claim.reject();
					return;
				}
				if (turn) {
					this.#releaseHeld(step.writer);
					let taken = false;
					let sent = false;
					try {
						taken = await this.#steerInto(turn, blocks, deliverable, signal, undefined, true);
					} finally {
						sent = this.#sentBeforeSteer !== undefined;
						this.#sentBeforeSteer = undefined;
					}
					if (!taken) {
						if (sent) this.#unconfirmed = claim.messages;
						claim.reject();
						return;
					}
				} else {
					// Paused past agy's error: the input continues the conversation in place of a continue prompt.
					step.pause?.cancel();
					step.pause = undefined;
					this.#prompt(blocks);
				}
				claim.accept();
				this.#took(claim.messages);
				logger.debug("Antigravity CLI steered its running turn", { messages: claim.messages.length });
				this.#endStepAtSteer(step);
				return;
			}
		} catch (error) {
			if (!signal.aborted) logger.warn("Antigravity CLI steering stopped", { error: String(error) });
		}
	}

	/**
	 * Input agy took: the next request skips it. agy can take it while the tool runs its step ended at; the transcript
	 * then records it after a later step, so that step names it too.
	 */
	#took(messages: readonly InputMessage[]): void {
		const running = this.#step;
		if (running && !running.writer.done) {
			running.steered.push(...messages);
			return;
		}
		logger.debug("Antigravity CLI took input after the step it was sent in", { messages: messages.length });
		this.#tookLate.push(...messages);
		if (!this.#ledger) return;
		this.#ledger = { ...this.#ledger, steered: [...(this.#ledger.steered ?? []), ...messages.map(messageDigest)] };
	}

	/** What agy was sent leaves out words restated for it, or more: the session brings them again. */
	#lostContext(step: ActiveStep): void {
		step.briefed = true;
		step.liveSteering?.contextLost?.();
	}

	/** What agy took since the last step that `transcript` does not show after it: this step's record names it. */
	#takenMeanwhile(transcript: readonly Message[]): InputMessage[] {
		const late = this.#tookLate;
		if (late.length === 0) return [];
		this.#tookLate = [];
		const newest = transcript.findLastIndex(message => message.role === "assistant");
		const shown = transcript.slice(newest + 1).map(messageDigest);
		return late.filter(message => {
			const at = shown.indexOf(messageDigest(message));
			if (at >= 0) shown.splice(at, 1);
			return at < 0;
		});
	}

	/** Resolves when the reply in flight closes, a question to the user closes, or `signal` aborts. */
	#steerWake(signal: AbortSignal): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		const done = () => {
			this.#steerWakers.delete(done);
			signal.removeEventListener("abort", done);
			resolve();
		};
		this.#steerWakers.add(done);
		signal.addEventListener("abort", done, { once: true });
		return promise;
	}

	#wakeSteering(): void {
		for (const done of this.#steerWakers) done();
	}

	#closeReply(): void {
		this.#replyOpen = false;
		this.#replyEpoch++;
		this.#wakeSteering();
	}

	/**
	 * Put a question agy asks (its `ask_question` tool, sent as a form elicitation) to the user through the step's
	 * `elicit`. A question that arrives between two requests waits for the next one, like a tool call. Without a
	 * step that can ask, the request is refused and agy asks in its reply instead.
	 */
	async #onElicitation(
		token: object,
		request: CreateElicitationRequest,
		signal: AbortSignal | undefined,
	): Promise<CreateElicitationResponse> {
		const bridge = this.#bridge;
		if (bridge) await bridge.attached.promise.catch(() => undefined);
		const step = this.#process?.token === token ? this.#step : undefined;
		const elicit = step && !step.writer.done && !step.aborted ? step.elicit : undefined;
		if (!step || !elicit) throw new Error("This session cannot ask the user");
		const asked = signal ? AbortSignal.any([signal, step.controller.signal]) : step.controller.signal;
		this.#asking++;
		try {
			return await untilAborted(asked, () => elicit(request, asked));
		} catch (error) {
			// A cancelled turn or elicitation has no answer; agy stops waiting for it.
			if (asked.aborted) return { action: "cancel" };
			throw error;
		} finally {
			this.#asking--;
			this.#wakeSteering();
		}
	}

	/**
	 * Stop an idle process that runs on an account agy has signed out of; the next step starts one on the new account.
	 * Left running, its hourly token refresh writes the old account over the new sign-in.
	 */
	leaveOldAccount(): void {
		if (!this.#idle || !this.#process || !this.#signedInElsewhere(this.#process)) return;
		logger.debug("Antigravity CLI stops an idle process on the account agy signed out of");
		this.#retireProcess();
	}

	/** No step, turn or cancellation runs, and no tool call holds agy: its process may stop and start again. */
	get #idle(): boolean {
		const idle = !this.#step && !this.#turn && !this.#bridge && !this.#cancelling;
		return idle && (!this.#pending || this.#pending.state === "detached");
	}

	/** A finished side request: forget this host's map entry and stop its agy. */
	releaseSession(sessionId: string): Promise<void> | undefined {
		const session = this.#session;
		if (session?.id !== sessionId) return;
		session.states.delete(session.key);
		return this.dispose().catch(error => {
			logger.debug("Antigravity CLI released session did not stop cleanly", { error: String(error) });
		});
	}

	/** Immediately stop all work and settle promises/timers; retained disk history can still be forked. */
	close(reason: Error = new Error("Antigravity CLI session closed")): void {
		removeLiveHost(this);
		this.#fail(reason);
	}

	/** Stop and await process exit. agy's conversation store is agy's: its retention is agy's own. */
	async dispose(): Promise<void> {
		this.close();
		await withTimeout(
			Promise.all(this.#exits),
			this.#options.cancelTimeoutMs,
			"Antigravity CLI did not exit",
			this.#options.schedule,
		);
	}

	async #setup<T>(operation: Promise<T>): Promise<T> {
		const step = this.#step;
		if (!step) throw new Error("Antigravity CLI request ended during setup");
		return withTimeout(
			Promise.race([operation, step.interrupted.promise]),
			this.#options.startupTimeoutMs,
			"Antigravity CLI setup timed out",
			this.#options.schedule,
		);
	}

	#requireProcess(): AgyProcess {
		if (!this.#process) throw new Error("Antigravity CLI process is unavailable");
		return this.#process;
	}

	/** Stop the process and keep a tool call OMP still runs after its turn ended: the next process gets its result. */
	#retireProcess(): void {
		const detached = this.#pending?.state === "detached" ? this.#pending : undefined;
		const ledger = this.#ledger;
		this.#stopProcess();
		if (detached) {
			this.#pending = detached;
			this.#ledger = ledger;
		}
	}

	async #startProcess(tools: McpToolDefinition[], toolsKey: string, cwd: string, step: ActiveStep): Promise<void> {
		this.#retireProcess();
		// A stopped process lets go of the conversation when it exits.
		await this.#setup(Promise.all(this.#exits));
		assertAdmitted();
		addLiveHost(this);
		const token = {};
		// Read before agy starts: a sign-in made while it starts moves it again at the next step, never the reverse.
		const accountHome = step.accountHome;
		const signInScope = this.#options.signInScope(accountHome);
		const starting = this.#options.startTransport({
			geminiDir: accountHome,
			cwd,
			tools,
			signal: step.controller.signal,
			onCall: async (name, args, id) => {
				try {
					return await this.#onToolCall(token, name, args, id);
				} catch (error) {
					if (this.#process?.token === token) this.#fail(error);
					return errorOutput("Tool transport failed; the turn was stopped.");
				}
			},
			onUpdate: update => {
				if (this.#process?.token !== token) return;
				try {
					this.#onUpdate(update);
				} catch (error) {
					this.#fail(error);
				}
			},
			// A request outside this process's active step, or the turn it left running, offers no tools: it is refused.
			onPermission: request =>
				permissionResponse(
					request,
					this.#process?.token === token ? (this.#bridge ?? this.#step)?.offered : undefined,
				),
			onElicitation: (request, signal) => this.#onElicitation(token, request, signal),
		});
		void starting.then(
			transport => {
				if (step.controller.signal.aborted) transport.close();
			},
			() => undefined,
		);
		const transport = await this.#setup(starting);
		const agy: AgyProcess = {
			connection: transport.connection,
			exited: transport.exited,
			close: () => transport.close(),
			token,
			toolsKey,
			tools: new Map(tools.map(tool => [tool.name, tool])),
			cwd,
			accountHome,
			signInScope,
			onClosed: () => {
				if (this.#process === agy) this.#fail(new Error("Antigravity CLI ACP connection closed"));
			},
		};
		this.#process = agy;
		this.#exits.add(transport.exited);
		void transport.exited.then(
			code => {
				this.#exits.delete(transport.exited);
				if (this.#process === agy) this.#fail(new Error(`Antigravity CLI exited with code ${code}`));
			},
			() => {
				this.#exits.delete(transport.exited);
				if (this.#process === agy) this.#fail(new Error("Antigravity CLI process exit failed"));
			},
		);
		agy.connection.signal.addEventListener("abort", agy.onClosed, { once: true });
		if (agy.connection.signal.aborted) agy.onClosed();
		const initialized = await this.#setup(
			agy.connection.initialize({
				protocolVersion: 1,
				// Forms carry agy's questions; a session that cannot ask refuses each one, and agy asks in chat.
				clientCapabilities: {
					fs: { readTextFile: false, writeTextFile: false },
					terminal: false,
					elicitation: { form: {} },
				},
				clientInfo: { name: "oh-my-pi", title: "oh-my-pi", version: VERSION },
			}),
		);
		// agy advertises the addition it accepts on top of its own system prompt (t3code uses the same extension).
		const meta = initialized.agentCapabilities?._meta;
		const extension = isRecord(meta) ? meta.antigravity : undefined;
		const systemPrompt = isRecord(extension) ? extension.systemPrompt : undefined;
		if (isRecord(systemPrompt) && systemPrompt.append === true) {
			agy.sessionMeta = { antigravity: { systemPrompt: { append: systemPromptAppend } } };
		}
	}

	#stopProcess(): void {
		const agy = this.#process;
		this.#process = undefined;
		this.#bridge?.attached.reject(new Error("Antigravity CLI turn stopped"));
		this.#bridge = undefined;
		if (this.#turn || this.#pending) this.#ledger = undefined;
		this.#turn?.stopped.reject(new Error("Antigravity CLI turn stopped"));
		this.#turn = undefined;
		for (const turn of this.#turns) {
			const error = new Error("Antigravity CLI turn stopped");
			turn.stopped.reject(error);
			turn.response.reject(error);
		}
		this.#turns.clear();
		this.#releasePending()?.settle(errorOutput("Tool call cancelled: the host stopped this turn."));
		for (const waiter of this.#announcementWaiters) waiter.finish(false);
		this.#announced.clear();
		if (this.#conversation) this.#conversation.loaded = false;
		if (agy) {
			agy.connection.signal.removeEventListener("abort", agy.onClosed);
			agy.close();
		}
	}

	async #unloadConversation(): Promise<void> {
		const conversation = this.#conversation;
		if (conversation?.loaded) {
			await this.#requireProcess().connection.closeSession({ sessionId: conversation.id });
			conversation.loaded = false;
		}
	}

	/**
	 * Load a saved conversation and return the text blocks agy replayed from it. A reload of the attached
	 * conversation keeps its block count.
	 */
	async #loadConversation(id: string, cwd: string): Promise<string[]> {
		const agy = this.#requireProcess();
		const sent = this.#conversation?.id === id ? this.#conversation.sent : NOTHING_SENT;
		await this.#unloadConversation();
		const loading: string[] = [];
		this.#loading = loading;
		try {
			const step = this.#step;
			const loaded = await agy.connection.loadSession({
				sessionId: id,
				cwd,
				mcpServers: [],
				_meta: agy.sessionMeta,
			});
			if (this.#process !== agy || step !== this.#step || step?.controller.signal.aborted)
				throw new Error("Antigravity CLI load was interrupted");
			this.#conversation = {
				id,
				loaded: true,
				sent,
				agyModels: modelValues(loaded.configOptions),
				defaultEffort: thoughtLevel(loaded.configOptions),
			};
			if (this.#callUsage?.conversationId !== id) this.#callUsage = new CallUsageLog(this.#geminiDir, id);
			this.#contextTokens = 0;
			return loading;
		} finally {
			if (this.#loading === loading) this.#loading = undefined;
		}
	}

	/**
	 * Resume the agy conversation that ran agy's last recorded reply in the transcript, from agy's saved copy:
	 * after an OMP restart, a failed turn, or anything else that stopped the live one. The saved copy must hold the
	 * text blocks that reply recorded; blocks past them must be input the transcript added after it, which a step
	 * cut short had sent, and only the rest goes to agy, with an update on what other models added. A call the
	 * reply left parked gets its result as a late result: the process that held it is gone. A saved copy holding
	 * turns the transcript dropped (a rollback) starts over with a handoff.
	 */
	async #restore(messages: readonly Message[], cwd: string): Promise<TurnPlan | undefined> {
		// agy's replies an abort, an exit or a failure cut off after the recorded one name no conversation; agy keeps
		// its own record of them, and every call in them is agy's own. Other models' replies reach it in an update.
		const calls: string[] = [];
		const aborted = new Set<Message>();
		let index = messages.length - 1;
		for (; index >= 0; index--) {
			const message = messages[index];
			if (message?.role !== "assistant" || message.provider !== AGY_PROVIDER) continue;
			if (message.providerPayload?.type === "antigravityCli") break;
			if (message.stopReason !== "aborted" && message.stopReason !== "error") return undefined;
			aborted.add(message);
			for (const block of message.content) if (block.type === "toolCall") calls.push(block.id);
		}
		const reply = messages[index];
		if (reply?.role !== "assistant") return undefined;
		const payload = reply.providerPayload;
		if (payload?.type !== "antigravityCli") return undefined;
		const replyCalls = reply.content.flatMap(block => (block.type === "toolCall" ? [block.id] : []));
		// A step that parked on an OMP tool ends with that call; every other call in a reply is agy's own.
		const pendingToolCallId = reply.stopReason === "toolUse" ? replyCalls.pop() : undefined;
		const ledger: Ledger = {
			entries: ledgerEntries(messages.slice(0, index + 1)),
			pendingToolCallId,
			nativeToolCallIds: [...replyCalls, ...calls],
			steered: payload.steered,
			withheld: payload.withheld,
		};
		const conversationId = payload.conversationId;
		const plan = planTurn(messages, ledger);
		if (plan.kind !== "resume") {
			logger.warn("Antigravity CLI cannot resume its saved conversation", { conversationId, reason: plan.reason });
			return undefined;
		}
		if (partitionTaken(messages.slice(index + 1), payload.steered).dropped) {
			logger.warn("Antigravity CLI cannot resume its saved conversation", {
				conversationId,
				reason: "the transcript dropped input agy took",
			});
			return undefined;
		}
		let replayed: string[];
		try {
			replayed = await this.#loadConversation(conversationId, cwd);
		} catch (error) {
			logger.warn("Antigravity CLI cannot resume its saved conversation", { conversationId, reason: String(error) });
			return undefined;
		}
		const conversation = this.#conversation;
		const recorded = payload.textBlocks;
		const copy =
			recorded === undefined
				? undefined
				: savedCopy(() => ledgerInput(messages, ledger, conversationId), replayed, {
						count: recorded,
						newest: payload.newestBlocks,
					});
		const beside = payload.newestBlocks && besideInputOf(plan);
		const owed = recorded === undefined || copy ? owedInput(plan.input, replayed, copy?.received, beside) : undefined;
		// An aborted reply to input agy never got ran in another conversation (a handoff): agy lacks that work.
		// Restated words agy lacks start no reply.
		const lacking = new Set<Message>(owed?.input.filter(message => !isRestated(message)));
		let lacks = false;
		let elsewhere = false;
		for (const message of messages.slice(index + 1)) {
			if (lacking.has(message)) lacks = true;
			else if (aborted.has(message) && lacks) elsewhere = true;
		}
		if (conversation?.id !== conversationId || owed === undefined || elsewhere) {
			logger.warn("Antigravity CLI cannot resume its saved conversation", {
				conversationId,
				reason: elsewhere
					? "a reply cut off after it ran in another conversation"
					: "agy holds input the transcript lacks",
				replayed: replayed.length,
				recorded: payload.textBlocks,
			});
			await this.#unloadConversation();
			this.#conversation = undefined;
			return undefined;
		}
		conversation.sent = sentBySaved(replayed);
		this.#ledger = ledger;
		return {
			...plan,
			toolResult: owed.answered ? undefined : plan.toolResult,
			foreign: owed.updated ? [] : plan.foreign,
			input: [...this.#again(conversationId, copy?.unsaved ?? []), ...owed.input],
		};
	}

	/**
	 * What agy lacks of the input it `received` here, its attached conversation reloaded as `replayed`; undefined when
	 * the saved copy went on without this lane. Unloaded, it is any reader's, and another fork may have moved it on: the
	 * lane counted all it sent itself (`#prompt`), so nothing may follow.
	 */
	#unsaved(
		received: () => ReceivedInput,
		replayed: readonly string[],
		sent = this.#conversation?.sent,
	): InputMessage[] | undefined {
		const conversation = this.#conversation;
		if (!conversation || !sent) return undefined;
		const unconfirmed = this.#unconfirmed;
		const steered = this.#step?.steered ?? [];
		const all = () => {
			const { input, before } = received();
			return { input: [...input, ...steered, ...unconfirmed], before };
		};
		const copy = savedCopy(all, replayed, sent);
		if (!copy || copy.received < replayed.length) return undefined;
		conversation.sent = sentBySaved(replayed);
		// A steer the copy holds was taken after all: the next request, which its queue brings it with, skips it.
		const held = (message: InputMessage) => !copy.unsaved.includes(message) && !steered.includes(message);
		steered.push(...unconfirmed.filter(held));
		return this.#again(
			conversation.id,
			copy.unsaved.filter(message => !unconfirmed.includes(message)),
		);
	}

	/** Input agy took and lost: it gets it again. */
	#again(conversationId: string, unsaved: InputMessage[]): InputMessage[] {
		if (unsaved.length > 0) {
			logger.warn("Antigravity CLI lost input it had taken; it gets it again", {
				conversationId,
				messages: unsaved.length,
			});
		}
		return unsaved;
	}

	async #configure(model: Model, effort: string | undefined): Promise<void> {
		const conversation = this.#conversation;
		if (!conversation) throw new Error("Antigravity CLI conversation is unavailable");
		const connection = this.#requireProcess().connection;
		const agyModel = agyModelValue(model, effort, conversation.agyModels);
		if (conversation.agyModel !== agyModel) {
			const response = await connection.setSessionConfigOption({
				sessionId: conversation.id,
				configId: "model",
				value: agyModel,
			});
			conversation.agyModel = agyModel;
			conversation.agyModels = modelValues(response.configOptions) ?? conversation.agyModels;
			// The new model's own default replaces the old one; a fixed-effort model reports none.
			conversation.defaultEffort = thoughtLevel(response.configOptions);
			conversation.effort = conversation.defaultEffort;
		}
		conversation.model = model.id;
		// A suffixed model already pins reasoning; a fixed-effort model has no selector.
		const desired =
			agyModel === model.id && conversation.defaultEffort ? (effort ?? conversation.defaultEffort) : undefined;
		if (desired && conversation.effort !== desired) {
			await connection.setSessionConfigOption({
				sessionId: conversation.id,
				configId: "thought_level",
				value: desired,
			});
			conversation.effort = desired;
		}
		conversation.requestedEffort = effort;
	}

	/**
	 * Start a turn with `blocks`. With `steer`, the prompt steers the running turn: if agy refuses it (see
	 * {@link isBusyRefusal}), the running turn stays current and `steer.refused` resolves instead of the step failing.
	 */
	#prompt(blocks: ContentBlock[], steer?: SteerSend): void {
		assertAdmitted();
		const conversation = this.#conversation;
		if (!conversation) throw new Error("Antigravity CLI conversation is unavailable");
		const before = conversation.sent;
		conversation.sent = sentAfter(before, promptTexts(blocks));
		this.#unconfirmed = [];
		const turn: Turn = {
			conversationId: conversation.id,
			response: Promise.withResolvers<PromptResponse>(),
			stopped: Promise.withResolvers<never>(),
			cancelling: false,
		};
		turn.stopped.promise.catch(() => undefined);
		const reply = { open: this.#replyOpen, epoch: this.#replyEpoch };
		this.#held = undefined;
		this.#turn?.stopWatching?.();
		this.#turn = turn;
		this.#replyOpen = true;
		this.#turns.add(turn);
		this.#watchLog(turn);
		void turn.response.promise
			.finally(() => turn.stopWatching?.())
			.then(
				response => {
					this.#turns.delete(turn);
					this.#turnEnded(turn, response);
				},
				error => {
					this.#turns.delete(turn);
					if (this.#turn !== turn || turn.cancelling) return;
					if (steer && this.#turns.has(steer.running) && isBusyRefusal(error)) {
						this.#turn = steer.running;
						conversation.sent = before;
						this.#sentBeforeSteer = undefined;
						if (this.#replyEpoch === reply.epoch) this.#replyOpen = reply.open;
						this.#watchLog(steer.running);
						steer.refused.resolve();
						return;
					}
					this.#fail(error);
				},
			)
			.catch(error => this.#fail(error));
		try {
			void this.#requireProcess()
				.connection.prompt({ sessionId: conversation.id, prompt: blocks })
				.then(turn.response.resolve, turn.response.reject);
		} catch (error) {
			turn.response.reject(error);
		}
	}

	/**
	 * Fail `turn` with a rate limit when agy's log reports a retry on an exhausted quota, and tell the session when agy
	 * compacts in the middle of it: one turn can run for hours.
	 */
	#watchLog(turn: Turn): void {
		turn.stopWatching = this.#callUsage?.watch({
			onError: message => {
				if (this.#turn !== turn || turn.cancelling) return;
				const exhausted = quotaNotice(RETRY_NOTICE, message);
				if (exhausted) this.#rateLimited(exhausted);
			},
			onCompacted: () => {
				if (this.#turn === turn) this.#step?.liveSteering?.contextLost?.();
			},
		});
	}

	/** Start a turn with `blocks`, or steer them into the turn agy is running and wait until it takes them. */
	async #send(step: ActiveStep, blocks: ContentBlock[]): Promise<void> {
		const running = this.#turn;
		if (!running) {
			this.#prompt(blocks);
			return;
		}
		const signal = step.controller.signal;
		const timeout = this.#options.cancelTimeoutMs;
		if (!(await this.#setup(this.#steerInto(running, blocks, () => !step.aborted, signal, timeout)))) {
			throw new Error("Antigravity CLI did not accept steering");
		}
	}

	/**
	 * Send `blocks` into agy's running turn and resolve true once agy takes them, which it shows by ending the
	 * prompt they replace. Resolves false when that turn ends some other way first, `deliverable` turns false, or
	 * `signal` aborts. A send agy refuses waits for the answer agy waits on, then goes again. `acceptTimeoutMs`
	 * bounds how long one send may go unanswered either way.
	 */
	async #steerInto(
		running: Turn,
		blocks: ContentBlock[],
		deliverable: () => boolean,
		signal: AbortSignal,
		acceptTimeoutMs?: number,
		refusable = false,
	): Promise<boolean> {
		for (;;) {
			if (signal.aborted || !deliverable() || this.#turn !== running || running.cancelling) return false;
			const refused = Promise.withResolvers<void>();
			if (refusable) this.#sentBeforeSteer = this.#conversation?.sent;
			this.#prompt(blocks, { running, refused });
			const answered = Promise.race([
				running.response.promise.then(
					() => true,
					() => false,
				),
				refused.promise.then(() => undefined),
			]);
			const taken = await (acceptTimeoutMs === undefined
				? answered
				: withTimeout(
						answered,
						acceptTimeoutMs,
						"Antigravity CLI did not accept steering",
						this.#options.schedule,
					));
			if (taken !== undefined) return taken;
			logger.debug("Antigravity CLI refused steering while it waits for an answer; sending it again");
			while ((this.#asking > 0 || this.#replyOpen) && !signal.aborted) await this.#steerWake(signal);
			await Bun.sleep(STEER_REFUSED_BACKOFF_MS);
		}
	}

	#releasePending(): PendingCall | undefined {
		const pending = this.#pending;
		this.#pending = undefined;
		pending?.expiry.cancel();
		return pending;
	}

	#detach(pending: PendingCall): void {
		if (this.#pending !== pending || pending.state !== "parked") return;
		pending.expiry.cancel();
		pending.state = "cancelling";
		pending.drain = this.#cancelTurn().then(() => {
			if (this.#pending !== pending)
				throw new Error("Antigravity CLI tool call was interrupted during cancellation");
			pending.state = "detached";
			pending.settle(
				errorOutput(
					"Tool transport cancelled while the host continues execution; the actual result will follow in a new turn.",
				),
			);
		});
		void pending.drain.catch(error => this.#fail(error));
	}

	/** cancel() writes a notification; only the outstanding prompt's cancelled response acknowledges it. */
	#cancelTurn(): Promise<void> {
		const turn = this.#turn;
		if (!turn) return Promise.resolve();
		if (turn.cancellation) return turn.cancellation;
		turn.cancelling = true;
		turn.cancellation = (async () => {
			const connection = this.#requireProcess().connection;
			const [, response] = await withTimeout(
				Promise.race([
					Promise.all([connection.cancel({ sessionId: turn.conversationId }), turn.response.promise]),
					turn.stopped.promise,
				]),
				this.#options.cancelTimeoutMs,
				"Antigravity CLI did not confirm cancellation",
				this.#options.schedule,
			);
			if (this.#turn !== turn || response.stopReason !== "cancelled")
				throw new Error("Antigravity CLI cancellation was not acknowledged");
			this.#turn = undefined;
			this.#announced.clear();
		})();
		return turn.cancellation;
	}

	/**
	 * Abort a step. While agy is answering, its turn is cancelled in place and the next request
	 * resumes after the messages this step sent, keeping the conversation and its prompt cache.
	 * Any other state, or a cancellation agy does not confirm, stops the process.
	 */
	#interrupt(step: ActiveStep): void {
		const error = new Error("Request was aborted");
		const turn = this.#turn;
		if (!turn || turn.cancelling || this.#pending || turn.conversationId !== this.#conversation?.id) {
			this.#fail(error);
			return;
		}
		step.cancelledInPlace = true;
		this.#settleNative(step, "interrupted");
		// The aborted message names the conversation and its text blocks, so an OMP restart resumes it too.
		const record = this.#record(step, turn.conversationId, step.briefed || this.#callUsage?.takeCompacted() === true);
		step.writer.output.providerPayload = record;
		// agy keeps the cancelled reply, its own tool calls and what it took meanwhile; restated words the step held back
		// stay owed.
		this.#ledger = {
			entries: ledgerEntries(step.messages),
			nativeToolCallIds: nativeIds(step),
			steered: record.steered,
			withheld: record.withheld,
		};
		const settled = this.#cancelTurn()
			.catch(() => {
				this.#ledger = undefined;
				this.#stopProcess();
			})
			.finally(() => {
				if (this.#cancelling === settled) this.#cancelling = undefined;
			});
		this.#cancelling = settled;
		step.controller.abort(error);
		step.interrupted.reject(error);
		step.done.reject(error);
	}

	async #abandonTurn(): Promise<void> {
		this.#ledger = undefined;
		this.#bridge?.attached.reject(new Error("Antigravity CLI turn abandoned"));
		this.#bridge = undefined;
		this.#pending?.expiry.cancel();
		try {
			if (this.#pending?.drain) await this.#pending.drain;
			await this.#cancelTurn();
			this.#releasePending()?.settle(errorOutput("Tool call cancelled: the supplied conversation changed."));
		} catch {
			// A dead or unresponsive process cannot safely continue; the supplied transcript can.
			this.#stopProcess();
		}
	}

	async #onToolCall(token: object, name: string, args: unknown, callerId: string | undefined): Promise<McpToolOutput> {
		const agy = this.#process;
		if (!agy || agy.token !== token) return errorOutput("Tool call belongs to a stopped process.");
		const tool = agy.tools.get(name);
		if (!tool) {
			const shownName = name.slice(0, MAX_DIAGNOSTIC_TOOL_NAME);
			this.#fail(new Error(`Antigravity CLI requested an unknown tool: ${shownName}`));
			return errorOutput(`Unknown tool: ${shownName}; no execution occurred.`);
		}
		// agy can call a tool before the next request takes over the turn a step left running.
		const bridge = this.#bridge;
		if (bridge) await bridge.attached.promise.catch(() => undefined);
		// A call racing a cancellation of its turn is refused; the conversation stays live.
		const turn = this.#turn;
		const cancelled = errorOutput("Tool call rejected: the request was cancelled; no execution occurred.");
		if (turn?.cancelling) return cancelled;
		const announced = await this.#awaitAnnouncement(name);
		if (turn?.cancelling) return cancelled;
		const step = this.#step;
		const conversationId = this.#conversation?.id;
		if (
			!announced ||
			this.#process !== agy ||
			!step ||
			step.writer.done ||
			step.aborted ||
			!conversationId ||
			(callerId !== undefined && callerId !== conversationId) ||
			this.#pending ||
			!this.#turn ||
			this.#turn.cancelling
		) {
			if (this.#process === agy) this.#fail(new Error("Antigravity CLI requested a tool outside the active step"));
			return errorOutput("Tool call rejected; no execution occurred.");
		}
		const validation = validateJsonSchemaValue(tool.inputSchema, args);
		if (!validation.success) return errorOutput(describeToolArguments(tool, args, validation));
		if (!isRecord(args)) return errorOutput(describeToolArguments(tool, args));
		const id = `agy_${crypto.randomUUID().replaceAll("-", "")}`;
		const result = Promise.withResolvers<McpToolOutput>();
		const pending: PendingCall = {
			id,
			state: "parked",
			settle: result.resolve,
			expiry: this.#options.schedule(this.#options.holdLimitMs, () => this.#detach(pending)),
		};
		this.#pending = pending;
		this.#releaseHeld(step.writer);
		this.#settleNative(step, "running");
		step.writer.toolCall({ type: "toolCall", id, name, arguments: args });
		this.#finishStep(step, conversationId, "toolUse", undefined, id);
		return result.promise;
	}

	#awaitAnnouncement(name: string): Promise<boolean> {
		const count = this.#announced.get(name) ?? 0;
		if (count > 0) {
			this.#announced.set(name, count - 1);
			return Promise.resolve(true);
		}
		const result = Promise.withResolvers<boolean>();
		const waiter = {
			name,
			finish: (announced: boolean) => {
				timer.cancel();
				this.#announcementWaiters.delete(waiter);
				result.resolve(announced);
			},
		};
		const timer = this.#options.schedule(this.#options.announcementTimeoutMs, () => waiter.finish(false));
		this.#announcementWaiters.add(waiter);
		return result.promise;
	}

	#onUpdate(notification: SessionNotification): void {
		const loading = this.#loading;
		if (loading) {
			// A load replays the saved conversation: one user chunk per text block it received.
			const update = notification.update;
			if (update.sessionUpdate === "user_message_chunk" && update.content.type === "text") {
				loading.push(update.content.text);
			}
			return;
		}
		if (this.#bridge) {
			this.#bridge.updates.push(notification);
			return;
		}
		if (!this.#turn || notification.sessionId !== this.#conversation?.id || this.#turn.cancelling) return;
		const update = notification.update;
		const writer = this.#step?.aborted ? undefined : this.#step?.writer;
		if (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") {
			this.#replyOpen = true;
			this.#replyEpoch++;
		}
		switch (update.sessionUpdate) {
			case "agent_message_chunk":
			case "agent_thought_chunk": {
				if (update.content.type !== "text") return;
				this.#stream(
					update.sessionUpdate === "agent_message_chunk" ? "text" : "thinking",
					update.content.text,
					writer,
				);
				return;
			}
			case "usage_update":
				// The model's reply is complete, so a warning line it ended on is its own text.
				this.#releaseHeld(writer);
				this.#contextTokens = update.used;
				this.#closeReply();
				return;
			case "tool_call": {
				const name = MCP_TOOL_TITLE.exec(update.title)?.[1];
				if (!name) {
					this.#nativeAnnounced(update);
					return;
				}
				const waiter = [...this.#announcementWaiters].find(candidate => candidate.name === name);
				if (waiter) waiter.finish(true);
				else this.#announced.set(name, (this.#announced.get(name) ?? 0) + 1);
				return;
			}
			case "tool_call_update": {
				// MCP calls report updates too; only calls announced as agy's own are tracked.
				const step = this.#step;
				const native = step?.native.get(update.toolCallId);
				if (!step || !native || native.delivered) return;
				updateNativeCall(native, update);
				if (isSettled(native)) this.#deliverNative(step, native, "running");
				return;
			}
		}
	}

	/** Record a tool agy runs itself as an already-executed call; its result follows as agy reports it. */
	#nativeAnnounced(update: Parameters<typeof nativeCall>[0]): void {
		const step = this.#step;
		if (!step || step.aborted || step.writer.done || step.native.has(update.toolCallId)) return;
		const native = nativeCall(update);
		step.native.set(update.toolCallId, native);
		this.#releaseHeld(step.writer);
		step.writer.toolCall(native.call);
		if (isSettled(native)) this.#deliverNative(step, native, "running");
	}

	#deliverNative(step: ActiveStep, native: NativeCall, unfinished: "running" | "interrupted"): void {
		if (native.delivered) return;
		native.delivered = true;
		void Promise.resolve(step.onToolResult?.(nativeResult(native, unfinished))).catch(error =>
			logger.warn("Antigravity CLI tool result was not recorded", { error: String(error) }),
		);
	}

	/**
	 * Give every native call of the ending step a result, so OMP's transcript never holds an unpaired call. Results
	 * reach OMP before the step's message closes; see {@link nativeResult} for a call agy has not finished.
	 */
	#settleNative(step: ActiveStep, unfinished: "running" | "interrupted"): void {
		if (step.writer.done) return;
		for (const native of step.native.values()) this.#deliverNative(step, native, unfinished);
	}

	/**
	 * ACP may split a retry notice across chunks, so the unfinished last line is withheld
	 * until it either reads as a quota notice or can no longer become one. A trailing
	 * warning line is withheld until the turn continues past it or ends on it.
	 */
	#stream(kind: "text" | "thinking", chunk: string, writer: StepWriter | undefined): void {
		if (this.#held?.kind !== kind) this.#releaseHeld(writer);
		const text = (this.#held?.text ?? "") + chunk;
		this.#held = undefined;
		const exhausted = quotaNotice(RETRY_NOTICE, text);
		if (exhausted) {
			this.#rateLimited(exhausted);
			return;
		}
		const lineStart = text.lastIndexOf("\n") + 1;
		const retryStart = mayBecomeRetryNotice(text.slice(lineStart)) ? lineStart : text.length;
		const visible = text.slice(0, Math.min(retryStart, TRAILING_WARNING.exec(text)?.index ?? text.length));
		if (visible.length < text.length) this.#held = { kind, text: text.slice(visible.length) };
		if (visible) emit(writer, kind, visible);
	}

	#releaseHeld(writer: StepWriter | undefined): void {
		const held = this.#held;
		this.#held = undefined;
		if (held) emit(writer, held.kind, held.text);
	}

	/**
	 * agy retries quota failures itself, reporting each attempt as message text (<1.5.14) or only
	 * in its per-call log, and ends the turn on its final quota warning. Stop its retry loop; a turn
	 * that already ended has no loop to stop. The step then continues on another account when there is
	 * one; otherwise surface a 429 so omp can wait or fall back.
	 */
	#rateLimited(detail: string): void {
		const step = this.#step;
		const error = rateLimitError(detail);
		const settle = () => {
			if (!step || this.#step !== step) {
				this.#fail(error);
				return;
			}
			this.#continueOnAnotherAccount(step, error).catch(failure => {
				if (this.#step === step) this.#fail(failure);
			});
		};
		if (!this.#turn) {
			settle();
			return;
		}
		// A turn that does not confirm ends with its process, which the next account's process replaces.
		this.#cancelTurn().then(settle, settle);
	}

	/** Whether agy has signed in to another account since `agy` started; `agy` keeps the old one. */
	#signedInElsewhere(agy: AgyProcess): boolean {
		const current = this.#options.signInScope(agy.accountHome);
		return current !== undefined && current !== agy.signInScope;
	}

	/**
	 * The quota ran out: move the conversation to a new process on another account and let it continue there. That is
	 * the account agy is signed in to now, when it signed out of the exhausted one, or else the next one OMP offers.
	 * agy's saved conversation keeps everything up to the quota error, so only the prompt cache is lost.
	 */
	async #continueOnAnotherAccount(step: ActiveStep, exhausted: Error): Promise<void> {
		const agy = this.#process;
		const conversation = this.#conversation;
		if (!agy || !conversation) throw exhausted;
		if (!this.#signedInElsewhere(agy)) {
			const next = await this.#nextAccountHome(step, exhausted);
			if (next === undefined) throw exhausted;
			step.accountHome = next;
		}
		// What the conversation was sent, whatever an account that is refused later has loaded of it.
		const { sent } = conversation;
		let unsaved: InputMessage[] | undefined;
		while (true) {
			logger.warn("Antigravity CLI quota ran out; the conversation continues on another account", {
				detail: exhausted.message,
				conversationId: conversation.id,
				account: path.basename(step.accountHome),
			});
			try {
				// Starting stops the old process and waits for it to exit, so it lets go of the conversation first.
				await this.#startProcess([...agy.tools.values()], agy.toolsKey, agy.cwd, step);
				const replayed = await this.#setup(this.#loadConversation(conversation.id, agy.cwd));
				// A continuation of a copy another fork moved on would answer that fork's turns.
				unsaved = this.#unsaved(
					() => receivedInput(step.messages, step.messages.length, conversation.id),
					replayed,
					sent,
				);
				if (!unsaved) {
					await this.#setup(this.#unloadConversation());
					this.#conversation = undefined;
					this.#ledger = undefined;
					throw new Error(
						"Antigravity CLI cannot continue its conversation on another account: another session moved it on",
					);
				}
				await this.#setup(this.#configure(step.model, step.effort));
				break;
			} catch (error) {
				const failure = mapAgyError(error, step.accountHome);
				if (this.#step !== step || !(failure instanceof ProviderHttpError) || failure.status !== 401) throw failure;
				const next = await this.#nextAccountHome(step, failure);
				if (next === undefined) throw exhausted;
				step.accountHome = next;
			}
		}
		for (const blocks of inputPrompts([], unsaved ?? [])) await this.#send(step, blocks);
		if (!this.#turn) this.#prompt([{ type: "text", text: CONTINUE_PROMPT }]);
	}

	#nextAccountHome(step: ActiveStep, error: Error): Promise<string | undefined> {
		return Promise.race([Promise.resolve(step.nextAccountHome?.(error)), step.interrupted.promise]);
	}

	#turnEnded(turn: Turn, response: PromptResponse): void {
		if (this.#turn !== turn || turn.cancelling) return;
		if (this.#bridge) {
			this.#bridge.ended = response;
			return;
		}
		this.#turn = undefined;
		this.#closeReply();
		const step = this.#step;
		if (!step || step.writer.done || this.#pending) {
			this.#fail(new Error("Antigravity CLI ended a turn while its tool was still parked"));
			return;
		}
		if (response.stopReason === "cancelled") {
			this.#fail(new Error("Antigravity CLI cancelled the request"));
			return;
		}
		const writer = step.writer;
		// A warning still withheld followed agy's last model reply: agy wrote it.
		const notice = this.#held && finalNotice(this.#held.text);
		if (notice && isQuotaHead(notice)) {
			this.#held = undefined;
			this.#rateLimited(notice);
			return;
		}
		if (notice) {
			this.#held = undefined;
			this.#afterFailedTurn(step, notice);
			return;
		}
		this.#releaseHeld(writer);
		if (!hasOutput(writer)) {
			this.#fail(new Error("Antigravity CLI ended the request without a usable response"));
			return;
		}
		this.#settleNative(step, "running");
		this.#finishStep(
			step,
			turn.conversationId,
			response.stopReason === "max_tokens" ? "length" : "stop",
			response.usage,
		);
	}

	/**
	 * agy ended the turn on its own error, which is no answer from the model. agy's conversation keeps everything up
	 * to the error. A step without output fails as a transient error, so OMP retries the request and the conversation
	 * continues from agy's saved copy. A step with output cannot be retried without repeating it, so the same
	 * conversation continues here after a pause; past the last pause, the error fails the step.
	 */
	#afterFailedTurn(step: ActiveStep, notice: string): void {
		const pauseMs = hasOutput(step.writer) ? FAILED_TURN_PAUSES_MS[step.failedTurns] : undefined;
		if (pauseMs === undefined) {
			this.#fail(failedTurnError(notice));
			return;
		}
		step.failedTurns++;
		logger.warn("Antigravity CLI ended the turn on its own error; the conversation continues after a pause", {
			notice,
			attempt: step.failedTurns,
			pauseMs,
		});
		step.pause = this.#options.schedule(pauseMs, () => {
			step.pause = undefined;
			if (this.#step !== step || step.aborted || step.writer.done || this.#turn) return;
			try {
				this.#prompt([{ type: "text", text: CONTINUE_PROMPT }]);
			} catch (error) {
				this.#fail(error);
			}
		});
	}

	/**
	 * Take over the turn the last step left running at a steer: replay what agy reported in between. When agy ended
	 * that turn meanwhile, new input starts the next turn; without input, the turn's end ends this step.
	 */
	#attach(bridge: Bridge, hasInput: boolean): void {
		this.#bridge = undefined;
		bridge.attached.resolve();
		for (const update of bridge.updates) this.#onUpdate(update);
		const turn = this.#turn;
		if (!bridge.ended || !turn) return;
		if (!hasInput) {
			this.#turnEnded(turn, bridge.ended);
			return;
		}
		this.#turn = undefined;
		this.#closeReply();
	}

	/**
	 * End the step where agy took live input: what agy does next belongs after that input in OMP's transcript, so it
	 * starts the next request's message. A call of the step agy has not finished, such as a background command,
	 * keeps running in agy. The turn runs on, and the bridge holds what agy reports until the next request takes the
	 * turn over.
	 */
	#endStepAtSteer(step: ActiveStep): void {
		const turn = this.#turn;
		if (this.#step !== step || step.writer.done || step.aborted || this.#pending || !turn || turn.cancelling) return;
		this.#releaseHeld(step.writer);
		this.#settleNative(step, "running");
		this.#bridge = { updates: [], offered: step.offered, attached: Promise.withResolvers() };
		this.#bridge.attached.promise.catch(() => undefined);
		this.#finishStep(step, turn.conversationId, "stop");
	}

	/**
	 * Close the step's message with the conversation's state, and record the transcript agy now holds. The usage is
	 * what agy's call log counted since the last step; `turnUsage`, agy's own report of its turn, only without a log.
	 */
	#finishStep(
		step: ActiveStep,
		conversationId: string,
		reason: "stop" | "length" | "toolUse",
		turnUsage?: PromptResponse["usage"],
		pendingToolCallId?: string,
	): void {
		const reading = this.#callUsage?.take();
		step.writer.usage(this.#contextTokens, reading?.usage ?? turnUsage);
		const compacted = step.briefed || reading?.compacted === true;
		const record = this.#record(step, conversationId, compacted);
		const transcript = [...step.messages, step.writer.output];
		step.writer.finish(reason, record);
		this.#ledger = {
			entries: ledgerEntries(transcript),
			pendingToolCallId,
			nativeToolCallIds: nativeIds(step),
			steered: record.steered,
			withheld: record.withheld,
		};
		step.done.resolve();
	}

	/** What a step's message records of the conversation it ran in: a later process resumes it from this. */
	#record(step: ActiveStep, conversationId: string, compacted: boolean): AntigravityCliPayload {
		// A steer agy has not taken yet is not counted: the transcript records it after the step once it is.
		const sent = this.#sentBeforeSteer ?? this.#conversation?.sent;
		return {
			type: "antigravityCli",
			conversationId,
			textBlocks: sent?.count,
			...(sent?.newest && { newestBlocks: [...sent.newest] }),
			...(step.steered.length > 0 && { steered: step.steered.map(messageDigest) }),
			...(step.withheld.length > 0 && { withheld: step.withheld.map(messageDigest) }),
			...(compacted && { compacted: true }),
		};
	}

	/**
	 * End the step with `error` and stop the process. agy's conversation stays in its store: the next request
	 * resumes it through {@link #restore} when the transcript still lines up, rather than starting over.
	 */
	#fail(error: unknown): void {
		this.#ledger = undefined;
		this.#conversation = undefined;
		// No record counts it, and the transcript records it after the step: the saved copy tells whether agy has it.
		this.#tookLate = [];
		this.#closeReply();
		const step = this.#step;
		if (step) {
			this.#settleNative(step, "interrupted");
			step.controller.abort(error);
			step.interrupted.reject(error);
			step.done.reject(error);
		}
		this.#stopProcess();
	}
}

const NOTHING_SENT: SentBlocks = { count: 0, newest: [] };

/** Back-off when the steering source woke but had nothing deliverable yet (input still being prepared). */
const STEER_CLAIM_BACKOFF_MS = 25;
/** Back-off before sending a refused steer again; OMP has answered the permission that crossed it by then. */
const STEER_REFUSED_BACKOFF_MS = 50;

function nativeIds(step: ActiveStep): string[] {
	return [...step.native.values()].map(native => native.call.id);
}

function pauseError(): ProviderDisabledError {
	return new ProviderDisabledError(AGY_PROVIDER, "it is listed in disabledProviders");
}

/** The operator's pause (`disabledProviders`) admits no agy turn, prompt, tool result or process. */
function assertAdmitted(): void {
	if (isProviderDisabled(AGY_PROVIDER)) throw pauseError();
}

/** How often idle processes are checked against agy's sign-in: far below agy's hourly token refresh. */
const SIGN_IN_CHECK_MS = 5_000;

/** Hosts that have started agy; a pause stops every one of them at once, a new sign-in the idle ones. */
const liveHosts = new Set<AgyHost>();
let signInCheck: NodeJS.Timeout | undefined;

function addLiveHost(host: AgyHost): void {
	liveHosts.add(host);
	signInCheck ??= setInterval(() => {
		try {
			for (const live of liveHosts) live.leaveOldAccount();
		} catch (error) {
			// The next step reads the sign-in again and reports what it cannot read.
			logger.warn("Antigravity CLI sign-in check failed", { error: String(error) });
		}
	}, SIGN_IN_CHECK_MS).unref();
}

function removeLiveHost(host: AgyHost): void {
	liveHosts.delete(host);
	if (liveHosts.size > 0) return;
	clearInterval(signInCheck);
	signInCheck = undefined;
}

onDisabledProvidersChange(() => {
	if (!isProviderDisabled(AGY_PROVIDER)) return;
	for (const host of liveHosts) host.close(pauseError());
});

/** Production ACP subprocess. Every resource is closed if spawning or setup throws. */
async function startTransport(options: AgyTransportOptions): Promise<AgyTransport> {
	const binary = await resolveAgyBinary();
	options.signal.throwIfAborted();
	if (!$which("nc")) throw new Error("Antigravity CLI needs nc (netcat) on PATH for its tool bridge");
	// The pause can land during the await above; this is the last check before agy starts.
	assertAdmitted();
	let closeProcess: (() => void) | undefined;
	const bridge = new McpBridge(options.tools, options.onCall, () => closeProcess?.());
	try {
		const child = Bun.spawn(
			[binary, "acp", "--gemini-dir", options.geminiDir, "--ide-mcp-port", String(bridge.port)],
			{
				cwd: options.cwd,
				stdin: "pipe",
				stdout: "pipe",
				stderr: "ignore",
				env: agyLaunchEnv(options.geminiDir),
			},
		);
		let closed = false;
		const close = () => {
			if (closed) return;
			closed = true;
			bridge.close();
			child.kill("SIGKILL");
		};
		closeProcess = close;
		try {
			const input = new WritableStream<Uint8Array>({
				write: async chunk => {
					child.stdin.write(chunk);
					await child.stdin.flush();
				},
				close: async () => {
					await child.stdin.end();
				},
			});
			const connection = new ClientSideConnection(
				() => ({
					requestPermission: options.onPermission,
					sessionUpdate: options.onUpdate,
					unstable_createElicitation: (request, elicitation) =>
						options.onElicitation(request, elicitation?.signal),
				}),
				ndJsonStream(input, child.stdout),
			);
			return { connection, exited: child.exited, close };
		} catch (error) {
			close();
			throw error;
		}
	} catch (error) {
		bridge.close();
		throw error;
	}
}

function thoughtLevel(options: SessionConfigOption[] | null | undefined): string | undefined {
	const option = options?.find(candidate => candidate.id === "thought_level");
	return option?.type === "select" ? option.currentValue : undefined;
}

function modelValues(options: SessionConfigOption[] | null | undefined): string[] | undefined {
	const option = options?.find(candidate => candidate.id === "model");
	return option?.type === "select" ? option.options.map(choice => choice.value) : undefined;
}

/**
 * agy's `model` value for an omp model. Depending on sign-in, agy advertises
 * either bare ids with a separate `thought_level` or only effort-suffixed ids
 * such as `gemini-4-hydrogen-high` (#19638). The bare id is kept when agy offers
 * it; otherwise the requested effort's suffix, then the model's default level's,
 * and the bare id only when agy advertises neither.
 */
function agyModelValue(model: Model, effort: string | undefined, advertised: string[] | undefined): string {
	if (!advertised || advertised.includes(model.id)) return model.id;
	for (const level of [effort, model.thinking?.defaultLevel]) {
		if (level && advertised.includes(`${model.id}-${level}`)) return `${model.id}-${level}`;
	}
	return model.id;
}

/** Project a tool onto MCP `tools/list`; the official CLI owns any provider-specific schema conversion. */
function toMcpTool(tool: Tool): McpToolDefinition {
	const schema: unknown = normalizeSchemaForMCP(toolWireSchema(tool));
	if (!isRecord(schema)) throw new Error(`Invalid schema for Antigravity CLI tool ${tool.name}`);
	return { name: tool.name, description: tool.description, inputSchema: schema };
}

function toMcpOutput(result: ToolResultMessage): McpToolOutput {
	const content = result.content.flatMap(part =>
		part.type === "text" ? [{ type: "text" as const, text: part.text }] : [],
	);
	if (result.content.some(part => part.type === "image")) {
		content.push({
			type: "text",
			text: prompt.render(toolResultImageReferenceTemplate, {
				toolCallId: result.toolCallId,
				toolName: result.toolName,
				isError: result.isError,
			}),
		});
	}
	return {
		content,
		isError: result.isError,
	};
}

function errorOutput(text: string): McpToolOutput {
	return { content: [{ type: "text", text }], isError: true };
}

/**
 * The quota detail of an agy notice matched by `notice`: a RETRY_NOTICE such as
 * "⚠ API error (attempt 7): RESOURCE_EXHAUSTED (code 429): …" or a FINAL_NOTICE such as
 * "⚠ Individual quota reached. … Resets in 124h22m23s.".
 */
function quotaNotice(notice: RegExp, text: string): string | undefined {
	const detail = notice.exec(text)?.[1]?.trim();
	return detail && QUOTA_EXHAUSTED.test(detail) ? detail : undefined;
}

/** The detail of a final `⚠` line, such as "PERMISSION_DENIED (code 403): Verify your account to continue.". */
function finalNotice(text: string): string | undefined {
	return FINAL_NOTICE.exec(text)?.[1]?.trim() || undefined;
}

/**
 * Whether agy's final error is its quota warning, such as "Individual quota reached. … Resets in 124h22m23s.": only
 * one that opens with an official head. Another error, even one that mentions a 429, is no exhausted quota.
 */
function isQuotaHead(notice: string): boolean {
	return TERMINAL_QUOTA_HEADS.some(head => notice.startsWith(head));
}

function hasOutput(writer: StepWriter): boolean {
	return writer.output.content.some(
		block => (block.type === "text" && block.text.trim().length > 0) || block.type === "toolCall",
	);
}

/** agy's own error that ended a turn: transient, since agy keeps the conversation and its errors seen so far cleared. */
function failedTurnError(notice: string): ProviderResponseError {
	return attach(
		new ProviderResponseError(`Antigravity CLI stopped the turn: ${notice}`, {
			provider: AGY_PROVIDER,
			kind: "output",
		}),
		create(Flag.Transient),
	);
}

/** The 429 that lets omp rotate credentials or fall back on an exhausted agy account. */
function rateLimitError(detail: string): ProviderHttpError {
	return new ProviderHttpError(`Antigravity CLI rate limited: ${detail}`, 429, { code: "RESOURCE_EXHAUSTED" });
}

/** True while an unterminated line is a prefix of, or an unfinished, agy retry notice. */
function mayBecomeRetryNotice(line: string): boolean {
	const rest = line.replace(NOTICE_MARK, "");
	if (rest.length < NOTICE_HEAD.length) return NOTICE_HEAD.startsWith(rest);
	return rest.startsWith(NOTICE_HEAD) && NOTICE_ATTEMPT.test(rest.slice(NOTICE_HEAD.length));
}

function emit(writer: StepWriter | undefined, kind: "text" | "thinking", text: string): void {
	if (kind === "text") writer?.text(text);
	else writer?.thinking(text);
}

const MAX_DIAGNOSTIC_ISSUES = 8;
const MAX_DIAGNOSTIC_PATH_SEGMENTS = 8;
const MAX_DIAGNOSTIC_PATH_SEGMENT = 64;
const MAX_DIAGNOSTIC_TOOL_NAME = 128;
const MAX_DIAGNOSTIC_SCHEMA = 8_192;
const MAX_DIAGNOSTIC_MESSAGE = 16_384;

/** Explains rejected arguments with the failing paths and the tool's expected schema. */
export function describeToolArguments(
	tool: McpToolDefinition,
	args: unknown,
	validation?: JsonSchemaValidationResult,
): string {
	const name = tool.name.slice(0, MAX_DIAGNOSTIC_TOOL_NAME);
	const schema = JSON.stringify(tool.inputSchema);
	const boundedSchema =
		schema.length > MAX_DIAGNOSTIC_SCHEMA ? `${schema.slice(0, MAX_DIAGNOSTIC_SCHEMA)}...` : schema;
	let problem: string;
	if (!isRecord(args)) problem = "expected an object";
	else {
		const result = validation ?? validateJsonSchemaValue(tool.inputSchema, args);
		if (result.success) problem = "arguments are valid";
		else {
			const shown = result.issues.slice(0, MAX_DIAGNOSTIC_ISSUES);
			const issues = shown
				.map(issue => {
					const path = issue.path
						.slice(0, MAX_DIAGNOSTIC_PATH_SEGMENTS)
						.map(segment => {
							const text = String(segment);
							return text.length > MAX_DIAGNOSTIC_PATH_SEGMENT
								? `${text.slice(0, MAX_DIAGNOSTIC_PATH_SEGMENT)}...`
								: text;
						})
						.join(".");
					return `${path.length === 0 ? "(root)" : path}: ${issue.message}`;
				})
				.join("; ");
			const remaining = result.issues.length - shown.length;
			problem = remaining > 0 ? `${issues}; and ${remaining} more` : issues;
		}
	}
	const message = `Invalid arguments for tool ${name}: ${problem}. Expected schema: ${boundedSchema}`;
	return message.length > MAX_DIAGNOSTIC_MESSAGE ? `${message.slice(0, MAX_DIAGNOSTIC_MESSAGE)}...` : message;
}

function mapAgyError(error: unknown, accountHome: string): Error {
	if (error instanceof RequestError && /not logged in|unauthenticated|authentication required/i.test(error.message)) {
		const added = path.dirname(accountHome) === agyAccountsDir();
		return new ProviderHttpError(
			added
				? `Antigravity CLI is not signed in to ${path.basename(accountHome)}. Add that account again with /login antigravity-cli.`
				: `Antigravity CLI is not signed in. ${agySignInHint()}`,
			401,
		);
	}
	return error instanceof Error ? error : new Error(String(error));
}

function scheduleTimer(delayMs: number, callback: () => void): AgyTimer {
	const timer = setTimeout(callback, delayMs);
	return { cancel: () => clearTimeout(timer) };
}

async function withTimeout<T>(operation: Promise<T>, ms: number, message: string, schedule: AgyScheduler): Promise<T> {
	const timeout = Promise.withResolvers<never>();
	const timer = schedule(ms, () => timeout.reject(new Error(message)));
	try {
		return await Promise.race([operation, timeout.promise]);
	} finally {
		timer.cancel();
	}
}
