/**
 * The conversation layer of a session: what the user wrote, in their own words, and the agent's answers to it.
 *
 * One rule for every reader: the block a compaction keeps, `session://<id>/conversation`, `archive.messages` and the
 * transcript views. The user's words are what they typed or sent from a phone, a `/skill:` invocation's arguments, a
 * collab peer's prompt, and an answer to the agent's question with that question. Notices, reminders, messages
 * between agents, tool output and anything written for the user by another session (`sentBy`) are not.
 *
 * An answer is the text that ends a turn, the text of a message that asks the user something (with the question), or,
 * when the user writes again before either, the last text they read before that. Every other text is interim. The
 * first answer after the user's words, and every question, answers the user; the others answer what else started a
 * turn, and readers show them only when asked.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { fieldQuestions } from "../tools/html-form/data";
import { parseHtmlForm } from "../tools/html-form/parse";
import { type BranchLine, branchLines } from "./branch-file";
import { isUserWrittenPrompt } from "./messages";
import type { SessionEntry } from "./session-entries";
import { ToolError } from "../tools/tool-errors";
import { inWindow, type TimeWindow } from "./time-window";
import { USER_TURN_CUSTOM_TYPES } from "./transcript/messages";
import { titleTextFromSkillPrompt } from "./transcript/skill-title-input";
import { customMessageEntryMessage, textContent } from "./transcript/transcript-entry";

/** The tool through which the agent asks the user. */
const ASK_TOOL = "ask";

/** How an answer ended: with the turn, with a question to the user, or with the user writing again. */
export type AnswerEnding = "turn" | "ask" | "interjected";

/** The user's own words, or an answer to them. */
export type ConversationKind = "user" | "answer";

/** One message of the conversation layer, whole. */
export interface ConversationRecord {
	kind: ConversationKind;
	/** Entry id in the session file. */
	entry: string;
	/** Unix milliseconds the message was written. */
	at: number;
	text: string;
	/** The question a user's answer replies to, or the questions an answer asks. */
	question?: string;
	/** Set on the user's words when `text` holds more than they wrote; see {@link UserWords.own}. */
	own?: string[];
	/** Set on answers. */
	ending?: AnswerEnding;
	/**
	 * Set on answers: `user` for the first answer after the user's words and every question to them, `notice` for an
	 * answer to something else that started a turn (a background job's result, a message of another agent).
	 */
	to?: "user" | "notice";
}

/** The user's own words in one message: their text, and the question they answered when they answered one. */
export interface UserWords {
	text: string;
	question?: string;
	/**
	 * What the user wrote themselves, when `text` holds more: an answer's own words without the question before them,
	 * a note without the option it is on. A quote of the user's is checked against these alone.
	 */
	own?: string[];
}

/** What the user wrote themselves in `words`. */
export function ownWords(words: UserWords): string[] {
	return words.own ?? [words.text];
}

/**
 * The user's own words in `message`; undefined for anything the user did not write: agent and system messages,
 * notices, a message another session wrote in the user's voice, an answer the deadline gave.
 */
export function userWordsOf(message: AgentMessage): UserWords | undefined {
	if (message.role === "toolResult") return askAnswerOf(message);
	if (!isUserWrittenPrompt(message)) return undefined;
	let text: string | undefined;
	if (message.role === "user") {
		if (message.sentBy !== undefined) return undefined;
		// A hook, command or template wrote the content; the user typed the line that asked for it (`""`: none of it).
		text = message.authored ?? textContent(message.content, "\n");
	} else if (message.role === "custom") {
		// A `/skill:` prompt keeps what the user typed, not the expanded skill body, nor what a hook made of it.
		const authored = isRecord(message.details) ? message.details.authored : undefined;
		text =
			typeof authored === "string"
				? authored
				: (titleTextFromSkillPrompt(message) ?? textContent(message.content, "\n"));
	}
	text = text?.trim();
	return text ? { text } : undefined;
}

/** What the user answered to an `ask`, with its questions; undefined when the deadline answered or nothing came. */
function askAnswerOf(message: ToolResultMessage): UserWords | undefined {
	if (message.toolName !== ASK_TOOL || message.isError) return undefined;
	const details = message.details;
	if (!isRecord(details) || details.timedOut === true || !Array.isArray(details.answers)) return undefined;
	const questions: string[] = [];
	const answers: string[] = [];
	const own: string[] = [];
	for (const answer of details.answers) {
		if (!isRecord(answer) || typeof answer.answer !== "string" || !answer.answer.trim()) continue;
		const question = typeof answer.question === "string" ? answer.question.trim() : "";
		questions.push(question);
		own.push(answer.answer.trim());
		answers.push(details.answers.length > 1 && question ? `${question}: ${own.at(-1)}` : own.at(-1)!);
	}
	if (Array.isArray(details.notes)) {
		for (const note of details.notes) {
			if (isRecord(note) && typeof note.text === "string" && note.text.trim()) {
				own.push(note.text.trim());
				answers.push(`${typeof note.option === "string" ? `${note.option}: ` : ""}${own.at(-1)}`);
			}
		}
	}
	if (answers.length === 0) return undefined;
	const asked = questions.filter(Boolean);
	const text = answers.join("\n");
	return {
		text,
		...(asked.length > 0 ? { question: asked.join("\n") } : {}),
		...(own.join("\n") !== text ? { own } : {}),
	};
}

/** The text of an assistant message, without thinking. */
function replyText(message: AssistantMessage): string {
	let text = "";
	for (const block of message.content) {
		if (block.type === "text" && block.text.trim()) text += (text ? "\n" : "") + block.text.trim();
	}
	return text;
}

/** The questions of the `ask` calls in `message`; undefined when it asks the user nothing. */
function askedQuestions(message: AssistantMessage): string[] | undefined {
	let questions: string[] | undefined;
	for (const block of message.content) {
		if (block.type !== "toolCall" || block.name !== ASK_TOOL) continue;
		questions ??= [];
		questions.push(...callQuestions(block));
	}
	return questions;
}

/** The questions an `ask` call puts: the labels of its form's fields, or a harness schema's `questions`. */
function callQuestions(call: ToolCall): string[] {
	const args = call.arguments;
	if (typeof args.html === "string") return [...fieldQuestions(parseHtmlForm(args.html)).values()];
	if (!Array.isArray(args.questions)) return [];
	return args.questions.flatMap(entry =>
		isRecord(entry) && typeof entry.question === "string" ? [entry.question] : [],
	);
}

/**
 * The user's own words in `entry` and when the session took them in. Reads no payload of an entry that cannot hold
 * them, so a session's cold history stays on disk.
 */
export function userWordsOfEntry(entry: SessionEntry): (UserWords & { at: number }) | undefined {
	let message: AgentMessage | undefined;
	if (entry.type === "message") message = entry.message;
	else if (entry.type === "custom_message" && USER_TURN_CUSTOM_TYPES.has(entry.customType)) {
		message = customMessageEntryMessage(entry);
	}
	const words = message && userWordsOf(message);
	return words && { ...words, at: Date.parse(entry.timestamp) };
}

/**
 * The message an entry of a session file contributes to the conversation, timed when the session took it in: a
 * reply is stamped when it starts and written when it ends, and its end is when the user could read it.
 */
export function conversationMessageOf(entry: SessionEntry): AgentMessage | undefined {
	if (entry.type === "message") return { ...entry.message, timestamp: Date.parse(entry.timestamp) };
	if (entry.type === "custom_message") return customMessageEntryMessage(entry);
	return undefined;
}

/** What the messages newer than the one being sorted settled, newest first: whether an older text answered. */
type Upcoming = "open" | "text" | "stop" | "words" | "settled";

/**
 * Sorts a branch into the conversation layer, newest message first, so a reader can stop where it has enough. Whether a
 * reply's text is an answer depends only on what came after it, so each record is final once made; whom an answer
 * answers is known once the user's words before it are read ({@link ConversationRecord.to}).
 */
export class ConversationSorter {
	#upcoming: Upcoming = "open";
	/** The oldest answer made since the newest user's words read: the first answer after the words before it. */
	#unclaimed: ConversationRecord | undefined;

	/** Takes the next older message of the branch; the record it makes, if any. */
	add(entry: string, message: AgentMessage): ConversationRecord | undefined {
		if (message.role === "assistant") return this.#reply(entry, message);
		const words = userWordsOf(message);
		if (!words) return undefined;
		// The user wrote: a text they read last before this answered them, unless a question came between.
		this.#upcoming = message.role === "toolResult" ? "settled" : "words";
		if (this.#unclaimed) this.#unclaimed.to = "user";
		this.#unclaimed = undefined;
		return { kind: "user", entry, at: message.timestamp, ...words };
	}

	#reply(entry: string, message: AssistantMessage): ConversationRecord | undefined {
		const text = replyText(message);
		const questions = askedQuestions(message);
		if (questions) {
			this.#upcoming = "settled";
			if (!text && questions.length === 0) return undefined;
			return this.#answer({
				entry,
				at: message.timestamp,
				text,
				ending: "ask",
				to: "user",
				...(questions.length > 0 ? { question: questions.join("\n") } : {}),
			});
		}
		if (message.stopReason === "stop") {
			// A turn that ends without text ends on the last text before it.
			if (!text) {
				this.#upcoming = "stop";
				return undefined;
			}
			this.#upcoming = "settled";
			return this.#answer({ entry, at: message.timestamp, text, ending: "turn", to: "notice" });
		}
		if (!text) return undefined;
		const upcoming = this.#upcoming;
		this.#upcoming = "text";
		if (upcoming === "stop")
			return this.#answer({ entry, at: message.timestamp, text, ending: "turn", to: "notice" });
		if (upcoming === "words") {
			return this.#answer({ entry, at: message.timestamp, text, ending: "interjected", to: "notice" });
		}
		return undefined;
	}

	#answer(record: Omit<ConversationRecord, "kind">): ConversationRecord {
		const answer: ConversationRecord = { kind: "answer", ...record };
		this.#unclaimed = answer;
		return answer;
	}
}

/**
 * What part of a session's conversation layer to read: a time window, what came after an entry, or the newest
 * `limit` messages.
 */
export interface ConversationRead extends TimeWindow {
	/** Only what came after this entry: the conversation from where a reader left it. */
	after?: string;
	/** Answers to notices too (the default), or only those to the user (`false`). */
	notices?: boolean;
	/** Only these kinds; both when omitted. */
	kinds?: readonly ConversationKind[];
	/** Only the newest this many messages of what the rest selects. */
	limit?: number;
	signal?: AbortSignal;
}

/**
 * The conversation layer of the session file `file`, oldest first, whole: the branch the file selects, read from its
 * end only as far back as `read` needs, and on to the user's words before that, which tell whom the oldest answer in
 * it answered. An answer that waits on what comes next is not in it yet.
 *
 * @throws {ToolError} when `read.after` names no entry of the branch.
 */
export async function readConversation(file: string, read: ConversationRead = {}): Promise<ConversationRecord[]> {
	/** Whom an answer answered is known only once the user's words before it are read; the rest is known at once. */
	const kept = (record: ConversationRecord): boolean =>
		inWindow(record.at, read) && (read.kinds?.includes(record.kind) ?? true);
	const answersAsked = (record: ConversationRecord): boolean => read.notices !== false || record.to !== "notice";
	const sorter = new ConversationSorter();
	/** Newest first: only what the window and the kinds select. */
	const records: ConversationRecord[] = [];
	/** How many records came after `read.after`, once it is read. */
	let afterAt: number | undefined;
	let beforeSince = false;
	/** Selected records whom the user's words before them settled. */
	let selected = 0;
	/** Index in `records` of the newest record the user's words have not settled yet. */
	let unsettled = 0;
	for await (const line of branchLines(file, read.signal)) {
		if (line.id === read.after) afterAt = records.length;
		const message = conversationLineMessage(line);
		if (!message) continue;
		// The journal's own time: a queued message can carry an older one than the entry before it.
		if (read.since !== undefined && line.type === "message" && message.timestamp < read.since) beforeSince = true;
		const record = sorter.add(line.id, message);
		if (!record) continue;
		if (kept(record)) records.push(record);
		if (record.kind !== "user") continue;
		// The user's words settle whom every answer after them answered.
		selected += records.slice(unsettled, afterAt).filter(answersAsked).length;
		unsettled = records.length;
		const atStart =
			(read.after !== undefined || read.since !== undefined) &&
			(read.after === undefined || afterAt !== undefined) &&
			(read.since === undefined || beforeSince);
		if (atStart || (read.limit !== undefined && selected >= read.limit)) break;
	}
	if (read.after !== undefined && afterAt === undefined) {
		throw new ToolError(`No entry ${read.after} on the branch of ${file}.`);
	}
	return records.slice(0, afterAt).filter(answersAsked).slice(0, read.limit).reverse();
}

/**
 * The record of entry `id` of the conversation layer, whole; undefined when the entry is no part of it. Reads on to
 * the user's words before it, which tell whom an answer answered.
 */
export async function readConversationEntry(
	file: string,
	id: string,
	signal?: AbortSignal,
): Promise<ConversationRecord | undefined> {
	const sorter = new ConversationSorter();
	let found: ConversationRecord | undefined;
	for await (const line of branchLines(file, signal)) {
		const message = conversationLineMessage(line);
		const record = message && sorter.add(line.id, message);
		if (line.id === id) {
			if (!record) return undefined;
			found = record;
			if (record.kind === "user") return record;
		} else if (found && record?.kind === "user") {
			return found;
		}
	}
	return found;
}

/**
 * The newest record of `kind` on the branch of `file` that `matches`: the user's own words, or an answer; none when no
 * such record does. Reads from the end, only as far back as it must.
 */
export async function findConversation(
	file: string,
	kind: ConversationKind,
	matches: (record: ConversationRecord) => boolean,
	signal?: AbortSignal,
): Promise<ConversationRecord | undefined> {
	const sorter = new ConversationSorter();
	for await (const line of branchLines(file, signal)) {
		const message = conversationLineMessage(line);
		const record = message && sorter.add(line.id, message);
		if (record?.kind === kind && matches(record)) return record;
	}
	return undefined;
}

/**
 * The message of a branch line that can be part of the conversation layer, parsed only when its head allows it. An
 * assistant message keeps only what the layer reads: its text, its `ask` calls and how it stopped.
 */
function conversationLineMessage(line: BranchLine): AgentMessage | undefined {
	if (line.type === "message") {
		if (line.role === "toolResult" && line.toolName !== undefined && line.toolName !== ASK_TOOL) return undefined;
		if (line.role !== undefined && line.role !== "user" && line.role !== "assistant" && line.role !== "toolResult") {
			return undefined;
		}
	} else if (line.type === "custom_message") {
		if (line.customType !== undefined && !USER_TURN_CUSTOM_TYPES.has(line.customType)) return undefined;
	} else if (line.type !== undefined) {
		return undefined;
	}
	const entry = line.entry();
	const message = entry && conversationMessageOf(entry);
	if (message?.role !== "assistant") return message;
	return {
		...message,
		content: message.content.filter(
			block => block.type === "text" || (block.type === "toolCall" && block.name === ASK_TOOL),
		),
		providerPayload: undefined,
	};
}
