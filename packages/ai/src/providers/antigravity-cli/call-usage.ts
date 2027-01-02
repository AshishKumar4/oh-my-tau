import * as fs from "node:fs";
import * as path from "node:path";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type { PromptResponse } from "@oh-my-pi/pi-utils/acp";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Path of agy's per-call log for a validated conversation UUID: one JSON record per line. Only read. */
export function conversationCallLogPath(geminiDir: string, id: string): string {
	if (!UUID.test(id)) throw new Error("Invalid Antigravity CLI conversation id");
	return path.join(geminiDir, "antigravity-cli", "brain", id, ".system_generated", "logs", "transcript_full.jsonl");
}

type TurnUsage = NonNullable<PromptResponse["usage"]>;

/** What agy's log tells of the calls since the last reading. */
export interface CallLogReading {
	usage: TurnUsage;
	/** agy compacted the conversation on its own: its log holds a `CHECKPOINT` record, the summary it goes on from. */
	compacted: boolean;
}

/** What a watch of agy's log tells as agy writes it ({@link CallUsageLog.watch}). */
export interface CallLogListener {
	onError(message: string): void;
	onCompacted(): void;
}

const LOG_WATCH_INTERVAL_MS = 250;

/**
 * agy reports token usage over ACP only in a finished turn's reply; a cancelled turn's reply
 * carries none (measured on 1.5.12), so a turn cancelled at the tool deadline or by an abort would
 * vanish from the session's totals. agy also writes every model call of a conversation, with its
 * token counts, to a per-conversation log in the account's agy directory. This reads that log
 * forward from where it last stopped: each step reports the calls made since the previous step,
 * including calls of cancelled turns, and whether agy compacted the conversation on its own meanwhile.
 */
export class CallUsageLog {
	readonly conversationId: string;
	readonly #file: string;
	/** Calls created before attaching (the log records whole seconds) belong to history, never this host. */
	readonly #since: number;
	#offset: number;
	#usage: TurnUsage | undefined;
	#compacted = false;

	/** Starts after the calls already logged, so attaching to a loaded conversation counts nothing twice. */
	constructor(geminiDir: string, conversationId: string, now = Date.now()) {
		this.conversationId = conversationId;
		this.#file = conversationCallLogPath(geminiDir, conversationId);
		this.#since = Math.floor(now / 1000) * 1000;
		this.#offset = fileSize(this.#file) ?? 0;
	}

	/**
	 * Watch what agy writes to the log but does not send over ACP, its retries on an error and its own compactions: the
	 * log is read on from its offset every {@link LOG_WATCH_INTERVAL_MS}, one stat while it grows by nothing. Bun's
	 * `fs.watchFile`, the same poll, at times never told of a log made after the watch began (1 of 12 runs of the quota
	 * notice tests).
	 */
	watch(listener: CallLogListener): () => void {
		// An error logged before belongs to no turn watched here; a compaction is news whenever it was.
		this.#read({ onError: () => undefined, onCompacted: () => listener.onCompacted() });
		const timer = setInterval(() => {
			try {
				this.#read(listener);
			} catch (error) {
				clearInterval(timer);
				logger.debug("Antigravity CLI retry log became unreadable", { error: String(error) });
			}
		}, LOG_WATCH_INTERVAL_MS);
		timer.unref();
		return () => clearInterval(timer);
	}

	/**
	 * The calls logged since the last read, summed, and whether agy compacted meanwhile; undefined when agy keeps no
	 * such log (an older or newer CLI layout), in which case the caller keeps agy's turn-end usage.
	 */
	take(): CallLogReading | undefined {
		const compacted = this.takeCompacted();
		const usage = this.#usage;
		this.#usage = undefined;
		return usage && { usage, compacted };
	}

	/** Whether agy compacted since the last call that told so; the usage stays for the next {@link take}. */
	takeCompacted(): boolean {
		this.#read();
		const compacted = this.#compacted;
		this.#compacted = false;
		return compacted;
	}

	/** Whether the log told of a compaction that no step recorded yet. */
	get compacted(): boolean {
		return this.#compacted;
	}

	#read(listener?: CallLogListener): void {
		const size = fileSize(this.#file);
		if (size === undefined) return;
		const usage = (this.#usage ??= {
			inputTokens: 0,
			outputTokens: 0,
			cachedReadTokens: 0,
			cachedWriteTokens: 0,
			totalTokens: 0,
		});
		// A rewritten log restarts at the current end rather than counting its calls again.
		if (size < this.#offset) this.#offset = size;
		if (size === this.#offset) return;
		const handle = fs.openSync(this.#file, "r");
		let text: string;
		try {
			const buffer = Buffer.alloc(size - this.#offset);
			const read = fs.readSync(handle, buffer, 0, buffer.length, this.#offset);
			text = buffer.subarray(0, read).toString("utf8");
		} finally {
			fs.closeSync(handle);
		}
		// Only complete lines count; a line agy is still writing is read on the next call.
		const end = text.lastIndexOf("\n");
		if (end < 0) return;
		this.#offset += Buffer.byteLength(text.slice(0, end + 1));
		for (const line of text.slice(0, end).split("\n")) {
			const record = parseRecord(line);
			if (!record || record.createdAt < this.#since) continue;
			if ("error" in record) {
				listener?.onError(record.error);
				continue;
			}
			if (record.checkpoint) {
				this.#compacted = true;
				listener?.onCompacted();
			}
			if (!record.calls) continue;
			usage.inputTokens += record.calls.input;
			usage.cachedReadTokens = (usage.cachedReadTokens ?? 0) + record.calls.cached;
			usage.outputTokens += record.calls.output;
		}
		usage.totalTokens = usage.inputTokens + (usage.cachedReadTokens ?? 0) + usage.outputTokens;
	}
}

function fileSize(file: string): number | undefined {
	try {
		return fs.statSync(file).size;
	} catch {
		return undefined;
	}
}

/**
 * Native retry messages, model-call token counts and agy's own compactions (`CHECKPOINT`, whose summary is a call
 * too) share the same file and cursor.
 */
function parseRecord(
	line: string,
):
	| { createdAt: number; checkpoint: boolean; calls: { input: number; cached: number; output: number } | undefined }
	| { createdAt: number; error: string }
	| undefined {
	let record: unknown;
	try {
		record = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (!isRecord(record) || typeof record.created_at !== "string") return undefined;
	const createdAt = Date.parse(record.created_at);
	if (Number.isNaN(createdAt)) return undefined;
	if (record.source === "SYSTEM" && record.type === "ERROR_MESSAGE" && typeof record.error === "string") {
		return { createdAt, error: record.error };
	}
	const checkpoint = record.source === "SYSTEM" && record.type === "CHECKPOINT";
	if (typeof record.input_tokens !== "number")
		return checkpoint ? { createdAt, checkpoint, calls: undefined } : undefined;
	return {
		createdAt,
		checkpoint,
		calls: {
			input: record.input_tokens,
			cached: typeof record.cache_read_tokens === "number" ? record.cache_read_tokens : 0,
			output: typeof record.output_tokens === "number" ? record.output_tokens : 0,
		},
	};
}
