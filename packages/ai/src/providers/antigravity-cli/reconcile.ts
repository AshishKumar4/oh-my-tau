/** Maps omp's per-step transcript onto one stateful agy turn. */
import { createHash } from "node:crypto";
import { prompt, stableStringifyJson } from "@oh-my-pi/pi-utils";
import type { ContentBlock } from "@oh-my-pi/pi-utils/acp";
import type { DeveloperMessage, ImageContent, Message, TextContent, ToolResultMessage, UserMessage } from "../../types";
import { messageOrigin, messageVersion } from "../../utils/message-version";
import lateToolResultTemplate from "./late-tool-result.md" with { type: "text" };
import toolResultImagesTemplate from "./tool-result-images.md" with { type: "text" };
import updateTemplate from "./update.md" with { type: "text" };
import { AGY_PROVIDER } from "./credentials";
import handoffTemplate from "./handoff.md" with { type: "text" };

/** What the live conversation received for one transcript message. */
export interface LedgerEntry {
	/**
	 * Fingerprint of the content agy received, when it was read: the step's own reply, and messages measured
	 * before. An earlier message is recognized by {@link origin} instead, without reading it.
	 */
	digest?: string;
	/** Set for tool results: omp may prune them later while agy keeps the original. */
	toolCallId: string | undefined;
	/** Which message this is, whatever OMP later does to its content. */
	identity: string;
	/** When the message was made: a compaction after it replaces it with a summary agy still lacks. */
	timestamp: number;
	/** The message agy received ({@link messageOrigin}) and its version then; holding both, it is unchanged. */
	origin?: object;
	version?: number;
	/** Fingerprints of the last message's content blocks, naming what a later rewrite of it changed. */
	blocks?: readonly string[];
}

/** The leading transcript represented by the live conversation, one entry per message. */
export interface Ledger {
	entries: LedgerEntry[];
	pendingToolCallId?: string;
	/** Calls agy ran itself in the last step; their results follow it in omp's transcript, and agy has them. */
	nativeToolCallIds?: readonly string[];
	/** Digests of the input agy took while the last step ran; omp's transcript records it after that step. */
	steered?: readonly string[];
	/** Digests of restated words the last step held back, no other input going with them: the next input takes them. */
	withheld?: readonly string[];
}

/** New user-side input for agy. */
export type InputMessage = UserMessage | DeveloperMessage;

export type TurnPlan =
	| {
			kind: "resume";
			/** The result of the call agy's last step parked on. */
			toolResult?: ToolResultMessage;
			/** What the conversation gained without agy (another model's turns, a compaction): see {@link updatePrompt}. */
			foreign: Message[];
			input: InputMessage[];
	  }
	| {
			kind: "fresh";
			replay: Message[];
			/** Why the live conversation cannot continue, for diagnostics. */
			reason: string;
			/** The transcript dropped turns agy holds (a rollback): agy's saved copy cannot resume either. */
			diverged?: true;
	  };

/**
 * Continue the live conversation, syncing it with whatever the transcript gained since agy's last turn. agy keeps
 * its own copy of everything it received, so OMP may rewrite any of it for the model (prune, shake, redact) or add
 * and drop messages before it. What agy lacks reaches it as an update ahead of the new input: another model's
 * turns, and the summary of a compaction that replaced agy's last message. Only a rollback past that message
 * (the transcript dropped it, and no later compaction explains why) starts over: agy holds turns the transcript
 * abandoned.
 */
export function planTurn(messages: readonly Message[], ledger: Ledger | undefined): TurnPlan {
	const fresh = (reason: string): TurnPlan => ({ kind: "fresh", replay: [...messages], reason });
	if (!ledger) return fresh("no live conversation");
	const last = ledger.entries.at(-1);
	let after: readonly Message[] = messages;
	let withheld: UserMessage[] = [];
	if (last) {
		const anchor = anchorIndex(messages, last);
		if (anchor >= 0) {
			after = messages.slice(anchor + 1);
			withheld = withheldInput(messages, anchor, ledger);
		} else {
			const summaryAt = messages.findLastIndex(
				message => isCompactionSummary(message) && message.historyRewriteAt > last.timestamp,
			);
			if (summaryAt < 0) {
				const reason = "the transcript no longer holds the last message agy holds";
				return { kind: "fresh", replay: [...messages], reason, diverged: true };
			}
			// A compaction after agy's turn: agy keeps what the summary replaced, so it gets the summary and what
			// came after its turn.
			after = [
				messages[summaryAt]!,
				...messages.slice(summaryAt + 1).filter(message => message.timestamp > last.timestamp),
			];
		}
	}
	// agy keeps its own record of a turn an abort or failure cut off, of the tools it ran itself, and of the input
	// it took mid-step.
	const native = new Set(ledger.nativeToolCallIds);
	const tail = partitionTaken(after, ledger.steered).rest.filter(
		message => !isCutOffReply(message, native) && !(message.role === "toolResult" && native.has(message.toolCallId)),
	);
	const pending = ledger.pendingToolCallId;
	const first = tail[0];
	const answered = pending !== undefined && first?.role === "toolResult" && first.toolCallId === pending;
	// A parked call the transcript never answered (an interrupt dropped it) still needs a result to end agy's step.
	const toolResult = answered ? first : pending !== undefined ? unansweredResult(messages, pending) : undefined;
	const rest = answered ? tail.slice(1) : tail;
	let split = rest.length;
	while (split > 0 && isNewInput(rest[split - 1]!)) split--;
	const input = rest.slice(split).filter(isNewInput);
	return {
		kind: "resume",
		toolResult,
		foreign: rest.slice(0, split),
		input: [...withheld, ...input],
	};
}

/**
 * Restated words a step held back ({@link Ledger.withheld}): the newest restatements before what agy holds (`end`),
 * one for each digest withheld, since a restatement of unchanged words repeats an earlier one already sent.
 */
function withheldInput(messages: readonly Message[], end: number, ledger: Ledger): UserMessage[] {
	const owed = new Map<string, number>();
	for (const digest of ledger.withheld ?? []) owed.set(digest, (owed.get(digest) ?? 0) + 1);
	const found: UserMessage[] = [];
	for (let index = end - 1; index >= 0 && owed.size > 0; index--) {
		const message = messages[index]!;
		if (!isRestated(message)) continue;
		const digest = messageDigest(message);
		const left = owed.get(digest);
		if (left === undefined) continue;
		if (left > 1) owed.set(digest, left - 1);
		else owed.delete(digest);
		found.unshift(message);
	}
	return found;
}

/** Earlier words restated for agy after its own compaction ({@link UserMessage.restated}). */
export function isRestated(message: Message): message is UserMessage {
	return message.role === "user" && message.restated === true;
}

/**
 * A compaction's summary of the history it replaced. A branch summary is none: the branch agy's conversation
 * followed was left, so agy holds turns the transcript abandoned.
 */
function isCompactionSummary(message: Message): message is UserMessage & { historyRewriteAt: number } {
	return message.role === "user" && message.historyRewriteAt !== undefined && message.branchSummary !== true;
}

/** Input agy takes as is; a compaction summary reaches it inside an update instead. */
function isNewInput(message: Message): message is InputMessage {
	return isInputMessage(message) && !isCompactionSummary(message);
}

function unansweredResult(messages: readonly Message[], toolCallId: string): ToolResultMessage {
	let toolName = "tool";
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		for (const block of message.content)
			if (block.type === "toolCall" && block.id === toolCallId) toolName = block.name;
	}
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text: "No result: the call was interrupted before it finished." }],
		isError: true,
		timestamp: Date.now(),
	};
}

/** How the transcript up to the last message agy holds drifted from what agy received; see {@link ledgerDrift}. */
export interface LedgerDrift {
	/**
	 * Earlier messages OMP rewrote in place since agy received them, counted while none moved and without reading
	 * any: a message that is no longer the one agy received counts only when both were measured.
	 */
	rewritten: number;
	/** Messages OMP added (positive) or dropped (negative) before the last one agy holds. */
	moved: number;
	/** What OMP changed in the last message agy holds, block by block. */
	lastMessage: string[];
}

/** Changed blocks named in {@link LedgerDrift.lastMessage} before the rest is only counted. */
const DRIFT_BLOCKS_NAMED = 8;

/**
 * How the transcript drifted from what agy received, or undefined when it did not. A resume ignores the drift: agy
 * keeps its own copy. It only explains a conversation that later behaves unexpectedly, and names what OMP rewrote.
 */
export function ledgerDrift(messages: readonly Message[], ledger: Ledger): LedgerDrift | undefined {
	const last = ledger.entries.at(-1);
	const anchor = last ? anchorIndex(messages, last) : -1;
	if (!last || anchor < 0) return undefined;
	const moved = anchor - (ledger.entries.length - 1);
	let rewritten = 0;
	if (moved === 0) {
		for (let index = 0; index < anchor; index++)
			if (heldUnread(ledger.entries[index]!, messages[index]!) === false) rewritten++;
	}
	const message = messages[anchor]!;
	const lastMessage = holds(last, message) ? [] : blockChanges(last.blocks ?? [], blockFingerprints(message));
	if (rewritten === 0 && moved === 0 && lastMessage.length === 0) return undefined;
	return { rewritten, moved, lastMessage };
}

/**
 * Where the transcript holds the entry's message, searching from the end, where agy's last message sits. Inputs made
 * in the same millisecond share an identity, so one that still reads as agy received it wins over a rewritten one.
 */
function anchorIndex(messages: readonly Message[], entry: LedgerEntry): number {
	let identified = -1;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (messageIdentity(message) !== entry.identity) continue;
		if (holds(entry, message)) return index;
		if (identified < 0) identified = index;
	}
	return identified;
}

/** Which message this is: its role and creation time, and the call a tool result answers. */
function messageIdentity(message: Message): string {
	return message.role === "toolResult"
		? `toolResult:${message.timestamp}:${message.toolCallId}`
		: `${message.role}:${message.timestamp}`;
}

/** One fingerprint per model-visible content block: its kind, its call id, and a hash of the rest. */
function blockFingerprints(message: Message): string[] {
	return modelContent(message).map(block => {
		const hash = createHash("sha256").update(stableStringifyJson(block)).digest("hex").slice(0, 12);
		const id = block.type === "toolCall" ? block.id : "";
		return `${block.type}|${id}|${hash}`;
	});
}

function blockChanges(before: readonly string[], after: readonly string[]): string[] {
	const changes: string[] = [];
	const label = (fingerprint: string, index: number) => {
		const [kind, id] = fingerprint.split("|");
		return id ? `${kind} ${id}` : `${kind} #${index}`;
	};
	let unnamed = 0;
	for (let index = 0; index < Math.max(before.length, after.length); index++) {
		const was = before[index];
		const now = after[index];
		if (was === now) continue;
		if (changes.length === DRIFT_BLOCKS_NAMED) {
			unnamed++;
			continue;
		}
		if (now === undefined) {
			if (was !== undefined) changes.push(`removed ${label(was, index)}`);
		} else changes.push(`${was === undefined ? "added" : "changed"} ${label(now, index)}`);
	}
	if (unnamed > 0) changes.push(`${unnamed} more blocks changed`);
	return changes;
}

/**
 * Digests of transcript messages, by message and its version. A step records the whole transcript, so without them
 * every steer of a long lane hashed it again. Context messages do not change in place unless their owner bumps the
 * version (`invalidateMessageCache`), and a message rebuilt from a changed source is a new object.
 */
const digests = new WeakMap<Message, { version: number; digest: string }>();

function knownDigest(message: Message): string | undefined {
	const known = digests.get(message);
	return known?.version === messageVersion(message) ? known.digest : undefined;
}

/** Fingerprint of a message's model-visible content, excluding timestamps, usage and presentation metadata. */
export function messageDigest(message: Message): string {
	const known = knownDigest(message);
	if (known !== undefined) return known;
	const digest = createHash("sha256")
		.update(stableStringifyJson(messageContent(message)))
		.update("\n")
		.digest("hex");
	digests.set(message, { version: messageVersion(message), digest });
	return digest;
}

/** A ledger entry that names `message` without reading its content; `digest` only when it is already known. */
function ledgerEntry(message: Message, digest = knownDigest(message)): LedgerEntry {
	const origin = messageOrigin(message);
	return {
		digest,
		toolCallId: message.role === "toolResult" ? message.toolCallId : undefined,
		identity: messageIdentity(message),
		timestamp: message.timestamp,
		origin,
		version: messageVersion(origin),
	};
}

/**
 * Record `messages` as the transcript the live conversation now holds, reading only the last message: it is the
 * step's own reply, which its writer may still change after the step. The earlier ones are recognized by origin and
 * version, so a lane whose history stays on disk keeps it there.
 */
export function ledgerEntries(messages: readonly Message[]): LedgerEntry[] {
	return messages.map((message, index) =>
		index === messages.length - 1
			? { ...ledgerEntry(message, messageDigest(message)), blocks: blockFingerprints(message) }
			: ledgerEntry(message),
	);
}

/**
 * Whether the live conversation still represents `message`, without reading either when it can tell: the same
 * message at the same version holds, and pruning only elides tool-result content agy already received, so a pruned
 * result still matches the original result of the same call. `undefined` when only reading `message` could tell.
 */
function heldUnread(entry: LedgerEntry, message: Message): boolean | undefined {
	if (message.role === "toolResult" && message.prunedAt !== undefined && message.toolCallId === entry.toolCallId)
		return true;
	const origin = messageOrigin(message);
	if (entry.origin === origin) {
		if (entry.version === messageVersion(origin)) return true;
		// Rewritten in place: only a measured entry can tell whether its content still reads the same.
		if (entry.digest === undefined) return false;
	} else if (entry.digest === undefined) {
		// Another object, and agy's never measured: nothing to compare without reading what is gone.
		return undefined;
	}
	const known = knownDigest(message);
	return known === undefined ? undefined : known === entry.digest;
}

/** {@link heldUnread}, reading `message` when only that can tell; a message agy's entry never measured is not it. */
function holds(entry: LedgerEntry, message: Message): boolean {
	return heldUnread(entry, message) ?? (entry.digest !== undefined && entry.digest === messageDigest(message));
}

/**
 * agy keeps the first ~192,000 bytes of a prompt's text and silently drops the rest
 * (measured on 1.5.12). New input alone must stay under this budget.
 */
export const PROMPT_BUDGET_BYTES = 180_000;
/**
 * A handoff carries the earlier conversation's text within this budget, about 35,000 tokens: agy starts without the
 * hundreds of thousands it held, and reads this once. A longer history is summarized first: switching onto agy
 * compacts when {@link antigravityCliHandoffKeepsHistory} is false.
 */
export const HANDOFF_BUDGET_BYTES = 140_000;
/**
 * One handed-off message may use at most this much text, so one long reply cannot crowd out the rest. A typical
 * compaction summary fits whole.
 */
const HANDOFF_MESSAGE_BYTES = 16_000;
/** Room the handoff's own wording and tags take beside the handed-off text. */
const HANDOFF_FRAME_BYTES = 2_000;

/**
 * Brief a fresh agy conversation on the earlier one, then send the new input. The brief holds the earlier
 * user and assistant text, newest kept first, without tool calls, tool results or thinking; agy reads the
 * workspace for the current state. A last reply cut short mid-tool (a parked or aborted call) is the work in
 * progress: its tool calls and the results that followed it come along, within half the budget, so the
 * conversation continues where it stopped. The whole prompt stays within what agy reads of one prompt
 * ({@link PROMPT_BUDGET_BYTES}): the new input is never cut, and the brief shrinks to fit beside it. `omitted`
 * counts the earliest messages left out, and `truncated` the kept ones cut short.
 */
export function handoffPrompt(messages: readonly Message[]): {
	blocks: ContentBlock[];
	omitted: number;
	truncated: number;
} {
	// Restated words are earlier words, not the new input: the brief carries them.
	let split = messages.length;
	while (split > 0 && isInputMessage(messages[split - 1]!) && !isRestated(messages[split - 1]!)) split--;
	const input = messages.slice(split).flatMap(message => (isInputMessage(message) ? inputBlocks(message) : []));
	const inputBytes = textBytes(input);
	if (inputBytes > PROMPT_BUDGET_BYTES) {
		throw tooLong(inputBytes);
	}
	const earlier = messages.slice(0, split);
	const last = earlier.findLastIndex(message => message.role === "assistant");
	const reply = earlier[last];
	const cutShort = reply?.role === "assistant" && reply.stopReason !== "stop" && reply.stopReason !== "length";
	const unfinished =
		cutShort && earlier.slice(last + 1).some(message => message.role === "toolResult") ? earlier.slice(last) : [];
	const inProgress = unfinished.filter(message => !isRestated(message));
	// The newest summary of compacted history leads the brief, so even a brief that leaves recent messages out
	// covers the oldest work.
	const summaryAt = earlier.findLastIndex(
		message => message.role === "user" && message.historyRewriteAt !== undefined,
	);
	const summarized = earlier[summaryAt];
	const summaryText = summarized ? handoffText(summarized) : "";
	const historyEnd = earlier.length - unfinished.length;
	const budget = Math.max(0, Math.min(HANDOFF_BUDGET_BYTES, PROMPT_BUDGET_BYTES - inputBytes) - HANDOFF_FRAME_BYTES);
	let truncated = 0;
	let summary = "";
	if (summaryText) {
		// The summary may take half the budget; it is written to be read whole.
		const capped = capText([{ type: "text", text: summaryText }], Math.floor(budget / 2))[0];
		summary = `<compacted_history written="${utcMinute(earlier[summaryAt]!.timestamp)}">\n${capped?.type === "text" ? capped.text : summaryText}\n</compacted_history>`;
		if (Buffer.byteLength(summaryText) > Math.floor(budget / 2)) truncated++;
	}
	// Each message of the work in progress gets an even share of half of what the summary leaves.
	let left = budget - Buffer.byteLength(summary);
	// What the user pinned and their own words go whole, or are left out and come right after.
	const restated = unfinished
		.filter(isRestated)
		.flatMap(message => inProgressBlocks(message, Number.MAX_SAFE_INTEGER));
	const restatedFits = textBytes(restated) <= left / 2;
	if (restatedFits) left -= textBytes(restated);
	const share = Math.min(HANDOFF_MESSAGE_BYTES, Math.floor(left / 2 / Math.max(1, inProgress.length)));
	const current = [
		...inProgress.flatMap(message => inProgressBlocks(message, share)),
		...(restatedFits ? restated : []),
	];
	truncated += inProgress.filter(message => inProgressBytes(message) > share).length;
	// Newest first, reading each message only when it is next: a long lane's history stays where it is past what
	// fits. What is left out is counted by role, unread.
	const kept: string[] = [];
	let used = textBytes(current) + Buffer.byteLength(summary);
	let omitted = restatedFits ? 0 : unfinished.length - inProgress.length;
	for (let index = historyEnd - 1; index >= 0; index--) {
		const message = earlier[index]!;
		if (index === summaryAt || !carriesText(message)) continue;
		const text = handoffText(message);
		if (!text) continue;
		// What the user pinned and their own words hold as they stand, or not at all.
		const capped = isRestated(message) ? undefined : capText([{ type: "text", text }], HANDOFF_MESSAGE_BYTES)[0];
		const body = capped?.type === "text" ? capped.text : text;
		const entry = `<${message.role} at="${utcMinute(message.timestamp)}">\n${body}\n</${message.role}>`;
		const size = Buffer.byteLength(entry);
		if (used + size > budget) {
			if (isRestated(message)) {
				omitted++;
				continue;
			}
			omitted += earlier.slice(0, index + 1).filter((older, at) => at !== summaryAt && carriesText(older)).length;
			break;
		}
		kept.unshift(entry);
		if (capped && Buffer.byteLength(text) > HANDOFF_MESSAGE_BYTES) truncated++;
		used += size;
	}
	if (kept.length === 0 && omitted === 0 && inProgress.length === 0 && !summaryText) {
		return { blocks: input, omitted: 0, truncated: 0 };
	}
	const messagesText = (summary ? [summary, ...kept] : kept).join("\n");
	const brief = prompt
		.render(handoffTemplate, { omitted, summarized: summary !== "", messages: messagesText })
		.trimEnd();
	const blocks: ContentBlock[] = [{ type: "text", text: `${brief}\n` }];
	if (current.length > 0) {
		blocks.push(
			{ type: "text", text: "<in_progress>\nThe last reply, cut short, and the tool results that followed it:\n" },
			...current,
			{ type: "text", text: "</in_progress>\n" },
		);
	}
	return { blocks: [...blocks, ...input], omitted, truncated };
}

function utcMinute(at: number): string {
	return `${new Date(at).toISOString().slice(0, 16)}Z`;
}

/** The first and last text blocks of an update, which a replay of agy's saved copy skips over. */
const UPDATE_OPEN = "<conversation_update>";
const UPDATE_CLOSE = "</conversation_update>\n";
/** The last block of a tool result agy gets as input. */
const TOOL_RESULT_CLOSE = "</tool_result>";
/** What OMP writes beside the input, each from a block that opens it (up to its first variable) to one that ends it. */
const BESIDE_INPUT: readonly { open: string; close: string }[] = [
	{ open: UPDATE_OPEN, close: UPDATE_CLOSE },
	...[lateToolResultTemplate, toolResultImagesTemplate].map(template => ({
		open: template.slice(0, template.indexOf("{{")),
		close: TOOL_RESULT_CLOSE,
	})),
];
/** What an update may carry beside the new input; agy keeps its own copy of everything before it. */
const UPDATE_BUDGET_BYTES = 96_000;
/** One tool result in an update; the call's arguments and the replies around it carry the rest. */
const UPDATE_TOOL_RESULT_BYTES = 4_000;

/**
 * Tell agy what the conversation gained without it (`foreign`), within what one prompt holds beside the new
 * `input`. A compaction summary always comes along; the other messages are kept newest first, and `omitted`
 * counts the earliest left out; `lost` tells that words restated for agy are among them.
 */
export function updatePrompt(
	foreign: readonly Message[],
	input: readonly ContentBlock[],
): { blocks: ContentBlock[]; omitted: number; lost: boolean } {
	if (foreign.length === 0) return { blocks: [], omitted: 0, lost: false };
	const room = PROMPT_BUDGET_BYTES - textBytes(input);
	const budget = Math.max(0, Math.min(UPDATE_BUDGET_BYTES, room) - HANDOFF_FRAME_BYTES);
	const summary = isCompactionSummary(foreign[0]!) ? updateBlocks(foreign[0]!, budget) : [];
	const first = summary.length > 0 ? 1 : 0;
	const kept: ContentBlock[][] = [];
	let used = textBytes(summary);
	let index = foreign.length - 1;
	for (; index >= first; index--) {
		const blocks = updateBlocks(foreign[index]!, budget);
		const size = textBytes(blocks);
		if (used + size > budget) break;
		kept.unshift(blocks);
		used += size;
	}
	const omitted = index + 1 - first;
	const header = prompt.render(updateTemplate, { omitted }).trimEnd();
	return {
		blocks: [{ type: "text", text: `${header}\n` }, ...summary, ...kept.flat(), { type: "text", text: UPDATE_CLOSE }],
		omitted,
		lost: foreign.slice(first, first + omitted).some(isRestated),
	};
}

function updateBlocks(message: Message, budget: number): ContentBlock[] {
	if (!isCompactionSummary(message)) {
		return inProgressBlocks(
			message,
			message.role === "toolResult"
				? UPDATE_TOOL_RESULT_BYTES
				: isRestated(message)
					? UPDATE_BUDGET_BYTES
					: HANDOFF_MESSAGE_BYTES,
		);
	}
	return [
		{ type: "text", text: "<compacted_history>\n" },
		...capText([{ type: "text", text: handoffText(message) }], Math.floor(budget / 2)),
		{ type: "text", text: "\n</compacted_history>" },
	];
}

/** A message of the work in progress, whole but for text over `limit` bytes. */
function inProgressBlocks(message: Message, limit: number): ContentBlock[] {
	const body: ContentBlock[] = [];
	if (message.role === "toolResult") {
		const attrs = ` name=${JSON.stringify(message.toolName)}${message.isError ? " error=true" : ""}`;
		return [
			{ type: "text", text: `<tool_result${attrs}>` },
			...capText(contentBlocks(message.content), limit),
			{ type: "text", text: "</tool_result>" },
		];
	}
	if (typeof message.content === "string") body.push({ type: "text", text: message.content });
	else
		for (const part of message.content) {
			if (part.type === "text") body.push({ type: "text", text: part.text });
			else if (part.type === "image") body.push({ type: "image", data: part.data, mimeType: part.mimeType });
			else if (part.type === "toolCall") {
				body.push({
					type: "text",
					text: `<tool_call name=${JSON.stringify(part.name)}>${stableStringifyJson(part.arguments)}</tool_call>`,
				});
			}
		}
	return [
		{ type: "text", text: `<${message.role}>` },
		...capText(body, limit),
		{ type: "text", text: `</${message.role}>` },
	];
}

function inProgressBytes(message: Message): number {
	if (typeof message.content === "string") return Buffer.byteLength(message.content);
	let total = 0;
	for (const part of message.content) if (part.type === "text") total += Buffer.byteLength(part.text);
	return total;
}

/**
 * Whether agy keeps all of `messages` in view. A transcript that records an agy step resumes agy's saved
 * conversation and syncs what it missed, so no brief is needed. Otherwise a fresh agy conversation is briefed,
 * and keeps everything when no message is left out; a message the brief cuts to {@link HANDOFF_MESSAGE_BYTES}
 * still counts as kept: compacting cannot shorten it.
 */
export function antigravityCliHandoffKeepsHistory(messages: readonly Message[]): boolean {
	// From the newest: agy's latest reply is the one still in memory, and only its replies are read.
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (
			message.role === "assistant" &&
			message.provider === AGY_PROVIDER &&
			message.providerPayload?.type === "antigravityCli"
		)
			return true;
	}
	try {
		return handoffPrompt(messages).omitted === 0;
	} catch {
		return false;
	}
}

/** Whether a handoff may carry text of `message`, told by its role alone: tool results carry none. */
function carriesText(message: Message): boolean {
	return message.role !== "toolResult";
}

/** The visible text a handoff carries for one earlier message; none for tool results. */
function handoffText(message: Message): string {
	if (message.role === "toolResult") return "";
	if (typeof message.content === "string") return message.content.trim();
	const parts: string[] = [];
	for (const part of message.content) if (part.type === "text" && part.text.trim()) parts.push(part.text.trim());
	return parts.join("\n\n");
}

/**
 * A reply of agy's that an abort or a failure cut off; agy keeps its own record of it. The only calls it may carry
 * are agy's own, which agy ran and keeps.
 */
function isCutOffReply(message: Message, native: ReadonlySet<string>): boolean {
	return (
		message.role === "assistant" &&
		message.provider === AGY_PROVIDER &&
		(message.stopReason === "aborted" || message.stopReason === "error") &&
		message.content.every(block => block.type !== "toolCall" || native.has(block.id))
	);
}

/** Keep each text block's head within `limit` bytes for the message, marking what was cut. */
function capText(blocks: ContentBlock[], limit: number): ContentBlock[] {
	let remaining = limit;
	return blocks.map(block => {
		if (block.type !== "text") return block;
		const bytes = Buffer.byteLength(block.text);
		if (bytes <= remaining) {
			remaining -= bytes;
			return block;
		}
		const head = Buffer.from(block.text)
			.subarray(0, Math.max(0, remaining))
			.toString("utf8")
			.replace(/\uFFFD$/, "");
		remaining = 0;
		return { type: "text", text: `${head}\n[… ${bytes - Buffer.byteLength(head)} bytes of this message omitted …]` };
	});
}

/**
 * What of `input` one prompt takes beside `beside`, and the restated words it leaves for the next input. agy keeps only
 * a prompt's first {@link PROMPT_BUDGET_BYTES}; the input itself has that room first, and restated words go whole or
 * wait, never cut, so a replay of agy's saved conversation reads them as they were sent.
 */
export function promptInput(
	input: readonly InputMessage[],
	beside: readonly ContentBlock[],
): { send: InputMessage[]; withheld: InputMessage[] } {
	const restated = input.filter(isRestated);
	const fits =
		restated.length === 0 || textBytes(beside) + textBytes(input.flatMap(inputBlocks)) <= PROMPT_BUDGET_BYTES;
	return fits
		? { send: [...input], withheld: [] }
		: { send: input.filter(message => !isRestated(message)), withheld: restated };
}

export function textBytes(blocks: readonly ContentBlock[]): number {
	let total = 0;
	for (const block of blocks) if (block.type === "text") total += Buffer.byteLength(block.text);
	return total;
}

/** Supply the actual delayed result only after agy's old prompt has confirmed cancellation. */
export function lateToolResultPrompt(result: ToolResultMessage): ContentBlock[] {
	return [
		{
			type: "text",
			text: prompt.render(lateToolResultTemplate, {
				toolName: result.toolName,
				toolCallId: result.toolCallId,
				isError: result.isError,
			}),
		},
		...contentBlocks(result.content),
		{ type: "text", text: TOOL_RESULT_CLOSE },
	];
}

/** Deliver MCP tool-result images as ACP prompt blocks because agy offloads MCP media to unexposed files. */
export function toolResultImagesPrompt(result: ToolResultMessage): ContentBlock[] {
	const images = result.content.filter((part): part is ImageContent => part.type === "image");
	if (images.length === 0) return [];
	return [
		{
			type: "text",
			text: prompt.render(toolResultImagesTemplate, {
				toolCallId: result.toolCallId,
				toolName: result.toolName,
				isError: result.isError,
			}),
		},
		...contentBlocks(images),
		{ type: "text", text: TOOL_RESULT_CLOSE },
	];
}

/**
 * `beside` and `messages` in as few prompts as agy reads whole ({@link PROMPT_BUDGET_BYTES}): what a prompt holds past
 * that, agy never sees, so a single message past it is refused.
 */
export function inputPrompts(beside: readonly ContentBlock[], messages: readonly InputMessage[]): ContentBlock[][] {
	const prompts: ContentBlock[][] = [];
	let current = [...beside];
	for (const message of messages) {
		const blocks = inputBlocks(message);
		if (current.length > 0 && textBytes(current) + textBytes(blocks) > PROMPT_BUDGET_BYTES) {
			prompts.push(current);
			current = [];
		}
		current.push(...blocks);
	}
	if (current.length > 0) prompts.push(current);
	const longest = Math.max(0, ...prompts.map(textBytes));
	if (longest > PROMPT_BUDGET_BYTES) throw tooLong(longest);
	return prompts;
}

function tooLong(bytes: number): Error {
	return new Error(
		`This message has ${Math.ceil(bytes / 1000)} KB of text; Antigravity CLI accepts at most ${PROMPT_BUDGET_BYTES / 1000} KB in one prompt.`,
	);
}

/** ACP input preserves text/image ordering and the complete image bytes. */
export function inputBlocks(message: InputMessage): ContentBlock[] {
	return contentBlocks(message.content);
}

/** Asks agy to finish a reply an exit or a failure cut off, when a request brings nothing it lacks. */
export const CONTINUE_PROMPT = "Continue.";

/** The newest input a conversation received, oldest first, and how many text blocks it held before them. */
export interface ReceivedInput {
	input: InputMessage[];
	before: number;
}

/** How many received messages tell where a saved copy stands: enough that no fork repeats them by chance. */
const ALIGNED_INPUTS = 32;

/**
 * The newest input agy's conversation `conversationId` received by the transcript `messages`: those of its first `end`,
 * and past them what it took while its last step ran (`steered` digests). A reply is asked for its record only where
 * the input ends, and a long lane's history stays where it is.
 */
export function receivedInput(
	messages: readonly Message[],
	end: number,
	conversationId: string,
	steered: readonly string[] = [],
): ReceivedInput {
	const input = partitionTaken(messages.slice(end), steered).taken;
	let first = end;
	for (let found = input.length; first > 0 && found < ALIGNED_INPUTS; first--) {
		if (isNewInput(messages[first - 1]!)) found++;
	}
	const record = (index: number) => {
		const message = messages[index]!;
		const payload = message.role === "assistant" ? message.providerPayload : undefined;
		return payload?.type === "antigravityCli" ? payload : undefined;
	};
	const start = first;
	// An earlier conversation's input reached this one in its brief. Its replies all come before this one's.
	const replies: number[] = [];
	for (let index = start; index < end; index++) {
		const message = messages[index]!;
		if (message.role === "assistant" && message.provider === AGY_PROVIDER) replies.push(index);
	}
	let low = 0;
	let high = replies.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		// A reply cut short can name no conversation: the next that does decides for it.
		let at = middle;
		while (at < high && record(replies[at]!) === undefined) at++;
		if (at < high && record(replies[at]!)?.conversationId !== conversationId) {
			low = at + 1;
			first = replies[at]! + 1;
		} else high = middle;
	}
	let before = 0;
	for (let index = first - 1; first === start && index >= 0; index--) {
		const reply = record(index);
		if (!reply) continue;
		if (reply.conversationId === conversationId) before = reply.textBlocks ?? 0;
		break;
	}
	return { input: [...messages.slice(first, end).filter(isNewInput), ...input], before };
}

/** The input conversation `ledger` represents has received by the transcript `messages`: none its step held back. */
export function ledgerInput(messages: readonly Message[], ledger: Ledger, conversationId: string): ReceivedInput {
	const last = ledger.entries.at(-1);
	const end = last ? anchorIndex(messages, last) + 1 : 0;
	const received = receivedInput(messages, end, conversationId, ledger.steered);
	const withheld = new Set<Message>(withheldInput(messages, end, ledger));
	return { ...received, input: received.input.filter(message => !withheld.has(message)) };
}

/**
 * `messages` parted into the input agy took already, one for each `steered` digest, and the rest; `dropped` tells that
 * the transcript lacks some of what agy took.
 */
export function partitionTaken(
	messages: readonly Message[],
	steered: readonly string[] = [],
): { taken: InputMessage[]; rest: Message[]; dropped: boolean } {
	const owed = new Map<string, number>();
	for (const digest of steered) owed.set(digest, (owed.get(digest) ?? 0) + 1);
	const taken: InputMessage[] = [];
	const rest: Message[] = [];
	for (const message of messages) {
		const digest = owed.size > 0 && isInputMessage(message) ? messageDigest(message) : undefined;
		const left = digest === undefined ? undefined : owed.get(digest);
		if (digest === undefined || left === undefined) rest.push(message);
		else {
			if (left > 1) owed.set(digest, left - 1);
			else owed.delete(digest);
			if (isNewInput(message)) taken.push(message);
		}
	}
	return { taken, rest, dropped: owed.size > 0 };
}

/** How many of its newest text blocks a conversation records: more than agy takes while one of its tools runs. */
const RECORDED_BLOCKS = 32;

/** The text blocks a conversation was sent: how many, and the newest as digests, oldest first. */
export interface SentBlocks {
	count: number;
	/**
	 * A block that came in one prompt with the one before it is marked {@link SAME_PROMPT}. None in what an older build
	 * recorded: the count alone is known.
	 */
	newest?: readonly string[];
}

/** agy has a prompt whole or not at all. */
const SAME_PROMPT = "+";

/** What a conversation that was sent `sent` has been sent after a prompt of `texts`. */
export function sentAfter(sent: SentBlocks, texts: readonly string[]): SentBlocks {
	const prompt = texts.map((text, index) => (index > 0 ? SAME_PROMPT : "") + blockDigest(text));
	return {
		count: sent.count + texts.length,
		newest: [...(sent.newest ?? []), ...prompt].slice(-RECORDED_BLOCKS),
	};
}

/** What a conversation was sent by its saved copy, `replayed`: agy keeps these, whatever prompts they came in. */
export function sentBySaved(replayed: readonly string[]): SentBlocks {
	return { count: replayed.length, newest: replayed.slice(-RECORDED_BLOCKS).map(blockDigest) };
}

function blockDigest(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

/** Where agy's saved copy stands beside what its conversation was sent. */
export interface SavedCopy {
	/** Blocks of the copy up to the newest it holds of what was recorded; what follows came after that. */
	received: number;
	/** Newer received input the copy lacks: agy gets it again. */
	unsaved: InputMessage[];
}

/**
 * How much of what its conversation was `sent` agy's saved copy holds, `replayed` as text blocks. agy saves a message
 * that arrives while its tools run only after them, and an exit before then loses it: so the copy holds what was sent in
 * order, and may lack the last prompts of it, and then nothing follows. Undefined when it holds anything else, such as
 * another fork's turns, or when what it lacks is not input of `receivedBy`, read only then.
 */
export function savedCopy(
	receivedBy: () => ReceivedInput,
	replayed: readonly string[],
	sent: SentBlocks,
): SavedCopy | undefined {
	const { newest } = sent;
	if (!newest) return savedCopyByInput(receivedBy, replayed, sent.count);
	const start = sent.count - newest.length;
	let held = 0;
	while (held < newest.length) {
		const text = replayed[start + held];
		if (text === undefined || blockDigest(text) !== newest[held]?.replace(SAME_PROMPT, "")) break;
		held++;
	}
	const received = start + held;
	if (held === newest.length) return { received, unsaved: [] };
	if (held === 0 || replayed.length > received || newest[held]?.startsWith(SAME_PROMPT)) return undefined;
	const unsaved = inputOf(newest.slice(held), receivedBy().input);
	return unsaved && { received, unsaved };
}

/**
 * The messages of `input` whose text the `lost` blocks are, oldest first. A continue prompt of OMP's own needs no second
 * time; any other block that is no message's leaves it undefined.
 */
function inputOf(lost: readonly string[], input: readonly InputMessage[]): InputMessage[] | undefined {
	const left = new Map<string, number>();
	for (const block of lost) {
		const digest = block.replace(SAME_PROMPT, "");
		left.set(digest, (left.get(digest) ?? 0) + 1);
	}
	const found: InputMessage[] = [];
	for (let index = input.length - 1; index >= 0 && left.size > 0; index--) {
		const message = input[index]!;
		const needed = new Map<string, number>();
		for (const text of inputTexts(message)) {
			const digest = blockDigest(text);
			needed.set(digest, (needed.get(digest) ?? 0) + 1);
		}
		if (needed.size === 0 || [...needed].some(([digest, count]) => (left.get(digest) ?? 0) < count)) continue;
		for (const [digest, count] of needed) {
			const rest = (left.get(digest) ?? 0) - count;
			if (rest > 0) left.set(digest, rest);
			else left.delete(digest);
		}
		found.unshift(message);
	}
	left.delete(blockDigest(CONTINUE_PROMPT));
	return left.size === 0 ? found : undefined;
}

/** So many received messages in a row at a copy's end are this conversation's, not another fork's by chance. */
const OWN_RUN = 3;
/** How far a saved copy's blocks may stand from where an older build counted them. */
const COUNT_DRIFT = 8;

/**
 * {@link savedCopy} of a conversation an older build recorded, which counted its blocks only. A copy of as many holds
 * all of them. The count is off by one on healthy conversations, though: those builds missed a message agy took between
 * two steps. So the newest input is aligned with the copy in order, apart from what OMP wrote beside it: what the copy
 * lacks at the end is unsaved. Undefined when it holds none of the input, or another fork's before its end.
 */
function savedCopyByInput(
	receivedBy: () => ReceivedInput,
	replayed: readonly string[],
	counted: number,
): SavedCopy | undefined {
	if (replayed.length === counted) return { received: counted, unsaved: [] };
	const received = receivedBy();
	const own = received.input.flatMap((message, index) => inputTexts(message).map(text => ({ text, index })));
	const start = Math.max(0, received.before - COUNT_DRIFT);
	const beside = besideInput(replayed);
	const held = replayed.flatMap((text, at) => (at < start || beside[at] ? [] : [{ text, at }]));
	// The longest run of blocks both sides hold in order, for each pair of places to go on from.
	const width = held.length + 1;
	const common = new Uint32Array((own.length + 1) * width);
	for (let mine = own.length - 1; mine >= 0; mine--) {
		for (let at = held.length - 1; at >= 0; at--) {
			common[mine * width + at] =
				own[mine]!.text === held[at]!.text
					? 1 + common[(mine + 1) * width + at + 1]!
					: Math.max(common[(mine + 1) * width + at]!, common[mine * width + at + 1]!);
		}
	}
	let mine = 0;
	let at = 0;
	let end = 0;
	let newest = -1;
	// How many blocks of that message matched.
	let blocks = 0;
	// Blocks since the last match that only the copy holds, less those only the transcript does: OMP may have rewritten
	// a message agy keeps as it was sent.
	let unmatched = 0;
	// Received input matched since the copy last held something else.
	let run = Number.POSITIVE_INFINITY;
	while (mine < own.length && common[mine * width + at]! > 0) {
		if (own[mine]!.text === held[at]!.text) {
			if (newest >= 0 && unmatched > 0) run = 0;
			if (own[mine]!.index !== newest) {
				run++;
				blocks = 0;
			}
			newest = own[mine]!.index;
			blocks++;
			unmatched = 0;
			end = held[at]!.at + 1;
			mine++;
			at++;
		} else if (common[mine * width + at + 1] === common[mine * width + at]) {
			unmatched++;
			at++;
		} else {
			unmatched--;
			mine++;
		}
	}
	if (newest < 0) return undefined;
	// agy has a message whole or not at all: part of one is another's.
	if (own.filter(block => block.index === newest).length !== blocks) return undefined;
	// A copy that holds more than was counted, and something else just before the end, may be another fork's that ended
	// on the same words. Farther back, it is input the transcript never recorded: this conversation went on past it.
	if (replayed.length > counted && run < OWN_RUN) return undefined;
	// A replay counts no images, so nothing tells of a message without text.
	const unsaved = received.input.slice(newest + 1).filter(message => inputTexts(message).length > 0);
	return { received: end, unsaved };
}

/** Which of the blocks a copy replays OMP wrote beside the input, in sections of its own: updates and tool results. */
function besideInput(replayed: readonly string[]): boolean[] {
	let close: string | undefined;
	return replayed.map(text => {
		close ??= BESIDE_INPUT.find(section => text.startsWith(section.open))?.close;
		if (close === undefined) return false;
		if (text === close) close = undefined;
		return true;
	});
}

function inputTexts(message: InputMessage): string[] {
	return promptTexts(inputBlocks(message));
}

/** The text blocks of a prompt: a replay of agy's saved copy tells these and no others. */
export function promptTexts(blocks: readonly ContentBlock[]): string[] {
	return blocks.flatMap(block => (block.type === "text" ? [block.text] : []));
}

/** The text of what OMP writes beside a request's input, as agy may have got it. */
export interface BesideInput {
	/** What the transcript gained without agy, as it reads beside less or more of the input, which it leaves room for. */
	updates: readonly (readonly string[])[];
	/** The result of the call agy waits for, as a late result tells it. */
	result: readonly string[];
	/** The images of that result, which go ahead of its text. */
	images: readonly string[];
}

/** What OMP writes beside the input of `plan`. */
export function besideInputOf({ foreign, toolResult, input }: TurnPlan & { kind: "resume" }): BesideInput {
	const fresh = input.filter(message => !isRestated(message));
	return {
		updates:
			foreign.length > 0
				? [...fresh.keys(), fresh.length].map(count =>
						promptTexts(updatePrompt(foreign, fresh.slice(0, count).flatMap(inputBlocks)).blocks),
					)
				: [],
		result: toolResult ? promptTexts(lateToolResultPrompt(toolResult)) : [],
		images: toolResult ? promptTexts(toolResultImagesPrompt(toolResult)) : [],
	};
}

/** The user's own words, not a notice of OMP's or another agent's. */
function isUserWords(message: InputMessage): boolean {
	return message.role === "user" && message.attribution !== "agent";
}

/** What agy still lacks of a request an exit or a failure cut off. */
export interface OwedInput {
	input: InputMessage[];
	/** agy has the request's update. */
	updated: boolean;
	/** agy has the whole result of the call it waited for. */
	answered: boolean;
}

/**
 * What of `input` agy still lacks, given the text blocks it replayed from its saved conversation: a step an exit or a
 * failure cut short sent the rest. The blocks past the `recorded` ones must be the first messages of that input, apart
 * from continue prompts, what OMP writes `beside` it, and restated words the step held back ({@link promptInput}: they go
 * whole or wait), which agy still lacks. Notices may stand elsewhere among the user's words: all go out as they were
 * queued, and the transcript can record the notices first. Anything else is input the transcript lacks, such as turns
 * a rollback dropped or another fork's, and the result is undefined. An older build's record does not tell its own
 * sections from the ones sent after it (`beside` undefined), or counts no blocks at all: agy then received the longest
 * leading part of `input` that ends its replay.
 */
export function owedInput(
	input: readonly InputMessage[],
	replayed: readonly string[],
	recorded: number | undefined,
	beside?: BesideInput,
): OwedInput | undefined {
	const texts = input.map(inputTexts);
	const stands = (blocks: readonly string[], at: number) =>
		blocks.length > 0 && blocks.every((block, index) => replayed[at + index] === block);
	if (recorded === undefined) {
		let count = input.length;
		for (; count > 0; count--) {
			const tail = texts.slice(0, count).flat();
			if (texts[count - 1]?.length !== 0 && stands(tail, replayed.length - tail.length)) break;
		}
		return { input: input.slice(count), updated: false, answered: false };
	}
	const sections = besideInput(replayed);
	const taken = new Set<number>();
	let lastOfUser = -1;
	let updated = false;
	let answered = false;
	for (let at = recorded; at < replayed.length;) {
		if (sections[at]) {
			if (!beside) {
				at++;
				continue;
			}
			const section = [...beside.updates, beside.result, beside.images].find(blocks => stands(blocks, at));
			if (!section) return undefined;
			if (section === beside.result) answered = true;
			else if (section !== beside.images) updated = true;
			at += section.length;
			continue;
		}
		const index = texts.findIndex((blocks, index) => !taken.has(index) && stands(blocks, at));
		if (index >= 0) {
			// A prompt that carries new input carries the update too.
			if (beside && beside.updates.length > 0 && !updated) return undefined;
			if (isUserWords(input[index]!)) {
				if (index < lastOfUser) return undefined;
				lastOfUser = index;
			}
			taken.add(index);
			at += texts[index]!.length;
		} else if (replayed[at] === CONTINUE_PROMPT) at++;
		else return undefined;
	}
	const last = Math.max(-1, ...taken);
	// A message without text reaches agy only as images, which a load does not count: it went with those after it.
	const passed = input.slice(0, last + 1).filter((_, index) => !taken.has(index) && texts[index]!.length > 0);
	if (!passed.every(isRestated)) return undefined;
	return { input: [...passed, ...input.slice(last + 1)], updated, answered };
}

/** Whether a transcript message can be sent directly as ACP user input. */
export function isInputMessage(message: Message): message is InputMessage {
	return message.role === "user" || message.role === "developer";
}

function contentBlocks(content: string | readonly (TextContent | ImageContent)[]): ContentBlock[] {
	if (typeof content === "string") return [{ type: "text", text: content }];
	return content.map(part =>
		part.type === "text"
			? { type: "text", text: part.text }
			: { type: "image", data: part.data, mimeType: part.mimeType },
	);
}

/** A content block as the model reads it. */
type ModelBlock =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string }
	| { type: "thinking"; thinking: string }
	| { type: "toolCall"; id: string; name: string; arguments: unknown };

function modelContent(message: Message): ModelBlock[] {
	if (typeof message.content === "string") return [{ type: "text", text: message.content }];
	return message.content.flatMap((part): ModelBlock[] => {
		switch (part.type) {
			case "text":
				return [{ type: part.type, text: part.text }];
			case "image":
				return [{ type: part.type, data: part.data, mimeType: part.mimeType }];
			case "thinking":
				return [{ type: part.type, thinking: part.thinking }];
			case "toolCall":
				return [{ type: part.type, id: part.id, name: part.name, arguments: part.arguments }];
			// Opaque blocks from other providers are not sent to agy.
			default:
				return [];
		}
	});
}

function messageContent(message: Message): unknown {
	const content = modelContent(message);
	return message.role === "toolResult"
		? {
				role: message.role,
				toolCallId: message.toolCallId,
				toolName: message.toolName,
				isError: message.isError,
				content,
			}
		: { role: message.role, content };
}
