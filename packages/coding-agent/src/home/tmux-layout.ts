/**
 * Where the panes of a tmux window stand, as `#{window_layout}` tells: `<checksum>,<cell>`, a cell being
 * `<width>x<height>,<left>,<top>` and then `,<pane number>` for a pane, `{<cells>}` for cells side by side, or
 * `[<cells>]` for cells one above another (layout-custom.c in tmux).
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

/** The panes `layout` places, in its order; none for a window that tells no layout. */
export function panePlaces(layout: string): PanePlace[] {
	if (!layout) return [];
	const places: PanePlace[] = [];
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
	const cell = (): void => {
		const columns = number();
		expect("x");
		const rows = number();
		expect(",");
		const left = number();
		expect(",");
		const top = number();
		const open = layout[at++];
		if (open === ",") {
			places.push({ id: `%${number()}`, left, top, columns, rows });
			return;
		}
		const close = open === "{" ? "}" : open === "[" ? "]" : fail();
		for (;;) {
			cell();
			if (layout[at] === close) {
				at++;
				return;
			}
			expect(",");
		}
	};
	cell();
	if (at !== layout.length) fail();
	return places;
}
