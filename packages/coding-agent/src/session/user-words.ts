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

/** Characters a long message keeps from its start, and from its end, where an instruction after a paste stands. */
const HEAD_CHARS = 1000;
const TAIL_CHARS = 500;
/** The budget counts about four characters to a token. */
const CHARS_PER_TOKEN = 4;

/** One message as the block shows it. */
interface KeptWords {
	entry: string;
	at: number;
	when: string;
	head: string;
	/** Characters cut from the middle, 0 for a whole message. */
	cut: number;
	tail: string;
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

/**
 * Collects the block from a branch, newest entry first, from the compaction back. A `/clear` ends it, and so does the
 * first message that no longer fits the budget.
 */
export class UserWordsCollector {
	readonly #sessionId: string;
	#remaining: number;
	readonly #kept: KeptWords[] = [];
	/** What the block holds that no verdict judged yet, newest first. */
	readonly unjudged: UnjudgedWords[] = [];
	/** Verdicts are written after their message, so a newest-first walk meets each before the message it judges. */
	readonly #verdicts = new Map<string, boolean>();
	#left = 0;
	#full = false;
	#ended = false;

	/** Characters the block holds with no message in it. */
	readonly #empty: number;

	constructor(options: { tokens: number; sessionId: string }) {
		this.#sessionId = options.sessionId;
		this.#empty = this.#frame([]).length;
		// The budget holds the whole block: its lead with the left-out count and the pointer to older words.
		const frame = renderBlock({
			session: this.#sessionId,
			left: Number.MAX_SAFE_INTEGER,
			messages: [],
			older: new Date(0).toISOString(),
		});
		this.#remaining = options.tokens * CHARS_PER_TOKEN - frame.length;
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
		if (!words) return true;
		const verdict = this.#verdicts.get(entry.id);
		if (verdict === false) {
			this.#left++;
			return true;
		}
		const text = words.text;
		const cut = Math.max(0, text.length - HEAD_CHARS - TAIL_CHARS);
		const kept: KeptWords = {
			entry: entry.id,
			at: words.at,
			when: localMinute(words.at),
			head: cut > 0 ? text.slice(0, HEAD_CHARS) : text,
			cut,
			tail: cut > 0 ? text.slice(-TAIL_CHARS) : "",
			question: words.question,
		};
		const chars = this.#frame([kept]).length - this.#empty;
		if (chars > this.#remaining) {
			this.#full = true;
			return this.#end();
		}
		this.#remaining -= chars;
		this.#kept.push(kept);
		if (verdict === undefined) this.unjudged.push({ entry: entry.id, text, answers: words.question !== undefined });
		return true;
	}

	/** The block as the model reads it; undefined when no word of the user's is to be kept. */
	render(): string | undefined {
		if (this.#kept.length === 0) return undefined;
		const messages = this.#kept.toReversed();
		return renderBlock({
			session: this.#sessionId,
			left: this.#left,
			messages,
			// Only a full budget leaves older words of this conversation out; a `/clear` or its start ends it.
			older: this.#full ? new Date(messages[0].at).toISOString() : undefined,
		});
	}

	/** The block holding only `messages`, to price what each adds to it. */
	#frame(messages: KeptWords[]): string {
		return renderBlock({ session: this.#sessionId, left: 0, messages, older: undefined });
	}

	#end(): false {
		this.#ended = true;
		return false;
	}
}
