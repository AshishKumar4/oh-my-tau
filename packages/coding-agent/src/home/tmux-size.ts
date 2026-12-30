/**
 * The size of a tmux window while Home or the phone shows it: the room's, by the latest sizer to take it, each pane
 * with its share of it as the user laid them out; and the size and the layout given back, as long as they are as the
 * sizer left them. All of it is in marks on the window, so that a sizer which ended without giving them back has them
 * given back by the next Home, and an older Home that knows only the size gives that back.
 */
import type { Signal } from "@oh-my-pi/pi-tui";
import { logger } from "@oh-my-pi/pi-utils";
import { commands, type Reply, type TmuxControl } from "./tmux-control";
import { all, guardedLine } from "./tmux-input";
import { laidOutAsBefore, layoutText, panePlaces, parseLayout, scaleLayout, smallest, tmuxResize } from "./tmux-layout";
import { commandText, FIELD, type Target, tmux } from "./tmux-server";
import type { PaneRef } from "./workspace";

/**
 * The size mark of a window, `<pid> <size before> <its size>`, as every Home writes it, an older one too; and which
 * sizer of that process wrote it, `<pid>.<n>`: the phone's, for one, sizes from Home's process.
 */
export const SIZED_BY = "@omoi-home";
export const SIZER = "@omoi-sizer";
/**
 * The layouts of a sizer, `<sizer> <layout before> <its layout>`: how the panes were laid out before the first sizer,
 * `-` when that is not known, and how they are at its size. Of another sizer than the one {@link SIZER} names, it is
 * one an older Home left beside its own mark, and tells nothing.
 */
export const SIZED_LAYOUT = "@omoi-layout";

/** Whether the window's layouts are of the sizer its mark names. */
const LAYOUT_IS_ITS = `#{&&:#{${SIZED_LAYOUT}},#{==:#{s/ .*//:${SIZED_LAYOUT}},#{${SIZER}}}}`;
/** The layout before the first sizer, as the sizer's layouts name it. */
const LAYOUT_BEFORE = `#{s/^[^ ]* ([^ ]*).*/\\1/:${SIZED_LAYOUT}}`;
/** Whether the panes are as the sizer's size laid them out, as its layouts name it. */
const AS_LAID_OUT = `#{==:#{window_layout},#{s/^[^ ]* [^ ]* //:${SIZED_LAYOUT}}}`;
/** Whether the sizer's layouts still hold its own: once the user laid the panes out anew, they are theirs. */
const LAYOUT_HELD = `#{!=:#{s/^[^ ]* [^ ]* //:${SIZED_LAYOUT}},-}`;
/** The window's size of a sizer's, as the third part of its mark names it. */
const MARKED_SIZE = `#{&&:#{==:#{window-size},manual},#{==:#{window_width}x#{window_height},#{s/^[^ ]+ [^ ]+ ([^ ]+).*/\\1/:${SIZED_BY}}}}`;
/** The size the window had before the first sizer, as the second part of its mark names it. */
const MARKED_BEFORE = `#{s/^[^ ]+ ([^ ]+).*/\\1/:${SIZED_BY}}`;
/** The panes of `layout` in its order, which `select-layout` gives the panes of the window in tmux's order. */
function orderOf(layout: string): string[] {
	return panePlaces(layout).map(place => place.id);
}

/** Whether the window's panes are `ids` in tmux's order of them: each at its index there, and no others. */
function inOrder(ids: readonly string[]): string {
	const listed = " #{P:#{pane_index}:#{pane_id} }";
	return all(
		`#{==:#{window_panes},${ids.length}}`,
		...ids.map((id, at) => `#{m:* #{e|+:#{pane-base-index},${at}}:${id} *,${listed}}`),
	);
}

const isSameOrder = (a: readonly string[], b: readonly string[]) => a.join(" ") === b.join(" ");

/** `text` as a format takes it as it is: its `#`, `,` and `}` escaped, which a layout holds. */
function literal(text: string): string {
	return text.replace(/[#,}]/g, char => `#${char}`);
}

/**
 * `first`, then the panes of `window` laid out as `layout`, a zoom kept: `select-layout` lets go of it, which the
 * zoomed pane, the active one, takes again.
 */
function relaidOut(window: string, layout: string, first: readonly (readonly string[])[]): string {
	const relayout = ["select-layout", "-t", window, layout];
	return commandText([
		"if-shell",
		"-F",
		"-t",
		window,
		"#{window_zoomed_flag}",
		commandText(...first, relayout, ["resize-pane", "-Z", "-t", window]),
		commandText(...first, relayout),
	]);
}

/**
 * The commands that give a window the sizer `sizer` sized, by its mark `mark` and its layouts `layouts`, its own size
 * back: when the mark, the sizer, the manual size and the dimensions are still that sizer's, the size before and the
 * window's own policy come back; and the panes as they were laid out, if they are the same panes in the same order and
 * laid out as the sizer's size left them, a zoom kept. Panes the user split or closed in the sizer's layout, which
 * tmux has as `current`, are laid out as before as far as they still are those, the new ones within. When anything
 * else of it changed since under its mark, only the marks go; another's stay, but for a name of `sizer` an older Home
 * left beside its own mark.
 */
export function unsizing(
	window: string,
	serverPid: string,
	mark: string,
	sizer: string,
	layouts: string,
	current: string,
): string[] {
	const [pid = "", before = "", ours = ""] = mark.split(" ");
	const [width = "", height = ""] = before.split("x");
	const [columns = "", rows = ""] = ours.split("x");
	const [layoutSizer = "", layoutBefore = "-"] = layouts.split(" ");
	const bySizer = `#{==:#{${SIZER}},${sizer}}`;
	const same = all(
		`#{==:#{pid},${serverPid}}`,
		`#{==:#{${SIZED_BY}},${mark}}`,
		bySizer,
		"#{==:#{window-size},manual}",
		`#{==:#{window_width},${columns}}`,
		`#{==:#{window_height},${rows}}`,
	);
	const unmark = ["set-option", "-wu", "-t", window, SIZED_BY];
	const unname = ["set-option", "-wu", "-t", window, SIZER];
	const unlayout = ["set-option", "-wu", "-t", window, SIZED_LAYOUT];
	const unsize = [
		["resize-window", "-t", window, "-x", width, "-y", height],
		["set-option", "-wu", "-t", window, "window-size"],
		unmark,
		unname,
		unlayout,
	];
	// Checked before the size changes them.
	const sized = parseLayout(current);
	const was = parseLayout(layoutBefore === "-" ? "" : layoutBefore);
	const asBefore = sized && was && layoutText(laidOutAsBefore(sized, was, Number(width), Number(height)));
	const changed = asBefore
		? commandText([
				"if-shell",
				"-F",
				"-t",
				window,
				all(LAYOUT_IS_ITS, AS_LAID_OUT, `#{==:#{window_layout},${literal(current)}}`),
				relaidOut(window, asBefore, unsize),
				commandText(...unsize),
			])
		: commandText(...unsize);
	const back =
		layoutSizer === sizer && layoutBefore !== "-"
			? commandText([
					"if-shell",
					"-F",
					"-t",
					window,
					all(LAYOUT_IS_ITS, AS_LAID_OUT, inOrder(orderOf(layoutBefore))),
					relaidOut(window, layoutBefore, unsize),
					changed,
				])
			: commandText(...unsize);
	const onlyMark = commandText(
		["if-shell", "-F", "-t", window, all(`#{m:${pid} *,#{${SIZED_BY}}}`, bySizer), commandText(unmark)],
		["if-shell", "-F", "-t", window, bySizer, commandText(unname, unlayout)],
	);
	return ["if-shell", "-F", "-t", window, same, back, onlyMark];
}

/**
 * The commands that take away the layouts a Home left beside no mark of its own on `window`, as an older Home leaves
 * them when it gave back the size of a sizer that ended, but not the layout: knowing nothing of it. The panes are laid
 * out as before that sizer too, when they are still just what tmux made of the sizer's layout as the size went back,
 * the same panes in the same order.
 */
export function unlayout(window: string, layouts: string): string[] {
	const [, before = "-", ours = "-"] = layouts.split(" ");
	const unset = commandText(["set-option", "-wu", "-t", window, SIZED_LAYOUT]);
	const noMark = `#{?#{${SIZED_BY}},0,#{?#{${SIZER}},0,1}}`;
	const back = before !== "-" && ours !== "-" ? parseLayout(before) : undefined;
	const sized = ours !== "-" ? parseLayout(ours) : undefined;
	if (!back || !sized) return ["if-shell", "-F", "-t", window, noMark, unset];
	// What tmux made of the sizer's layout as the older Home gave back the size before it.
	const givenBack = layoutText(tmuxResize(sized, back.columns, back.rows));
	return [
		"if-shell",
		"-F",
		"-t",
		window,
		noMark,
		commandText([
			"if-shell",
			"-F",
			"-t",
			window,
			all(`#{==:#{window_layout},${literal(givenBack)}}`, inOrder(orderOf(before))),
			relaidOut(window, before, [["set-option", "-wu", "-t", window, SIZED_LAYOUT]]),
			unset,
		]),
	];
}

/** Names each sizer of this process apart: `<pid>.<n>`. */
let sizers = 0;

/** What a sizer reads of the window before it sizes it. */
interface Found {
	layout: string;
	zoomed: boolean;
	/** Its panes in tmux's order. */
	order: string[];
	mark: string;
	sizer: string;
	layouts: string;
}

/**
 * A sizer's hold on the size of a window, which it marks `<pid> <size before> <its size>`, names itself in, `<pid>.<n>`,
 * and notes the layouts of. In with `take`: the latest to take the room sizes the window. On with `fit`, while it holds
 * it. Out with `release`, which gives the size and the layout back while the marks are still its own. A window no
 * sizer marked is taken as long as its owner gave it no policy of its own; one another sizer marked is taken over, its
 * size and layout before kept, while its panes are as that sizer laid them out. A sizer whose mark is gone only looks
 * from then on, until it takes the room again.
 */
export class WindowSize {
	readonly owner = `${process.pid}.${++sizers}`;
	readonly #control: TmuxControl;
	readonly #window: string;
	readonly #target: Target;
	readonly #holding: Signal<boolean>;
	readonly #shows: () => PaneRef | undefined;
	#room: { columns: number; rows: number } = { columns: 0, rows: 0 };
	/** What this sizer wrote last into the window's mark, and its layouts. */
	#mark: string | undefined;
	#layouts = "";
	/** The answer to the last sizing did not come whole: tmux may have carried it out, and marked it, all the same. */
	#unsure = false;
	#work: Promise<void> = Promise.resolve();

	/**
	 * Sizes `window`, tmux's `@3`, of `target`'s server, through `control`; `holding` tells whether it holds it. For a
	 * view of one pane, `shows` names it with its process, which the window is sized only while it runs.
	 */
	constructor(
		control: TmuxControl,
		window: string,
		target: Target,
		holding: Signal<boolean>,
		shows: () => PaneRef | undefined,
	) {
		this.#control = control;
		this.#window = window;
		this.#target = target;
		this.#holding = holding;
		this.#shows = shows;
	}

	/** The window at the size of `room`, taken from whoever held it, after what was asked before. */
	take(room: { columns: number; rows: number }): Promise<void> {
		this.#room = room;
		return this.#then(() => this.#takeNow());
	}

	/** The window at the size of `room`, while this sizer holds it. */
	fit(room: { columns: number; rows: number }): Promise<void> {
		this.#room = room;
		return this.#then(() => this.#fitNow());
	}

	/**
	 * The window is now named `sizer` and marked `mark`: by another sizer, by another Home, or by none, it is not this
	 * sizer's any more.
	 */
	marked(sizer: string, mark: string): void {
		if (sizer !== this.owner || !mark.startsWith(`${process.pid} `)) this.#holding.set(false);
	}

	/**
	 * What a step does around what it runs while this sizer holds the window: if the panes are not as it laid them out,
	 * the user laid them out anew, elsewhere or by a command whose outcome Home does not know, and the layouts are theirs
	 * from then on: nothing gives back those before.
	 */
	layoutGivenUp(): string[] {
		const mark = this.#mark;
		if (!this.#holding.peek() || !mark) return [];
		const window = this.#window;
		return [
			commandText([
				"if-shell",
				"-F",
				"-t",
				window,
				all(
					`#{==:#{${SIZER}},${this.owner}}`,
					`#{==:#{${SIZED_BY}},${mark}}`,
					LAYOUT_IS_ITS,
					LAYOUT_HELD,
					`#{?${AS_LAID_OUT},0,1}`,
				),
				commandText(["set-option", "-w", "-t", window, SIZED_LAYOUT, `${this.owner} - -`]),
			]),
		];
	}

	/**
	 * What a step adds right after a command whose outcome Home knows, while this sizer holds the window: how it laid out
	 * the panes is the sizer's from then on, as long as its marks are still there, and the layouts its own.
	 */
	layoutAdopted(): string[] {
		const mark = this.#mark;
		if (!this.#holding.peek() || !mark) return [];
		const window = this.#window;
		return [
			commandText([
				"if-shell",
				"-F",
				"-t",
				window,
				all(`#{==:#{${SIZER}},${this.owner}}`, `#{==:#{${SIZED_BY}},${mark}}`, LAYOUT_IS_ITS, LAYOUT_HELD),
				commandText([
					"set-option",
					"-w",
					"-F",
					"-t",
					window,
					SIZED_LAYOUT,
					`#{s/ [^ ]*$//:${SIZED_LAYOUT}} #{window_layout}`,
				]),
			]),
		];
	}

	/** Gives the window its size and layout back, if this sizer set them and nobody changed them since. */
	async release(): Promise<void> {
		await this.#work;
		const mark = this.#mark;
		if (!this.#unsure && !mark) return;
		const found = await this.#marksOfOwn();
		// The marks of a sizing whose answer was lost are read by the sizer's own name: those before may be gone.
		const own = this.#unsure ? found : mark ? { mark, layouts: this.#layouts } : undefined;
		if (!own?.mark) return;
		const commands = unsizing(this.#window, this.#target.pid, own.mark, this.owner, own.layouts, found?.layout ?? "");
		await tmux(this.#target.server, commands).catch(error =>
			logger.debug("Could not give a tmux window its size back", { error: String(error) }),
		);
	}

	/**
	 * The marks on the window while they name this sizer, and its layout now: what a sizing whose answer was lost left,
	 * and the panes as the user may have split them, read by a client of its own, since the window's may be gone. The
	 * sizer's name is this process's and this sizer's alone.
	 */
	async #marksOfOwn(): Promise<{ mark: string; layouts: string; layout: string } | undefined> {
		const format = `#{pid}${FIELD}#{${SIZER}}${FIELD}#{${SIZED_BY}}${FIELD}#{${SIZED_LAYOUT}}${FIELD}#{window_layout}`;
		const shown = await tmux(this.#target.server, ["display-message", "-p", "-t", this.#window, format]).catch(
			error => {
				logger.debug("Could not read the marks of a tmux window", { error: String(error) });
				return "";
			},
		);
		const [pid, sizer, mark = "", layouts = "", layout = ""] = shown.trimEnd().split(FIELD);
		return pid === this.#target.pid && sizer === this.owner ? { mark, layouts, layout } : undefined;
	}

	#then(work: () => Promise<void>): Promise<void> {
		const next = this.#work.then(work);
		// A command that fails ended the client, which ends the window.
		this.#work = next.catch(() => undefined);
		return next;
	}

	async #takeNow(): Promise<void> {
		const window = this.#window;
		const [own, inherited, mark] = await this.#control.send(
			commandText(
				["show-options", "-wqv", "-t", window, "window-size"],
				["show-options", "-gwqv", "window-size"],
				["display-message", "-p", "-t", window, `#{${SIZED_BY}}`],
			),
			commands(3),
		);
		const policy = inherited?.lines[0] ?? "";
		// A policy its owner gave this very window would be lost when the size goes back; a manual size, too.
		if ((own?.lines[0] && !mark?.lines[0]) || policy === "manual") return this.#holding.set(false);
		// Marked by a sizer, the size its mark names, the panes as it laid them out if it noted that; else still the
		// policy every window has.
		const takenOver = all(MARKED_SIZE, `#{?${LAYOUT_IS_ITS},${AS_LAID_OUT},1}`);
		this.#holding.set(await this.#resize(`#{?#{${SIZED_BY}},${takenOver},#{==:#{window-size},${policy}}}`));
	}

	async #fitNow(): Promise<void> {
		const mark = this.#mark;
		if (!this.#holding.peek() || !mark) return;
		this.#holding.set(
			// Not once the user laid the panes out anew: the window is theirs then.
			await this.#resize(
				all(
					`#{==:#{${SIZED_BY}},${mark}}`,
					`#{==:#{${SIZER}},${this.owner}}`,
					MARKED_SIZE,
					LAYOUT_IS_ITS,
					AS_LAID_OUT,
				),
			),
		);
	}

	/** How the window is now, as the sizer reads it before it sizes it. */
	async #find(): Promise<Found> {
		const format = [
			"#{window_layout}",
			"#{window_zoomed_flag}",
			`#{${SIZED_BY}}`,
			`#{${SIZER}}`,
			`#{${SIZED_LAYOUT}}`,
		].join(FIELD);
		const [reply, panes] = await this.#control.send(
			commandText(
				["display-message", "-p", "-t", this.#window, format],
				["list-panes", "-t", this.#window, "-F", "#{pane_id}"],
			),
			commands(2),
		);
		const [layout = "", zoomed = "", mark = "", sizer = "", layouts = ""] = (reply?.lines[0] ?? "").split(FIELD);
		return { layout, zoomed: zoomed === "1", order: panes?.lines ?? [], mark, sizer, layouts };
	}

	/**
	 * The layout whose panes this sizer gives their shares: the user's own before any sizer, when it is known and of the
	 * same panes in the same order; else the panes as they are, if tmux has them in the order of their cells.
	 */
	#source(found: Found): string | undefined {
		const [layoutSizer = "", before = "-"] = found.layouts.split(" ");
		const own = found.mark ? (layoutSizer === found.sizer && before !== "-" ? before : undefined) : found.layout;
		if (own && isSameOrder(orderOf(own), found.order)) return own;
		return found.layout && isSameOrder(orderOf(found.layout), found.order) ? found.layout : undefined;
	}

	/**
	 * The window at the room's size, if tmux finds `condition` true of it on the server that listed it, one that
	 * started again since having other windows of the same numbers. As one step: the layout before noted, then the
	 * mark and the sizer; the size, at least as large as the panes need; each pane its share of it, as the user laid
	 * them out, a zoom kept; and the size and layout tmux made noted as the sizer's.
	 */
	async #resize(condition: string): Promise<boolean> {
		const window = this.#window;
		const found = await this.#find();
		const source = this.#source(found);
		const cell = source ? parseLayout(source) : undefined;
		const least = cell ? smallest(cell) : { columns: 1, rows: 1 };
		const columns = Math.max(this.#room.columns, least.columns);
		const rows = Math.max(this.#room.rows, least.rows);
		const shares = cell && layoutText(scaleLayout(cell, columns, rows));
		const before = `#{?#{${SIZED_BY}},${MARKED_BEFORE},#{window_width}x#{window_height}}`;
		const layoutBefore = `#{?#{${SIZED_BY}},#{?${LAYOUT_IS_ITS},${LAYOUT_BEFORE},-},#{window_layout}}`;
		const laidOut = shares
			? [["select-layout", "-t", window, shares], ...(found.zoomed ? [["resize-pane", "-Z", "-t", window]] : [])]
			: [];
		const sameAsFound = shares ? [inOrder(found.order), `#{==:#{window_zoomed_flag},${found.zoomed ? 1 : 0}}`] : [];
		// For a view of one pane, checked on that pane: the window is its, and the program the view shows runs there.
		const shows = this.#shows();
		const pane = shows && /%\d+$/.exec(shows.id)?.[0];
		const ofPane =
			shows && pane
				? [`#{==:#{window_id},${window}}`, `#{==:#{pane_id},${pane}}`, `#{==:#{pane_pid},${shows.pid}}`]
				: [];
		const ours = all(`#{==:#{pid},${this.#target.pid}}`, condition, ...sameAsFound, ...ofPane);
		const line = guardedLine(pane ? `${window}.${pane}` : window, ours, [
			["set-option", "-w", "-F", "-t", window, SIZED_LAYOUT, `${this.owner} ${layoutBefore}`],
			["set-option", "-w", "-F", "-t", window, SIZED_BY, `${process.pid} ${before} ${columns}x${rows}`],
			["set-option", "-w", "-t", window, SIZER, this.owner],
			["resize-window", "-t", window, "-x", String(columns), "-y", String(rows)],
			...laidOut,
			[
				"set-option",
				"-w",
				"-F",
				"-t",
				window,
				SIZED_BY,
				`#{s/ [^ ]*$//:${SIZED_BY}} #{window_width}x#{window_height}`,
			],
			["set-option", "-w", "-F", "-t", window, SIZED_LAYOUT, `#{${SIZED_LAYOUT}} #{window_layout}`],
			["display-message", "-p", "-t", window, `#{${SIZED_BY}}`],
			["display-message", "-p", "-t", window, `#{${SIZED_LAYOUT}}`],
		]);
		let replies: Reply[];
		try {
			replies = await this.#control.send(line.line, line.expecting);
		} catch (error) {
			this.#unsure = true;
			throw error;
		}
		if (line.ran(replies)) {
			this.#mark = replies.at(-2)!.lines[0];
			this.#layouts = replies.at(-1)!.lines[0] ?? "";
			this.#unsure = false;
			return true;
		}
		// Refused by its guard, nothing changed; failed past it, the marks may be this sizer's.
		if (!line.refused(replies)) this.#unsure = true;
		return false;
	}
}
