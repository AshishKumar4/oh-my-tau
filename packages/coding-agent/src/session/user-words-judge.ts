/**
 * Verdicts for the block of the user's words a compaction keeps: a small model judges once whether a message of the
 * user's holds anything to keep, and the verdict stays with the session as a `user-words-verdict` entry.
 *
 * After each turn the judge takes every message the block could hold now that has no verdict yet, newest first; a
 * message it leaves out frees room, so the next pass reaches further back. A message is left out only on a clear "no":
 * a long one, an answer to the agent's question, a failed or missing model leave it in. The small model's provider
 * reads the message, whichever provider the session runs on; a session that keeps no file sends nothing. The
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
/** The roles asked, in order; the first to answer decides. */
const JUDGE_ROLES = ["@smol", "@tiny"];
/** One verdict waits at most this long for a model. */
const VERDICT_TIMEOUT_MS = 60_000;

export interface UserWordsJudgeHost {
	/** The session the branch belongs to: a verdict is recorded only with the session it judged. */
	sessionId(): string;
	/** The session's branch, root first. */
	branch(): readonly SessionEntry[];
	/** Tokens the block may hold now. */
	tokens(): number;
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
	#running = false;
	readonly #abort = new AbortController();

	constructor(host: UserWordsJudgeHost) {
		this.#host = host;
	}

	/** Judges what the block could hold now and has no verdict, unless a pass still runs; settles when it ends. */
	async judgeUnjudged(): Promise<void> {
		if (this.#running || this.#abort.signal.aborted) return;
		const branch = this.#host.branch();
		const collector = new UserWordsCollector({ tokens: this.#host.tokens(), sessionId: "" });
		for (let index = branch.length - 1; index >= 0 && collector.add(branch[index], false); index--);
		const unjudged = collector.unjudged.filter(words => !words.answers && words.text.length <= JUDGED_CHARS);
		if (unjudged.length === 0) return;
		this.#running = true;
		try {
			await this.#judgeAll(this.#host.sessionId(), unjudged);
		} catch (error) {
			logger.warn("user-words: judging failed", { error: String(error) });
		} finally {
			this.#running = false;
		}
	}

	/** Stops judging: a disposed session records nothing more. */
	dispose(): void {
		this.#abort.abort();
	}

	async #judgeAll(sessionId: string, unjudged: readonly { entry: string; text: string }[]): Promise<void> {
		for (const { entry, text } of unjudged) {
			const keep = await this.#keep(text);
			// No model answered: the next pass tries again.
			if (keep === undefined || this.#abort.signal.aborted || this.#host.sessionId() !== sessionId) return;
			this.#host.record({ entry, keep });
		}
	}

	async #keep(text: string): Promise<boolean | undefined> {
		const request = { state: { message: this.#host.redact(text) }, questions: { keep: QUESTIONS.keep } };
		for (const lead of JUDGE_ROLES) {
			const signal = AbortSignal.any([this.#abort.signal, AbortSignal.timeout(VERDICT_TIMEOUT_MS)]);
			try {
				const { answers } = await this.#host.redacting(() => this.#host.judge(lead).judge(request, { signal }));
				return answers.keep.noul >= 0.5;
			} catch (error) {
				if (this.#abort.signal.aborted) return undefined;
				logger.debug("user-words: no verdict from this role", { lead, error: String(error) });
			}
		}
		return undefined;
	}
}
