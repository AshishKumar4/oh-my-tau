/**
 * `omp.app.home`: Home in the terminal, filling the screen. The sessions and terminals stand at the left, those that
 * need the user first; what is on the selected one stands at the right while there is room for both. A folder or a
 * saved session is chosen in place of the two. The last line has the keys, each of them a button too.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type Hit, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { spinnerFrame } from "@oh-my-pi/pi-tui/term/painters/spinner";
import { sgrPair } from "@oh-my-pi/pi-tui/text/ansi";
import { padTo, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { fgSgr } from "@oh-my-pi/pi-tui/theme/color";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { formatCompactAge } from "@oh-my-pi/pi-utils";
import type { Question } from "../../../../home/question";
import { BACK_KEY } from "../../../../home/workspace";
import {
	BACK_COLUMNS,
	type HomeModel,
	type HomeRow,
	type Mode,
	plain,
	type Section,
	SECTIONS,
} from "../../../apps/home/model";
import type { PaneScreen } from "../../../apps/home/pane-screen";
import { keyLabel } from "../../../keys/hints";
import { shortenPath } from "../../../../utils/render-utils";

export const HOME_ROLE = "omp.app.home";

/** Narrower than this, the list stands alone. */
const WIDE = 96;
const LIST_MIN = 38;
const LIST_MAX = 58;
const CHOOSER_WIDTH = 88;
/** Lines of a question that stand above its options. */
const CONTEXT_LINES = 6;
const TITLE_LINES = 4;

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
	working: "Working",
	ready: "Ready",
	terminals: "Terminals",
};

const CHOOSER_TITLES: Partial<Record<Mode, string>> = {
	session: "New session in",
	terminal: "New terminal in",
	resume: "Resume",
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

function sign(row: HomeRow, model: HomeModel, cx: PaintContext): string {
	const { theme } = cx;
	const { session } = row;
	if (row.section === "terminals") return theme.fg("dim", "›");
	if (session?.problem) return theme.fg("error", "!");
	if (row.section === "asks") return theme.fg("warning", "?");
	if (row.section === "working") return theme.fg("accent", spinnerFrame(cx));
	return model.isNew(row) ? theme.fg("success", "●") : theme.fg("dim", "○");
}

function selectable(line: string, isSelected: boolean, width: number, theme: Theme): string {
	const text = padTo(truncate(`${isSelected ? theme.fg("accent", "▌") : " "}${line}`, width - 1), width);
	if (!isSelected) return text;
	// A cut line ends its own styles, and the ground with them.
	const [ground] = sgrPair(part => theme.bg("selectedBg", part));
	return theme.bg("selectedBg", text.replaceAll("\x1b[0m", `\x1b[0m${ground}`));
}

function listLines(model: HomeModel, cx: PaintContext, width: number, height: number): Line[] {
	const { theme } = cx;
	const rows = model.rows();
	const selected = model.current()?.key;
	const lines: Line[] = [];
	let marked: [first: number, last: number] = [0, 0];
	for (const section of SECTIONS) {
		const inside = rows.filter(row => row.section === section);
		if (inside.length === 0) continue;
		if (lines.length > 0) lines.push(blank);
		lines.push({ text: ` ${theme.fg("muted", SECTION_NAMES[section])} ${theme.fg("dim", String(inside.length))}` });
		for (const row of inside) {
			const isSelected = row.key === selected;
			const act = `row:${row.key}`;
			const { session } = row;
			const name = isSelected || row.section !== "ready" ? theme.style("strong", row.name) : row.name;
			const first = lines.length;
			lines.push({
				act,
				text: selectable(
					spread(
						`${sign(row, model, cx)} ${name}  ${theme.fg("muted", row.topic)}`,
						theme.fg("dim", age(model.now() - row.since)),
						width - 2,
					),
					isSelected,
					width,
					theme,
				),
			});
			const below =
				row.section === "asks"
					? (session?.problem ?? model.questionOf(row)?.title)
					: row.section === "working"
						? (session?.line ?? session?.todo)
						: undefined;
			if (below) {
				const text = `  ${theme.fg(row.section === "asks" ? "warning" : "dim", plain(below))}`;
				lines.push({ act, text: selectable(text, isSelected, width, theme) });
			}
			// The first of a section brings its heading into view.
			if (isSelected) marked = [row === inside[0] ? first - 1 : first, lines.length - 1];
		}
	}
	model.top = scrollTo(model.top, marked[0], marked[1], lines.length, height);
	return lines.slice(model.top, model.top + height);
}

/** At most `height` lines: what can be answered counts more than what explains it. */
function questionLines(question: Question, theme: Theme, width: number, height: number): Line[] {
	const title = wrap(question.title, width - 1).slice(0, Math.max(1, Math.min(TITLE_LINES, height - 1)));
	const all = question.options.length;
	const room = Math.max(1, height - title.length);
	const options = all <= room ? all : room - 1;
	const answers = question.options.slice(0, options).map((option, at): Line => {
		const detail = option.detail ? `  ${theme.fg("muted", option.detail)}` : "";
		return { act: `answer:${at}`, text: ` ${theme.fg("accent", String(at + 1))}  ${option.label}${detail}` };
	});
	if (options < all || all === 0) {
		const says = all === 0 ? "answer it there" : `see all ${all} answers`;
		answers.push({
			act: "open",
			text: ` ${theme.fg("accent", keyLabel(theme, "enter"))}  ${theme.fg("muted", says)}`,
		});
	}
	const context = question.context.flatMap(text => wrap(text, width - 1));
	const left = Math.max(0, Math.min(CONTEXT_LINES, height - title.length - answers.length - 1));
	const shown = context.length > left ? [...context.slice(0, Math.max(0, left - 1)), theme.symbols.ellipsis] : context;
	const lines: Line[] = [
		...title.map(text => ({ text: ` ${theme.style("strong", theme.fg("warning", text))}` })),
		...shown.slice(0, left).map(text => ({ text: ` ${theme.fg("muted", text)}` })),
	];
	if (height > lines.length + answers.length) lines.push(blank);
	return [...lines, ...answers].slice(0, height);
}

function facts(row: HomeRow): string {
	const { session, window } = row;
	const cwd = session?.cwd ?? window?.cwd;
	const agents = session?.runningAgents ?? 0;
	return [
		cwd && plain(shortenPath(cwd)),
		session?.model && plain(session.model),
		session?.contextPercent !== undefined && `${Math.round(session.contextPercent)}% context`,
		session?.todos && `${session.todos[0]} of ${session.todos[1]} done`,
		agents > 0 && `${agents} agent${agents === 1 ? "" : "s"}`,
		!session && window?.command && plain(window.command),
	]
		.filter(Boolean)
		.join(" · ");
}

/** The selected row: what it is, what it asks, and the end of what is on its screen. */
function sideLines(row: HomeRow, model: HomeModel, cx: PaintContext, width: number, height: number): Line[] {
	const { theme } = cx;
	const question = model.question();
	const rule: Line = {
		text: ` ${theme.fg("borderMuted", theme.symbols.box.horizontal.repeat(Math.max(0, width - 1)))}`,
	};
	const head: Line[] = [
		{ text: ` ${theme.style("strong", row.name)}  ${row.section === "terminals" ? "" : row.topic}` },
		{ text: ` ${theme.fg("muted", facts(row))}` },
		rule,
	];
	if (row.session?.problem)
		head.push(
			...wrap(plain(row.session.problem), width - 1)
				.slice(0, CONTEXT_LINES)
				.map(text => ({ text: ` ${theme.fg("error", text)}` })),
			blank,
		);
	const asked = question && questionLines(question, theme, width, Math.max(1, height - head.length));
	if (asked) head.push(...asked, rule);
	const room = Math.max(0, height - head.length);
	const picture = [...model.picture()];
	while (picture.length > 0 && !picture.at(-1)?.trim()) picture.pop();
	if (!row.window)
		return [
			...head,
			{ text: ` ${theme.fg("dim", "It runs in a terminal outside tmux, so its screen is not here.")}` },
		];
	const shown = room > 0 ? picture.slice(-room) : [];
	return [...head, ...shown.map(text => ({ act: "open", text: ` ${truncate(text, width - 1)}\x1b[0m` }))];
}

function chooserLines(model: HomeModel, cx: PaintContext, width: number, height: number): Line[] {
	const { theme } = cx;
	const choices = model.choices();
	const title = CHOOSER_TITLES[model.mode()] ?? "";
	const typed =
		model.input() ||
		theme.fg("dim", model.mode() === "resume" ? "Part of its title" : "A name, or a path such as ~/work");
	const lines: Line[] = [
		{ text: ` ${theme.style("strong", title)}` },
		{ text: ` ${theme.fg("accent", "❯")} ${typed}` },
		blank,
	];
	if (!choices)
		return [...lines, { text: ` ${theme.fg("accent", spinnerFrame(cx))} ${theme.fg("muted", "Looking")}` }];
	if (choices.length === 0) return [...lines, { text: ` ${theme.fg("muted", "Nothing by that name.")}` }];
	const room = Math.max(1, height - lines.length);
	const chosen = model.choice();
	const top = scrollTo(0, chosen, chosen, choices.length, room);
	return [
		...lines,
		...choices.slice(top, top + room).map((choice, offset) => {
			const detail = choice.detail ? `  ${theme.fg("muted", choice.detail)}` : "";
			const when = choice.at === undefined ? "" : theme.fg("dim", age(model.now() - choice.at));
			const text = spread(` ${choice.label}${detail}`, when, width - 2);
			return { act: `choice:${choice.key}`, text: selectable(text, top + offset === chosen, width, theme) };
		}),
	];
}

type Hint = readonly [key: string, does: string];

function hintsOf(model: HomeModel): Hint[] {
	const mode = model.mode();
	if (mode === "end")
		return [
			["y", "yes"],
			["escape", "no"],
		];
	if (mode === "rename")
		return [
			["enter", "rename"],
			["escape", "back"],
		];
	if (mode === "find")
		return [
			["enter", "open"],
			["escape", "back"],
		];
	if (mode === "resume")
		return [
			["enter", "resume"],
			["escape", "back"],
		];
	if (model.isChoosing())
		return [
			["enter", "start"],
			["tab", "look inside"],
			["escape", "back"],
		];
	const row = model.current();
	const start: Hint[] = [
		["n", "new session"],
		["t", "terminal"],
		["r", "resume"],
	];
	const selected: Hint[] = row
		? [...(row.window ? [["e", "rename"] as const] : []), ["x", row.session ? "end" : "close"], ["/", "find"]]
		: [];
	return [...(row?.window ? [["enter", "open"] as const] : []), ...start, ...selected, ["q", "quit"]];
}

/** What the last line says before its keys. */
function footLead(model: HomeModel, theme: Theme): string {
	const mode = model.mode();
	const row = model.subject();
	const notice = model.notice();
	if (mode === "find") return `${theme.fg("accent", "/")} ${model.input()}`;
	if (mode === "rename") return `${theme.fg("muted", "Name")} ${theme.fg("accent", "❯")} ${model.input()}`;
	if (mode === "end" && row)
		return row.session
			? `${theme.style("strong", `End ${row.name}?`)} ${theme.fg("muted", "It saves first and can be resumed.")}`
			: `${theme.style("strong", `Close ${row.name}?`)} ${theme.fg("muted", "What runs in it ends.")}`;
	return notice ? theme.fg(notice.isProblem ? "error" : "muted", notice.text) : "";
}

function headLine(model: HomeModel, theme: Theme, width: number): string {
	const brand = BRAND.map(([text, color]) => `${fgSgr(color, theme.depth)}${text}`).join("");
	const { count } = model;
	const asks = count("asks");
	const parts = [
		asks > 0 ? theme.fg("warning", `${asks} need${asks === 1 ? "s" : ""} you`) : "",
		count("working") > 0 ? theme.fg("muted", `${count("working")} working`) : "",
		count("ready") > 0 ? theme.fg("muted", `${count("ready")} ready`) : "",
	].filter(Boolean);
	return spread(` ${brand}\x1b[39m`, `${parts.join(theme.fg("dim", " · "))} `, width);
}

function emptyLines(model: HomeModel, cx: PaintContext, width: number, height: number): Line[] {
	const { theme } = cx;
	const text = model.isLoading()
		? [`${theme.fg("accent", spinnerFrame(cx))} ${theme.fg("muted", "Looking for your sessions")}`]
		: model.mode() === "find"
			? [theme.fg("muted", "Nothing by that name.")]
			: [
					theme.style("strong", "Nothing runs yet"),
					"",
					`${theme.fg("accent", "n")} ${theme.fg("muted", "starts a session,")} ${theme.fg("accent", "t")} ${theme.fg("muted", "a terminal. Both stay when you leave.")}`,
				];
	const above = Math.max(0, Math.floor((height - text.length) / 2) - 1);
	const centered = text.map(line => ({
		text: `${" ".repeat(Math.max(0, Math.floor((width - visibleWidth(line)) / 2)))}${line}`,
	}));
	return [...Array.from({ length: above }, () => blank), ...centered];
}

/**
 * The line above an open pane: the way back, what the pane is, a notice such as of a copy, news from elsewhere, and
 * the key that comes back.
 */
function paneHeader(model: HomeModel, row: HomeRow, theme: Theme, width: number): string {
	const back = theme.style("strong", theme.fg("accent", " ← omoi ".padEnd(BACK_COLUMNS)));
	const named = `${theme.style("strong", row.name)}${row.topic ? `  ${theme.fg("muted", plain(row.topic))}` : ""}`;
	const notice = model.notice();
	const news = model.newsBeside(row);
	const right = [
		notice && theme.fg(notice.isProblem ? "error" : "muted", notice.text),
		news && theme.fg("accent", plain(news)),
		`${theme.fg("muted", keyLabel(theme, BACK_KEY))} `,
	]
		.filter(Boolean)
		.join("  ");
	const line = padTo(spread(`${back}${named}`, right, width), width);
	// A cut line ends its own styles, and the ground with them.
	const [ground] = sgrPair(part => theme.bg("selectedBg", part));
	return theme.bg("selectedBg", line.replaceAll("\x1b[0m", `\x1b[0m${ground}`));
}

/** An open pane under its line, filling the screen; the whole screen is one target, the model tells its parts apart. */
function paneBlock(
	node: UiNode,
	model: HomeModel,
	screen: PaneScreen,
	row: HomeRow,
	cx: PaintContext,
	height: number,
): Block {
	const { width, theme } = cx;
	const view = screen.view(width, height - 1, theme);
	const rows = [paneHeader(model, model.latest(row) ?? row, theme, width)];
	for (let at = 0; at < height - 1; at++) rows.push(view.rows[at] ?? "");
	const hits: Hit[] = [{ node, row: 0, col: 0, width, height }];
	return view.cursor ? { rows, hits, cursor: { row: view.cursor.row + 1, col: view.cursor.col } } : { rows, hits };
}

defineRolePainter("canvas", HOME_ROLE, (node, cx): Block => {
	const { home: model, rows: screenRows } = (node.props() as { term: { home: HomeModel; rows: () => number } }).term;
	const { theme, width } = cx;
	const opened = model.opened();
	if (opened) return paneBlock(node, model, opened.screen, opened.row, cx, Math.max(2, screenRows()));
	const height = Math.max(8, screenRows());
	const bodyHeight = height - 4;
	const rows: string[] = [headLine(model, theme, width), ""];
	const hits: Hit[] = [{ node, row: 0, col: 0, width, height }];
	let cursor: Block["cursor"];

	const put = (lines: readonly Line[], col: number, span: number) => {
		for (const [at, { act }] of lines.slice(0, bodyHeight).entries())
			if (act) hits.push({ node, act, row: 2 + at, col, width: span, height: 1 });
	};
	const row = model.current();
	const see = (lines: readonly Line[]) =>
		model.shows(row, lines.slice(0, bodyHeight).filter(({ act }) => act?.startsWith("answer:")).length);
	if (model.isChoosing()) {
		model.shows(undefined, 0);
		const span = Math.min(CHOOSER_WIDTH, width);
		const left = Math.floor((width - span) / 2);
		const lines = chooserLines(model, cx, span, bodyHeight);
		put(lines, left, span);
		for (let at = 0; at < bodyHeight; at++) rows.push(`${" ".repeat(left)}${truncate(lines[at]?.text ?? "", span)}`);
		cursor = { row: 3, col: Math.min(width - 1, left + 3 + visibleWidth(model.input())) };
	} else if (!row || model.isLoading()) {
		model.shows(undefined, 0);
		const lines = emptyLines(model, cx, width, bodyHeight);
		for (let at = 0; at < bodyHeight; at++) rows.push(truncate(lines[at]?.text ?? "", width));
	} else if (width >= WIDE) {
		const span = Math.max(LIST_MIN, Math.min(LIST_MAX, Math.floor(width * 0.36)));
		const side = width - span - 1;
		const list = listLines(model, cx, span, bodyHeight);
		const lines = sideLines(row, model, cx, side, bodyHeight);
		put(list, 0, span);
		put(lines, span + 1, side);
		see(lines);
		const line = theme.fg("borderMuted", theme.symbols.box.vertical);
		for (let at = 0; at < bodyHeight; at++)
			rows.push(`${padTo(list[at]?.text ?? "", span)}${line}${truncate(lines[at]?.text ?? "", side)}`);
	} else {
		const question = model.question();
		const asked = question && questionLines(question, theme, width, Math.floor(bodyHeight * 0.6));
		const list = listLines(model, cx, width, bodyHeight - (asked ? asked.length + 1 : 0));
		const lines = asked ? [...list, blank, ...asked] : list;
		put(lines, 0, width);
		see(lines);
		for (let at = 0; at < bodyHeight; at++) rows.push(truncate(lines[at]?.text ?? "", width));
	}

	const lead = footLead(model, theme);
	const mode = model.mode();
	if (mode === "find" || mode === "rename")
		cursor = { row: height - 1, col: Math.min(width - 1, 1 + visibleWidth(lead)) };
	let foot = lead ? ` ${lead}  ` : " ";
	for (const [key, does] of hintsOf(model)) {
		const hint = `${theme.fg("accent", keyLabel(theme, key))} ${theme.fg("muted", does)}`;
		const col = visibleWidth(foot);
		if (col + visibleWidth(hint) > width) break;
		hits.push({ node, act: `key:${key}`, row: height - 1, col, width: visibleWidth(hint), height: 1 });
		foot += `${hint}   `;
	}
	rows.push("", truncate(foot.trimEnd(), width));
	return cursor ? { rows, hits, cursor } : { rows, hits };
});
