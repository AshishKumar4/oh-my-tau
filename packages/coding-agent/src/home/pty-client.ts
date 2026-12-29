/**
 * A tmux client on a PTY of Home's own, between it and the terminal Home runs in: what the user types goes to the
 * client, what the client draws goes to the terminal. Home keeps the way back to itself, so tmux needs no key of
 * Home's.
 */
import { BACK_KEY } from "./workspace";

/** The key of {@link BACK_KEY}, held with Ctrl; terminals send it as its control byte or as its code with Ctrl. */
const BACK = BACK_KEY.replace("ctrl+", "").charCodeAt(0);
const BACK_BYTE = BACK & 0x1f;

/**
 * How long the start of what may be the back key, at the end of one read, waits for the rest of it: an escape alone
 * may be the Escape key and goes on soon; a longer start is no key of its own.
 */
const ESCAPE_MS = 20;
const SPLIT_MS = 1_000;
/** The columns of the header's left end, ` ← omoi `, where a click comes back. */
const HEADER_LEFT = 8;
const CTRL = 4;
/** Caps Lock and Num Lock, which a terminal may report with any key. */
const LOCKS = 64 | 128;

/** A complete CSI sequence: how terminals send keys, pastes and mouse reports. */
const CSI = /\x1b\[([\x30-\x3f]*)[\x20-\x2f]*([\x40-\x7e])/y;
/** The start of a CSI sequence that the next read may complete. */
const PARTIAL = /\x1b(?:\[[\x30-\x3f]*[\x20-\x2f]*)?$/;

/** Whether a CSI modifier parameter means Ctrl alone. */
function ctrlOnly(modifiers: string | undefined): boolean {
	return ((Number(modifiers) - 1) & ~LOCKS) === CTRL;
}

/** Whether a CSI sequence is {@link BACK_KEY} pressed, as the kitty protocol or xterm's modifyOtherKeys sends it. */
function isBackKey(params: string, final: string): boolean {
	const [key = "", modifiers = "", ...rest] = params.split(";");
	if (final === "~") return key === "27" && ctrlOnly(modifiers) && rest[0] === String(BACK);
	// kitty: alternate keys follow the key after colons; a release (event type 3) is no press.
	const [mods, event = "1"] = modifiers.split(":");
	return final === "u" && key.split(":")[0] === String(BACK) && ctrlOnly(mods) && event !== "3";
}

/** What one read of the terminal comes to. */
export interface Read {
	/** Goes on to tmux unchanged. */
	forward: string;
	/** The user asked to come back: what follows the key in the read, which they typed to Home. */
	back?: { after: string };
	/** A click on the header's left end, held back: it comes back if the header is Home's, else it goes on to tmux. */
	click?: string;
}

/**
 * Finds {@link BACK_KEY} and clicks on the header's left end in what the user types, outside pastes, also when a
 * read splits them. Works on strings of bytes (latin1), so that every other byte goes on as it came.
 */
export class Input {
	#held = "";
	#pasting = false;
	#press = "";

	/** Takes what {@link feed} held, when the rest of it did not come. */
	flush(): string {
		const held = this.#held;
		this.#held = "";
		return held;
	}

	/** The start of a sequence {@link feed} holds until the next read. */
	get held(): string {
		return this.#held;
	}

	feed(chunk: string): Read {
		const text = this.#held + chunk;
		this.#held = "";
		let forward = "";
		let click: string | undefined;
		let from = 0;
		for (let at = 0; at < text.length; at++) {
			const code = text.charCodeAt(at);
			if (code === BACK_BYTE && !this.#pasting)
				return { forward: forward + text.slice(from, at), back: { after: text.slice(at + 1) } };
			if (code !== 0x1b) continue;
			CSI.lastIndex = at;
			const match = CSI.exec(text);
			if (!match) {
				if (PARTIAL.test(text.slice(at))) {
					this.#held = text.slice(at);
					return { forward: forward + text.slice(from, at) };
				}
				continue;
			}
			const [sequence, params = "", final = ""] = match;
			const end = at + sequence.length;
			if (final === "~" && (params === "200" || params === "201")) this.#pasting = params === "200";
			else if (!this.#pasting && isBackKey(params, final))
				return { forward: forward + text.slice(from, at), back: { after: text.slice(end) } };
			else if (params.startsWith("<") && (final === "M" || final === "m")) {
				const [button, column, row] = params.slice(1).split(";").map(Number);
				const onLeft = button === 0 && row === 1 && column! <= HEADER_LEFT;
				if (final === "M" && onLeft) {
					forward += text.slice(from, at);
					this.#press = sequence;
					from = end;
				} else if (final === "m" && button === 0 && this.#press) {
					forward += text.slice(from, at);
					if (onLeft) {
						click = this.#press + sequence;
						from = end;
					} else {
						forward += this.#press;
						from = at;
					}
					this.#press = "";
				}
			}
			at = end - 1;
		}
		return { forward: forward + text.slice(from), click };
	}
}

/** Ends an escape sequence a terminal is in the middle of. */
const CANCEL = "\x18";
/**
 * Everything a client of tmux switches on, off again. tmux does this as well when a client ends, but it gives up after
 * half a millisecond when the terminal takes nothing more, as in the middle of a burst.
 */
const RESTORE = [
	CANCEL,
	// The main screen, its colors and characters; its whole height scrolls, and the cursor stays where it is.
	"\x1b[?2026l\x1b[?1049l\x1b[?69l\x1b(B\x0f\x1b[0m\x1b7\x1b[r\x1b8",
	// Plain cursor keys and keypad, and the cursor.
	"\x1b[?1l\x1b>\x1b[>4m\x1b[0 q\x1b[?25h",
	// Reports of mouse, focus and theme, and marks around a paste.
	"\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l\x1b[?1004l\x1b[?7727l\x1b[?2031l\x1b[?2004l",
].join("");
/**
 * How much goes to the terminal in one write. A write waits until the terminal takes it, as in Node on POSIX, and
 * Home reads no input meanwhile: on a terminal that takes 30 KB a second, a slice waits about 30 ms.
 */
const SLICE = 1_024;
/** How long Home writes to a terminal that keeps up before it reads input again. */
const TURN_MS = 8;

function columns(): number {
	return process.stdout.columns || 80;
}

function rows(): number {
	return process.stdout.rows || 24;
}

/**
 * What tmux draws, on its way to a terminal that may be slow, as over SSH. It goes in slices, between which Home reads
 * what the user types. At most a screen's worth waits, as tmux allows itself: what comes beyond that is dropped until
 * the terminal has caught up, and then tmux draws everything anew.
 */
class Output {
	#queue: Uint8Array[] = [];
	#queued = 0;
	#dropping = false;
	#pumping = false;

	constructor(readonly redraw: () => void) {}

	/** Whether everything taken has gone to the terminal. */
	get idle(): boolean {
		return !this.#pumping;
	}

	write(data: Uint8Array): void {
		// Eight bytes a cell, as tmux before it stops drawing for a terminal that does not keep up.
		if (!this.#dropping && this.#queued + data.length <= columns() * rows() * 8) {
			this.#queue.push(data);
			this.#queued += data.length;
		} else this.#dropping = true;
		if (this.#pumping) return;
		this.#pumping = true;
		setTimeout(this.#pump, 0);
	}

	#pump = (): void => {
		const started = performance.now();
		for (let next = this.#queue[0]; next; next = this.#queue[0]) {
			const slice = next.subarray(0, SLICE);
			if (slice.length === next.length) this.#queue.shift();
			else this.#queue[0] = next.subarray(SLICE);
			this.#queued -= slice.length;
			const before = performance.now();
			process.stdout.write(slice);
			const after = performance.now();
			// A write that waited is a slow terminal: Home reads input before the next. By a timer: with an immediate, Home
			// answered ctrl+c on a slow terminal several times later.
			if (after - before > 1 || after - started > TURN_MS) return void setTimeout(this.#pump, 0);
		}
		this.#pumping = false;
		if (!this.#dropping) return;
		// Caught up: what the drop cut short ends, and tmux draws it all again, with every mode.
		this.#dropping = false;
		process.stdout.write(CANCEL);
		this.redraw();
	};
}

/** A client of tmux on a PTY of Home's own. */
export class PtyClient {
	/** Settles once the client has exited and what it drew has reached the terminal; rejects with what it said when it never drew. */
	readonly exited: Promise<void>;
	/** Settles when the user asks to come back. */
	readonly back: Promise<void>;
	readonly pid: number;
	readonly #terminal: Bun.Terminal;
	readonly #input = new Input();
	readonly #stdin = process.stdin;
	readonly #wasRaw = process.stdin.isRaw;
	readonly #comeBack = Promise.withResolvers<void>();
	// tmux takes a SIGWINCH of the same size as a terminal to draw anew, without resizing the window.
	readonly #output = new Output(() => this.#running && process.kill(this.pid, "SIGWINCH"));
	#running = true;
	/** Before the client attaches, all it says is text: no escape sequence, which the terminal would get. */
	#said = "";
	#drawn = false;
	#received = 0;
	#hold: Timer | undefined;
	#reading = true;

	/** Starts `command`, with `env` and no `TMUX`, on a PTY the size of this terminal. */
	constructor(
		command: readonly string[],
		env: Record<string, string | undefined>,
		/** Whether the client still shows the view: after C-b s, a click at the top left is the other session's. */
		readonly showsView: () => Promise<boolean>,
	) {
		const decoder = new TextDecoder();
		this.#terminal = new Bun.Terminal({
			cols: columns(),
			rows: rows(),
			data: (_terminal, data) => {
				this.#received++;
				if (this.#drawn) return this.#output.write(data);
				this.#said += decoder.decode(data, { stream: true });
				if (!this.#said.includes("\x1b")) return;
				this.#drawn = true;
				this.#output.write(Buffer.from(this.#said));
			},
		});
		const child = Bun.spawn([...command], {
			env: { ...env, TMUX: undefined, TMUX_PANE: undefined },
			terminal: this.#terminal,
		});
		this.pid = child.pid;
		this.back = this.#comeBack.promise;
		this.#stdin.setRawMode?.(true);
		this.#stdin.on("data", this.#onData);
		this.#stdin.resume();
		process.stdout.on("resize", this.#onResize);
		this.exited = this.#end(child);
	}

	async #end(child: Bun.Subprocess): Promise<void> {
		try {
			await child.exited;
			this.#running = false;
			await this.#drained();
			if (this.#drawn) process.stdout.write(RESTORE);
		} finally {
			this.#stopReading();
			process.stdout.off("resize", this.#onResize);
			this.#terminal.close();
		}
		if (!this.#drawn) throw new Error(this.#said.trim() || "tmux ended before it showed the window");
	}

	/**
	 * The PTY ends only when Home closes it: what the client wrote before it exited arrives in the turns after, and
	 * goes to the terminal before Home has it back.
	 */
	async #drained(): Promise<void> {
		for (let quiet = 0; quiet < 2 || !this.#output.idle;) {
			const received = this.#received;
			await Bun.sleep(0);
			quiet = this.#received === received ? quiet + 1 : 0;
		}
	}

	/** Gives the terminal's input back: what the user types after this goes to Home. */
	#stopReading(): void {
		if (!this.#reading) return;
		this.#reading = false;
		clearTimeout(this.#hold);
		this.#stdin.off("data", this.#onData);
		this.#stdin.pause();
		this.#stdin.setRawMode?.(this.#wasRaw);
	}

	/** Lets the PTY have what a click held back, when the header it landed on was not Home's. */
	#forward(text: string): void {
		if (text) this.#terminal.write(Buffer.from(text, "latin1"));
	}

	#onData = (chunk: Buffer): void => {
		clearTimeout(this.#hold);
		const read = this.#input.feed(chunk.toString("latin1"));
		this.#forward(read.forward);
		if (read.back) {
			this.#leave();
			// What the user typed after the key is Home's to read.
			if (read.back.after) this.#stdin.unshift(Buffer.from(read.back.after, "latin1"));
			return;
		}
		if (read.click !== undefined) {
			const click = read.click;
			this.showsView().then(
				ours => (ours ? this.#leave() : this.#forward(click)),
				() => this.#forward(click),
			);
		}
		const held = this.#input.held;
		if (held)
			this.#hold = setTimeout(() => this.#forward(this.#input.flush()), held === "\x1b" ? ESCAPE_MS : SPLIT_MS);
	};

	#leave(): void {
		this.#stopReading();
		this.#comeBack.resolve();
	}

	#onResize = (): void => {
		this.#terminal.resize(columns(), rows());
	};
}
