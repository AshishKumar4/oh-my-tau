/**
 * The hub's one connection to a live session, which the list and every phone that has the session open share. What
 * the session told there is kept as a follow of it would answer now: a session opens at once however long its thread
 * is busy, and every phone hears the session's frames in the one order it sent them, its answers among them, so what
 * a phone is told of its messages is never older than an answer it had.
 */
import type { RpcFollowFrame, RpcFollowStatus } from "../modes/rpc/rpc-types";

type Json = Record<string, unknown>;
type LiveFrame = Extract<RpcFollowFrame, { type: "live" }>;

/** What the session told on the link until now, as a follow of it would answer. */
export interface Told {
	/** The number of the last frame told: those after it are numbered on from it. */
	seq: number;
	status: RpcFollowStatus;
	/** The reply being written; none between replies. */
	reply: LiveFrame[] | undefined;
	/** The last entry of the branch it is on; null for none. */
	leaf: string | null;
	/**
	 * The leaf is an entry it wrote after the conversation it told last, not one of that conversation: it may tell of it
	 * a moment before its file has it.
	 */
	isAppended: boolean;
	/** Its newest entries, compact: a phone gets these where the session's file does not tell them. */
	entries: Json[];
	hasMore: boolean;
	/** Its `ready`, which it greets each client with. */
	greeting: Json | undefined;
	/** The dialogs it shows now, as it showed them. */
	dialogs: Json[];
}

export interface SessionLink {
	/** The session answered its follow on the link, which is up: {@link told} is as it has it now. */
	readonly isLive: boolean;
	/** The link is up: what a phone sends reaches the session, which takes it after its follow. */
	readonly isConnected: boolean;
	/** Settles once the link connected, or could not. */
	connected(): Promise<void>;
	/** Settles once the session answered its follow on the link, or the link is down. */
	settled(): Promise<void>;
	told(): Told;
	/** Hears the link from now on; answers the way to stop hearing. */
	listen(listener: LinkListener): () => void;
	/** Writes a phone's frame to the session; false while the link is not connected. */
	send(frame: Json): boolean;
}

export interface LinkListener {
	/** A frame of the session, numbered, in the order it sent them. */
	heard(frame: Json, seq: number): void;
	/** The session answered its follow on the link: what it told so far, before any frame after it. */
	live(told: Told): void;
	/** The link went down: after the session had answered on it, or before. */
	down(wasLive: boolean): void;
}

/**
 * The newest blocks of a running reply are told whole. Of those before, what the agent said is, and a thought or a call
 * only as one: agy writes hours of work as one reply, hundreds of calls with words to the user between them.
 */
const WHOLE_BLOCKS = 40;

interface Block {
	kind: "thinking" | "text" | "call";
	text: string;
	tool?: string;
	intent?: string;
	lines?: number;
}

/**
 * The reply being written, built from its `live` frames as a client builds it: blocks of thinking, text and calls,
 * text appended and a call's code replaced. Told again it is a few frames, whatever the steps were.
 */
export class RunningReply {
	#blocks: Block[] | undefined;

	/** As `frames` tell it; none for none. */
	reset(frames: readonly LiveFrame[] | undefined): void {
		this.#blocks = frames && [];
		for (const frame of frames ?? []) this.add(frame);
	}

	add(frame: LiveFrame): void {
		if (frame.phase === "end") return this.reset(undefined);
		if (frame.phase === "start" || !this.#blocks) this.#blocks = [];
		if (frame.phase === "thinking" || frame.phase === "text") this.#current(frame.phase);
		else if (frame.phase === "tool") this.#begin("call").tool = frame.tool;
		if (frame.thinking) this.#current("thinking").text += frame.thinking;
		if (frame.text) this.#current("text").text += frame.text;
		if (frame.code !== undefined) {
			const call = this.#current("call");
			Object.assign(
				call,
				{ text: frame.code, intent: frame.intent, lines: frame.lines },
				frame.tool && { tool: frame.tool },
			);
		}
	}

	/** The frames a client builds this reply from. */
	frames(): LiveFrame[] | undefined {
		return this.#blocks?.map(({ kind, text, tool, intent, lines }): LiveFrame => {
			if (kind === "call") {
				const code = text || intent !== undefined ? { intent, code: text, lines } : {};
				return { type: "live", phase: "tool", tool, ...code };
			}
			return { type: "live", phase: kind, [kind]: text || undefined };
		});
	}

	/** The block a frame of `kind` goes on: the last one, or a new one when that is of another kind. */
	#current(kind: Block["kind"]): Block {
		const last = this.#blocks!.at(-1);
		return last?.kind === kind ? last : this.#begin(kind);
	}

	#begin(kind: Block["kind"]): Block {
		const blocks = this.#blocks!;
		const block: Block = { kind, text: "" };
		blocks.push(block);
		const older = blocks.length - 1 - WHOLE_BLOCKS;
		if (older >= 0 && blocks[older]!.kind !== "text") {
			const { kind, tool } = blocks[older]!;
			blocks[older] = { kind, text: "", tool };
		}
		return block;
	}
}
