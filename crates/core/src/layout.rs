//! tmux's `#{window_layout}`: where each pane of a window stands, in cells. `<checksum>,<cell>`, a cell being
//! `<width>x<height>,<left>,<top>` and then `,<pane number>` for a pane, `{<cells>}` for cells side by side, or
//! `[<cells>]` for cells one above another, a column or row between each two (layout-custom.c in tmux).

/// A cell of a layout: where it stands, and what it holds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cell {
	pub x: usize,
	pub y: usize,
	pub columns: usize,
	pub rows: usize,
	pub holds: Holds,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Holds {
	/// The pane of this number, as in `%3`.
	Pane(u32),
	/// Cells side by side.
	Across(Vec<Cell>),
	/// Cells one above another.
	Down(Vec<Cell>),
}

/// One pane's place in its window. Panes are one cell apart, where tmux draws its border.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PaneBox {
	/// The number of the pane, as in `%3`.
	pub pane: u32,
	pub x: usize,
	pub y: usize,
	pub columns: usize,
	pub rows: usize,
}

/// The cells of a layout such as `bb62,159x48,0,0{79x48,0,0,1,79x48,80,0[79x24,80,0,2,79x23,80,25,3]}`; none for one
/// that is not a layout.
pub fn parse(layout: &str) -> Option<Cell> {
	let (_, body) = layout.split_once(',')?;
	let mut parser = Parser { text: body.as_bytes(), at: 0 };
	let cell = parser.cell()?;
	(parser.at == parser.text.len()).then_some(cell)
}

/// The panes of a layout, in tmux's order of the window's panes, and the size of the whole window.
pub fn panes(layout: &str) -> Option<((usize, usize), Vec<PaneBox>)> {
	parse(layout).map(|cell| ((cell.columns, cell.rows), cell.panes()))
}

impl Cell {
	/// The panes it holds, in tmux's order.
	pub fn panes(&self) -> Vec<PaneBox> {
		let mut boxes = Vec::new();
		self.walk(&mut boxes);
		boxes
	}

	fn walk(&self, boxes: &mut Vec<PaneBox>) {
		match &self.holds {
			Holds::Pane(pane) => boxes.push(PaneBox { pane: *pane, x: self.x, y: self.y, columns: self.columns, rows: self.rows }),
			Holds::Across(cells) | Holds::Down(cells) => cells.iter().for_each(|cell| cell.walk(boxes)),
		}
	}
}

struct Parser<'a> {
	text: &'a [u8],
	at: usize,
}

impl Parser<'_> {
	fn number(&mut self) -> Option<usize> {
		let start = self.at;
		while self.text.get(self.at).is_some_and(u8::is_ascii_digit) {
			self.at += 1;
		}
		std::str::from_utf8(&self.text[start..self.at]).ok()?.parse().ok()
	}

	fn expect(&mut self, byte: u8) -> Option<()> {
		(self.text.get(self.at) == Some(&byte)).then(|| self.at += 1)
	}

	/// `WxH,X,Y` and then `,ID`, `{...}` or `[...]`.
	fn cell(&mut self) -> Option<Cell> {
		let columns = self.number()?;
		self.expect(b'x')?;
		let rows = self.number()?;
		self.expect(b',')?;
		let x = self.number()?;
		self.expect(b',')?;
		let y = self.number()?;
		let holds = match self.text.get(self.at) {
			Some(b',') => {
				self.at += 1;
				Holds::Pane(u32::try_from(self.number()?).ok()?)
			}
			Some(&open @ (b'{' | b'[')) => {
				let close = if open == b'{' { b'}' } else { b']' };
				self.at += 1;
				let mut cells = Vec::new();
				loop {
					cells.push(self.cell()?);
					match self.text.get(self.at) {
						Some(b',') => self.at += 1,
						Some(byte) if *byte == close => {
							self.at += 1;
							break;
						}
						_ => return None,
					}
				}
				if open == b'{' { Holds::Across(cells) } else { Holds::Down(cells) }
			}
			_ => return None,
		};
		Some(Cell { x, y, columns, rows, holds })
	}
}

/// The number of a pane id such as `default.1001936@0%3`.
pub fn pane_number(id: &str) -> Option<u32> {
	id.rsplit_once('%')?.1.parse().ok()
}

/// A way out of a pane, to the pane beside it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
	Left,
	Right,
	Up,
	Down,
}

/// The pane on that side of `id` among `ids` (pane ids such as `default.4242@3%7`), as tmux goes there: one across the
/// border beside it, or, from the edge of the window, one at the other edge. Of several, the one that shares the most of
/// its side with it, the first of them in their order.
pub fn beside<'a>(layout: &str, id: &str, ids: impl IntoIterator<Item = &'a str>, side: Side) -> Option<&'a str> {
	let ((width, height), boxes) = panes(layout)?;
	let place = |id: &str| pane_number(id).and_then(|number| boxes.iter().find(|place| place.pane == number)).copied();
	let here = place(id)?;
	let meets = |there: &PaneBox| match side {
		Side::Left => there.x + there.columns + 1 == here.x || (here.x == 0 && there.x + there.columns == width),
		Side::Right => here.x + here.columns + 1 == there.x || (here.x + here.columns == width && there.x == 0),
		Side::Up => there.y + there.rows + 1 == here.y || (here.y == 0 && there.y + there.rows == height),
		Side::Down => here.y + here.rows + 1 == there.y || (here.y + here.rows == height && there.y == 0),
	};
	let shared = |there: &PaneBox| match side {
		Side::Left | Side::Right => (here.y + here.rows).min(there.y + there.rows).saturating_sub(here.y.max(there.y)),
		Side::Up | Side::Down => (here.x + here.columns).min(there.x + there.columns).saturating_sub(here.x.max(there.x)),
	};
	let mut best: Option<(&str, usize)> = None;
	for other in ids {
		if other == id {
			continue;
		}
		let Some(there) = place(other).filter(meets) else { continue };
		if shared(&there) > best.map_or(0, |(_, shared)| shared) {
			best = Some((other, shared(&there)));
		}
	}
	best.map(|(id, _)| id)
}

/// The first cell a room shows of a window larger than it, along one side: all of the pane with the keyboard where it
/// fits, otherwise the part of it with the cursor. What shows now stays as long as that holds, so that it does not jump.
/// `shown` is the first cell shown now, `room` the cells the room has, `whole` those of the window, `pane` those of the
/// pane with the keyboard, and `cursor` the cell of its cursor.
pub fn shown(shown: i64, room: i64, whole: i64, pane: std::ops::Range<i64>, cursor: Option<i64>) -> i64 {
	let length = pane.end - pane.start;
	let (lowest, highest) = if length <= room {
		(pane.end - room, pane.start)
	} else if let Some(cursor) = cursor {
		// A cursor past the pane, as while its size changes, stands at its edge.
		let at = cursor.clamp(pane.start, pane.end - 1);
		((at + 1 - room).max(pane.start), at.min(pane.end - room))
	} else {
		(pane.start, pane.end - room)
	};
	shown.max(lowest).min(highest).max(0).min((whole - room).max(0))
}

#[cfg(test)]
mod tests {
	use super::*;

	const THREE: &str = "b1f2,239x65,0,0{82x65,0,0,1,156x65,83,0[156x32,83,0,2,156x32,83,33,3]}";

	#[test]
	fn reads_where_each_pane_stands() {
		assert_eq!(panes("a87d,100x30,0,0,0"), Some(((100, 30), vec![PaneBox { pane: 0, x: 0, y: 0, columns: 100, rows: 30 }])));
		let (size, boxes) = panes("bb62,159x48,0,0{79x48,0,0,1,79x48,80,0[79x24,80,0,2,79x23,80,25,3]}").expect("a layout");
		assert_eq!(size, (159, 48));
		assert_eq!(
			boxes,
			[
				PaneBox { pane: 1, x: 0, y: 0, columns: 79, rows: 48 },
				PaneBox { pane: 2, x: 80, y: 0, columns: 79, rows: 24 },
				PaneBox { pane: 3, x: 80, y: 25, columns: 79, rows: 23 },
			]
		);
		assert_eq!(panes("x,10x"), None);
		assert_eq!(parse("4a3f,80x24,0,0{80x24"), None);
		assert_eq!(parse("4a3f,80x24,0,0"), None, "a cell holds a pane or cells");
		assert_eq!(parse(""), None);
		assert_eq!(pane_number("default.1001936@0%3"), Some(3));
	}

	#[test]
	fn keeps_how_cells_are_put_together() {
		let cell = parse("bb62,159x48,0,0[159x24,0,0,1,159x23,0,25{79x23,0,25,2,79x23,80,25,3}]").expect("a layout");
		let Holds::Down(rows) = &cell.holds else { panic!("one above another: {cell:?}") };
		assert_eq!(rows[0].holds, Holds::Pane(1));
		assert!(matches!(&rows[1].holds, Holds::Across(cells) if cells.len() == 2 && cells[1].x == 80));
	}

	/// The owner's window: 239 by 65 cells, split into 82 and 156 columns, the right one into 32 rows over 32. The panes
	/// beside, as tmux goes there: across the border, or round from the edge of the window.
	#[test]
	fn goes_to_the_pane_beside() {
		let ids = ["default.1@3%1", "default.1@3%2", "default.1@3%3"];
		assert_eq!(beside(THREE, ids[2], ids, Side::Up), Some(ids[1]));
		assert_eq!(beside(THREE, ids[2], ids, Side::Left), Some(ids[0]));
		assert_eq!(beside(THREE, ids[1], ids, Side::Down), Some(ids[2]));
		assert_eq!(beside(THREE, ids[2], ids, Side::Down), Some(ids[1]));
		// Both share as much of the side of the left pane: the first of them.
		assert_eq!(beside(THREE, ids[0], ids, Side::Right), Some(ids[1]));
		assert_eq!(beside(THREE, ids[0], ids, Side::Left), Some(ids[1]));
		assert_eq!(beside(THREE, ids[0], ids, Side::Up), None);
		assert_eq!(beside(THREE, "default.1@3%4", ids, Side::Up), None);
	}

	/// A smaller room shows the pane with the keyboard whole where it fits, and otherwise the part of it with the cursor.
	#[test]
	fn a_room_smaller_than_the_window_shows_the_pane_with_the_keyboard() {
		let ((width, height), boxes) = panes(THREE).expect("a layout");
		let place = |number: u32| *boxes.iter().find(|place| place.pane == number).expect("a pane");
		// A room of 150 by 40 cells.
		let shown_at = |now: (i64, i64), cursor: (i64, i64), at: PaneBox| {
			let (x, y, columns, rows) = (at.x as i64, at.y as i64, at.columns as i64, at.rows as i64);
			(shown(now.0, 150, width as i64, x..x + columns, Some(x + cursor.0)), shown(now.1, 40, height as i64, y..y + rows, Some(y + cursor.1)))
		};
		// The keyboard in the lower right pane: its rows all show, its columns from its left edge as far as the cursor
		// allows.
		let (pane, left) = (place(3), place(1));
		assert_eq!(shown_at((0, 0), (10, 5), pane), (83, 25));
		// The cursor near the right edge of the pane: the room goes along as far as needed, and no farther.
		assert_eq!(shown_at((83, 25), (150, 5), pane), (84, 25));
		// What shows stays while the cursor and the pane are in sight.
		assert_eq!(shown_at((86, 25), (17, 5), pane), (86, 25));
		// The left pane fits across, not down: its cursor sets the rows.
		assert_eq!(shown_at((84, 25), (3, 60), left), (0, 25));
		assert_eq!(shown_at((0, 25), (3, 2), left), (0, 2));
		// A cursor past the pane, as while its size changes, stands at its edge.
		assert_eq!(shown_at((0, 0), (400, 0), pane), (89, 25));
		// A room larger than the window shows it from its corner.
		assert_eq!(shown(30, 300, 239, 83..239, Some(100)), 0);
	}
}
