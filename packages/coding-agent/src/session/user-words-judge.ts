/**
 * Verdicts for the block of the user's words a compaction keeps: a small model judges once whether a message of the
 * user's holds anything to keep, and the verdict stays with the session as a `user-words-verdict` entry.
 *
 * After each turn the judge takes every message the block could hold now that has no verdict yet, newest first; a
 * message it leaves out frees room, so the next pass reaches further back. A message is left out only on a clear "no":
 * a long one, an answer to the agent's question, an unsure, failed or missing model leave it in. The small model's
 * provider reads the message, whichever provider the session runs on; a session that keeps no file sends nothing. A
 * pass belongs to the conversation it started in: none starts while a transition (a switch of session, a `/clear`, a
 * step in the tree) is under way; a transition or a move of the leaf (a rewind, a retry) ends it, its model request
 * included, and before each request and each write it checks that it was not ended and the session is the same. The
 * compaction never waits: it reads the verdicts written before it.
 */
import { type Judge, judgeQuestions } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import questionFile from "../prompts/judge/user-words.json" with { type: "json" };
import type { SessionEntry } from "./session-entries";
import { type UserWordsVerdict, UserWordsCollector } from "./user-words";

const QUESTIONS = judgeQuestions(questionFile);
/** A longer message is not judged: too long to judge reliably, it stays. */
const JUDGED_CHARS = 2000;
/**
 * The highest chance of holding something to keep at which a message is left out. A prompted model answers 0 or 1; a
 * calibrated one leaves a message out only when it is clearly sure.
 */
const CLEARLY_NOTHING = 0.1;
/** The roles asked, in order; the first to answer decides. */
const JUDGE_ROLES = ["@smol", "@tiny"];
/** One verdict waits at most this long for a model. */
const VERDICT_TIMEOUT_MS = 60_000;

export interface UserWordsJudgeHost {
	/**
	 * The session's journal id; undefined while a transition (a switch, `/clear`, a step in the tree) runs. The host
	 * also {@link UserWordsJudge.cancel}s the pass under way when the leaf moves to another branch.
	 */
	session(): string | undefined;
	/** The session's branch, root first. */
	branch(): readonly SessionEntry[];
	/** Tokens the block may hold now. */
	tokens(): number;
	/** Tokens of a text, as the block is priced. */
	count(text: string): number;
	/** A judge that tries `leadModel` first; never the session's own model. */
	judge(leadModel: string): Judge;
	/** `text` as it may leave for a model, credentials redacted. */
	redact(text: string): string;
	/** Runs a judgment under the session's credential redaction policy. */
	redacting<T>(run: () => Promise<T>): Promise<T>;
	record(verdict: UserWordsVerdict): void;
}

export class UserWordsJudge {
	readonly #host: UserWordsJudgeHost;
	#pass: AbortController | undefined;
	#disposed = false;

	constructor(host: UserWordsJudgeHost) {
		this.#host = host;
	}

	/** Judges what the block could hold now and has no verdict, unless a pass still runs; settles when it ends. */
	async judgeUnjudged(): Promise<void> {
		const session = this.#host.session();
		if (this.#pass || this.#disposed || session === undefined) return;
		const pass = new AbortController();
		this.#pass = pass;
		const branch = this.#host.branch();
		const holds = (): boolean => !pass.signal.aborted && this.#host.session() === session;
		try {
			const collector = new UserWordsCollector({
				tokens: this.#host.tokens(),
				count: text => this.#host.count(text),
				sessionId: "",
			});
			for (let index = branch.length - 1; index >= 0 && collector.add(branch[index], false); index--);
			for (const { entry, text, answers } of collector.unjudged) {
				if (answers || text.length > JUDGED_CHARS) continue;
				const keep = await this.#keep(text, pass.signal, holds);
				// No model answered, or the conversation moved on: the next pass tries again.
				if (keep === undefined || !holds()) return;
				this.#host.record({ entry, keep });
			}
		} catch (error) {
			logger.warn("user-words: judging failed", { error: String(error) });
		} finally {
			if (this.#pass === pass) this.#pass = undefined;
		}
	}

	/** Ends the pass under way: the conversation it judged is no longer the session's. */
	cancel(): void {
		this.#pass?.abort();
		this.#pass = undefined;
	}

	/** Stops judging: a disposed session records nothing more. */
	dispose(): void {
		this.#disposed = true;
		this.cancel();
	}

	async #keep(text: string, pass: AbortSignal, holds: () => boolean): Promise<boolean | undefined> {
		const request = { state: { message: this.#host.redact(text) }, questions: { keep: QUESTIONS.keep } };
		for (const lead of JUDGE_ROLES) {
			if (!holds()) return undefined;
			const signal = AbortSignal.any([pass, AbortSignal.timeout(VERDICT_TIMEOUT_MS)]);
			try {
				const { answers } = await this.#host.redacting(() => this.#host.judge(lead).judge(request, { signal }));
				return answers.keep.noul > CLEARLY_NOTHING;
			} catch (error) {
				if (pass.aborted) return undefined;
				logger.debug("user-words: no verdict from this role", { lead, error: String(error) });
			}
		}
		return undefined;
	}
}
