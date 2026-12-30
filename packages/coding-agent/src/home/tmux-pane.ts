/**
 * A pane of tmux as a view of the phone opens it: a view of its window (`tmux-window.ts`) that shows this pane alone,
 * and a stream of its own that sends what the view takes to this pane, and what comes behind a command where tmux
 * answered the keys are. It ends when the pane ends, or runs another program.
 */
import { type Accessor, createRoot, effect, type KeyEvent } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import type { Terminal } from "@oh-my-pi/pi-utils/vterm";
import { InputStream } from "./input-stream";
import { isTmuxKey, keyName } from "./tmux-input";
import { ChangedError } from "./tmux-server";
import type { TmuxWindow, WindowView } from "./tmux-window";
import { isSamePane, type PaneRef, type PassCopy, type Typed } from "./workspace";

export class TmuxPane {
	/** Settles once Home closed it, or the pane, its window or tmux ended; rejects, saying why, when it could not open. */
	readonly closed: Promise<void>;
	readonly #pane: PaneRef;
	readonly #view: WindowView;
	readonly #stream: InputStream<undefined>;
	readonly #ended = Promise.withResolvers<void>();
	readonly #stopWatching: () => void;

	/** Opens `pane` of `window` in `room`; what its program copies goes to `copy`. */
	constructor(window: TmuxWindow, pane: PaneRef, room: { columns: number; rows: number }, copy: PassCopy) {
		this.#pane = pane;
		this.#view = window.view(pane, room, copy);
		this.#stream = new InputStream<undefined>(
			() => this.#view,
			() => {},
		);
		// Its pane is gone, or another process took it over: before it showed, it was not the one listed.
		let showed = false;
		this.#stopWatching = createRoot(dispose => {
			effect(() => {
				const shown = this.#view.panes().get(pane.id);
				const { panes } = this.#view.layout();
				if (shown) showed = true;
				if (panes.length > 0 && !panes.some(each => isSamePane(each, pane)))
					showed ? this.#ended.resolve() : this.#ended.reject(new ChangedError());
			});
			return dispose;
		});
		// Settles once the view gave back the size it took and let go of its window.
		this.closed = Promise.race([this.#view.closed, this.#ended.promise]).finally(async () => {
			this.#stopWatching();
			this.#view.close();
			await this.#view.closed.catch(() => undefined);
		});
		this.closed.catch(() => undefined);
	}

	#shown() {
		return this.#view.panes().get(this.#pane.id);
	}

	/** Whether this view holds the size of its window, as the latest to take the room. */
	get sizing(): Accessor<boolean> {
		return this.#view.sizing;
	}

	/** The pane's title, as tmux keeps it: as its program set it, where allow-set-title lets it. */
	get title(): Accessor<string> {
		return () => this.#shown()?.title() ?? "";
	}

	get version(): Accessor<number> {
		return () => this.#shown()?.version() ?? 0;
	}

	/** The pane's screen as Home holds it; none until the first picture came, and after it closed. */
	get terminal(): Terminal | undefined {
		return this.#shown()?.terminal;
	}

	/** What waits to go to the pane, in bytes. */
	get waiting(): number {
		return this.#stream.waiting;
	}

	#input(typed: Typed): void {
		this.#stream.input(typed, { pane: this.#pane }, undefined);
	}

	key(event: Pick<KeyEvent, "id" | "text" | "kind">): void {
		if (event.kind === "release") return;
		// Text goes as it is; the other keys by name.
		if (event.text !== undefined) return this.#input({ kind: "text", text: event.text });
		const name = keyName(event.id);
		if (name) this.#input({ kind: "key", name });
	}

	/** A key by tmux's name for it, as a client elsewhere sends it; none that {@link isTmuxKey} refuses. */
	tmuxKey(name: string): void {
		if (isTmuxKey(name)) this.#input({ kind: "key", name });
	}

	paste(text: string): void {
		if (text) this.#input({ kind: "paste", text });
	}

	mouse(event: MouseEvent, x: number, y: number): void {
		this.#input({ kind: "mouse", event, x, y });
	}

	/**
	 * Runs commands of a key, as `list-keys` writes them, as tmux would for this pane, after what was typed before:
	 * resolves with where tmux has the keys then, as ids of its workspace; none when the pane closed or changed; rejects
	 * with tmux's words when it refused them.
	 */
	async run(command: string): Promise<{ terminal: string; pane: PaneRef } | undefined> {
		try {
			const { terminal, pane } = await this.#stream.command(command, { pane: this.#pane }, undefined).ran;
			return { terminal, pane };
		} catch (error) {
			if (error instanceof ChangedError) return undefined;
			throw error;
		}
	}

	/** Settles once the window was taken, or could not be. */
	takeRoom(): Promise<void> {
		return this.#view.takeRoom();
	}

	resize(columns: number, rows: number): void {
		this.#view.resize(columns, rows);
	}

	/** Back: nothing more is taken; what was still reaches the pane, and then the view closes. */
	close(): void {
		void this.#stream.close().then(() => this.#ended.resolve());
	}
}
