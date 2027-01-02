/**
 * `/reground`: the agent rereads the conversation as it was, the user's own words and its answers to them, and checks
 * itself against them. The block of the user's words a compaction keeps reads them the same way
 * ({@link UserWordsCollector}); here they come as one message quoted at the user's level, which compactions leave out,
 * since the block does that job afterwards.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { PINS_MESSAGE_TYPE } from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import { PROMPT_BUDGET_BYTES } from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import * as prompt from "@oh-my-pi/pi-utils/prompt";
import regroundTemplate from "../prompts/system/reground.md" with { type: "text" };
import type { CustomMessage } from "./messages";
import type { SessionEntry } from "./session-entries";
import { instantAt, localMinute, type TimeWindow } from "./time-window";
import { REGROUND_MESSAGE_TYPE } from "./transcript/messages";
import { blockAnswers, MESSAGE_SHARE, UserWordsCollector } from "./user-words";

/** The most tokens what a reground brings may take, and its share of the model's window. */
const REGROUND_TOKENS = 50_000;
const REGROUND_WINDOW_SHARE = 0.05;
/** agy reads the first {@link PROMPT_BUDGET_BYTES} of a prompt: a reground leaves room for what is sent beside it. */
const AGY_REGROUND_BYTES = PROMPT_BUDGET_BYTES - 20_000;

/** What `/reground` was asked for: a time frame, and the user's own word on what to look at. */
export interface RegroundRequest {
	window?: TimeWindow;
	focus?: string;
}

/**
 * The request in `/reground`'s arguments: nothing (the newest conversation), a time frame (`2d`, `36h`, an ISO date,
 * `since monday`, `since yesterday`, `since 2026-12-27`), or any other text, which is the user's word on what to look
 * at.
 */
export function parseRegroundRequest(args: string, now = Date.now()): RegroundRequest {
	const text = args.trim();
	if (!text) return {};
	const since = /^since\s+(.+)$/i.exec(text)?.[1] ?? text;
	const at = instantAt(since, now);
	return at === undefined || at > now ? { focus: text } : { window: { since: at } };
}

/** What a reground reads: the live branch at the call, and the session's own counting and redaction. */
export interface RegroundSource {
	/** The branch, root first, as the session's live leaf selects it now. */
	branch: readonly SessionEntry[];
	sessionId: string;
	model: Model | undefined;
	count: (text: string) => number;
	redact: (text: string) => string;
}

export interface RegroundDetails {
	messages: number;
	tokens: number;
	since?: number;
}

/**
 * What `/reground` makes of a request: the message it sends, `empty` when the branch holds no word of the user's and no
 * focus was given, or `focus` when the focus takes more than a message of the block may ({@link MESSAGE_SHARE}).
 */
export type Reground =
	| {
			kind: "message";
			message: Pick<
				CustomMessage<RegroundDetails>,
				"customType" | "content" | "display" | "details" | "attribution"
			>;
			details: RegroundDetails;
	  }
	| { kind: "empty" }
	| { kind: "focus"; tokens: number; most: number };

/**
 * The reground message for `request`: the branch read backwards from its leaf, the user's words and the agent's
 * answers, theirs whole with what they quoted and the agent's sized as the block sizes them (none past a quarter), all
 * redacted, until {@link REGROUND_TOKENS} or {@link REGROUND_WINDOW_SHARE} of `model`'s window, the focus included.
 */
export function buildReground(source: RegroundSource, request: RegroundRequest): Reground {
	const contextWindow = source.model?.contextWindow ?? 0;
	const cap =
		contextWindow > 0
			? Math.min(REGROUND_TOKENS, Math.floor(contextWindow * REGROUND_WINDOW_SHARE))
			: REGROUND_TOKENS;
	// Bytes weigh as the tokens they would fill, so a reground fits both measures.
	const count =
		source.model?.api === "antigravity-acp"
			? (text: string) =>
					Math.max(source.count(text), Math.ceil((Buffer.byteLength(text) * cap) / AGY_REGROUND_BYTES))
			: source.count;
	const since = request.window?.since;
	const context = {
		since: since === undefined ? undefined : localMinute(since),
		focus: request.focus === undefined ? undefined : source.redact(request.focus),
	};
	// The focus may take what one message of the block may, so the history keeps its room.
	const focusTokens = context.focus === undefined ? 0 : source.count(context.focus);
	const most = Math.floor(cap / MESSAGE_SHARE);
	if (focusTokens > most) return { kind: "focus", tokens: focusTokens, most };
	// The message with no record in it: what goes when none fits.
	const bare = prompt.render(regroundTemplate, { ...context, session: source.sessionId, messages: [], left: 0 });
	const bareTokens = source.count(bare);
	const collector = new UserWordsCollector({
		tokens: cap,
		count,
		sessionId: source.sessionId,
		redact: source.redact,
		answers: blockAnswers(cap, true),
		whole: true,
		since,
		frame: { template: regroundTemplate, context },
	});
	const { branch } = source;
	for (let index = branch.length - 1; index >= 0 && collector.add(branch[index], false); index--);
	const rendered = collector.render();
	const messages = collector.size;
	if (messages === 0 && context.focus === undefined) return { kind: "empty" };
	const content = messages > 0 ? rendered : bare;
	const details: RegroundDetails = {
		messages,
		tokens: messages > 0 ? source.count(content) : bareTokens,
		...(since !== undefined && { since }),
	};
	return {
		kind: "message",
		message: { customType: REGROUND_MESSAGE_TYPE, content, display: false, details, attribution: "user" },
		details,
	};
}

/**
 * `messages` without what `/reground` sent: the summaries, archives and handoffs a compaction writes keep none of it,
 * since the block of the user's words does that job.
 */
export function withoutReground(messages: readonly AgentMessage[]): AgentMessage[] {
	return messages.filter(message => !(message.role === "custom" && message.customType === REGROUND_MESSAGE_TYPE));
}

/** `messages` without what `/reground` sent and what the user pinned, which comes back whole after a compaction. */
export function withoutRestated(messages: readonly AgentMessage[]): AgentMessage[] {
	return withoutReground(messages).filter(
		message => !(message.role === "custom" && message.customType === PINS_MESSAGE_TYPE),
	);
}
