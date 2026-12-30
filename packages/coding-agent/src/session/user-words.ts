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
import { resolveThresholdTokens } from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import * as prompt from "@oh-my-pi/pi-utils/prompt";
import type { Settings } from "../config/settings";
import userWordsTemplate from "../prompts/system/user-words.md" with { type: "text" };
import { cfgCompactionUserWordsTokens } from "./context-settings";
import { userWordsOfEntry } from "./conversation";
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

/** A message of the user's the block holds with no verdict on it yet. */
export interface UnjudgedWords {
	entry: string;
	text: string;
	/** An answer to the agent's question. */
	answers: boolean;
}

/**
 * Characters a quote keeps (what stands between ``` marks: a paste, a log, a file), from its start and from its end.
 * The user's own words around it stay whole.
 */
const QUOTE_HEAD_CHARS = 250;
const QUOTE_TAIL_CHARS = 100;
/** Characters a long message without a quote keeps from its start and from its end, where its instruction stands. */
const HEAD_CHARS = 1000;
const TAIL_CHARS = 500;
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
}

type BlockContext = {
	session: string;
	left: number;
	messages: KeptWords[];
	older: string | undefined;
};

function renderBlock(context: BlockContext): string {
	return prompt.render(userWordsTemplate, context);
}

/**
 * `text` as the block shows it: the user's own words whole, each quote between ``` marks cut to its start and end (a
 * mark left open quotes the rest, as markdown reads it). A message without a quote is cut likewise around its middle
 * when it is long, which a paste fills.
 */
function shownWords(text: string): Pick<KeptWords, "text" | "cut"> {
	const marks = [...text.matchAll(FENCE)];
	if (marks.length === 0) return cutMiddle(text, HEAD_CHARS, TAIL_CHARS);
	let shown = "";
	let cut = 0;
	let at = 0;
	for (let index = 0; index < marks.length; index += 2) {
		const open = marks[index];
		const start = open.index + open[0].length;
		const end = marks[index + 1]?.index ?? text.length;
		const quote = cutMiddle(text.slice(start, end), QUOTE_HEAD_CHARS, QUOTE_TAIL_CHARS);
		shown += text.slice(at, start) + quote.text;
		cut += quote.cut;
		at = end;
	}
	return { text: shown + text.slice(at), cut };
}

/** `text` whole, or its first `head` and last `tail` characters around a marker, never inside a surrogate pair. */
function cutMiddle(text: string, head: number, tail: number): Pick<KeptWords, "text" | "cut"> {
	if (text.length <= head + tail) return { text, cut: 0 };
	const headEnd = isHighSurrogate(text.charCodeAt(head - 1)) ? head - 1 : head;
	const tailStart = isLowSurrogate(text.charCodeAt(text.length - tail))
		? text.length - tail + 1
		: text.length - tail;
	const cut = tailStart - headEnd;
	return { text: `${text.slice(0, headEnd)}\n[… ${cut} characters …]\n${text.slice(tailStart)}`, cut };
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
	/** Texts of user messages the context still sends without their entries (a replacement history's). */
	replayed?: ReadonlySet<string>;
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
	/** Tokens of the block with no message in it. */
	readonly #empty: number;

	constructor(options: UserWordsCollectorOptions) {
		this.#options = options;
		this.#empty = options.count(this.#frame([]));
		// The budget holds the whole block: its lead with the left-out count and the pointer to older words.
		const frame = renderBlock({
			session: options.sessionId,
			left: Number.MAX_SAFE_INTEGER,
			messages: [],
			older: new Date(0).toISOString(),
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
		if (entry.type === "custom" && entry.customType === USER_WORDS_VERDICT_TYPE && isUserWordsVerdict(entry.data)) {
			if (!this.#verdicts.has(entry.data.entry)) this.#verdicts.set(entry.data.entry, entry.data.keep);
			return true;
		}
		if (inContext) return true;
		const words = userWordsOfEntry(entry);
		if (!words || this.#options.replayed?.has(words.text)) return true;
		const verdict = this.#verdicts.get(entry.id);
		if (verdict === false) {
			this.#left++;
			return true;
		}
		const kept: KeptWords = {
			entry: entry.id,
			at: words.at,
			when: localMinute(words.at),
			...shownWords(words.text),
			question: words.question,
		};
		const tokens = this.#options.count(this.#frame([kept])) - this.#empty;
		if (tokens > this.#remaining) {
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
		for (;;) {
			if (this.#kept.length === 0) return "";
			const messages = this.#kept.toReversed();
			const block = renderBlock({
				session: this.#options.sessionId,
				left: this.#left,
				messages,
				// Only a full budget leaves older words of this conversation out; a `/clear` or its start ends it.
				older: this.#full ? new Date(messages[0].at).toISOString() : undefined,
			});
			if (this.#options.count(block) <= this.#options.tokens) return block;
			this.#kept.pop();
			this.#full = true;
		}
	}

	/** The block holding only `messages`, to price what each adds to it. */
	#frame(messages: KeptWords[]): string {
		return renderBlock({ session: this.#options.sessionId, left: 0, messages, older: undefined });
	}

	#end(): false {
		this.#ended = true;
		return false;
	}
}
