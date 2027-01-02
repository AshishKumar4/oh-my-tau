/**
 * RPC protocol types for headless operation.
 *
 * Commands are sent as JSON lines on stdin.
 * Responses and events are emitted as JSON lines on stdout.
 */
import type { HtmlForm } from "../../tools/html-form/parse";
import type { AgentMessage, AgentToolResult, ThinkingLevel, ToolLoadMode } from "@oh-my-pi/pi-agent-core";
import type { CompactionResult } from "@oh-my-pi/pi-agent-core/compaction";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	Effort,
	ImageContent,
	Model,
	TextContent,
	ThinkingContent,
	ToolExample,
} from "@oh-my-pi/pi-ai";
import type { BashResult } from "../../exec/bash-executor";
import type { ContextUsage } from "../../extensibility/extensions/types";
import type { AgentSessionEvent, SessionStats } from "../../session/agent-session";
import type { WireSessionEvent } from "../../session/loop-end-wire";
import type { SessionLeaseReport } from "../../session/session-storage";
import type { RestoredQueuedMessage } from "../../session/agent-session-types";
import type { CacheWarmingMode } from "../../session/cache-warmer";
import type { FileEntry, SessionEntry, SessionTreeNode } from "../../session/session-entries";
import type { UsageLimitState } from "../../session/usage-limit";
import type { Pin } from "../../session/pin-board";
import type { AvailableSlashCommandSource } from "../../slash-commands/available-commands";
import type { ConfiguredThinkingLevel } from "../../utils/render-utils";
import type { AgentProgress } from "../../task/task-details";
import type { RpcModelPickerResult } from "./rpc-model-picker";
import type { SupervisorSayPasses } from "./wire/rpc-wire.generated";
import type { SubagentEventPayload, SubagentLifecyclePayload, SubagentProgressPayload } from "../../task";
import type { TodoPhase } from "../../tools/details/todo";
import type { LogoutAccount } from "../view-model/overlays/logout-account-selector";
import type { LivePhase } from "../view-model/apps/live-visualizer";
import type { RpcMessagesPage } from "./rpc-messages";
import type { GoalModeState } from "../../goals/state";
import type { RpcGoalOp, RpcGoalResult } from "./rpc-goal";
import type { BtwHistoryRecord } from "../../session/btw-history";

// ============================================================================
// RPC Commands (stdin)
// ============================================================================

/**
 * `set_event_filter` projection: `"full"` keeps both accumulated snapshots in `message_update`, `"delta"` replaces them
 * with the block a start event opens or an end event closes (see {@link RpcDeltaAssistantMessageEvent}).
 */
export type RpcMessageUpdates = "full" | "delta";

export type RpcCommand =
	// Protocol
	| { id?: string; type: "negotiate_protocol"; protocolVersion: number }

	// Prompting
	| {
			id?: string;
			type: "prompt";
			message: string;
			images?: ImageContent[];
			streamingBehavior?: "steer" | "followUp";
			/** Refused in any other session: the client's view of it can be older than the last session change. */
			sessionId?: string;
			/** The client's id of this message, sent with every try: the session takes it once. */
			submission?: string;
	  }
	| { id?: string; type: "steer"; message: string; images?: ImageContent[]; submission?: string }
	| { id?: string; type: "follow_up"; message: string; images?: ImageContent[]; submission?: string }
	| { id?: string; type: "supervise_assign"; supervisor: string; conversation: string; prior: string | null }
	| { id?: string; type: "supervise_release"; supervisor: string; conversation: string; token: string }
	| {
			id?: string;
			type: "supervise_own";
			supervisor: string;
			conversation: string;
			owned: boolean;
			prior: string | null;
	  }
	| {
			id?: string;
			type: "supervisor_say";
			supervisor: string;
			token: string;
			conversation: string;
			read?: string;
			item?: string;
			message: string;
			submission: string;
	  }
	| {
			id?: string;
			type: "edit_queued_message";
			submission: string;
			message: string;
			/** Its pictures from now on: absent keeps those it has, `[]` removes them. */
			images?: ImageContent[];
	  }
	| { id?: string; type: "remove_queued_message"; message: string; queue: "steering" | "followUp" }
	| { id?: string; type: "remove_waiting_message"; submission: string }
	| { id?: string; type: "promote_queued_message"; message: string }
	| { id?: string; type: "abort" }
	| { id?: string; type: "abort_and_prompt"; message: string; images?: ImageContent[] }
	| { id?: string; type: "abort_and_restore_queue" }
	| { id?: string; type: "abort_and_deliver_queue" }
	| { id?: string; type: "resume" }
	| { id?: string; type: "new_session"; parentSession?: string; sessionId?: string }
	| { id?: string; type: "clear_context" }
	| {
			id?: string;
			type: "open_session";
			sessionDir?: string;
			sessionId?: string;
			provider?: string;
			modelId?: string;
	  }

	// State
	| { id?: string; type: "get_state" }
	| { id?: string; type: "get_status" }
	| { id?: string; type: "set_fast_mode"; enabled: boolean }
	| { id?: string; type: "set_slow_mode"; enabled: boolean }
	| {
			id?: string;
			type: "goal";
			op: RpcGoalOp;
			objective?: string;
			token_budget?: number;
	  }
	| { id?: string; type: "set_ask_dialog"; enabled: boolean }
	| { id?: string; type: "set_form_dialog"; format: RpcFormFormat }
	| { id?: string; type: "get_available_commands" }
	| { id?: string; type: "get_entries"; since?: string }
	| {
			id?: string;
			type: "get_history_page";
			before?: string;
			limit?: number;
			compact?: boolean;
			tallies?: boolean;
			from?: string;
			to?: string;
	  }
	| { id?: string; type: "get_entry"; entryId: string; pictures?: number }
	| { id?: string; type: "follow"; after?: string; limit?: number; early?: boolean; tallies?: boolean }
	| { id?: string; type: "get_tree" }
	| { id?: string; type: "set_todos"; phases: TodoPhase[] }
	| { id?: string; type: "set_host_tools"; tools: RpcHostToolDefinition[] }
	| { id?: string; type: "set_host_uri_schemes"; schemes: RpcHostUriSchemeDefinition[] }
	| { id?: string; type: "set_subagent_subscription"; level: RpcSubagentSubscriptionLevel }
	| { id?: string; type: "set_event_filter"; events: string[] | null; messageUpdates?: RpcMessageUpdates }
	| { id?: string; type: "get_subagents" }
	| {
			id?: string;
			type: "get_subagent_messages";
			subagentId?: string;
			sessionFile?: string;
			fromByte?: number;
			compact?: boolean;
	  }
	| { id?: string; type: "cancel_subagent"; subagentId: string }
	| { id?: string; type: "steer_subagent"; subagentId: string; message: string }
	// Live voice (GPT live bound to this session)
	| { id?: string; type: "live_start"; voice?: string; instructions?: string }
	| { id?: string; type: "live_connect"; sdpOffer: string; voice?: string; instructions?: string }
	| { id?: string; type: "live_stop" }
	| { id?: string; type: "live_mute"; muted?: boolean }

	// Draft-only speech-to-text
	| { id?: string; type: "dictation_start"; captureId: string }
	| { id?: string; type: "dictation_stop" }

	// Model
	| {
			id?: string;
			type: "set_model";
			provider: string;
			modelId: string;
			thinkingLevel?: ConfiguredThinkingLevel;
			role?: string;
	  }
	| { id?: string; type: "cycle_model" }
	| { id?: string; type: "get_available_models" }
	| { id?: string; type: "get_model_picker"; query?: string; limit?: number }

	// Thinking
	| { id?: string; type: "set_thinking_level"; level: ConfiguredThinkingLevel }
	| { id?: string; type: "cycle_thinking_level" }
	| { id?: string; type: "get_available_thinking_levels" }

	// Queue modes
	| { id?: string; type: "set_steering_mode"; mode: "all" | "one-at-a-time" }
	| { id?: string; type: "set_follow_up_mode"; mode: "all" | "one-at-a-time" }
	| { id?: string; type: "set_interrupt_mode"; mode: "immediate" | "wait" }

	// Compaction
	| { id?: string; type: "compact"; customInstructions?: string }
	| { id?: string; type: "set_auto_compaction"; enabled: boolean }

	// Cache warming
	| { id?: string; type: "set_cache_warming"; mode: CacheWarmingMode }

	// Retry
	| { id?: string; type: "set_auto_retry"; enabled: boolean }
	| { id?: string; type: "abort_retry" }

	// Bash
	| { id?: string; type: "bash"; command: string; excludeFromContext?: boolean }
	| { id?: string; type: "abort_bash" }

	// Session
	| { id?: string; type: "get_session_stats" }
	| { id?: string; type: "get_session_lease"; sessionIds: string[] }
	| { id?: string; type: "export_html"; outputPath?: string }
	| {
			id?: string;
			type: "switch_session";
			sessionPath?: string;
			sessionId?: string;
			provider?: string;
			modelId?: string;
	  }
	| { id?: string; type: "branch"; entryId: string }
	| { id?: string; type: "fork"; entryId?: string }
	| { id?: string; type: "navigate_tree"; entryId: string; summarize?: boolean; customInstructions?: string }
	| { id?: string; type: "abort_branch_summary" }
	| { id?: string; type: "set_label"; entryId: string; label?: string }
	| { id?: string; type: "get_branch_messages" }
	| { id?: string; type: "get_last_assistant_text" }
	| { id?: string; type: "set_session_name"; name: string }
	| { id?: string; type: "name_session"; name: string; sessionId?: string }
	| { id?: string; type: "handoff"; customInstructions?: string }

	// Messages
	| { id?: string; type: "get_messages" }
	| { id?: string; type: "get_messages_page"; cursor?: string; limit?: number }

	// Login
	| { id?: string; type: "get_login_providers" }
	| { id?: string; type: "login"; providerId: string }
	| { id?: string; type: "get_logout_accounts"; providerId: string }
	| { id?: string; type: "logout"; providerId: string; credentialId: number }

	// Word prediction (composer ghost text); `cursor` is a UTF-16 offset into `text`
	| { id?: string; type: "predict_word"; text: string; cursor: number }
	| {
			id?: string;
			type: "predict_word_feedback";
			text: string;
			cursor: number;
			suggestion: string;
			accepted: boolean;
	  }

	// Side questions (/btw); answers stream as `btw_delta` / `btw_record` frames
	| { id?: string; type: "btw"; question: string; recordId?: string; inject?: boolean }
	| { id?: string; type: "btw_cancel"; recordId?: string }
	| { id?: string; type: "get_btw_history" };

// ============================================================================
// RPC State
// ============================================================================

/** A subagent of a followed session. */
export interface RpcFollowAgent {
	id: string;
	/** Kind of agent, such as `expert`. */
	name: string;
	task?: string;
	status: RpcSubagentSnapshot["status"];
	/** What it does now, and with which tool. */
	doing?: string;
	tool?: string;
	/** The call that started it. */
	call?: string;
	model?: string;
	/** Epoch ms. */
	startedAt?: number;
	/** Once it ended. */
	seconds?: number;
	cost?: number;
	/** Tool calls so far. */
	tools?: number;
	/** Percent of its context in use. */
	contextPercent?: number;
}

/** What a phone shows of a session around its transcript; a field without a value is absent. */
export interface RpcFollowStatus {
	sessionId?: string;
	title?: string;
	/** Where it works now: a `/move` changes it. */
	cwd?: string;
	model?: { provider: string; id: string; name: string };
	thinkingLevel?: ConfiguredThinkingLevel;
	thinkingLevels?: ConfiguredThinkingLevel[];
	fastMode?: boolean;
	working?: boolean;
	compacting?: boolean;
	contextWindow?: number;
	/** Rounded, so that it changes seldom. */
	contextPercent?: number;
	/** Prompt tokens read from the cache over the session, in percent to two places: the status line's `cache_hit`. */
	cacheHitPercent?: number;
	steering?: string[];
	followUp?: string[];
	todos?: TodoPhase[];
	goal?: { objective: string; status: GoalModeState["goal"]["status"] };
	/**
	 * Every running agent and the last ones that ended. For an `early` follow through `omp remote`, a status frame
	 * holds only those that changed or came, by `id`; a snapshot holds them whole.
	 */
	agents?: RpcFollowAgent[];
	/** For an `early` follow through `omp remote`: the ids of agents a status frame drops from the list. */
	agentsGone?: string[];
	/**
	 * How many background commands of its agents run: bash, eval and monitor jobs. Its agents are {@link agents}; named
	 * services, which never end, are none. Older builds omit it.
	 */
	jobs?: number;
	usageLimit?: RpcSessionState["usageLimit"];
	/** US dollars, to the cent. */
	cost?: number;
	/** The provider failed and is asked again at `at`, epoch ms. */
	retry?: { attempt: number; of: number; at: number; error: string };
	/** What the session took and that is not in the conversation yet, in order; always there once it knows submissions. */
	taken?: RpcTakenMessage[];
	/** Every message waiting for the agent, once, in the order it takes them, with its number where it has one. */
	waiting?: RpcWaitingMessage[];
	/** `omp remote`, for an `early` follow: the session is yet to answer, and this is what the PC knows of it. */
	asking?: boolean;
	/**
	 * Of another agent's session, the controls it answers: of `compact`, `fork`, `steer_subagent`, `cancel_subagent`,
	 * `mode`. Omoi Agent's sessions, which answer all of theirs, tell none.
	 */
	can?: string[];
	mode?: RpcAgentMode;
	/**
	 * From `omp remote`: what the user pinned for the agent and every subagent of the session (`/keep`), in the order
	 * pinned, as the file beside its transcript holds it; absent when nothing is.
	 */
	pins?: Pin[];
	/** Of another agent's session: why its program does not run now, nor take a message; absent while it does. */
	problem?: string;
}

/** How a session of another agent than Omoi Agent lets it work. */
export interface RpcAgentMode {
	/** `yolo` allows everything without asking; `ask` puts each permission the agent asks for to the user. */
	approval: "yolo" | "ask";
	/** The agent plans and changes nothing. */
	plan: boolean;
}

/** The answer to a message: `agentInvoked: false` for a command done at once; `cancelled` for a numbered one not taken. */
export interface RpcPromptAck {
	agentInvoked?: boolean;
	/** A numbered message that an interrupt or a session change sent after it reached first: never taken. */
	cancelled?: boolean;
}

/** A message a session took, by the client's id of it, and a label: its first line, cut short; empty for images alone. */
export interface RpcTakenMessage {
	submission: string;
	text: string;
}

/** A message waiting for the agent, as `status.waiting` lists it. */
export interface RpcWaitingMessage {
	/** A label, as `taken` has: its first line, of 200 characters at most. */
	text: string;
	kind: "steering" | "followUp";
	/** The client's number of it; absent for one typed in the terminal or sent without one. */
	submission?: string;
}

/** Where a followed session stands: all a client needs to draw it. */
export interface RpcFollowSnapshot {
	/** Compact entries, oldest first: those after the one the client named, or the newest ones. */
	entries: object[];
	/** The client's own entries are not part of this conversation: replace them. */
	reset: boolean;
	/** Older entries precede the first one. */
	hasMore: boolean;
	/** What to name as `after` when that is not the last entry. */
	leaf?: string;
	status: RpcFollowStatus;
	/** The reply being written: the `live` frames that told of it so far, or of its end when it is long. */
	reply?: Extract<RpcFollowFrame, { type: "live" }>[];
	/**
	 * `omp remote`, for an `early` follow: from here on a status frame's `agents` holds only the agents that changed
	 * or came, by `id`, and `agentsGone` the ids that left; this snapshot holds them whole.
	 */
	agentChanges?: boolean;
}

/** Unasked frames of a followed session. */
export type RpcFollowFrame =
	/** Another conversation is on screen now, or this one was rewound. */
	| { type: "snapshot"; snapshot: RpcFollowSnapshot }
	/** A saved entry, compact. An assistant message replaces the live text. */
	| { type: "entry"; entry: object }
	/** Fields of the status that changed; null for one that is gone. */
	| { type: "status"; status: Record<string, unknown> }
	/** The reply being written: what it does now (`start` clears it), or text or thinking to append to that. */
	| {
			type: "live";
			text?: string;
			thinking?: string;
			phase?: RpcReplyPhase;
			tool?: string;
			/** What the call being written is for. */
			intent?: string;
			/** The end of the code or text it has so far. */
			code?: string;
			lines?: number;
	  }
	/** Something to know that no entry keeps. */
	| Extract<AgentSessionEvent, { type: "notice" }>
	/** A running tool call: the end of its output so far, or its end. */
	| { type: "tool"; toolCallId: string; output?: string; done?: boolean; isError?: boolean };

export type RpcReplyPhase = "start" | "thinking" | "text" | "tool" | "end";

/** {@link RpcSessionState} without the prompt and tool schemas, which make up most of it. */
export type RpcSessionStatus = Omit<RpcSessionState, "systemPrompt" | "dumpTools">;

export interface RpcSessionState {
	model?: Model;
	thinkingLevel: ThinkingLevel | undefined;
	/** The user's thinking selector: `auto` while auto mode picks the effort. */
	configuredThinkingLevel?: ConfiguredThinkingLevel;
	/** Selectors the active model accepts: `off`, `auto`, then its efforts. */
	thinkingLevels?: ConfiguredThinkingLevel[];
	isStreaming: boolean;
	isCompacting: boolean;
	steeringMode: "all" | "one-at-a-time";
	followUpMode: "all" | "one-at-a-time";
	interruptMode: "immediate" | "wait";
	sessionFile?: string;
	sessionId: string;
	sessionName?: string;
	/** Where the session works now; older sessions leave it out. */
	cwd?: string;
	autoCompactionEnabled: boolean;
	fastModeEnabled: boolean;
	fastModeActive: boolean;
	/** `/slow` applies to the active model (flex tier on OpenAI/Google, low priority on Claude subscriptions). */
	slowModeSupported: boolean;
	/** `/slow` is on for the active model; always `false` when `slowModeSupported` is `false`. */
	slowModeEnabled: boolean;
	/**
	 * Where the active model's `/slow` lives: `global` (persisted config shared by every
	 * session, e.g. Claude low priority) or `session` (this session's flex tier). Absent when unsupported.
	 */
	slowModeScope?: "session" | "global";
	/** Usage-limit stage of the active model's account; absent outside wrap-up and low priority. */
	usageLimit?: UsageLimitState;
	tokensPerSecond: number | null;
	messageCount: number;
	queuedMessageCount: number;
	/** Background jobs, their deliveries, child agents or queued peer messages can still wake the session. */
	hasPendingAsyncWork: boolean;
	/** Same predicate as `session_settled`: idle with nothing queued or pending. */
	isSettled: boolean;
	/** Displayable queue-chip text for pending user-authored messages, mirroring
	 *  `AgentSession.getQueuedMessages()`. Render the queue from this snapshot
	 *  (and the `queue_update` event) instead of tracking chips independently.
	 *  Input the agent already took leads its list until the transcript records
	 *  it; `liveSteered` counts the leading `steering` entries among it (live
	 *  steering inside the streaming response, or steering on its way into the
	 *  next request), which `remove_queued_message` cannot reach. */
	queuedMessages: { steering: string[]; followUp: string[]; liveSteered: number };
	todoPhases: TodoPhase[];
	/** For session dump / export (plain-text parity with /dump). */
	systemPrompt?: string[];
	dumpTools?: Array<{ name: string; description: string; parameters: unknown; examples?: readonly ToolExample[] }>;
	/** Current context window usage. */
	contextUsage?: ContextUsage;
	/** Current goal-mode state; `null` when the session has no goal. */
	goal: GoalModeState | null;
}

export interface RpcAvailableSlashCommand {
	name: string;
	aliases?: string[];
	description?: string;
	input?: { hint?: string };
	subcommands?: Array<{ name: string; description?: string; usage?: string }>;
	source: AvailableSlashCommandSource;
}

export interface RpcAvailableCommandsUpdateFrame {
	type: "available_commands_update";
	commands: RpcAvailableSlashCommand[];
}

/** How a prompt's work ended, as reported by its {@link RpcPromptResultFrame}. */
export type RpcPromptStatus = "completed" | "aborted" | "error";

/**
 * Failure detail for a `prompt_result` with `status: "error"`. `message` is the
 * provider's error text without OMP-local diagnostics (e.g. request dump paths).
 */
export interface RpcPromptError {
	message: string;
	provider?: string;
	model?: string;
	/** HTTP status reported by the provider, when the failure came from a request. */
	httpStatus?: number;
	/** The failure is classified transient: resubmitting later may succeed. OMP's own retries are already exhausted. */
	retryable: boolean;
	/** `cost_cap`: the session reached `session.maxCost` (`--max-cost`) and omp did not send the next request. */
	code?: "cost_cap";
}

/**
 * Terminal frame emitted exactly once per accepted `prompt`/`abort_and_prompt`,
 * after all work the prompt caused has settled. Correlate on `id`.
 */
export interface RpcPromptResultFrame {
	type: "prompt_result";
	id?: string;
	/** False when the prompt completed locally (slash command) or failed before reaching the agent. */
	agentInvoked: boolean;
	status: RpcPromptStatus;
	error?: RpcPromptError;
	/**
	 * The agent yielded and nothing will wake the session again: no run is live and no
	 * queued message or background job (async bash/task/eval) will inject a follow-up.
	 * When false, a {@link RpcSessionSettledFrame} follows once that work is done.
	 */
	sessionSettled: boolean;
}

/**
 * Emitted when the session goes quiet after agent activity: the last run yielded
 * and no background work remains that could inject messages and wake it again.
 * Distinct from a terminal `agent_end`, which only means one run yielded.
 */
export interface RpcSessionSettledFrame {
	type: "session_settled";
}

// ============================================================================
// Live Voice Frames (stdout, unsolicited; not session events, so `set_event_filter` never drops them)
// ============================================================================

/** Live session phase change. */
export interface RpcLivePhaseFrame {
	type: "live_phase";
	phase: LivePhase;
}

/** Microphone/speaker RMS in [0, 1], at most one frame per 100 ms carrying the latest values. */
export interface RpcLiveLevelsFrame {
	type: "live_levels";
	input: number;
	output: number;
}

/** Incremental (`final: false`) or final transcript of one realtime turn; coalesce on `role` + `turn`. */
export interface RpcLiveTranscriptFrame {
	type: "live_transcript";
	role: "user" | "assistant";
	turn: number;
	text: string;
	final: boolean;
}

/** Emitted exactly once per live session when it has ended; `error` carries the failure cause. */
export interface RpcLiveEndFrame {
	type: "live_end";
	error?: string;
}

export type RpcLiveFrame = RpcLivePhaseFrame | RpcLiveLevelsFrame | RpcLiveTranscriptFrame | RpcLiveEndFrame;

/** Draft-only dictation frames bypass the session event filter. */
export interface RpcDictationStateFrame {
	type: "dictation_state";
	captureId: string;
	state: "starting" | "recording" | "transcribing";
}

/** Full accumulated preview, replacing the previous preview for this capture. */
export interface RpcDictationTranscriptFrame {
	type: "dictation_transcript";
	captureId: string;
	text: string;
}

/** Exactly one terminal frame per capture, including any failure. */
export interface RpcDictationEndFrame {
	type: "dictation_end";
	captureId: string;
	text: string;
	error?: string;
}

export type RpcDictationFrame = RpcDictationStateFrame | RpcDictationTranscriptFrame | RpcDictationEndFrame;

/** `open_session` result: `resumed` is false when a fresh session was started in the directory. */
export interface RpcOpenSessionResult {
	cancelled: boolean;
	resumed: boolean;
	sessionId: string;
	sessionFile?: string;
}

/** `navigate_tree` result. */
export interface RpcNavigateTreeResult {
	cancelled: boolean;
	/** Only ever `true`: `abort_branch_summary` stopped the summary; nothing moved. */
	aborted?: boolean;
	/** The target was a user message: its text, for the editor (the leaf moved to its parent). */
	editorText?: string;
}

/** `remove_queued_message` result. */
export interface RpcRemoveQueuedMessageResult {
	removed: boolean;
	/** The removed message's images, so the client can restore them with its text. */
	images?: ImageContent[];
	/** Set when the images exceeded the transport limit and were omitted; the removal still happened. */
	imagesDropped?: true;
}

/** `abort_and_restore_queue` result: the user-authored queued input withdrawn before the abort, oldest first. */
export interface RpcAbortAndRestoreQueueResult {
	steering: RestoredQueuedMessage[];
	followUp: RestoredQueuedMessage[];
	/** Set when the full result exceeded the transport limit and every entry's `images` was omitted. */
	imagesDropped?: true;
	/** Set when even the text-only result exceeded the limit: only an oldest-first prefix is listed. */
	truncated?: true;
}

export interface RpcReadyFrame {
	type: "ready";
	protocolVersion: 1;
	supportedProtocolVersions: [1, 2];
	maxFrameBytes: number;
	maxReassembledFrameBytes: number;
	/** `bash` accepts `excludeFromContext`; older runtimes omit this capability. Require exactly `true`. */
	supportsBashExcludeFromContext?: boolean;
	/** `supervise_assign`, `supervise_release` and `supervisor_say` are served (a terminal session's socket). Require exactly `true`. */
	supportsSupervision?: boolean;
	/**
	 * `edit_queued_message` changes a waiting numbered message: a terminal session's own socket says so; absent where
	 * the command is refused (`omp --mode rpc`) or unknown (an older session). Require exactly `true`.
	 */
	supportsEditQueuedMessage?: boolean;
	/**
	 * `remove_waiting_message` removes a waiting numbered message: a terminal session's own socket says so; absent where
	 * the command is refused (`omp --mode rpc`) or unknown. Require exactly `true`.
	 */
	supportsRemoveWaitingMessage?: boolean;
	/** `name_session` names it live: a terminal session's own socket says so. Require exactly `true`. */
	supportsNaming?: boolean;
}

export interface RpcChunkFrame {
	type: "rpc_chunk";
	chunkId: string;
	index: number;
	count: number;
	byteLength: number;
	data: string;
}

export interface RpcHandoffResult {
	savedPath?: string;
}

export type RpcSubagentSubscriptionLevel = "off" | "progress" | "events";

export interface RpcSubagentSnapshot {
	id: string;
	index: number;
	agent: string;
	agentSource: AgentProgress["agentSource"];
	description?: string;
	status: AgentProgress["status"];
	task?: string;
	assignment?: string;
	sessionFile?: string;
	lastUpdate: number;
	progress?: AgentProgress;
	parentToolCallId?: string;
}

export interface RpcSubagentMessagesResult {
	sessionFile: string;
	fromByte: number;
	nextByte: number;
	reset: boolean;
	entries: FileEntry[];
	messages: AgentMessage[];
}

// ============================================================================
// RPC Responses (stdout)
// ============================================================================

// Success responses with data
export type RpcResponse =
	// Protocol
	| {
			id?: string;
			type: "response";
			command: "negotiate_protocol";
			success: true;
			data: { protocolVersion: 2 };
	  }

	// Prompting (async - events follow)
	| { id?: string; type: "response"; command: "prompt"; success: true; data?: RpcPromptAck }
	| { id?: string; type: "response"; command: "steer"; success: true; data?: RpcPromptAck }
	| { id?: string; type: "response"; command: "follow_up"; success: true; data?: RpcPromptAck }
	| { id?: string; type: "response"; command: "edit_queued_message"; success: true; data: { edited: boolean } }
	| {
			id?: string;
			type: "response";
			command: "remove_queued_message";
			success: true;
			data: RpcRemoveQueuedMessageResult;
	  }
	| {
			id?: string;
			type: "response";
			command: "remove_waiting_message";
			success: true;
			data: RpcRemoveQueuedMessageResult;
	  }
	| { id?: string; type: "response"; command: "promote_queued_message"; success: true; data: { promoted: boolean } }
	| { id?: string; type: "response"; command: "abort"; success: true }
	| { id?: string; type: "response"; command: "abort_and_prompt"; success: true }
	| {
			id?: string;
			type: "response";
			command: "abort_and_restore_queue";
			success: true;
			data: RpcAbortAndRestoreQueueResult;
	  }
	| { id?: string; type: "response"; command: "abort_and_deliver_queue"; success: true; data: { aborted: boolean } }
	| { id?: string; type: "response"; command: "resume"; success: true }
	| { id?: string; type: "response"; command: "new_session"; success: true; data: { cancelled: boolean } }
	| { id?: string; type: "response"; command: "clear_context"; success: true; data: { droppedCount: number } }
	| { id?: string; type: "response"; command: "open_session"; success: true; data: RpcOpenSessionResult }

	// State
	| { id?: string; type: "response"; command: "get_state"; success: true; data: RpcSessionState }
	| { id?: string; type: "response"; command: "get_status"; success: true; data: RpcSessionStatus }
	| {
			id?: string;
			type: "response";
			command: "set_fast_mode";
			success: true;
			data: { enabled: boolean; active: boolean };
	  }
	| { id?: string; type: "response"; command: "set_slow_mode"; success: true; data: { enabled: boolean } }
	| { id?: string; type: "response"; command: "goal"; success: true; data: RpcGoalResult }
	| { id?: string; type: "response"; command: "set_ask_dialog"; success: true; data: { enabled: boolean } }
	| { id?: string; type: "response"; command: "set_form_dialog"; success: true; data: { format: RpcFormFormat } }
	| {
			id?: string;
			type: "response";
			command: "get_available_commands";
			success: true;
			data: { commands: RpcAvailableSlashCommand[] };
	  }
	| {
			id?: string;
			type: "response";
			command: "get_entries";
			success: true;
			data: { entries: SessionEntry[]; leafId: string | null };
	  }
	| {
			id?: string;
			type: "response";
			command: "get_history_page";
			success: true;
			data: { entries: object[]; leafId: string | null; hasMore: boolean };
	  }
	| { id?: string; type: "response"; command: "get_entry"; success: true; data: { entry: object } }
	| { id?: string; type: "response"; command: "follow"; success: true; data: RpcFollowSnapshot }
	| {
			id?: string;
			type: "response";
			command: "supervise_assign";
			success: true;
			data: { token: string; since: number };
	  }
	| { id?: string; type: "response"; command: "supervise_release"; success: true }
	| { id?: string; type: "response"; command: "supervise_own"; success: true }
	| {
			id?: string;
			type: "response";
			command: "supervisor_say";
			success: true;
			/** `{}` when let in; why not and how that passes when refused. */
			data: { refused?: string; passes?: SupervisorSayPasses };
	  }
	| {
			id?: string;
			type: "response";
			command: "get_tree";
			success: true;
			data: { tree: SessionTreeNode[]; leafId: string | null };
	  }
	| { id?: string; type: "response"; command: "set_todos"; success: true; data: { todoPhases: TodoPhase[] } }
	| { id?: string; type: "response"; command: "set_host_tools"; success: true; data: { toolNames: string[] } }
	| { id?: string; type: "response"; command: "set_host_uri_schemes"; success: true; data: { schemes: string[] } }
	| {
			id?: string;
			type: "response";
			command: "set_event_filter";
			success: true;
			data: { events: string[] | null; messageUpdates: RpcMessageUpdates };
	  }
	| {
			id?: string;
			type: "response";
			command: "set_subagent_subscription";
			success: true;
			data: { level: RpcSubagentSubscriptionLevel };
	  }
	| {
			id?: string;
			type: "response";
			command: "get_subagents";
			success: true;
			data: { subagents: RpcSubagentSnapshot[] };
	  }
	| {
			id?: string;
			type: "response";
			command: "get_subagent_messages";
			success: true;
			data: RpcSubagentMessagesResult;
	  }
	| {
			id?: string;
			type: "response";
			command: "cancel_subagent";
			success: true;
			data: { cancelled: boolean };
	  }
	| { id?: string; type: "response"; command: "steer_subagent"; success: true }

	// Model
	| {
			id?: string;
			type: "response";
			command: "set_model";
			success: true;
			data: Model;
	  }
	| {
			id?: string;
			type: "response";
			command: "cycle_model";
			success: true;
			data: { model: Model; thinkingLevel: ThinkingLevel | undefined; isScoped: boolean } | null;
	  }
	| {
			id?: string;
			type: "response";
			command: "get_available_models";
			success: true;
			data: { models: Model[] };
	  }
	| {
			id?: string;
			type: "response";
			command: "get_model_picker";
			success: true;
			data: RpcModelPickerResult;
	  }

	// Thinking
	| { id?: string; type: "response"; command: "set_thinking_level"; success: true }
	| {
			id?: string;
			type: "response";
			command: "cycle_thinking_level";
			success: true;
			data: { level: Effort } | null;
	  }
	| {
			id?: string;
			type: "response";
			command: "get_available_thinking_levels";
			success: true;
			data: { levels: ThinkingLevel[] };
	  }

	// Queue modes
	| { id?: string; type: "response"; command: "set_steering_mode"; success: true }
	| { id?: string; type: "response"; command: "set_follow_up_mode"; success: true }
	| { id?: string; type: "response"; command: "set_interrupt_mode"; success: true }

	// Compaction
	| { id?: string; type: "response"; command: "compact"; success: true; data: CompactionResult | null }
	| { id?: string; type: "response"; command: "set_auto_compaction"; success: true }

	// Cache warming
	| { id?: string; type: "response"; command: "set_cache_warming"; success: true; data: { mode: CacheWarmingMode } }

	// Retry
	| { id?: string; type: "response"; command: "set_auto_retry"; success: true }
	| { id?: string; type: "response"; command: "abort_retry"; success: true }

	// Bash
	| { id?: string; type: "response"; command: "bash"; success: true; data: BashResult }
	| { id?: string; type: "response"; command: "abort_bash"; success: true }

	// Session
	| { id?: string; type: "response"; command: "get_session_stats"; success: true; data: SessionStats }
	| { id?: string; type: "response"; command: "get_session_lease"; success: true; data: SessionLeaseReport }
	| { id?: string; type: "response"; command: "export_html"; success: true; data: { path: string } }
	| { id?: string; type: "response"; command: "switch_session"; success: true; data: { cancelled: boolean } }
	| { id?: string; type: "response"; command: "branch"; success: true; data: { text: string; cancelled: boolean } }
	| { id?: string; type: "response"; command: "fork"; success: true; data: { cancelled: boolean } }
	| { id?: string; type: "response"; command: "navigate_tree"; success: true; data: RpcNavigateTreeResult }
	| { id?: string; type: "response"; command: "abort_branch_summary"; success: true }
	| { id?: string; type: "response"; command: "set_label"; success: true }
	| {
			id?: string;
			type: "response";
			command: "get_branch_messages";
			success: true;
			data: { messages: Array<{ entryId: string; text: string }> };
	  }
	| {
			id?: string;
			type: "response";
			command: "get_last_assistant_text";
			success: true;
			data: { text: string | null };
	  }
	| { id?: string; type: "response"; command: "set_session_name"; success: true }
	| { id?: string; type: "response"; command: "name_session"; success: true }
	// Live voice
	| { id?: string; type: "response"; command: "live_start"; success: true; data: { voice: string } }
	| {
			id?: string;
			type: "response";
			command: "live_connect";
			success: true;
			data: { voice: string; sdpAnswer: string };
	  }
	| { id?: string; type: "response"; command: "live_stop"; success: true }
	| { id?: string; type: "response"; command: "live_mute"; success: true; data: { muted: boolean } }
	// Draft-only speech-to-text
	| { id?: string; type: "response"; command: "dictation_start"; success: true }
	| { id?: string; type: "response"; command: "dictation_stop"; success: true; data: { text: string } }
	| { id?: string; type: "response"; command: "handoff"; success: true; data: RpcHandoffResult | null }

	// Messages
	| { id?: string; type: "response"; command: "get_messages"; success: true; data: { messages: AgentMessage[] } }
	| { id?: string; type: "response"; command: "get_messages_page"; success: true; data: RpcMessagesPage }

	// Login
	| {
			id?: string;
			type: "response";
			command: "get_login_providers";
			success: true;
			data: { providers: Array<{ id: string; name: string; available: boolean; authenticated: boolean }> };
	  }
	| { id?: string; type: "response"; command: "login"; success: true; data: { providerId: string } }
	| {
			id?: string;
			type: "response";
			command: "get_logout_accounts";
			success: true;
			data: { accounts: LogoutAccount[] };
	  }
	| {
			id?: string;
			type: "response";
			command: "logout";
			success: true;
			data: { remainingSource?: string; signOutError?: string };
	  }

	// Word prediction
	| { id?: string; type: "response"; command: "predict_word"; success: true; data: { suffix: string | null } }
	| { id?: string; type: "response"; command: "predict_word_feedback"; success: true }

	// Side questions (/btw)
	| { id?: string; type: "response"; command: "btw"; success: true; data: { record: RpcBtwHistoryRecord } }
	| { id?: string; type: "response"; command: "btw_cancel"; success: true; data: { cancelled: boolean } }
	| {
			id?: string;
			type: "response";
			command: "get_btw_history";
			success: true;
			data: { records: readonly RpcBtwHistoryRecord[] };
	  }

	// Error response (any command can fail); `code` is an optional machine-readable reason.
	| { id?: string; type: "response"; command: string; success: false; error: string; code?: string };

// ============================================================================
// Side question (/btw) frames (stdout)
// ============================================================================

/**
 * A BTW topic as sent to RPC hosts. The TUI-only `title` heading is never on the wire,
 * which keeps the released record shape: hosts show the topic's opening question.
 */
export type RpcBtwHistoryRecord = Omit<BtwHistoryRecord, "title">;

/** Text appended to the running side question's latest answer. */
export interface RpcBtwDeltaFrame {
	type: "btw_delta";
	recordId: string;
	delta: string;
}

/** Full record snapshot on every lifecycle change: started, complete, cancelled, error. */
export interface RpcBtwRecordFrame {
	type: "btw_record";
	record: RpcBtwHistoryRecord;
	/** Steering prompt from the `<inject>` block of a completed turn asked with `inject: true`. */
	inject?: string;
}

// ============================================================================
// Subagent Events (stdout)
// ============================================================================

export interface RpcSubagentLifecycleFrame {
	type: "subagent_lifecycle";
	payload: SubagentLifecyclePayload;
}

export interface RpcSubagentProgressFrame {
	type: "subagent_progress";
	payload: SubagentProgressPayload;
}

export interface RpcSubagentEventFrame {
	type: "subagent_event";
	payload: SubagentEventPayload;
}

export type RpcSubagentFrame = RpcSubagentLifecycleFrame | RpcSubagentProgressFrame | RpcSubagentEventFrame;

/** Message lifecycle event kinds that RPC mode stamps with a `messageId`. */
export type RpcMessageEventType = "message_start" | "message_update" | "message_end";

/**
 * Message lifecycle frame as written by RPC mode. `messageId` is shared by the
 * `message_start`, every `message_update`, and the `message_end` of one message;
 * it is unique within the RPC process.
 */
export type RpcMessageEventFrame = Extract<AgentSessionEvent, { type: RpcMessageEventType }> & { messageId: string };

type WithoutPartial<T> = T extends unknown ? Omit<T, "partial"> : never;
type DeltaOf<Type extends AssistantMessageEvent["type"]> = WithoutPartial<
	Extract<AssistantMessageEvent, { type: Type }>
>;

/**
 * `assistantMessageEvent` of a delta `message_update`: `*_delta` carries only the increment; a `*_start` carries the
 * shell of the block it opened (`partial.content[contentIndex]` with its text, thinking, or tool arguments emptied, so
 * the deltas that follow apply cleanly); `text_end`/`thinking_end` carry the rest of the block (everything but the text
 * their `content` already holds); `image_end` and `toolcall_end` carry the whole block as `content` / `toolCall`. A
 * re-`start` carries the whole message it restarts from; that snapshot may already be ahead of the stream, so each
 * block's `*_end` is authoritative. `block` is absent only if the provider's `contentIndex` points at no block.
 */
export type RpcDeltaAssistantMessageEvent =
	| DeltaOf<"text_delta" | "thinking_delta" | "toolcall_delta" | "image_end" | "toolcall_end">
	| (DeltaOf<"text_start" | "thinking_start" | "toolcall_start"> & { block?: AssistantMessage["content"][number] })
	| (DeltaOf<"text_end"> & { block?: Omit<TextContent, "text"> })
	| (DeltaOf<"thinking_end"> & { block?: Omit<ThinkingContent, "thinking"> })
	| (DeltaOf<"start"> & { message: AssistantMessage })
	| Extract<AssistantMessageEvent, { type: "done" | "error" }>;

/** Opt-in projection (`messageUpdates: "delta"`): enough to rebuild the message client-side; terminal subtypes pass through. */
export type RpcDeltaMessageUpdateFrame = Omit<
	Extract<RpcMessageEventFrame, { type: "message_update" }>,
	"message" | "assistantMessageEvent"
> & {
	message: Pick<AgentMessage, "role">;
	assistantMessageEvent: RpcDeltaAssistantMessageEvent;
};

/** Session event as written to stdout by default: message lifecycle events carry a `messageId`. */
export type RpcAgentSessionEventFrame = Exclude<WireSessionEvent, { type: RpcMessageEventType }> | RpcMessageEventFrame;

/** Every session event shape RPC mode can write, including the opt-in `messageUpdates: "delta"` projection. */
export type RpcProjectedSessionEventFrame = RpcAgentSessionEventFrame | RpcDeltaMessageUpdateFrame;

export type RpcSessionEventFrame = RpcAgentSessionEventFrame | RpcSubagentFrame;

// ============================================================================
// Extension UI Events (stdout)
// ============================================================================
/** Positional presentation metadata for an RPC select option. */
export interface RpcExtensionUISelectOptionDetail {
	description?: string;
}

/** One question of an RPC `ask` dialog. Options never include "Other"; hosts always offer free text. */
/** How a form dialog reaches the host: its HTML, or the fields OMP parsed from it. */
export type RpcFormFormat = "html" | "fields";

/** What a host needs to draw a form; its hidden values stay here. */
export type RpcFormFields = Pick<HtmlForm, "sections" | "cards">;

export interface RpcAskDialogQuestion {
	id: string;
	question: string;
	header?: string;
	options: Array<{ label: string; description?: string; preview?: string }>;
	multi?: boolean;
	/** Index of the recommended option. */
	recommended?: number;
}

/** Emitted when an extension needs user input */
export type RpcExtensionUIRequest =
	| {
			type: "extension_ui_request";
			id: string;
			method: "select";
			title: string;
			options: string[];
			optionDetails?: RpcExtensionUISelectOptionDetail[];
			/** Index into `options` to focus first. */
			initialIndex?: number;
			/** Marker style for the first `markableCount` options. */
			selectionMarker?: "radio" | "checkbox";
			/** For `checkbox`: indices into `options` currently checked. */
			checkedIndices?: number[];
			/** Leading options that get a marker; trailing ones are actions. */
			markableCount?: number;
			timeout?: number;
	  }
	| { type: "extension_ui_request"; id: string; method: "confirm"; title: string; message: string; timeout?: number }
	| {
			type: "extension_ui_request";
			id: string;
			method: "input";
			title: string;
			placeholder?: string;
			timeout?: number;
			secret?: boolean;
	  }
	| {
			type: "extension_ui_request";
			id: string;
			method: "editor";
			title: string;
			prefill?: string;
			promptStyle?: boolean;
	  }
	/** Emitted only after the host opts in with `set_ask_dialog`. */
	| {
			type: "extension_ui_request";
			id: string;
			method: "ask";
			questions: RpcAskDialogQuestion[];
			timeout?: number;
	  }
	/** The whole HTML form of one `ui.formDialog` call (the `ask` tool or an extension); no opt-in is required. */
	| { type: "extension_ui_request"; id: string; method: "form"; html: string; timeout?: number }
	/** The same form as parsed fields, in place of `form` once the host selects them with `set_form_dialog`. */
	| { type: "extension_ui_request"; id: string; method: "form_fields"; form: RpcFormFields; timeout?: number }
	| { type: "extension_ui_request"; id: string; method: "cancel"; targetId: string }
	| {
			type: "extension_ui_request";
			id: string;
			method: "notify";
			message: string;
			notifyType?: "info" | "warning" | "error";
	  }
	| {
			type: "extension_ui_request";
			id: string;
			method: "setStatus";
			statusKey: string;
			statusText: string | undefined;
	  }
	| {
			type: "extension_ui_request";
			id: string;
			method: "setWidget";
			widgetKey: string;
			widgetLines: string[] | undefined;
			widgetPlacement?: "aboveEditor" | "belowEditor";
	  }
	| { type: "extension_ui_request"; id: string; method: "setTitle"; title: string }
	| { type: "extension_ui_request"; id: string; method: "set_editor_text"; text: string }
	| {
			type: "extension_ui_request";
			id: string;
			method: "open_url";
			url: string;
			/**
			 * Short loopback URL that 302-redirects to {@link url}. When present,
			 * hosts SHOULD surface it as the copy target so terminal viewport
			 * truncation cannot corrupt OAuth query parameters on the full URL.
			 */
			launchUrl?: string;
			instructions?: string;
	  };

// ============================================================================
// Host Tool Frames (bidirectional)
// ============================================================================

export interface RpcHostToolDefinition {
	name: string;
	label?: string;
	description: string;
	parameters: Record<string, unknown>;
	hidden?: boolean;
	/** How this host tool is presented when enabled; omission normalizes to `"discoverable"` at the adapter boundary. */
	loadMode?: ToolLoadMode;
	/** Whether this host tool can read `skill://` instruction content. */
	readsSkillUris?: boolean;
}

/** Emitted by the RPC server when it needs the host to execute a registered tool. */
export interface RpcHostToolCallRequest {
	type: "host_tool_call";
	id: string;
	toolCallId: string;
	toolName: string;
	arguments: Record<string, unknown>;
}

/** Emitted by the RPC server when a pending host tool call should be aborted. */
export interface RpcHostToolCancelRequest {
	type: "host_tool_cancel";
	id: string;
	targetId: string;
}

/** Sent by the host to stream partial tool updates back to the RPC server. */
export interface RpcHostToolUpdate {
	type: "host_tool_update";
	id: string;
	partialResult: AgentToolResult<unknown>;
}

/** Sent by the host to complete a pending tool call. */
export interface RpcHostToolResult {
	type: "host_tool_result";
	id: string;
	result: AgentToolResult<unknown>;
	isError?: boolean;
}

// ============================================================================
// Host URI Frames (bidirectional)
// ============================================================================

export interface RpcHostUriSchemeDefinition {
	/** URL scheme without trailing `://` (e.g. `db`, `notion`). */
	scheme: string;
	/** Optional human-readable description for logs/diagnostics. */
	description?: string;
	/** When true, the write tool is allowed to dispatch writes to this scheme. */
	writable?: boolean;
	/** When true, downstream callers suppress hashline anchors for resolved content. */
	immutable?: boolean;
}

export type RpcHostUriOperation = "read" | "write";

/** Emitted by the RPC server when it needs the host to satisfy a URI operation. */
export interface RpcHostUriRequest {
	type: "host_uri_request";
	id: string;
	operation: RpcHostUriOperation;
	url: string;
	/** Present for write operations. */
	content?: string;
}

/** Emitted by the RPC server when a pending URI request should be aborted. */
export interface RpcHostUriCancelRequest {
	type: "host_uri_cancel";
	id: string;
	targetId: string;
}

/** Sent by the host to complete a pending URI request. */
export interface RpcHostUriResult {
	type: "host_uri_result";
	id: string;
	/**
	 * Required for successful `read` results. Ignored for `write` success.
	 * Set on errors when a textual explanation accompanies `isError`.
	 */
	content?: string;
	/** Defaults to `text/plain` when omitted. */
	contentType?: "text/markdown" | "application/json" | "text/plain";
	/** Optional resolution notes propagated to the read tool. */
	notes?: string[];
	/** Overrides the scheme-level `immutable` flag for this single resolution. */
	immutable?: boolean;
	/** When true, surface the result content as an error to the caller. */
	isError?: boolean;
	/** Optional error message; preferred over `content` for error surfacing. */
	error?: string;
}

// ============================================================================
// Extension UI Commands (stdin)
// ============================================================================

/** Response to an extension UI request */
export type RpcExtensionUIResponse =
	| { type: "extension_ui_response"; id: string; value: string }
	| { type: "extension_ui_response"; id: string; confirmed: boolean }
	| { type: "extension_ui_response"; id: string; cancelled: true; timedOut?: boolean }
	/** Answers to an `ask` request, one per question in request order. */
	| {
			type: "extension_ui_response";
			id: string;
			answers: Array<{ id: string; selectedOptions: string[]; customInput?: string }>;
	  }
	/** Submitted data of a `form` request, by control `name`; validated against the form. */
	| { type: "extension_ui_response"; id: string; data: Record<string, unknown> };

// ============================================================================
// Helper type for extracting command types
// ============================================================================

export type RpcCommandType = RpcCommand["type"];
