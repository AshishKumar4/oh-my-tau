import type {
	ImageContent,
	Message,
	MessageAttribution,
	ProviderPayload,
	TextContent,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai";
import { prompt } from "@oh-my-pi/pi-utils";
import { isExcludedFromContext } from "../message-context";
import type { AgentMessage } from "../types";
import type { SessionEntry } from "./entries";
import branchSummaryContextPrompt from "./prompts/branch-summary-context.md" with { type: "text" };
import compactionSummaryContextPrompt from "./prompts/compaction-summary-context.md" with { type: "text" };
import handoffSummaryContextPrompt from "./prompts/handoff-summary-context.md" with { type: "text" };

export interface CustomMessage<T = unknown> {
	role: "custom";
	customType: string;
	content: string | (TextContent | ImageContent)[];
	display: boolean;
	details?: T;
	/** Who initiated this message for billing/attribution semantics. */
	attribution?: MessageAttribution;
	/** Rendered and saved, never sent to the model (like `!!` bash rows). */
	excludeFromContext?: boolean;
	timestamp: number;
}

/** Legacy hook message type (pre-extensions). Kept for session migration. */
export interface HookMessage<T = unknown> {
	role: "hookMessage";
	customType: string;
	content: string | (TextContent | ImageContent)[];
	display: boolean;
	details?: T;
	/** Who initiated this message for billing/attribution semantics. */
	attribution?: MessageAttribution;
	timestamp: number;
}

export interface BranchSummaryMessage {
	role: "branchSummary";
	summary: string;
	fromId: string;
	timestamp: number;
}

export interface CompactionSummaryMessage {
	role: "compactionSummary";
	/** Runtime replay state: a spoken delegation was still open at the retained-history boundary. */
	liveVoiceOpen?: true;
	summary: string;
	shortSummary?: string;
	tokensBefore: number;
	/** Estimated context tokens after the rewrite (display metadata). */
	tokensAfter?: number;
	/** Harness compaction method that produced this summary (display metadata). */
	method?: string;
	providerPayload?: ProviderPayload;
	/** Runtime-only ordered archive blocks for snapcompact: old text region,
	 *  imaged middle, then new text region. When present, `summary` is already
	 *  the final lead-in text (no legacy wrapper applied). */
	blocks?: (TextContent | ImageContent)[];
	/** User-written prompts of the summarized span, shown before `blocks` (see `retained-prompts.md`). Kept apart
	 *  from `blocks` so a copy of the message still carries them and a text-only reader can swap the archive. */
	retainedPrompts?: TextContent[];
	/** Snapcompact image blocks, kept for display counts / legacy consumers. */
	images?: ImageContent[];
	/** Post-pass dead-end warning attached to this compaction (progress guard). */
	warning?: string;
	/**
	 * Thinking-binding rewrite marker when it must differ from `timestamp`: a
	 * natively replayed summary predates it before the retained tail so that
	 * tail's bound thinking stays valid. `timestamp` remains the commit time,
	 * which is what invalidates the tail's pre-compaction usage reports.
	 */
	historyRewriteAt?: number;
	timestamp: number;
}

export type CoreCompactionMessage = CustomMessage | HookMessage | BranchSummaryMessage | CompactionSummaryMessage;

declare module "../types" {
	interface CustomAgentMessages {
		custom: CustomMessage;
		hookMessage: HookMessage;
		branchSummary: BranchSummaryMessage;
		compactionSummary: CompactionSummaryMessage;
	}
}
export type ConvertToLlm = (messages: AgentMessage[]) => Message[];

function getPrunedToolResultContent(message: ToolResultMessage): (TextContent | ImageContent)[] {
	if (message.prunedAt === undefined) {
		return message.content;
	}
	const textBlocks = message.content.filter((content): content is TextContent => content.type === "text");
	const text = textBlocks.map(block => block.text).join("") || "[Output truncated]";
	const firstTextIndex = message.content.findIndex(content => content.type === "text");
	if (firstTextIndex < 0) return [{ type: "text", text }, ...message.content];

	const content: (TextContent | ImageContent)[] = [];
	for (let index = 0; index < message.content.length; index++) {
		const block = message.content[index];
		if (block.type !== "text") content.push(block);
		else if (index === firstTextIndex) content.push({ type: "text", text });
	}
	return content;
}

export function renderBranchSummaryContext(summary: string): string {
	return prompt.render(branchSummaryContextPrompt, { summary });
}

export function renderCompactionSummaryContext(summary: string): string {
	return prompt.render(compactionSummaryContextPrompt, { summary });
}
/**
 * Wrap a handoff document for injection into the successor context. Unlike the
 * generic compaction wrapper, this names the mechanism and pins authorship —
 * the document was written by a prior instance in its own voice, so without
 * this framing the successor misreads first-person "Next Steps" as fresh user
 * instructions (or tries to write the handoff again).
 */
export function renderHandoffSummaryContext(summary: string): string {
	return prompt.render(handoffSummaryContextPrompt, { summary });
}

export function createBranchSummaryMessage(summary: string, fromId: string, timestamp: string): BranchSummaryMessage {
	return {
		role: "branchSummary",
		summary,
		fromId,
		timestamp: new Date(timestamp).getTime(),
	};
}

/** Optional metadata for {@link createCompactionSummaryMessage}. */
export interface CompactionSummaryMessageOptions {
	shortSummary?: string;
	providerPayload?: ProviderPayload;
	images?: ImageContent[];
	blocks?: (TextContent | ImageContent)[];
	retainedPrompts?: TextContent[];
	warning?: string;
	/** Harness compaction method that produced this summary (e.g. "remote", "soft", "handoff"). */
	method?: string;
	/** Estimated context tokens after the rewrite, for display alongside `tokensBefore`. */
	tokensAfter?: number;
	/** See {@link CompactionSummaryMessage.historyRewriteAt}. */
	historyRewriteAt?: number;
}

export function createCompactionSummaryMessage(
	summary: string,
	tokensBefore: number,
	timestamp: string,
	options: CompactionSummaryMessageOptions = {},
): CompactionSummaryMessage {
	const {
		shortSummary,
		providerPayload,
		images,
		blocks,
		retainedPrompts,
		warning,
		method,
		tokensAfter,
		historyRewriteAt,
	} = options;
	const imageBlocks =
		blocks?.filter((block): block is ImageContent => block.type === "image") ??
		(images && images.length > 0 ? images : undefined);
	return {
		role: "compactionSummary",
		summary,
		shortSummary,
		tokensBefore,
		tokensAfter,
		method,
		providerPayload,
		blocks: blocks && blocks.length > 0 ? blocks : undefined,
		retainedPrompts: retainedPrompts && retainedPrompts.length > 0 ? retainedPrompts : undefined,
		images: imageBlocks && imageBlocks.length > 0 ? imageBlocks : undefined,
		warning,
		historyRewriteAt,
		timestamp: new Date(timestamp).getTime(),
	};
}

/**
 * Custom type of the message holding the user's own words a compaction keeps (`CompactionEntry.userWords`). It stands
 * where its compaction was committed in the journal: after every turn before the compaction entry, a speculative
 * compaction's later turns included, since their thinking was signed without it; then past the tool results right after
 * the entry ({@link userWordsFollow}), before everything else appended later.
 */
export const USER_WORDS_MESSAGE_TYPE = "user-words";

/**
 * Whether the block of a compaction's words comes after `message`, one of the messages right after the compaction
 * entry: a tool result there answers a call before the entry, and nothing may stand between the two.
 */
export function userWordsFollow(message: AgentMessage): boolean {
	return message.role === "toolResult";
}

/** Whether `message` is the block of the user's words a compaction keeps ({@link USER_WORDS_MESSAGE_TYPE}). */
export function isUserWordsMessage(message: AgentMessage): boolean {
	return message.role === "custom" && message.customType === USER_WORDS_MESSAGE_TYPE;
}

/** What the user pinned, whole, as the model keeps to it: restated whenever its context no longer holds it. */
export const PINS_MESSAGE_TYPE = "pins";

/**
 * Whether `message` restates what the model's context no longer holds, the user's words or their pins: it goes with
 * the next request there is, and never starts one.
 */
export function isRestatement(message: AgentMessage): boolean {
	return isUserWordsMessage(message) || (message.role === "custom" && message.customType === PINS_MESSAGE_TYPE);
}

/** The message of the user's words a compaction keeps, timed as the compaction entry `at` (ISO). */
export function createUserWordsMessage(words: string, at: string): CustomMessage {
	return createCustomMessage(USER_WORDS_MESSAGE_TYPE, words, false, undefined, at, "agent");
}

export function createCustomMessage(
	customType: string,
	content: string | (TextContent | ImageContent)[],
	display: boolean,
	details: unknown | undefined,
	timestamp: string,
	attribution?: MessageAttribution,
	excludeFromContext?: boolean,
): CustomMessage {
	return {
		role: "custom",
		customType,
		content,
		display,
		details,
		attribution,
		...(excludeFromContext ? { excludeFromContext: true } : {}),
		timestamp: new Date(timestamp).getTime(),
	};
}

function isCoreCompactionMessage(message: AgentMessage): message is AgentMessage & CoreCompactionMessage {
	return (
		message.role === "custom" ||
		message.role === "hookMessage" ||
		message.role === "branchSummary" ||
		message.role === "compactionSummary"
	);
}

/**
 * Transform a single core-domain agent message to its LLM form; `undefined`
 * drops it from the provider request.
 *
 * Single source of truth for the core roles (user/developer/assistant/
 * toolResult) and the compaction messages owned by this package. Embedders
 * with their own app messages (e.g. the coding agent) handle their custom
 * roles and delegate every core role here — duplicating these cases is how
 * snapcompact frames once silently fell off the provider request.
 */
export function convertMessageToLlm(message: AgentMessage): Message | undefined {
	if (isCoreCompactionMessage(message)) {
		switch (message.role) {
			case "custom":
			case "hookMessage": {
				if (message.role === "custom" && message.excludeFromContext) return undefined;
				const content =
					typeof message.content === "string"
						? [{ type: "text" as const, text: message.content }]
						: message.content;
				// The user's words are a user turn, as the user's messages were; never system authority.
				if (message.customType === USER_WORDS_MESSAGE_TYPE || message.customType === PINS_MESSAGE_TYPE) {
					return { role: "user", content, attribution: "agent", restated: true, timestamp: message.timestamp };
				}
				return {
					role: "developer",
					content,
					attribution: message.attribution,
					timestamp: message.timestamp,
				};
			}
			case "branchSummary":
				return {
					role: "user",
					content: [
						{
							type: "text" as const,
							text: renderBranchSummaryContext(message.summary),
						},
					],
					attribution: "agent",
					historyRewriteAt: message.timestamp,
					branchSummary: true,
					timestamp: message.timestamp,
				};
			case "compactionSummary":
				return {
					role: "user",
					content:
						message.blocks !== undefined || message.retainedPrompts !== undefined
							? [
									{ type: "text" as const, text: message.summary },
									...(message.retainedPrompts ?? []),
									...(message.blocks ?? []),
								]
							: [
									{
										type: "text" as const,
										text:
											message.method === "handoff"
												? renderHandoffSummaryContext(message.summary)
												: renderCompactionSummaryContext(message.summary),
									},
									...(message.images ?? []),
								],
					attribution: "agent",
					historyRewriteAt: message.historyRewriteAt ?? message.timestamp,
					providerPayload: message.providerPayload,
					timestamp: message.timestamp,
				};
		}
	}

	switch (message.role) {
		case "user": {
			// What the session keeps of a message for its own readers; the model never sees it.
			const {
				richText: _richText,
				sentBy: _sentBy,
				authored: _authored,
				submission: _submission,
				...user
			} = message;
			return { ...user, attribution: user.attribution ?? "user" };
		}
		case "developer":
			return { ...message, attribution: message.attribution ?? "agent" };
		case "assistant":
			return message;
		case "toolResult":
			return {
				...message,
				content: getPrunedToolResultContent(message as ToolResultMessage),
				attribution: message.attribution ?? "agent",
			};
		default:
			return undefined;
	}
}

/**
 * Default compaction-domain transformer.
 *
 * Embedders with their own app messages should pass a richer transformer through
 * `SummaryOptions.convertToLlm`; this default intentionally preserves only the
 * core LLM roles and the compaction messages owned by this package.
 */
export function defaultConvertToLlm(messages: AgentMessage[]): Message[] {
	return messages.map(convertMessageToLlm).filter(message => message !== undefined);
}

/**
 * The context message a session entry contributes, or `undefined` for entries
 * that don't reach the LLM (compaction markers, labels, model changes, rows
 * kept out of context, ...).
 */
export function getMessageFromEntry(entry: SessionEntry): AgentMessage | undefined {
	if (entry.type === "message") {
		return isExcludedFromContext(entry.message) ? undefined : entry.message;
	}
	if (entry.type === "custom_message" && !entry.excludeFromContext) {
		return createCustomMessage(
			entry.customType,
			entry.content,
			entry.display,
			entry.details,
			entry.timestamp,
			entry.attribution,
		);
	}
	if (entry.type === "branch_summary") {
		return createBranchSummaryMessage(entry.summary, entry.fromId, entry.timestamp);
	}
	return undefined;
}
