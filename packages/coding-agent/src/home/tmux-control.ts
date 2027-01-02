/**
 * A tmux client in control mode (`tmux -C`): Home's own connection to one session, which by itself changes nothing on
 * the server. Commands go in as lines. tmux answers each command with a block between `%begin` and `%end` or
 * `%error`, in the order the commands came; what panes write comes as `%output` lines, and what changes as other
 * notifications.
 */

import type { ReadableStreamDefaultReader } from "node:stream/web";
import { checkVersion, TIMEOUT_MS } from "./tmux-server";

/** tmux's answer to one command. */
export interface Reply {
	ok: boolean;
	lines: string[];
}

export interface ControlHandlers {
	/** What pane `%pane` wrote. */
	output(pane: string, data: Uint8Array): void;
	/** A notification other than output, such as `%layout-change @1 …`, without its line end. */
	notice(line: string): void;
	/** It reads what panes write, and tmux pauses one for it once it fell behind: it is not to miss that. */
	readonly follows?: boolean;
}

/** Which of the replies after one line of commands belong to it: asked with those so far, true while more do. */
export type Expecting = (replies: readonly Reply[]) => boolean;

/** `count` lines of a command each: one that fails ends no other. */
export function lines(count: number): Expecting {
	return replies => replies.length < count;
}

/** `count` commands: a command that fails ends the line, and tmux skips the rest. */
export function commands(count: number): Expecting {
	return replies => replies.length < count && replies.at(-1)?.ok !== false;
}

/**
 * After this long without a word from tmux it is asked for one. Of a client that fell behind, tmux (3.6) can keep lines
 * back until it has something else to write to it: that it paused a pane, or its reply to a command. The pane would show
 * what it did then until the user typed.
 */
const STILL_MS = 500;
/** How long reading a flood of output goes on before other work gets a turn. */
const TURN_MS = 8;
const NEWLINE = 0x0a;
const BACKSLASH = 0x5c;
const decoder = new TextDecoder();
const encoder = new TextEncoder();

/** The bytes of `%output` data: tmux writes those below a space, and `\`, as `\ooo`. */
function unescape(line: Uint8Array, from: number): Uint8Array {
	const bytes = new Uint8Array(line.length - from);
	let size = 0;
	for (let at = from; at < line.length; at++) {
		const byte = line[at]!;
		if (byte === BACKSLASH && at + 3 < line.length + 1) {
			bytes[size++] = ((line[at + 1]! - 0x30) << 6) | ((line[at + 2]! - 0x30) << 3) | (line[at + 3]! - 0x30);
			at += 3;
		} else bytes[size++] = byte;
	}
	return bytes.subarray(0, size);
}

/** Whether `line` begins with the ASCII `prefix`. */
function startsWith(line: Uint8Array, prefix: string): boolean {
	if (line.length < prefix.length) return false;
	for (let at = 0; at < prefix.length; at++) if (line[at] !== prefix.charCodeAt(at)) return false;
	return true;
}

interface Pending {
	expecting: Expecting;
	replies: Reply[];
	settled?: (replies: Reply[]) => void;
	/** tmux may take its time with it: it runs what the user bound to a key, such as a script. */
	patient: boolean;
	/** Nobody waits for it: it only makes tmux say something. */
	isNudge: boolean;
	done: PromiseWithResolvers<Reply[]>;
}

/** How a line is sent: `settled` gets its replies at once, and a `patient` one has as long as tmux takes. */
export interface Sending {
	settled?: (replies: Reply[]) => void;
	patient?: boolean;
}

export class TmuxControl {
	/** Settles when the client has ended, with what tmux said about why; fails when tmux did not answer. */
	readonly ended: Promise<string>;
	readonly #child: Bun.Subprocess<"pipe", "pipe", "pipe">;
	readonly #reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>;
	readonly #handlers: ControlHandlers;
	readonly #pending: Pending[] = [];
	#block: { number: string; reply: Reply; ours: boolean } | undefined;
	/** What tmux said as it ended the client, and then why it ended: commands sent after it go unanswered. */
	#exit = "";
	/** Whether Home ended it, for tmux did not answer. */
	#unanswered = false;
	#over = false;
	#waiting: Timer | undefined;
	#rest = new Uint8Array(0);
	/** When tmux said something last, and the timer that asks for a word once all is still after it. */
	#stirredAt = 0;
	#still: Timer | undefined;

	/**
	 * Starts `command`, a `tmux … -C attach-session …` with `env`, once its tmux is one whose control mode cannot end
	 * the server ({@link checkVersion}): every control client of ours begins here.
	 */
	static async start(
		command: readonly string[],
		env: Record<string, string | undefined>,
		handlers: ControlHandlers,
	): Promise<TmuxControl> {
		await checkVersion(command[0]!);
		return new TmuxControl(command, env, handlers);
	}

	private constructor(command: readonly string[], env: Record<string, string | undefined>, handlers: ControlHandlers) {
		this.#handlers = handlers;
		this.#child = Bun.spawn([...command], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
		this.#reader = this.#child.stdout.getReader();
		this.ended = this.#run();
	}

	/**
	 * Sends one line of commands; settles with the replies `expecting` takes as its own. `settled` gets them at once,
	 * before the parser reads on: what comes after the last reply comes after it.
	 */
	send(line: string, expecting: Expecting, { settled, patient = false }: Sending = {}): Promise<Reply[]> {
		return this.#ask(line, { expecting, settled, patient, isNudge: false });
	}

	#ask(line: string, asked: Omit<Pending, "replies" | "done">): Promise<Reply[]> {
		if (this.#over) return Promise.reject(new Error(this.#exit));
		const done = Promise.withResolvers<Reply[]>();
		this.#pending.push({ ...asked, replies: [], done });
		if (!this.#waiting) this.#wait();
		this.#child.stdin.write(encoder.encode(`${line}\n`));
		this.#child.stdin.flush();
		return done.promise;
	}

	/** tmux said something, other than the word it was asked for: once it says no more, it is asked for one. */
	#stir(): void {
		if (!this.#handlers.follows) return;
		this.#stirredAt = performance.now();
		this.#still ??= setTimeout(() => this.#isStill(), STILL_MS);
	}

	#isStill(): void {
		this.#still = undefined;
		if (this.#over) return;
		const left = this.#stirredAt + STILL_MS - performance.now();
		if (left > 1) this.#still = setTimeout(() => this.#isStill(), left);
		else
			// Nothing to do for a server that runs, and no hook of the user's runs after it, as after most commands.
			void this.#ask("start-server", { expecting: commands(1), patient: false, isNudge: true }).catch(
				() => undefined,
			);
	}

	/**
	 * A while for tmux to answer the first line that waits, from the last reply on, unless that line may take its time:
	 * a client whose commands tmux leaves unanswered ends, for the replies after them could not be told apart any more.
	 * The word it is asked for when all is still has no such time: nobody waits for it, and a terminal nobody types in
	 * goes on once tmux does.
	 */
	#wait(): void {
		clearTimeout(this.#waiting);
		const first = this.#pending.find(pending => !pending.isNudge);
		this.#waiting =
			first && !first.patient
				? setTimeout(() => {
						this.#unanswered = !this.#over;
						this.#stop("tmux did not answer");
					}, TIMEOUT_MS)
				: undefined;
	}

	/** Whether it ended, or is ending: what is sent now fails. */
	get isOver(): boolean {
		return this.#over;
	}

	/** Gives up on what tmux has not answered, as on a command that takes too long for those who waited for it. */
	abandon(why: string): void {
		this.#stop(why);
	}

	/**
	 * Ends the client at once: what tmux left unanswered fails with `why`, and reading ends, also where no end of the
	 * output would come, as from a server that is stopped, which holds on to the output of each of its clients.
	 */
	#stop(why: string): void {
		if (this.#over) return;
		this.#end(why);
		this.#child.kill("SIGKILL");
		void this.#reader.cancel();
	}

	#end(why: string): void {
		if (this.#over) return;
		this.#over = true;
		this.#exit = why;
		clearTimeout(this.#waiting);
		clearTimeout(this.#still);
		for (const pending of this.#pending.splice(0)) pending.done.reject(new Error(why));
	}

	/** Ends the client: tmux detaches it when its input ends; a client that does not go is killed. */
	async close(): Promise<void> {
		if (!this.#over) this.#child.stdin.end();
		const exited = this.#child.exited.then(() => true);
		if (!(await Promise.race([exited, Bun.sleep(500).then(() => false)]))) {
			this.#child.kill("SIGTERM");
			if (!(await Promise.race([exited, Bun.sleep(500).then(() => false)]))) this.#child.kill("SIGKILL");
		}
		await this.#child.exited;
		this.#stop(this.#exit || "closed");
	}

	async #run(): Promise<string> {
		// A flood of output comes without a pause, each read at once: other work, as drawing and reading what the user
		// types, gets a turn after a while of it.
		let busy = performance.now();
		for (;;) {
			const asked = performance.now();
			const { value, done } = await this.#reader.read();
			if (done) break;
			const now = performance.now();
			if (now - asked > 1) busy = now;
			this.#feed(value);
			if (performance.now() - busy > TURN_MS) {
				await Bun.sleep(0);
				busy = performance.now();
			}
		}
		const [stderr] = await Promise.all([new Response(this.#child.stderr).text(), this.#child.exited]);
		this.#end(this.#exit || stderr.trim() || "tmux ended");
		if (this.#unanswered) throw new Error(this.#exit);
		return this.#exit;
	}

	#feed(chunk: Uint8Array): void {
		const data = this.#rest.length > 0 ? Buffer.concat([this.#rest, chunk]) : chunk;
		let from = 0;
		for (let end = data.indexOf(NEWLINE); end >= 0; end = data.indexOf(NEWLINE, from)) {
			this.#line(data.subarray(from, end));
			from = end + 1;
		}
		this.#rest = data.slice(from);
	}

	#line(line: Uint8Array): void {
		const block = this.#block;
		if (block) {
			const text = decoder.decode(line);
			const [kind, , number] = text.split(" ");
			if ((kind === "%end" || kind === "%error") && number === block.number) {
				this.#block = undefined;
				block.reply.ok = kind === "%end";
				if (block.ours) this.#replied(block.reply);
			} else block.reply.lines.push(text);
			return;
		}
		if (startsWith(line, "%output ") || startsWith(line, "%extended-output ")) this.#stir();
		if (startsWith(line, "%output ")) {
			const space = line.indexOf(0x20, 8);
			this.#handlers.output(decoder.decode(line.subarray(8, space)), unescape(line, space + 1));
			return;
		}
		if (startsWith(line, "%extended-output ")) {
			// `%extended-output %1 <age> … : <data>`
			const space = line.indexOf(0x20, 17);
			const colon = line.indexOf(0x3a, space);
			this.#handlers.output(decoder.decode(line.subarray(17, space)), unescape(line, colon + 2));
			return;
		}
		const text = decoder.decode(line);
		if (text.startsWith("%begin ")) {
			// `%begin <time> <number> <flags>`: flags 1 for a command of ours, 0 for the one that attached.
			const [, , number = "", flags] = text.split(" ");
			this.#block = { number, reply: { ok: true, lines: [] }, ours: flags === "1" };
			return;
		}
		if (text.startsWith("%exit") && !this.#over) this.#exit = text.slice(6).trim() || "detached";
		this.#handlers.notice(text);
	}

	#replied(reply: Reply): void {
		const pending = this.#pending[0];
		if (!pending) return;
		if (!pending.isNudge) this.#stir();
		pending.replies.push(reply);
		if (!pending.expecting(pending.replies)) {
			this.#pending.shift();
			pending.settled?.(pending.replies);
			pending.done.resolve(pending.replies);
		}
		this.#wait();
	}
}
