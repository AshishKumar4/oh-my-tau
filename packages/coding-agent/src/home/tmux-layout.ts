/**
 * How tmux lays out the panes of a window, as `#{window_layout}` writes it: `<checksum>,<cell>`, a cell being
 * `<width>x<height>,<left>,<top>` and then `,<pane number>` for a pane, `{<cells>}` for cells side by side, or
 * `[<cells>]` for cells one above another, a column or row between each two (layout-custom.c in tmux). Home reads it
 * to show the panes where tmux has them, and writes one to give each pane its share of a window of another size.
 */

/** A pane's place in its window, in cells. */
export interface PanePlace {
	/** As tmux names it, such as `%3`. */
	readonly id: string;
	readonly left: number;
	readonly top: number;
	readonly columns: number;
	readonly rows: number;
}

/** A cell of a layout: a pane, or cells side by side (`across`) or one above another (`down`). */
export type LayoutCell =
	| (Omit<PanePlace, "id"> & { readonly kind: "pane"; readonly pane: number })
	| (Omit<PanePlace, "id"> & { readonly kind: "across" | "down"; readonly cells: readonly LayoutCell[] });

/** The smallest a pane gets in tmux 3.6 (`PANE_MINIMUM`): one cell. */
const PANE_MINIMUM = 1;

/** The cells of `layout`; none for a window that tells no layout. */
export function parseLayout(layout: string): LayoutCell | undefined {
	if (!layout) return undefined;
	let at = layout.indexOf(",") + 1;
	const fail = (): never => {
		throw new Error(`Not a tmux layout at ${at}: ${layout}`);
	};
	const number = (): number => {
		const start = at;
		while (at < layout.length && layout.charCodeAt(at) >= 48 && layout.charCodeAt(at) <= 57) at++;
		return start === at ? fail() : Number(layout.slice(start, at));
	};
	const expect = (char: string): void => {
		if (layout[at++] !== char) fail();
	};
	const cell = (): LayoutCell => {
		const columns = number();
		expect("x");
		const rows = number();
		expect(",");
		const left = number();
		expect(",");
		const top = number();
		const open = layout[at++];
		if (open === ",") return { kind: "pane", pane: number(), left, top, columns, rows };
		const close = open === "{" ? "}" : open === "[" ? "]" : fail();
		const cells: LayoutCell[] = [];
		for (;;) {
			cells.push(cell());
			if (layout[at] === close) {
				at++;
				return { kind: open === "{" ? "across" : "down", cells, left, top, columns, rows };
			}
			expect(",");
		}
	};
	const root = cell();
	if (at !== layout.length) fail();
	return root;
}

/** The panes `layout` places, in its order, which is tmux's order of the window's panes. */
export function panePlaces(layout: string): PanePlace[] {
	const places: PanePlace[] = [];
	const walk = (cell: LayoutCell): void => {
		if (cell.kind === "pane") places.push({ ...placeOf(cell), id: `%${cell.pane}` });
		else for (const each of cell.cells) walk(each);
	};
	const root = parseLayout(layout);
	if (root) walk(root);
	return places;
}

function placeOf({ left, top, columns, rows }: LayoutCell): Omit<PanePlace, "id"> {
	return { left, top, columns, rows };
}

/** tmux's checksum of a layout's cells (`layout_checksum`), as the four hex digits it writes before them. */
function checksum(cells: string): string {
	let sum = 0;
	for (let at = 0; at < cells.length; at++) {
		sum = ((sum >> 1) + ((sum & 1) << 15)) & 0xffff;
		sum = (sum + cells.charCodeAt(at)) & 0xffff;
	}
	return sum.toString(16).padStart(4, "0");
}

/** `cell` as tmux writes a layout, its checksum first, which `select-layout` takes. */
export function layoutText(cell: LayoutCell): string {
	const text = (each: LayoutCell): string => {
		const head = `${each.columns}x${each.rows},${each.left},${each.top}`;
		if (each.kind === "pane") return `${head},${each.pane}`;
		const inner = each.cells.map(text).join(",");
		return each.kind === "across" ? `${head}{${inner}}` : `${head}[${inner}]`;
	};
	const cells = text(cell);
	return `${checksum(cells)},${cells}`;
}

/** The smallest `cell` can be, in columns and rows: tmux makes a window no smaller than its panes allow. */
export function smallest(cell: LayoutCell): { columns: number; rows: number } {
	if (cell.kind === "pane") return { columns: PANE_MINIMUM, rows: PANE_MINIMUM };
	const inner = cell.cells.map(smallest);
	const between = cell.cells.length - 1;
	const sum = (sizes: number[]) => sizes.reduce((total, size) => total + size, between);
	return cell.kind === "across"
		? { columns: sum(inner.map(each => each.columns)), rows: Math.max(...inner.map(each => each.rows)) }
		: { columns: Math.max(...inner.map(each => each.columns)), rows: sum(inner.map(each => each.rows)) };
}

/**
 * `room` cells shared among parts that had `sizes`, each in proportion and at least its `least`: the parts a
 * proportional share would put below their least take that, and the others share the rest. Rounded down, the cells
 * left over go to the parts that lost the most by it, the first of them first.
 */
function share(sizes: readonly number[], least: readonly number[], room: number): number[] {
	const fixed = new Set<number>();
	let shares: number[] = [];
	for (;;) {
		const free = room - [...fixed].reduce((total, at) => total + least[at]!, 0);
		const had = sizes.reduce((total, size, at) => (fixed.has(at) ? total : total + size), 0);
		shares = sizes.map((size, at) => (fixed.has(at) ? least[at]! : (size * free) / had));
		const below = shares.flatMap((each, at) => (!fixed.has(at) && each < least[at]! ? [at] : []));
		if (below.length === 0) break;
		for (const at of below) fixed.add(at);
	}
	const out = shares.map(Math.floor);
	let left = room - out.reduce((total, size) => total + size, 0);
	const byLoss = shares.map((each, at) => at).sort((a, b) => shares[b]! - out[b]! - (shares[a]! - out[a]!) || a - b);
	for (const at of byLoss) {
		if (left === 0) break;
		out[at]!++;
		left--;
	}
	return out;
}

/**
 * `cell` at `columns` by `rows`, from `left`, `top`: each part of a split as large as before in proportion to the
 * rest, but never below the least tmux allows, the column or row between each two kept. `columns` and `rows` are at
 * least {@link smallest} of it.
 */
export function scaleLayout(cell: LayoutCell, columns: number, rows: number, left = 0, top = 0): LayoutCell {
	if (cell.kind === "pane") return { ...cell, left, top, columns, rows };
	const isAcross = cell.kind === "across";
	const between = cell.cells.length - 1;
	const least = cell.cells.map(each => (isAcross ? smallest(each).columns : smallest(each).rows));
	const sizes = share(
		cell.cells.map(each => (isAcross ? each.columns : each.rows)),
		least,
		(isAcross ? columns : rows) - between,
	);
	let at = isAcross ? left : top;
	const cells = cell.cells.map((each, index) => {
		const size = sizes[index]!;
		const scaled = isAcross ? scaleLayout(each, size, rows, at, top) : scaleLayout(each, columns, size, left, at);
		at += size + 1;
		return scaled;
	});
	return { ...cell, left, top, columns, rows, cells };
}
