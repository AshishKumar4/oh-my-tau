/**
 * `omp.app.home`: Home in the terminal, as a desktop app of it would look. The sidebar at the left, on a ground of its
 * own, lists the sessions and terminals, those that need the user first; the window of the selected one fills every
 * row and column left, as it is while the user looks, and theirs to type in once they go in. No lines and no bars:
 * grounds and space part one thing from the next.
 */
import { agentName } from "@oh-my-pi/agents/known";
import * as os from "node:os";
import { type Block, defineRolePainter, type Hit, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { spinnerFrame } from "@oh-my-pi/pi-tui/term/painters/spinner";
import { padTo, sliceCells, sliceColumns, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { formatCompactAge, mixHex } from "@oh-my-pi/pi-utils";
import type { Question } from "../../../../home/question";
import {
	type HomeModel,
	type HomeRow,
	type Layout,
	type Act,
	type Mode,
	plain,
	type Rect,
	windowKey,
	type Section,
	SECTIONS,
} from "../../../apps/home/model";
import type { PaneView } from "../../../apps/home/pane-screen";
import { describe } from "../../../apps/home/tmux-actions";
import type { Binding } from "../../../../home/tmux-keys";
import { keyLabel } from "../../../keys/hints";
import { shortenPath } from "../../../../utils/render-utils";
import { ownHue, type Palette, paletteOf } from "./palette";

export const HOME_ROLE = "omp.app.home";

const CHOOSER_WIDTH = 88;
/** Rows above the list: a blank one, the name and the PC, a blank one, the button for a new session, a blank one. */
const HEAD_ROWS = 5;
/** Lines of a notice at the foot of the sidebar, at most. */
const NOTICE_LINES = 4;
const RESET = "\x1b[0m";

/** The mark and the name in the colors of the logo. */
const BRAND: readonly (readonly [string, string])[] = [
	["◉ ", "#ffc06a"],
	["o", "#ff9564"],
	["m", "#ff6a5e"],
	["o", "#c763ab"],
	["i", "#8f5cf7"],
];

const SECTION_NAMES: Record<Section, string> = {
	asks: "Needs you",
	replied: "Replied",
	working: "Working",
	ready: "Ready",
	terminals: "Terminals",
};

const CHOOSER_TITLES: Partial<Record<Mode, string>> = {
	session: "New session in",
	terminal: "New terminal in",
	resume: "Resume",
	supervise: "Supervised by",
};

/** A row of a column. A click anywhere on it does `act`. */
interface Line {
	text: string;
	act?: string;
}

const blank: Line = { text: "" };

/** `left`, cut where it must be, and `right` at the end of the row. */
function spread(left: string, right: string, width: number): string {
	const room = Math.max(0, width - visibleWidth(right) - (right ? 1 : 0));
	return right ? `${padTo(truncate(left, room), room)} ${right}` : truncate(left, width);
}

function age(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	return seconds < 60 ? "now" : formatCompactAge(seconds);
}

/** What fits of `lines` around the marked ones, from `top` if they are in view there. */
function scrollTo(top: number, first: number, last: number, total: number, height: number): number {
	const seen = first < top ? first : last >= top + height ? last - height + 1 : top;
	return Math.max(0, Math.min(seen, total - height));
}

/** `text` on the ground `ground`, `width` wide: the ground holds through what resets inside it. */
function onGround(text: string, ground: string, width: number): string {
	const fitted = padTo(truncate(text, width), width);
	return `${ground}${fitted.replaceAll(RESET, `${RESET}${ground}`).replaceAll("\x1b[49m", ground)}`;
}

/** The color of `row`: its name's, as on the phone; a terminal has none. */
function hueOf(row: HomeRow, palette: Palette): string | undefined {
	return row.section === "terminals" ? undefined : ownHue(palette, row.name);
}

/** What stands after a session's name: what it asks, that it works, that it finished unseen, or that it failed. */
function sign(row: HomeRow, model: HomeModel, cx: PaintContext, palette: Palette): string {
	const { session } = row;
	const hue = hueOf(row, palette) ?? palette.quiet;
	if (session?.problem) return `${palette.fg(palette.bad)}!`;
	if (row.section === "asks") return `${palette.fg(palette.attention)}?`;
	if (row.section === "working") return `${palette.fg(hue)}${spinnerFrame(cx)}`;
	return model.isNew(row) ? `${palette.fg(palette.accent)}●` : "";
}

/** The quiet line under a session: what it asks, what it does now, or what it is about. */
function below(row: HomeRow, model: HomeModel): string | undefined {
	const { session } = row;
	if (row.section === "asks") return session?.problem ?? model.questionOf(row)?.title ?? session?.asks;
	if (row.section === "replied") return session?.reply?.text;
	if (row.section === "working") return row.quiet || row.topic;
	return row.topic;
}

/** The sidebar's rows of the list: a tile of each session, of two lines, and a line of each terminal. */
function listLines(model: HomeModel, cx: PaintContext, palette: Palette, width: number, height: number): Line[] {
	const rows = model.rows();
	const selected = model.current()?.key;
	const isFocused = model.focus() === "sidebar";
	const side = palette.bg(palette.side);
	const lines: Line[] = [];
	/** The lines of each row that needs the user, to tell of one out of view. */
	const asking: { row: HomeRow; first: number }[] = [];
	let marked: [first: number, last: number] = [0, 0];
	const inner = width - 10;
	for (const section of SECTIONS) {
		const inside = rows.filter(row => row.section === section);
		if (inside.length === 0) continue;
		if (lines.length > 0) lines.push(blank);
		lines.push({
			text: `${side}  ${palette.fg(palette.quiet)}${SECTION_NAMES[section]} ${palette.fg(palette.faint)}${inside.length}`,
		});
		for (const row of inside) {
			const isSelected = row.key === selected;
			const act = `row:${row.key}`;
			const hue = hueOf(row, palette);
			const ground = isSelected ? (hue ? mixHex(palette.side, hue, 0.16) : palette.raised) : palette.side;
			const bar = isSelected && isFocused ? `${palette.fg(hue ?? palette.quiet)}▎` : " ";
			const line = (body: string) => `${side} ${onGround(`${bar} ${body}`, palette.bg(ground), width - 2)}${side} `;
			const when = `${palette.fg(palette.faint)}${age(model.now() - row.since)}`;
			const first = lines.length;
			if (row.section === "asks") asking.push({ row, first });
			if (!hue) {
				const named = `${palette.fg(palette.ink)}${row.name} ${palette.fg(palette.faint)}${row.topic}`;
				lines.push({ act, text: line(`${palette.fg(palette.faint)} ›  ${spread(named, when, inner)}`) });
			} else {
				const tile = `${palette.bg(mixHex(ground, hue, 0.28))}${palette.fg(hue)}\x1b[1m ${row.name.slice(0, 1).toUpperCase()} \x1b[22m${palette.bg(ground)}`;
				const name = `\x1b[1m${palette.fg(isSelected ? hue : palette.ink)}${row.name}\x1b[22m`;
				const quiet = plain(below(row, model) ?? "");
				const tone = row.section === "asks" ? palette.attention : palette.quiet;
				const by = row.supervisor ? ` ${palette.fg(palette.faint)}↳ ${row.supervisor}` : "";
				lines.push({
					act,
					text: line(`${tile} ${spread(`${name} ${sign(row, model, cx, palette)}${by}`, when, inner)}`),
				});
				lines.push({ act, text: line(`    ${palette.fg(tone)}${truncate(quiet, inner)}`) });
			}
			// The first of a section brings its heading into view.
			if (isSelected) marked = [row === inside[0] ? first - 1 : first, lines.length - 1];
		}
	}
	if (lines.length === 0) {
		const empty = model.isLoading()
			? `${palette.fg(palette.accent)}${spinnerFrame(cx)} ${palette.fg(palette.quiet)}Looking`
			: `${palette.fg(palette.quiet)}${model.mode() === "find" ? "Nothing by that name" : "Nothing runs yet"}`;
		return [{ text: `${side}  ${empty}` }];
	}
	model.top = scrollTo(model.top, marked[0], marked[1], lines.length, height);
	const shown = lines.slice(model.top, model.top + height);
	// What needs the user is never out of sight: the edge of the list tells of it.
	const above = asking.filter(({ first }) => first < model.top);
	const under = asking.filter(({ first }) => first >= model.top + height);
	const edge = (rows: { row: HomeRow }[], arrow: string): Line => ({
		act: `row:${rows[0]!.row.key}`,
		text: `${side}  ${palette.fg(palette.attention)}${arrow} ${rows.length} need${rows.length === 1 ? "s" : ""} you`,
	});
	if (above.length > 0 && shown.length > 0) shown[0] = edge(above.toReversed(), "↑");
	if (under.length > 0 && shown.length >= height) shown[shown.length - 1] = edge(under, "↓");
	return shown;
}

/** The slim sidebar: a tile of each row, the selected one marked at the edge. */
function slimLines(model: HomeModel, palette: Palette, height: number): Line[] {
	const side = palette.bg(palette.side);
	const selected = model.current()?.key;
	const isFocused = model.focus() === "sidebar";
	const lines: Line[] = [];
	let marked = 0;
	for (const row of model.rows()) {
		const hue = hueOf(row, palette);
		const mark =
			row.section === "asks"
				? `${palette.fg(palette.attention)}?`
				: model.isNew(row)
					? `${palette.fg(palette.accent)}●`
					: " ";
		const tile = `${palette.bg(hue ? mixHex(palette.side, hue, 0.3) : palette.raised)}${palette.fg(hue ?? palette.quiet)}\x1b[1m ${row.name.slice(0, 1).toUpperCase()} \x1b[22m${side}`;
		// The selected tile has an edge: in its hue while the sidebar has the focus, else a faint one.
		const edge =
			row.key !== selected
				? " "
				: isFocused
					? `${palette.fg(hue ?? palette.quiet)}▎`
					: `${palette.fg(palette.faint)}▏`;
		if (row.key === selected) marked = lines.length;
		lines.push({ act: `row:${row.key}`, text: `${side}${edge} ${tile}${mark} ` }, { text: side });
	}
	const top = scrollTo(model.top, marked, marked, lines.length, height);
	model.top = top;
	return lines.slice(top, top + height);
}

/** What the foot of the sidebar says: what is typed or asked, else a notice. */
function footLines(model: HomeModel, theme: Theme, palette: Palette, width: number): string[] {
	const mode = model.mode();
	const row = model.subject();
	const notice = model.notice();
	const quiet = palette.fg(palette.quiet);
	if (mode === "find") return [`${palette.fg(palette.accent)}/ ${palette.fg(palette.ink)}${model.input()}`];
	if (mode === "rename")
		return [`${quiet}Name ${palette.fg(palette.accent)}❯ ${palette.fg(palette.ink)}${model.input()}`];
	if (mode === "end" && row) {
		// All of it shows, or `y` does nothing: names can differ in their last letters only.
		const ends = model.endsWhat();
		const panes = ends === "window" ? model.endsPanes() : (row.window?.panes.length ?? 1);
		const what =
			ends === "pane"
				? "What runs in it ends."
				: ends === "row" && row.session
					? "It saves first, to resume."
					: panes > 1
						? `Its ${panes} panes end.`
						: "What runs in it ends.";
		const keys = `${palette.fg(palette.accent)}y ${quiet}yes ${palette.fg(palette.accent)}${keyLabel(theme, "escape")} ${quiet}no`;
		const asked =
			ends === "pane"
				? `Close this pane of ${row.name}?`
				: ends === "window"
					? `Close the window of ${row.name}?`
					: `${row.session ? "End" : "Close"} ${row.name}?`;
		const name = wrap(asked, width);
		const told = wrap(what, width).map(text => `${quiet}${text}`);
		const isBeside = told.length === 1 && visibleWidth(what) + 1 + visibleWidth(keys) <= width;
		return [
			...name.map(text => `${palette.fg(palette.ink)}\x1b[1m${text}\x1b[22m`),
			...(isBeside ? [`${told[0]} ${keys}`] : [...told, keys]),
		];
	}
	if (!notice) return [];
	const tone = palette.fg(notice.isProblem ? palette.bad : palette.quiet);
	return wrap(notice.text, width)
		.slice(0, NOTICE_LINES)
		.map(text => `${tone}${text}`);
}

/** The sidebar, `width` wide and `height` high: its head, the list, and its foot. */
function sidebar(model: HomeModel, cx: PaintContext, palette: Palette, layout: Layout, height: number): Line[] {
	const width = layout.side;
	const side = palette.bg(palette.side);
	const fill = (text = "") => onGround(text, side, width);
	if (layout.slim) {
		const head = [blank, { text: `${side}   ${palette.fg("#ff9564")}◉` }, blank];
		const list = slimLines(model, palette, Math.max(0, height - head.length));
		// Its ground goes all the way down.
		const rest = Array.from({ length: Math.max(0, height - head.length - list.length) }, () => blank);
		return [...head, ...list, ...rest].map(line => ({ ...line, text: fill(line.text) }));
	}
	const brand = BRAND.map(([text, color]) => `\x1b[1m${palette.fg(color)}${text}`).join("");
	const named = spread(`${brand}\x1b[22m`, `${palette.fg(palette.faint)}${plain(os.hostname())}`, width - 4);
	const button = onGround(
		spread(
			`${palette.fg(palette.accent)}\x1b[1m+\x1b[22m ${palette.fg(palette.ink)}New session`,
			`${palette.fg(palette.faint)}n`,
			width - 6,
		),
		palette.bg(palette.raised),
		width - 6,
	);
	const head: Line[] = [
		blank,
		{ text: `${side}  ${named}` },
		blank,
		{ act: "key:n", text: `${side}  ${palette.bg(palette.raised)} ${button} ${side}` },
		blank,
	];
	// The foot: what is asked or told, a blank row above it and one below.
	const told = footLines(model, cx.theme, palette, width - 4).map((text): Line => ({ text: `${side}  ${text}` }));
	// With nothing to ask or tell, where the keys are.
	const foot = told.length > 0 ? told : [{ text: `${side}  ${palette.fg(palette.faint)}? keys`, act: "key:?" }];
	const room = Math.max(0, height - HEAD_ROWS - foot.length - 2);
	const list = listLines(model, cx, palette, width, room);
	const lines = [...head, ...list, ...Array.from({ length: room - list.length + 1 }, () => blank), ...foot, blank];
	return lines.slice(0, height).map(line => ({ ...line, text: fill(line.text) }));
}

/** Whether two spans of cells share one. */
function overlaps(a: Rect, b: Rect): boolean {
	return a.row < b.row + b.rows && b.row < a.row + a.rows && a.col < b.col + b.columns && b.col < a.col + a.columns;
}

/** The narrowest card and question that can be read. */
const READABLE_COLUMNS = 16;

/** Home's card of a question: its lines, which option each line answers, and whether all of it shows. */
interface Card {
	readonly lines: readonly Line[];
	readonly isWhole: boolean;
}

/**
 * The question as a card `width` wide and at most `height` high: its title and every option with its number, each
 * whole. What does not fit that way says how to answer instead, and answers nothing.
 */
function questionCard(row: HomeRow, question: Question, palette: Palette, width: number, height: number): Card {
	const bar = `${palette.fg(palette.attention)}▎ `;
	const inner = width - 3;
	const title = wrap(question.title, inner).map((text): Line => ({
		text: `${bar}\x1b[1m${palette.fg(palette.attention)}${text}\x1b[22m`,
	}));
	// All that explains the question and each option, never cut: what the answer means can stand in any of it.
	const context = question.context
		.flatMap(text => wrap(text, inner))
		.map((text): Line => ({ text: `${bar}${palette.fg(palette.quiet)}${text}` }));
	const options = question.options.flatMap((option, at): Line[] => {
		const number = `${at + 1}  `;
		const indent = " ".repeat(number.length);
		const label = wrap(option.label, inner - number.length).map((text, line): Line => ({
			text: `${bar}${palette.fg(palette.accent)}${line === 0 ? number : indent}${palette.fg(palette.ink)}\x1b[1m${text}\x1b[22m`,
			act: `answer:${at}`,
		}));
		const detail = option.detail
			? wrap(option.detail, inner - number.length).map((text): Line => ({
					text: `${bar}${indent}${palette.fg(palette.quiet)}${text}`,
					act: `answer:${at}`,
				}))
			: [];
		return [...label, ...detail];
	});
	const lines = [...title, ...context, ...(context.length > 0 ? [{ text: bar }] : []), ...options];
	const isWhole =
		question.options.length > 0 &&
		question.options.every(option => option.label.trim() !== "") &&
		inner >= READABLE_COLUMNS &&
		lines.length + 2 <= height;
	if (isWhole) return { lines: [blank, ...lines, blank], isWhole };
	const how = row.window ? "Enter goes in to answer it there." : "Too little room here to answer it.";
	return {
		lines: [
			blank,
			{
				text: `${bar}\x1b[1m${palette.fg(palette.attention)}${truncate(question.title, Math.max(1, inner))}\x1b[22m`,
			},
			{ text: `${bar}${palette.fg(palette.quiet)}${truncate(how, Math.max(1, inner))}` },
			blank,
		].slice(0, Math.max(0, height)),
		isWhole,
	};
}

function facts(row: HomeRow): string {
	const { session, window } = row;
	const cwd = session?.cwd ?? window?.cwd;
	const agents = session?.runningAgents ?? 0;
	return [
		session?.agent && agentName(session.agent),
		cwd && plain(shortenPath(cwd)),
		session?.model && plain(session.model),
		session?.contextPercent !== undefined && `${Math.round(session.contextPercent)}% context`,
		session?.todos && `${session.todos[0]} of ${session.todos[1]} done`,
		agents > 0 && `${agents} agent${agents === 1 ? "" : "s"}`,
		row.supervisor && `supervised by ${row.supervisor}`,
		!session && window?.command && plain(window.command),
	]
		.filter(Boolean)
		.join(" · ");
}

/** A row whose window Home cannot show: what it is, and why its screen is not here; its question is on the card. */
function rowLines(row: HomeRow, model: HomeModel, palette: Palette): Line[] {
	const head: Line[] = [
		blank,
		{ text: ` \x1b[1m${palette.fg(palette.ink)}${row.name}\x1b[22m  ${palette.fg(palette.quiet)}${row.topic}` },
		{ text: ` ${palette.fg(palette.quiet)}${facts(row)}` },
		blank,
	];
	const why =
		model.failure() ?? (row.window ? undefined : "It runs in a terminal outside tmux, so its screen is not here.");
	return [...head, ...(why ? [blank, { text: ` ${palette.fg(palette.faint)}${why}` }] : [])];
}

/** Which agent the new session runs, and why one cannot; a click goes to the next. */
function agentLines(model: HomeModel, palette: Palette, width: number): Line[] {
	if (model.mode() !== "session" || model.offers().length === 0) return [];
	const agent = model.agent();
	const name = `   ${palette.fg(palette.quiet)}with ${palette.fg(palette.ink)}\x1b[1m${agent ? plain(agent.name) : "Omoi Agent"}\x1b[22m`;
	const why = agent?.problem ? wrap(plain(agent.problem), Math.max(1, width - 5)) : [];
	return [
		{
			text: spread(
				name,
				`${palette.fg(palette.accent)}shift+tab ${palette.fg(palette.quiet)}another agent`,
				width - 2,
			),
			act: "key:shift+tab",
		},
		...why.map((text): Line => ({ text: `   ${palette.fg(palette.attention)}${text}` })),
	];
}

function chooserLines(model: HomeModel, cx: PaintContext, palette: Palette, width: number, height: number): Line[] {
	const choices = model.choices();
	const mode = model.mode();
	const about = mode === "supervise" ? `${model.subject()?.name ?? ""}: ` : "";
	const title = `${about}${CHOOSER_TITLES[mode] ?? ""}`;
	const typed =
		model.input() ||
		`${palette.fg(palette.faint)}${mode === "resume" ? "Part of its title" : mode === "supervise" ? "Part of a session's name" : "A name, or a path such as ~/work"}`;
	const lines: Line[] = [
		blank,
		{ text: ` \x1b[1m${palette.fg(palette.ink)}${title}\x1b[22m` },
		{ text: ` ${palette.fg(palette.accent)}❯ ${palette.fg(palette.ink)}${typed}` },
		...agentLines(model, palette, width),
		blank,
	];
	if (!choices)
		return [
			...lines,
			{ text: ` ${palette.fg(palette.accent)}${spinnerFrame(cx)} ${palette.fg(palette.quiet)}Looking` },
		];
	if (choices.length === 0) return [...lines, { text: ` ${palette.fg(palette.quiet)}Nothing by that name.` }];
	const room = Math.max(1, height - lines.length);
	const chosen = model.choice();
	const top = scrollTo(0, chosen, chosen, choices.length, room);
	return [
		...lines,
		...choices.slice(top, top + room).map((choice, offset) => {
			const detail = choice.detail ? `  ${palette.fg(palette.quiet)}${choice.detail}` : "";
			const when = choice.at === undefined ? "" : `${palette.fg(palette.faint)}${age(model.now() - choice.at)}`;
			const isChosen = top + offset === chosen;
			const text = spread(` ${palette.fg(palette.ink)}${choice.label}${detail}`, when, width - 2);
			return {
				act: `choice:${choice.key}`,
				text: isChosen ? onGround(text, palette.bg(palette.raised), width) : text,
			};
		}),
	];
}

function emptyLines(model: HomeModel, cx: PaintContext, palette: Palette, width: number, height: number): Line[] {
	const text = model.isLoading()
		? [`${palette.fg(palette.accent)}${spinnerFrame(cx)} ${palette.fg(palette.quiet)}Looking for your sessions`]
		: model.mode() === "find"
			? [`${palette.fg(palette.quiet)}Nothing by that name.`]
			: [
					`\x1b[1m${palette.fg(palette.ink)}Nothing runs yet\x1b[22m`,
					"",
					`${palette.fg(palette.accent)}n ${palette.fg(palette.quiet)}starts a session, ${palette.fg(palette.accent)}t ${palette.fg(palette.quiet)}a terminal. Both stay when you leave.`,
				];
	const above = Math.max(0, Math.floor((height - text.length) / 2) - 1);
	const centered = text.map(line => ({
		text: `${" ".repeat(Math.max(0, Math.floor((width - visibleWidth(line)) / 2)))}${line}`,
	}));
	return [...Array.from({ length: above }, () => blank), ...centered];
}

/** The keys of Home, in groups: those of the sidebar, and those of the window. */
type KeyGroup = { readonly title: string; readonly keys: readonly (readonly [string, string])[] };

const KEYS: readonly KeyGroup[] = [
	{
		title: "In the sidebar",
		keys: [
			["↑↓", "select"],
			["enter", "go in"],
			["n", "new session"],
			["t", "new terminal"],
			["r", "resume"],
			["e", "rename"],
			["s", "supervised by"],
			["x", "end, close"],
			["/", "find"],
			["1…9", "answer"],
			["q", "leave Home"],
		],
	},
	{ title: "Without the prefix", keys: [["ctrl+\\", "to the window and back"]] },
];

/** How wide the keys of one entry are at most, where it has more than one: the words beside them need their room. */
const KEYS_WIDTH = 13;

/**
 * The user's keys of tmux after the prefix, as the panel lists them: those of commands it knows words for, keys of the
 * same words together, such as `n p`, digits as `0…9`; with `all`, every key, its command's words or its first word.
 * Many keys of the same words are several entries.
 */
function tmuxKeys(prefix: string, table: ReadonlyMap<string, Binding>, all: boolean): KeyGroup {
	const byWords = new Map<string, string[]>();
	for (const [key, { command }] of table) {
		const words = describe(command) ?? (all ? command.split(/\s/, 1)[0]! : undefined);
		if (words) byWords.set(words, [...(byWords.get(words) ?? []), key]);
	}
	const keys = [...byWords].flatMap(([words, named]) => {
		const digits = named.filter(key => /^\d$/.test(key));
		const rest = named.filter(key => !/^\d$/.test(key));
		const entries: [string, string][] = [];
		for (const key of [...(digits.length > 2 ? [`${digits[0]}…${digits.at(-1)}`] : digits), ...rest]) {
			const last = entries.at(-1);
			if (last && visibleWidth(`${last[0]} ${key}`) <= KEYS_WIDTH) last[0] += ` ${key}`;
			else entries.push([key, words]);
		}
		return entries;
	});
	return { title: `After ${prefix}, your tmux keys${all ? "" : "   ? all of them"}`, keys };
}

/**
 * The keys as a panel at most `room` columns wide: as wide as its longest entry wants, in two columns but for a group
 * of one, the keys of all groups in one column of their own.
 */
function keyPanel(
	theme: Theme,
	palette: Palette,
	room: number,
	groups: readonly KeyGroup[],
): { lines: string[]; width: number } {
	const label = (id: string) => (id.length > 3 && !id.includes(" ") && !id.includes("…") ? keyLabel(theme, id) : id);
	const keyWidth = Math.max(0, ...groups.flatMap(({ keys }) => keys.map(([id]) => visibleWidth(label(id)))));
	// An entry is two blanks, its key, a blank and its words; a line is a blank, one or two entries, and a blank.
	const wants = (group: KeyGroup) => {
		const widest = Math.max(0, ...group.keys.map(([, words]) => 3 + keyWidth + visibleWidth(words)));
		return Math.max(2 + visibleWidth(group.title), 2 + (group.keys.length > 1 ? 2 : 1) * widest);
	};
	const width = Math.min(room, Math.max(...groups.map(wants)));
	const lines: string[] = [""];
	for (const { title, keys } of groups) {
		lines.push(` \x1b[1m${palette.fg(palette.accent)}${truncate(title, width - 2)}\x1b[22m`);
		const across = keys.length > 1 ? 2 : 1;
		const column = Math.floor((width - 2) / across);
		const entry = (each: readonly [string, string] | undefined) =>
			each
				? padTo(
						`  \x1b[1m${palette.fg(palette.ink)}${padTo(label(each[0]), keyWidth)}\x1b[22m ${palette.fg(palette.quiet)}${truncate(each[1], column - 3 - keyWidth)}`,
						column,
					)
				: "";
		const down = Math.ceil(keys.length / across);
		for (let at = 0; at < down; at++) lines.push(` ${entry(keys[at])}${across > 1 ? entry(keys[at + down]) : ""}`);
		lines.push("");
	}
	return { lines, width };
}

/**
 * Columns `start` to `end` of `text`: a wide character that crosses `start` leaves a blank in its place, so what
 * follows stays in its columns.
 */
function columnsOf(text: string, start: number, end: number): string {
	const crosses = sliceCells(text, 0, start, false).width > start;
	return crosses ? ` ${sliceColumns(text, start + 1, end)}` : sliceColumns(text, start, end);
}

/** What fills the window: what is to be chosen, the window beside the selected row, or why there is none. */
function windowLines(model: HomeModel, cx: PaintContext, palette: Palette, layout: Layout): Line[] | PaneView {
	const { columns, rows } = layout.window;
	if (model.isChoosing()) {
		const span = Math.min(CHOOSER_WIDTH, columns);
		const left = " ".repeat(Math.floor((columns - span) / 2));
		return chooserLines(model, cx, palette, span, rows).map(line => ({ ...line, text: `${left}${line.text}` }));
	}
	const shown = model.shown();
	if (shown) {
		// The active pane's edge, in its session's color.
		const tone = palette.fg(hueOf(shown.row, palette) ?? palette.accent);
		return shown.screen.view(columns, rows, cx.theme, glyph => `${tone}${glyph}${RESET}`);
	}
	const row = model.current();
	if (!row || model.isLoading()) return emptyLines(model, cx, palette, columns, rows);
	return rowLines(row, model, palette);
}

defineRolePainter("canvas", HOME_ROLE, (node, cx): Block => {
	// What `Home` in home.tsx gives the painter; the framework keeps props untyped.
	const props = node.props() as { term: { home: HomeModel; rows: () => number } };
	const { home: model, rows: screenRows } = props.term;
	const { width } = cx;
	const height = Math.max(4, screenRows());
	const palette = paletteOf(cx.theme);
	const layout = model.layout();
	// One hit, of all of the screen: what a click does, Home finds in what the user saw (Painted).
	const hits: Hit[] = [{ node, row: 0, col: 0, width, height }];
	const window = windowLines(model, cx, palette, layout);
	const isView = !Array.isArray(window);
	const drawn = isView ? window.rows : window.map(line => line.text);
	const side = layout.side > 0 ? sidebar(model, cx, palette, layout, height) : [];
	// The window's columns that show: past the sidebar, or what the covering sidebar leaves of it.
	const shownFrom = layout.window.left > 0 ? layout.window.left : layout.side;
	const shownColumns = Math.max(0, width - shownFrom);
	// Without the whole sidebar, what it would ask or tell stands over the foot of the window.
	const isWhole = layout.side > 0 && !layout.slim;
	const over = isWhole ? [] : footLines(model, cx.theme, palette, layout.window.columns - 2);
	const firstOver = height - over.length;
	// The selected row's question, as Home's card over the foot of the window, while the sidebar has the focus.
	const row = model.current();
	const question = row && model.questionOf(row);
	const card =
		row && question && model.focus() === "sidebar" && model.mode() === "list" && shownColumns > 4
			? questionCard(row, question, palette, shownColumns - 2, firstOver)
			: undefined;
	const cardTop = firstOver - (card?.lines.length ?? 0);
	const rows: string[] = [];
	const acts: Act[] = [];
	for (let at = 0; at < height; at++) {
		const drawnRow = drawn[at] ?? "";
		const pane =
			at >= firstOver
				? onGround(` ${over[at - firstOver]}`, palette.bg(palette.raised), layout.window.columns)
				: drawnRow;
		// Beside the sidebar, past an empty column on the window's ground; under it, the part it leaves.
		let beside =
			layout.window.left > 0
				? `${" ".repeat(layout.window.left - layout.side)}${pane}`
				: columnsOf(pane, layout.side, layout.window.columns);
		const cardLine = card && at >= cardTop && at < firstOver ? card.lines[at - cardTop] : undefined;
		if (cardLine) {
			// Over the window, a column in from its edges.
			const under = layout.window.left > 0 ? layout.window.left - layout.side : 0;
			beside = `${padTo(sliceColumns(beside, 0, under + 1), under + 1)}${RESET}${onGround(cardLine.text, palette.bg(palette.raised), shownColumns - 2)}${RESET}`;
			if (cardLine.act) acts.push({ row: at, col: shownFrom + 1, columns: shownColumns - 2, act: cardLine.act });
		}
		const left = side[at]?.text ?? "";
		rows.push(layout.side > 0 ? `${left}${RESET}${beside}${beside ? RESET : ""}` : `${pane}${pane ? RESET : ""}`);
		const act = side[at]?.act;
		if (act) acts.push({ row: at, col: 0, columns: layout.side, act });
		const chosen = !isView && !cardLine ? window[at]?.act : undefined;
		if (chosen && shownColumns > 0) acts.push({ row: at, col: shownFrom, columns: shownColumns, act: chosen });
	}
	// What Home draws over the window: what it asks or tells at the foot, the question, and the keys over the middle.
	const covers: Rect[] = [];
	if (over.length > 0)
		covers.push({ row: firstOver, col: layout.side, rows: over.length, columns: width - layout.side });
	if (card) covers.push({ row: cardTop, col: shownFrom, rows: card.lines.length, columns: shownColumns });
	const keysCover: Rect[] = [];
	// The keys as read when the prefix came last; before that, those of tmux as it comes.
	const prefix = model.shown()?.screen.window.keys()?.prefix;
	const table = model.keyTable();
	const prefixPanel = model.prefixPanel();
	const groups: readonly KeyGroup[] | undefined = model.keysShown()
		? [
				...KEYS,
				prefix && table
					? tmuxKeys(prefix, table, false)
					: { title: "After your tmux prefix", keys: [["z", "only the window"]] },
			]
		: prefixPanel && prefix && table
			? [tmuxKeys(prefix, table, prefixPanel === "all"), KEYS[1]!]
			: undefined;
	if (groups) {
		const { lines: panel, width: span } = keyPanel(cx.theme, palette, layout.window.columns - 2, groups);
		const left = layout.window.left + Math.max(0, Math.floor((layout.window.columns - span) / 2));
		const top = Math.max(0, Math.floor((height - panel.length) / 2));
		const shownRows = Math.min(panel.length, height - top);
		keysCover.push({ row: top, col: left, rows: shownRows, columns: span });
		for (const [at, line] of panel.slice(0, shownRows).entries()) {
			const row = rows[top + at]!;
			const panelRow = onGround(line, palette.bg(palette.raised), span);
			rows[top + at] =
				`${padTo(sliceColumns(row, 0, left), left)}${RESET}${panelRow}${RESET}${columnsOf(row, left + span, width)}`;
		}
	}
	// A click does only what shows where it is; the card's options count only while all of the card shows.
	const isUnder = (rect: Rect, above: readonly Rect[]) => above.some(other => overlaps(rect, other));
	const shownActs = acts.filter(act => {
		const rect = { ...act, rows: 1 };
		return act.act.startsWith("answer:") ? !isUnder(rect, keysCover) : !isUnder(rect, [...covers, ...keysCover]);
	});
	const cardRect: Rect | undefined = card && {
		row: cardTop,
		col: shownFrom,
		rows: card.lines.length,
		columns: shownColumns,
	};
	const cardShows = card?.isWhole === true && cardRect !== undefined && !isUnder(cardRect, keysCover);
	const answers = new Set(cardShows && question ? question.options.map((_, at) => at) : []);
	// The pane as drawn: only where some of it shows, and only once a picture of it is there.
	const shown = isView && shownColumns > 0 && window.hasPicture ? model.shown() : undefined;
	// Whether to end a row is asked at the foot of the sidebar or over that of the window: all of it, or not at all.
	const subject = model.mode() === "end" ? model.subject() : undefined;
	const askedColumns = isWhole ? layout.side - 4 : layout.window.columns - 2;
	const asked = subject && askedColumns >= READABLE_COLUMNS ? footLines(model, cx.theme, palette, askedColumns) : [];
	const askedRect: Rect = { row: firstOver, col: layout.side, rows: over.length, columns: width - layout.side };
	const asksWhole = isWhole
		? height >= HEAD_ROWS + asked.length + 2
		: over.length === asked.length && over.length <= height && !isUnder(askedRect, keysCover);
	const asks = subject && asked.length > 0 && asksWhole ? model.ending() : undefined;
	const paneRow = shown && model.rows().find(each => windowKey(each) === shown.key);
	model.paints({
		row,
		answers,
		pane: shown,
		paneRow,
		layout,
		covers: [...covers, ...keysCover],
		acts: shownActs,
		asks,
	});
	const mode = model.mode();
	if (mode === "find" || mode === "rename") {
		// At the foot of the sidebar, or over that of the window.
		const typed = (mode === "find" ? 2 : 7) + visibleWidth(model.input());
		const col = isWhole ? Math.min(layout.side - 1, 2 + typed) : layout.window.left + Math.min(1 + typed, width - 1);
		return { rows, hits, cursor: { row: isWhole ? height - 2 : height - 1, col } };
	}
	if (model.isChoosing()) {
		const span = Math.min(CHOOSER_WIDTH, layout.window.columns);
		const col = layout.window.left + Math.floor((layout.window.columns - span) / 2) + 3 + visibleWidth(model.input());
		return { rows, hits, cursor: { row: 2, col: Math.min(width - 1, col) } };
	}
	const cursor = isView && model.focus() === "window" ? window.cursor : undefined;
	return cursor ? { rows, hits, cursor: { row: cursor.row, col: layout.window.left + cursor.col } } : { rows, hits };
});
