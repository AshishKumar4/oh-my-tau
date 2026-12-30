/**
 * The user's own words a compaction keeps in context.
 *
 * Every compaction, whatever its method, ends what the model reads of the conversation before it. The block puts back
 * what the user wrote there, word for word, newest first until a fixed budget is spent, shown oldest first with its
 * date. It is chosen anew from the branch at each compaction, in place of the block before, and never grows: older
 * words stay readable through `session://<id>/conversation`. A long paste keeps its start and its end, with a
 * pointer to the whole message. Messages a small model found to hold nothing to keep (a status request, a nudge to
 * go on) stay out ({@link USER_WORDS_VERDICT_TYPE}); a message without a verdict stays in.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isUserWordsMessage, resolveThresholdTokens } from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import * as prompt from "@oh-my-pi/pi-utils/prompt";
import type { Settings } from "../config/settings";
import userWordsTemplate from "../prompts/system/user-words.md" with { type: "text" };
import { cfgCompactionUserWordsTokens } from "./context-settings";
import { ConversationSorter, conversationEntryMessage, type UserWords, userWordsOf } from "./conversation";
import { materializeEntry } from "./cold-history";
import { resolveModelCompactionSettings } from "./model-compaction-threshold";
import type { SessionEntry } from "./session-entries";
import { localMinute } from "./time-window";

/** Custom entry recording whether a message of the user's holds anything to keep: `data` is a {@link UserWordsVerdict}. */
export const USER_WORDS_VERDICT_TYPE = "user-words-verdict";

/** The small model's verdict on one message of the user's. */
export interface UserWordsVerdict {
	/** Entry id of the message. */
	entry: string;
	/** False when the message holds no instruction, rule, fact, decision, correction or preference. */
	keep: boolean;
}

/** The largest share of the model's window the block may take. */
const WINDOW_SHARE = 0.02;
/** And of the compaction trigger: the same 2% of the window at the default 80% trigger, less under a lower one. */
const TRIGGER_SHARE = 0.025;

/**
 * Tokens the block may hold for `model`: `compaction.userWordsTokens`, at most 2% of its window and 2.5% of where
 * compaction triggers, so a session set to compact early keeps room for everything else.
 */
export function userWordsTokens(settings: Settings, model: Model | undefined): number {
	const configured = cfgCompactionUserWordsTokens.get(settings);
	const window = model?.contextWindow;
	if (!window) return configured;
	const trigger = resolveThresholdTokens(window, resolveModelCompactionSettings(settings, model));
	return Math.min(configured, Math.floor(window * WINDOW_SHARE), Math.floor(trigger * TRIGGER_SHARE));
}

/**
 * Whether the provider compacted its own context after the last block of the user's words in `messages`: the newest
 * reply says so (agy's `compacted`, from the checkpoint in its log) and no block follows it. The journal holds both, so
 * a resumed session knows it as the live one does. Each block stays where it was recorded, as it was sent.
 */
export function userWordsOwed(messages: readonly AgentMessage[]): boolean {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (isUserWordsMessage(message)) return false;
		if (message.role === "assistant") {
			return message.providerPayload?.type === "antigravityCli" && message.providerPayload.compacted === true;
		}
	}
	return false;
}

/** A message of the user's the block holds with no verdict on it yet. */
export interface UnjudgedWords {
	entry: string;
	text: string;
	/** An answer to the agent's question. */
	answers: boolean;
}

/**
 * Characters a quote keeps (what stands between ``` marks: a paste, a log, a file), from its start and from its end.
 */
const QUOTE_HEAD_CHARS = 250;
const QUOTE_TAIL_CHARS = 100;
/** Characters a message keeps that is still long once its quotes are cut, from its start and from its end. */
const HEAD_CHARS = 2000;
const TAIL_CHARS = 1000;
/**
 * What an answer of the agent's keeps, from its start and its end: its answers run long (half of them past 3,000
 * characters on long sessions), and how it opens and closes says what it claimed and announced.
 */
const ANSWER_ENDS: readonly [number, number] = [1000, 500];
/** The share of the block's tokens one message may take at most: no message empties the block. */
export const MESSAGE_SHARE = 4;
/**
 * The share of the block's tokens the agent's own answers keep whatever the user's words take ({@link
 * UserWordsCollectorOptions.answers}): on long sessions, its six or seven newest answers to the user, for about a tenth
 * of the user's words.
 */
const ANSWERS_FLOOR_SHARE = 0.25;

/** The agent's own answers a block of `tokens` brings: those to the user, at least {@link ANSWERS_FLOOR_SHARE}. */
export function blockAnswers(tokens: number, notices: boolean): { floor: number; notices: boolean } {
	return { floor: Math.floor(tokens * ANSWERS_FLOOR_SHARE), notices };
}
/** A ``` mark, or a longer run of backticks that fences a quote holding one. */
const FENCE = /`{3,}/g;

/** One message as the block shows it. */
interface KeptWords {
	entry: string;
	at: number;
	when: string;
	text: string;
	/** Characters left out of quotes and pastes, 0 for a whole message. */
	cut: number;
	question: string | undefined;
	/** The agent's own answer to the user, not the user's words. */
	answer?: true;
}

type BlockContext = {
	session: string;
	left: number;
	messages: KeptWords[];
	older: string | undefined;
	/** The block shows the agent's own answers. */
	answers?: boolean;
	/** Before this time the agent's answers are left out for their share of the block. */
	answersOlder?: string;
	/** Answers to notices left out and only counted. */
	noticeAnswers?: number;
};

/** What of a message the block shows: `text`, with `chars` characters left out before position `at` of it. */
interface Shown {
	text: string;
	cuts: { at: number; chars: number }[];
}

/**
 * `text` with each quote cut to its start and end. A quote opens at a ``` mark and ends at the first mark as long or
 * longer that starts a line, as markdown reads a fence; one left open runs to the end of the message.
 */
function quotesCut(text: string): Shown {
	const shown: Shown = { text: "", cuts: [] };
	let at = 0;
	let open: RegExpExecArray | undefined;
	const quote = (end: number) => {
		if (!open) return;
		const start = open.index + open[0].length;
		append(shown, text.slice(at, start));
		append(shown, keepEnds({ text: text.slice(start, end), cuts: [] }, QUOTE_HEAD_CHARS, QUOTE_TAIL_CHARS));
		at = end;
		open = undefined;
	};
	for (const mark of text.matchAll(FENCE)) {
		if (!open) open = mark;
		else if (mark[0].length >= open[0].length && startsLine(text, mark.index)) quote(mark.index);
	}
	quote(text.length);
	append(shown, text.slice(at));
	return shown;
}

/** Whether only spaces or tabs stand between the line's start and `index`. */
function startsLine(text: string, index: number): boolean {
	let before = index - 1;
	while (before >= 0 && (text[before] === " " || text[before] === "\t")) before--;
	return before < 0 || text[before] === "\n";
}

function append(shown: Shown, part: string | Shown): void {
	if (typeof part === "string") {
		shown.text += part;
		return;
	}
	for (const cut of part.cuts) shown.cuts.push({ at: shown.text.length + cut.at, chars: cut.chars });
	shown.text += part.text;
}

/**
 * `shown` whole when it is at most `head` + `tail` characters, else its first `head` and last `tail`, the middle left
 * out in one cut that holds the cuts within it; never inside a surrogate pair.
 */
function keepEnds(shown: Shown, head: number, tail: number): Shown {
	const { text } = shown;
	if (text.length <= head + tail) return shown;
	const headEnd = head > 0 && isHighSurrogate(text.charCodeAt(head - 1)) ? head - 1 : head;
	const tailStart =
		tail > 0 && isLowSurrogate(text.charCodeAt(text.length - tail)) ? text.length - tail + 1 : text.length - tail;
	let middle = tailStart - headEnd;
	const cuts: Shown["cuts"] = [];
	for (const cut of shown.cuts) {
		if (cut.at < headEnd) cuts.push(cut);
		else if (cut.at <= tailStart) middle += cut.chars;
	}
	cuts.push({ at: headEnd, chars: middle });
	for (const cut of shown.cuts)
		if (cut.at > tailStart) cuts.push({ at: cut.at - (tailStart - headEnd), chars: cut.chars });
	return { text: text.slice(0, headEnd) + text.slice(tailStart), cuts };
}

/** `shown` kept to `chars` characters, two thirds from its start and one from its end. */
function keepChars(shown: Shown, chars: number): Shown {
	const head = Math.ceil((chars * 2) / 3);
	return keepEnds(shown, head, chars - head);
}

/**
 * `price(chars)` at the most characters, up to `length`, whose tokens fit `share`; at none when even that does not.
 * The price grows with the characters kept.
 */
function mostWithin<T extends { tokens: number }>(length: number, price: (chars: number) => T, share: number): T {
	let fits = price(0);
	let low = 0;
	let high = length;
	while (high - low > 1) {
		const chars = Math.floor((low + high) / 2);
		const candidate = price(chars);
		if (candidate.tokens <= share) {
			low = chars;
			fits = candidate;
		} else {
			high = chars;
		}
	}
	return fits;
}

/** The words of `shown` with a marker where each cut stands, and how many characters it leaves out. */
function shownWords(shown: Shown): Pick<KeptWords, "text" | "cut"> {
	let text = "";
	let at = 0;
	let cut = 0;
	for (const { at: position, chars } of shown.cuts) {
		text += `${shown.text.slice(at, position)}\n[… ${chars} characters …]\n`;
		at = position;
		cut += chars;
	}
	return { text: text + shown.text.slice(at), cut };
}

function isHighSurrogate(unit: number): boolean {
	return unit >= 0xd800 && unit <= 0xdbff;
}

function isLowSurrogate(unit: number): boolean {
	return unit >= 0xdc00 && unit <= 0xdfff;
}

export function isUserWordsVerdict(value: unknown): value is UserWordsVerdict {
	return (
		typeof value === "object" &&
		value !== null &&
		"entry" in value &&
		typeof value.entry === "string" &&
		"keep" in value &&
		typeof value.keep === "boolean"
	);
}

export interface UserWordsCollectorOptions {
	/** Tokens the whole block may take, as {@link count} counts them. */
	tokens: number;
	/** Tokens of a text, as the model that reads the block counts them. */
	count: (text: string) => number;
	/** The journal's id of the session, for the block's pointers. */
	sessionId: string;
	/**
	 * The session's own redaction of a text it keeps: a secret recorded before the session scanned for it is not
	 * copied anew into the block. Applied before a message is cut and priced.
	 */
	redact?: (text: string) => string;
	/**
	 * The agent's own answers, sized as the user's messages are and standing among them in time; none when omitted.
	 * The user's words come first, the answers take what they leave and at least `floor` tokens of the block. With
	 * `notices`, answers to notices (a finished job, another agent) show too; otherwise they are only counted.
	 */
	answers?: { floor: number; notices: boolean };
	/** Only what came at or after this time (Unix milliseconds). */
	since?: number;
	/** The template the block renders, and what it reads besides the messages; the user-words block when omitted. */
	frame?: { template: string; context: Record<string, unknown> };
}

/**
 * Collects the block from a branch, newest entry first, from the compaction back. A `/clear` ends it, and so does the
 * first message that no longer fits the budget.
 */
export class UserWordsCollector {
	readonly #options: UserWordsCollectorOptions;
	#remaining: number;
	readonly #kept: KeptWords[] = [];
	/** What the block holds that no verdict judged yet, newest first. */
	readonly unjudged: UnjudgedWords[] = [];
	/** Verdicts are written after their message, so a newest-first walk meets each before the message it judges. */
	readonly #verdicts = new Map<string, boolean>();
	#left = 0;
	#full = false;
	#ended = false;
	/** Tells which replies answered the user, newest first. */
	readonly #sorter = new ConversationSorter();
	/** Answers read since the user's words last read: whom they answered is settled by the words before them. */
	#unsettled: (UserWords & { at: number; entry: string; to?: "user" | "notice" })[] = [];
	/** Tokens the kept answers take ({@link UserWordsCollectorOptions.answers}). */
	#answersTokens = 0;
	/** Set once an answer did not fit: none older is taken, and the block points to them. */
	#answersOlder: number | undefined;
	#noticeAnswers = 0;
	/** Tokens of the block with no message in it. */
	readonly #empty: number;

	constructor(options: UserWordsCollectorOptions) {
		this.#options = options;
		this.#empty = options.count(this.#frame([]));
		// The budget holds the whole block: its lead with the left-out count and the pointer to older words.
		const frame = this.#render({
			session: options.sessionId,
			left: Number.MAX_SAFE_INTEGER,
			messages: [],
			older: new Date(0).toISOString(),
			...(options.answers && {
				answers: true,
				answersOlder: new Date(0).toISOString(),
				noticeAnswers: Number.MAX_SAFE_INTEGER,
			}),
		});
		this.#remaining = options.tokens - options.count(frame);
	}

	/**
	 * Takes the next older entry; `inContext` when the model still reads it after the compaction (its kept tail),
	 * which the block never repeats. False once nothing older can be added.
	 */
	add(entry: SessionEntry, inContext: boolean): boolean {
		if (this.#ended) return false;
		if (entry.type === "reset_boundary") return this.#end();
		const since = this.#options.since;
		if (since !== undefined && (entry.type === "message" || entry.type === "custom_message")) {
			if (Date.parse(entry.timestamp) < since) return this.#end();
		}
		if (entry.type === "custom" && entry.customType === USER_WORDS_VERDICT_TYPE) {
			// A detached copy: what the session left on disk stays there.
			const verdict = materializeEntry(entry);
			if (verdict.type === "custom" && isUserWordsVerdict(verdict.data) && !this.#verdicts.has(verdict.data.entry)) {
				this.#verdicts.set(verdict.data.entry, verdict.data.keep);
			}
			return true;
		}
		// The agent's replies are read only while its answers have room; then only what can hold the user's words.
		const answering = this.#options.answers !== undefined && this.#answersOlder === undefined;
		if (inContext && !answering) return true;
		const message = conversationEntryMessage(entry, answering);
		if (!message) return true;
		const record = answering ? this.#sorter.add(entry.id, message) : undefined;
		if (inContext) return true;
		if (record?.kind === "answer") {
			this.#unsettled.push(record);
			return true;
		}
		const userWords = userWordsOf(message);
		if (!userWords) return true;
		// The user's words settle whom the answers after them answered: those take their room first.
		this.#settleAnswers();
		const words = { ...userWords, at: Date.parse(entry.timestamp) };
		const verdict = this.#verdicts.get(entry.id);
		if (verdict === false) {
			this.#left++;
			return true;
		}
		const { kept, tokens } = this.#shown(entry.id, words);
		if (!this.#roomForWords(tokens)) {
			this.#full = true;
			return this.#end();
		}
		this.#remaining -= tokens;
		this.#kept.push(kept);
		if (verdict === undefined) {
			this.unjudged.push({ entry: entry.id, text: words.text, answers: words.question !== undefined });
		}
		return true;
	}

	/**
	 * The block as the model reads it, "" when no word of the user's is kept. Each message was priced alone; the whole
	 * block is counted once more, and the oldest messages go while it is over its tokens.
	 */
	render(): string {
		// The oldest answers read have no words of the user's before them on this walk: whom they answered stays as read.
		this.#settleAnswers();
		for (;;) {
			if (this.#kept.length === 0) return "";
			const messages = this.#kept.toReversed();
			// Only a full budget leaves older words of this conversation out; a `/clear` or its start ends it.
			const older = this.#full ? messages[0].at : undefined;
			const answersOlder =
				this.#answersOlder !== undefined && (older === undefined || this.#answersOlder > older)
					? new Date(this.#answersOlder).toISOString()
					: undefined;
			const block = this.#render({
				session: this.#options.sessionId,
				left: this.#left,
				messages,
				older: older === undefined ? undefined : new Date(older).toISOString(),
				answers: messages.some(message => message.answer),
				answersOlder,
				noticeAnswers: this.#noticeAnswers,
			});
			if (this.#options.count(block) <= this.#options.tokens) return block;
			this.#kept.pop();
			this.#full = true;
		}
	}

	/**
	 * A message of the user's as the block shows it, and the tokens it adds: quotes cut to their start and end, what
	 * is still long cut around its middle, and at most a share of the block's tokens.
	 */
	#shown(
		entry: string,
		words: UserWords & { at: number },
		ends: readonly [number, number] = [HEAD_CHARS, TAIL_CHARS],
	): { kept: KeptWords; tokens: number } {
		const redact = this.#options.redact ?? (text => text);
		const answer = keepEnds(quotesCut(redact(words.text)), ends[0], ends[1]);
		const question: Shown = { text: words.question === undefined ? "" : redact(words.question), cuts: [] };
		const priced = (answerPart: Shown, questionPart: Shown) => {
			const kept: KeptWords = {
				entry,
				at: words.at,
				when: localMinute(words.at),
				...shownWords(answerPart),
				question: questionPart.text ? shownWords(questionPart).text : undefined,
			};
			return { kept, tokens: this.#options.count(this.#frame([kept])) - this.#empty };
		};
		const share = this.#options.tokens / MESSAGE_SHARE;
		const whole = priced(answer, question);
		if (whole.tokens <= share) return whole;
		// The question the user answered shares the message's room with their answer and is cut first; then the answer.
		const noQuestion: Shown = { text: "", cuts: [] };
		if (question.text && priced(answer, noQuestion).tokens <= share) {
			return mostWithin(question.text.length, chars => priced(answer, keepChars(question, chars)), share);
		}
		return mostWithin(answer.text.length, chars => priced(keepChars(answer, chars), noQuestion), share);
	}

	/**
	 * Takes the answers read since the user's words last read, newest first, sized as the user's messages are: whom
	 * each answered is settled now. Answers to notices are only counted unless they show. The first answer that does
	 * not fit ends them, and the block points to the older ones; no verdict judges them.
	 */
	#settleAnswers(): void {
		const answers = this.#options.answers;
		const unsettled = this.#unsettled;
		this.#unsettled = [];
		if (!answers) return;
		for (const answer of unsettled) {
			if (this.#answersOlder !== undefined) return;
			if (answer.to === "notice" && !answers.notices) {
				this.#noticeAnswers++;
				continue;
			}
			const { kept, tokens } = this.#shown(answer.entry, answer, ANSWER_ENDS);
			if (tokens > this.#remaining) {
				this.#answersOlder = answer.at + 1;
				return;
			}
			this.#remaining -= tokens;
			this.#answersTokens += tokens;
			this.#kept.push({ ...kept, answer: true });
		}
	}

	/**
	 * Whether a message of the user's of `tokens` fits, the user's words coming first: while answers are still read,
	 * their floor stays theirs, and answers past it make room for the words, the oldest first.
	 */
	#roomForWords(tokens: number): boolean {
		const floor = this.#options.answers?.floor ?? 0;
		// The floor's unused part waits for answers still to be read.
		const reserved = () => (this.#answersOlder === undefined ? Math.max(0, floor - this.#answersTokens) : 0);
		while (tokens > this.#remaining - reserved() && this.#answersTokens > floor) {
			const index = this.#kept.findLastIndex(message => message.answer);
			const [evicted] = this.#kept.splice(index, 1);
			const freed = this.#options.count(this.#frame([evicted])) - this.#empty;
			this.#remaining += freed;
			this.#answersTokens -= freed;
			this.#answersOlder = evicted.at + 1;
		}
		return tokens <= this.#remaining - reserved();
	}

	/** The block of `context`, in the collector's frame. */
	#render(context: BlockContext): string {
		const frame = this.#options.frame;
		return prompt.render(frame?.template ?? userWordsTemplate, { ...frame?.context, ...context });
	}

	/** How many messages the block holds now. */
	get size(): number {
		return this.#kept.length;
	}

	/** The block holding only `messages`, to price what each adds to it. */
	#frame(messages: KeptWords[]): string {
		return this.#render({ session: this.#options.sessionId, left: 0, messages, older: undefined });
	}

	#end(): false {
		this.#ended = true;
		return false;
	}
}
