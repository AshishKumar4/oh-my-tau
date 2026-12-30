/**
 * `/reground`: the agent rereads the conversation as it was, the user's own words and its answers to them, and checks
 * itself against them. The words come in as one message of the session's, not the user's: the block of the user's
 * words a compaction keeps does that job afterwards, so compactions leave the message out.
 */
import * as fs from "node:fs";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import * as prompt from "@oh-my-pi/pi-utils/prompt";
import regroundTemplate from "../prompts/system/reground.md" with { type: "text" };
import { type ConversationRecord, readConversation } from "./conversation";
import type { CustomMessage } from "./messages";
import type { SessionManager } from "./session-manager";
import { instantAt, localMinute, type TimeWindow } from "./time-window";

/** Custom type of the message `/reground` sends. */
export const REGROUND_MESSAGE_TYPE = "reground";
/** The most tokens the conversation a reground brings may take, and its share of the model's window. */
const REGROUND_TOKENS = 30_000;
const REGROUND_WINDOW_SHARE = 0.03;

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

/** The records of `records` the budget holds, newest back, and the time before which nothing was taken. */
interface Chosen {
	records: ConversationRecord[];
	older: number | undefined;
}

/** What `/reground` sends, and what it took. */
export interface Reground {
	message: Pick<CustomMessage<RegroundDetails>, "customType" | "content" | "display" | "details" | "attribution">;
	details: RegroundDetails;
}

export interface RegroundDetails {
	messages: number;
	tokens: number;
	since?: number;
	/** The newest message left out for the budget; older ones are left out too. */
	olderThan?: number;
	focus?: string;
}

/**
 * The reground message for `request` on the session `manager` holds, read as `session://<id>/conversation` reads it
 * (answers to notices included), newest back within {@link REGROUND_TOKENS} and {@link REGROUND_WINDOW_SHARE} of
 * `model`'s window, as `count` counts tokens.
 */
export async function buildReground(
	manager: SessionManager,
	request: RegroundRequest,
	model: Model | undefined,
	count: (text: string) => number,
): Promise<Reground> {
	await manager.flush();
	const file = manager.getSessionFile();
	// A session that keeps no file, or has not written it yet, reads its live branch.
	const source = file && fs.existsSync(file) ? file : manager.getBranch();
	const records = await readConversation(source, { ...request.window });
	const contextWindow = model?.contextWindow ?? 0;
	const budget =
		contextWindow > 0
			? Math.min(REGROUND_TOKENS, Math.floor(contextWindow * REGROUND_WINDOW_SHARE))
			: REGROUND_TOKENS;
	const session = manager.getSessionId();
	const render = (chosen: Chosen) =>
		prompt.render(regroundTemplate, {
			session,
			since: request.window?.since === undefined ? undefined : localMinute(request.window.since),
			older: chosen.older === undefined ? undefined : new Date(chosen.older).toISOString(),
			focus: request.focus,
			records: chosen.records.map(record => ({
				when: localMinute(record.at),
				kind: record.to === "notice" ? "answer to a notice" : record.kind,
				text: record.text,
				answered: record.kind === "user" ? record.question : undefined,
			})),
		});
	const chosen: Chosen = { records: [], older: undefined };
	// Newest back: each record priced by what it adds to the message, then the whole counted once more.
	const empty = count(render(chosen));
	let used = empty;
	for (let index = records.length - 1; index >= 0; index--) {
		const record = records[index];
		const adds = count(render({ records: [record], older: undefined })) - empty;
		if (used + adds > budget) {
			chosen.older = record.at + 1;
			break;
		}
		used += adds;
		chosen.records.unshift(record);
	}
	let content = render(chosen);
	while (chosen.records.length > 0 && count(content) > budget) {
		const dropped = chosen.records.shift();
		if (dropped) chosen.older = dropped.at + 1;
		content = render(chosen);
	}
	const details: RegroundDetails = {
		messages: chosen.records.length,
		tokens: count(content),
		...(request.window?.since !== undefined && { since: request.window.since }),
		...(chosen.older !== undefined && { olderThan: chosen.older }),
		...(request.focus !== undefined && { focus: request.focus }),
	};
	return {
		message: { customType: REGROUND_MESSAGE_TYPE, content, display: false, details, attribution: "user" },
		details,
	};
}

/**
 * `messages` without what `/reground` sent: the summaries and archives a compaction writes keep none of it, since the
 * block of the user's words does that job.
 */
export function withoutReground(messages: AgentMessage[]): AgentMessage[] {
	return messages.filter(message => !(message.role === "custom" && message.customType === REGROUND_MESSAGE_TYPE));
}
