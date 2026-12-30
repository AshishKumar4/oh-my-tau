//! tmux's `#{window_layout}`: where each pane of a window stands, in cells.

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

/// The panes of a layout such as `bb62,159x48,0,0{79x48,0,0,1,79x48,80,0[79x24,80,0,2,79x23,80,25,3]}`, and the size of
/// the whole window.
pub fn panes(layout: &str) -> Option<((usize, usize), Vec<PaneBox>)> {
	let (_, body) = layout.split_once(',')?;
	let mut parser = Parser { text: body.as_bytes(), at: 0 };
	let mut panes = Vec::new();
	let size = parser.node(&mut panes)?;
	(parser.at == parser.text.len()).then_some((size, panes))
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

	/// `WxH,X,Y` and then `,ID`, `{...}` or `[...]`; answers the node's size.
	fn node(&mut self, panes: &mut Vec<PaneBox>) -> Option<(usize, usize)> {
		let columns = self.number()?;
		self.expect(b'x')?;
		let rows = self.number()?;
		self.expect(b',')?;
		let x = self.number()?;
		self.expect(b',')?;
		let y = self.number()?;
		match self.text.get(self.at) {
			Some(b',') => {
				self.at += 1;
				let pane = u32::try_from(self.number()?).ok()?;
				panes.push(PaneBox { pane, x, y, columns, rows });
			}
			Some(&open @ (b'{' | b'[')) => {
				let close = if open == b'{' { b'}' } else { b']' };
				self.at += 1;
				loop {
					self.node(panes)?;
					match self.text.get(self.at) {
						Some(b',') => self.at += 1,
						Some(byte) if *byte == close => {
							self.at += 1;
							break;
						}
						_ => return None,
					}
				}
			}
			_ => {}
		}
		Some((columns, rows))
	}
}

/// The number of a pane id such as `default.1001936@0%3`.
pub fn pane_number(id: &str) -> Option<u32> {
	id.rsplit_once('%')?.1.parse().ok()
}

#[cfg(test)]
mod tests {
	use super::*;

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
		assert_eq!(pane_number("default.1001936@0%3"), Some(3));
	}
}
