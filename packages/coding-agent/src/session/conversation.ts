/**
 * The conversation layer of a session: what the user wrote, in their own words, and the agent's answers to it.
 *
 * One rule for every reader: the block a compaction keeps, `session://<id>/conversation`, `archive.messages` and the
 * transcript views. The user's words are what they typed or sent from a phone, a `/skill:` invocation's arguments, a
 * collab peer's prompt, and an answer to the agent's question with that question. Notices, reminders, messages
 * between agents, tool output and anything written for the user by another session (`sentBy`) are not.
 *
 * An answer is the text that ends a turn, the text of a message that asks the user something (with the question), or,
 * when the user writes again before either, the last text they read before that. Every other text is interim.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { fieldQuestions } from "../tools/html-form/data";
import { parseHtmlForm } from "../tools/html-form/parse";
import { type BranchLine, branchLines } from "./branch-file";
import { isUserWrittenPrompt } from "./messages";
import type { SessionEntry } from "./session-entries";
import { inWindow, type TimeWindow } from "./time-window";
import { USER_TURN_CUSTOM_TYPES } from "./transcript/messages";
import { titleTextFromSkillPrompt } from "./transcript/skill-title-input";
import { customMessageEntryMessage, textContent } from "./transcript/transcript-entry";

/** The tool through which the agent asks the user. */
const ASK_TOOL = "ask";

/** How an answer ended: with the turn, with a question to the user, or with the user writing again. */
export type AnswerEnding = "turn" | "ask" | "interjected";

/** One message of the conversation layer, whole. */
export interface ConversationRecord {
	kind: "user" | "answer";
	/** Entry id in the session file. */
	entry: string;
	/** Unix milliseconds the message was written. */
	at: number;
	text: string;
	/** The question a user's answer replies to, or the questions an answer asks. */
	question?: string;
	/** Set on answers. */
	ending?: AnswerEnding;
}

/** The user's own words in one message: their text, and the question they answered when they answered one. */
export interface UserWords {
	text: string;
	question?: string;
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
		text = textContent(message.content, "\n");
	} else if (message.role === "custom") {
		// A `/skill:` prompt keeps what the user typed, not the expanded skill body.
		text = titleTextFromSkillPrompt(message) ?? textContent(message.content, "\n");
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
	for (const answer of details.answers) {
		if (!isRecord(answer) || typeof answer.answer !== "string" || !answer.answer.trim()) continue;
		const question = typeof answer.question === "string" ? answer.question.trim() : "";
		questions.push(question);
		answers.push(
			details.answers.length > 1 && question ? `${question}: ${answer.answer.trim()}` : answer.answer.trim(),
		);
	}
	if (Array.isArray(details.notes)) {
		for (const note of details.notes) {
			if (isRecord(note) && typeof note.text === "string" && note.text.trim()) {
				answers.push(`${typeof note.option === "string" ? `${note.option}: ` : ""}${note.text.trim()}`);
			}
		}
	}
	if (answers.length === 0) return undefined;
	const asked = questions.filter(Boolean);
	return { text: answers.join("\n"), ...(asked.length > 0 ? { question: asked.join("\n") } : {}) };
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

/**
 * Sorts a branch, oldest first, into the conversation layer as it settles. Feed every message of the branch in
 * order with its entry id; an answer that waits for what comes next (the last text of a turn still running) is
 * held until the turn ends or the user writes again.
 */
export class ConversationSorter {
	/** The newest reply text since the last record, an answer once the user writes again. */
	#pending: { entry: string; at: number; text: string } | undefined;
	readonly #records: ConversationRecord[] = [];

	/** Adds the next message of the branch. */
	add(entry: string, message: AgentMessage): void {
		if (message.role === "assistant") {
			this.#addReply(entry, message);
			return;
		}
		const words = userWordsOf(message);
		if (!words) return;
		// An answer to an `ask` follows the question, which was the answer already.
		if (message.role !== "toolResult" && this.#pending) this.#answer(this.#pending, "interjected");
		this.#pending = undefined;
		this.#records.push({ kind: "user", entry, at: message.timestamp, ...words });
	}

	/** The records settled so far, oldest first; each is taken once. */
	take(): ConversationRecord[] {
		return this.#records.splice(0);
	}

	#addReply(entry: string, message: AssistantMessage): void {
		const text = replyText(message);
		const questions = askedQuestions(message);
		if (questions) {
			this.#pending = undefined;
			if (!text && questions.length === 0) return;
			this.#records.push({
				kind: "answer",
				entry,
				at: message.timestamp,
				text,
				ending: "ask",
				...(questions.length > 0 ? { question: questions.join("\n") } : {}),
			});
			return;
		}
		const reply = text ? { entry, at: message.timestamp, text } : this.#pending;
		if (message.stopReason === "stop") {
			this.#pending = undefined;
			if (reply) this.#answer(reply, "turn");
			return;
		}
		this.#pending = reply;
	}

	#answer(reply: { entry: string; at: number; text: string }, ending: AnswerEnding): void {
		this.#records.push({ kind: "answer", ...reply, ending });
	}
}

/** What part of a session's conversation layer to read: a time window, or what came after an entry. */
export interface ConversationRead extends TimeWindow {
	/** Only what came after this entry: the conversation from where a reader left it. */
	after?: string;
	signal?: AbortSignal;
}

/**
 * The conversation layer of the session file `file`, oldest first, whole: the branch the file selects, read from its
 * end only as far back as `read` needs. An answer that waits on what comes next is not in it yet.
 */
export async function readConversation(file: string, read: ConversationRead = {}): Promise<ConversationRecord[]> {
	const messages: { entry: string; message: AgentMessage }[] = [];
	for await (const line of branchLines(file, read.signal)) {
		if (line.id === read.after) break;
		const message = conversationLineMessage(line);
		if (!message) continue;
		messages.push({ entry: line.id, message });
		if (read.since !== undefined && message.timestamp < read.since) break;
	}
	const sorter = new ConversationSorter();
	for (let index = messages.length - 1; index >= 0; index--)
		sorter.add(messages[index].entry, messages[index].message);
	return sorter.take().filter(record => inWindow(record.at, read));
}

/** The record of entry `id` of the conversation layer, whole; undefined when the entry is no part of it. */
export async function readConversationEntry(
	file: string,
	id: string,
	signal?: AbortSignal,
): Promise<ConversationRecord | undefined> {
	const messages: { entry: string; message: AgentMessage }[] = [];
	for await (const line of branchLines(file, signal)) {
		const message = conversationLineMessage(line);
		if (message) messages.push({ entry: line.id, message });
		if (line.id !== id) continue;
		const sorter = new ConversationSorter();
		for (let index = messages.length - 1; index >= 0; index--) {
			sorter.add(messages[index].entry, messages[index].message);
		}
		return sorter.take().find(record => record.entry === id);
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
