//! A terminal's screen as the computer keeps it, rebuilt from the steps it sends: no emulator here, only what changed.
//! Lines are numbered as the computer numbers them, so history and screen are one sequence.

use std::collections::{BTreeMap, HashMap};
use std::ops::Range;

use serde::Deserialize;
use serde_json::Value;

use crate::hub::PaneRef;

/// A color of the terminal's palette, or one of its own.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Color {
	Index(u8),
	Rgb(u32),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum Underline {
	#[default]
	None,
	Single,
	Double,
	Curly,
	Dotted,
	Dashed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub struct Style {
	pub fg: Option<Color>,
	pub bg: Option<Color>,
	/// The underline's own color.
	pub underline_color: Option<Color>,
	pub bold: bool,
	pub dim: bool,
	pub italic: bool,
	pub underline: Underline,
	pub reverse: bool,
	pub strike: bool,
	pub overline: bool,
	pub blink: bool,
	pub hidden: bool,
	/// Each cell of its texts is two columns wide.
	pub wide: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cell {
	/// One code point, or several that make one character.
	pub text: String,
	/// 0 is the default style.
	pub style: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Line {
	pub cells: Vec<Cell>,
	/// This line goes on from the one above it.
	pub wrapped: bool,
}

impl Line {
	/// The column each cell begins at, and how wide it is.
	pub fn columns<'a>(&'a self, styles: &'a HashMap<u32, Style>) -> impl Iterator<Item = (usize, usize, &'a Cell)> + 'a {
		let mut column = 0;
		self.cells.iter().map(move |cell| {
			let width = if styles.get(&cell.style).is_some_and(|style| style.wide) { 2 } else { 1 };
			let at = column;
			column += width;
			(at, width, cell)
		})
	}

	/// Its text from column `from` up to `to`, a wide character counted where it begins.
	pub fn text(&self, styles: &HashMap<u32, Style>, columns: Range<usize>) -> String {
		self.columns(styles).filter(|(at, _, _)| columns.contains(at)).map(|(_, _, cell)| cell.text.as_str()).collect()
	}
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Cursor {
	pub y: usize,
	/// May equal the columns: the next character wraps.
	pub x: usize,
	/// DECSCUSR, 0 to 6.
	pub shape: u8,
	pub visible: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mouse {
	Click,
	Drag,
	Any,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Modes {
	/// What the program wants of the mouse; `None` leaves it to the app.
	pub mouse: Option<Mouse>,
	pub alternate: bool,
	pub title: Option<String>,
}

/// One step of the screen, as `{v, n, ...}` carries it. Only what changed is in it.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct Step {
	pub n: i64,
	#[serde(default)]
	pub size: Option<(usize, usize)>,
	#[serde(default)]
	pub scroll: Option<usize>,
	#[serde(default)]
	pub rows: Option<Vec<Value>>,
	#[serde(default)]
	pub styles: Option<HashMap<String, Value>>,
	#[serde(default)]
	pub cursor: Option<Vec<Value>>,
	#[serde(default)]
	pub modes: Option<Value>,
	#[serde(default)]
	pub lines: Option<(i64, i64)>,
	#[serde(default)]
	pub clip: Option<String>,
	#[serde(default)]
	pub bell: Option<bool>,
	#[serde(default)]
	pub end: Option<String>,
	/// `false`: another view sizes the window now, and this one only looks.
	#[serde(default)]
	pub sizes: Option<bool>,
	/// The view shows this pane from now on: tmux made it the active one after the one before ended.
	#[serde(default)]
	pub pane: Option<PaneRef>,
	/// Something the app sent since the step before went nowhere.
	#[serde(default)]
	pub lost: Option<bool>,
}

/// History lines, as `lines` answers them: rows with their numbers in place of `y`.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct History {
	pub rows: Vec<Value>,
	#[serde(default)]
	pub styles: Option<HashMap<String, Value>>,
}

/// What a step asks of the app beside drawing it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct News {
	/// The program copied this.
	pub clip: Option<String>,
	pub bell: bool,
	/// Nothing follows: closed, changed, or a sentence for the user.
	pub end: Option<String>,
	/// The screen rows that look different now; all of them after a size or a scroll.
	pub rows: Vec<usize>,
	/// Lines that went into history, or history that is gone.
	pub history: bool,
	/// The view shows another pane from now on.
	pub pane: Option<PaneRef>,
	/// Something the app sent went nowhere.
	pub lost: bool,
}

#[derive(Debug, Clone, Default)]
pub struct Screen {
	pub columns: usize,
	pub rows: usize,
	screen: Vec<Line>,
	pub styles: HashMap<u32, Style>,
	pub cursor: Cursor,
	pub modes: Modes,
	/// Number of the oldest line kept.
	pub first: i64,
	/// Number of the first line on the screen.
	pub top: i64,
	/// History lines that are known, by number.
	history: BTreeMap<i64, Line>,
	/// The number of the last step.
	pub step: i64,
	/// Another view sizes the window, and this one only looks.
	pub only_looks: bool,
}

impl Screen {
	pub fn new() -> Screen {
		Screen::default()
	}

	/// A line by its number: from history, or on the screen.
	pub fn line(&self, number: i64) -> Option<&Line> {
		if number >= self.top {
			return self.screen.get(usize::try_from(number - self.top).ok()?);
		}
		self.history.get(&number)
	}

	/// The screen row `y`.
	pub fn row(&self, y: usize) -> Option<&Line> {
		self.screen.get(y)
	}

	/// History lines between these numbers that are not known yet.
	pub fn missing(&self, numbers: Range<i64>) -> Option<Range<i64>> {
		let numbers = numbers.start.max(self.first)..numbers.end.min(self.top);
		let start = numbers.clone().find(|number| !self.history.contains_key(number))?;
		let end = (start..numbers.end).find(|number| self.history.contains_key(number)).unwrap_or(numbers.end);
		Some(start..end.min(start + 500))
	}

	pub fn apply(&mut self, step: Step) -> News {
		let mut news = News { pane: step.pane.clone(), lost: step.lost == Some(true), ..News::default() };
		self.step = step.n;
		if let Some(sizes) = step.sizes {
			self.only_looks = !sizes;
		}
		if let Some(styles) = &step.styles {
			self.add_styles(styles);
		}
		if let Some((columns, rows)) = step.size {
			// After `size` the screen is blank; all rows that are not follow in the same step.
			self.columns = columns;
			self.rows = rows;
			self.screen = vec![Line::default(); rows];
			news.rows = (0..rows).collect();
		}
		if let Some(scroll) = step.scroll.filter(|scroll| *scroll > 0) {
			let scroll = scroll.min(self.rows);
			let gone: Vec<Line> = self.screen.drain(..scroll).collect();
			if !self.modes.alternate {
				for (index, line) in gone.into_iter().enumerate() {
					self.history.insert(self.top + index as i64, line);
				}
				news.history = true;
			}
			self.screen.resize(self.rows, Line::default());
			news.rows = (0..self.rows).collect();
		}
		if let Some((first, top)) = step.lines {
			if first > self.first {
				self.history = self.history.split_off(&first);
				news.history = true;
			}
			// Lines the computer numbered anew are other lines.
			self.history.retain(|number, _| *number < top);
			self.first = first;
			self.top = top;
		}
		for row in step.rows.iter().flatten() {
			let Some((y, line)) = self.parse_row(row) else { continue };
			let Ok(y) = usize::try_from(y) else { continue };
			if let Some(slot) = self.screen.get_mut(y) {
				*slot = line;
				news.rows.push(y);
			}
		}
		if let Some(cursor) = &step.cursor {
			let number = |at: usize| cursor.get(at).and_then(Value::as_u64).unwrap_or(0);
			let visible = cursor.get(3).is_some_and(|value| value.as_bool().unwrap_or_else(|| value.as_u64() == Some(1)));
			let next = Cursor { y: number(0) as usize, x: number(1) as usize, shape: number(2) as u8, visible };
			news.rows.extend([self.cursor.y, next.y]);
			self.cursor = next;
		}
		if let Some(modes) = &step.modes {
			// It comes whole whenever a part of it changes.
			self.modes = Modes {
				mouse: match modes.get("mouse").and_then(Value::as_str) {
					Some("click") => Some(Mouse::Click),
					Some("drag") => Some(Mouse::Drag),
					Some("any") => Some(Mouse::Any),
					_ => None,
				},
				alternate: modes.get("alternate").and_then(Value::as_bool).unwrap_or(false),
				title: modes.get("title").and_then(Value::as_str).map(str::to_owned),
			};
		}
		news.clip = step.clip;
		news.bell = step.bell == Some(true);
		news.end = step.end;
		news.rows.sort_unstable();
		news.rows.dedup();
		news
	}

	/// Keeps history lines that were asked for.
	pub fn add_history(&mut self, history: History) {
		if let Some(styles) = &history.styles {
			self.add_styles(styles);
		}
		for row in &history.rows {
			if let Some((number, line)) = self.parse_row(row)
				&& number >= self.first && number < self.top {
					self.history.insert(number, line);
				}
		}
	}

	fn add_styles(&mut self, styles: &HashMap<String, Value>) {
		for (id, value) in styles {
			if let Ok(id) = id.parse::<u32>() {
				self.styles.insert(id, parse_style(value));
			}
		}
	}

	/// `[y, runs, wrapped?]`, where runs are `[text, style?, text, style?, ...]` and a text is a string of narrow cells
	/// of one code point each, or an array of cells.
	fn parse_row(&self, row: &Value) -> Option<(i64, Line)> {
		let parts = row.as_array()?;
		let y = parts.first()?.as_i64()?;
		let mut line = Line { cells: Vec::new(), wrapped: parts.get(2).and_then(Value::as_bool).unwrap_or(false) };
		let runs = parts.get(1).and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
		let mut index = 0;
		while index < runs.len() {
			let text = &runs[index];
			let style = runs.get(index + 1).and_then(Value::as_u64);
			index += if style.is_some() { 2 } else { 1 };
			let style = style.unwrap_or(0) as u32;
			match text {
				Value::String(text) => line.cells.extend(text.chars().map(|c| Cell { text: c.to_string(), style })),
				Value::Array(cells) => line.cells.extend(cells.iter().filter_map(Value::as_str).map(|text| Cell { text: text.to_owned(), style })),
				_ => {}
			}
		}
		Some((y, line))
	}

	/// The text between two places, lines that wrap joined again. `block` takes the same columns of each line.
	pub fn text(&self, from: Place, to: Place, block: bool) -> String {
		text_between(|number| self.line(number), &self.styles, from, to, block)
	}

	/// The word around a place, for a double click.
	pub fn word(&self, at: Place) -> (Place, Place) {
		self.line(at.line).map_or((at, at), |line| word_at(line, &self.styles, at))
	}

	/// The whole line a place is on, with the lines it wraps into and from, for a triple click.
	pub fn whole_line(&self, at: Place) -> (Place, Place) {
		whole_line(|number| self.line(number), self.first, at)
	}

	/// Web addresses on a line, by the columns they cover.
	pub fn links(&self, number: i64) -> Vec<(Range<usize>, String)> {
		let Some(line) = self.line(number) else { return Vec::new() };
		let cells: Vec<(usize, usize, &Cell)> = line.columns(&self.styles).collect();
		let text: String = cells.iter().map(|(_, _, cell)| cell.text.as_str()).collect();
		let mut starts = Vec::with_capacity(cells.len() + 1);
		let mut offset = 0;
		for (_, _, cell) in &cells {
			starts.push(offset);
			offset += cell.text.len();
		}
		let column_of = |byte: usize| starts.iter().position(|start| *start >= byte).map_or(usize::MAX, |at| cells[at].0);
		let mut links = Vec::new();
		let mut at = 0;
		while let Some(found) = ["https://", "http://"].iter().filter_map(|scheme| text[at..].find(scheme)).min() {
			let start = at + found;
			let tail = &text[start..];
			let mut end = tail.find(|c: char| c.is_whitespace() || "<>\"'`│".contains(c)).unwrap_or(tail.len());
			while end > 0 && tail[..end].ends_with(['.', ',', ';', ':', '!', '?', ')', ']']) {
				end -= 1;
			}
			if end > "https://".len() {
				let last = column_of(start + end);
				let last = if last == usize::MAX { cells.last().map_or(0, |(column, width, _)| column + width) } else { last };
				links.push((column_of(start)..last, tail[..end].to_owned()));
			}
			at = start + end.max(1);
		}
		links
	}
}

/// The text between two places of these lines, lines that wrap joined again. `block` takes the same columns of each.
pub fn text_between<'a>(lines: impl Fn(i64) -> Option<&'a Line>, styles: &HashMap<u32, Style>, from: Place, to: Place, block: bool) -> String {
	let (from, to) = if (from.line, from.column) <= (to.line, to.column) { (from, to) } else { (to, from) };
	let (left, right) = (from.column.min(to.column), from.column.max(to.column));
	let mut out = String::new();
	for number in from.line..=to.line {
		let columns = if block {
			left..right + 1
		} else {
			let start = if number == from.line { from.column } else { 0 };
			let end = if number == to.line { to.column + 1 } else { usize::MAX };
			start..end
		};
		let text = lines(number).map(|line| line.text(styles, columns)).unwrap_or_default();
		let goes_on = !block && number < to.line && lines(number + 1).is_some_and(|next| next.wrapped);
		if goes_on {
			out.push_str(&text);
		} else {
			out.push_str(text.trim_end());
			if number < to.line {
				out.push('\n');
			}
		}
	}
	out
}

/// The word around a place of a line: letters, digits and the marks of paths and addresses.
pub fn word_at(line: &Line, styles: &HashMap<u32, Style>, at: Place) -> (Place, Place) {
	let cells: Vec<(usize, usize, &Cell)> = line.columns(styles).collect();
	let is_word = |cell: &Cell| cell.text.chars().all(|c| c.is_alphanumeric() || "-_./~:@%+#?=&".contains(c)) && !cell.text.trim().is_empty();
	let Some(index) = cells.iter().position(|(column, width, _)| (*column..column + width).contains(&at.column)) else { return (at, at) };
	if !is_word(cells[index].2) {
		let place = Place { line: at.line, column: cells[index].0 };
		return (place, place);
	}
	let start = (0..=index).rev().take_while(|at| is_word(cells[*at].2)).last().unwrap_or(index);
	let end = (index..cells.len()).take_while(|at| is_word(cells[*at].2)).last().unwrap_or(index);
	(Place { line: at.line, column: cells[start].0 }, Place { line: at.line, column: cells[end].0 })
}

/// The whole line a place is on, with the lines it wraps into and from.
pub fn whole_line<'a>(lines: impl Fn(i64) -> Option<&'a Line>, first: i64, at: Place) -> (Place, Place) {
	let mut start = at.line;
	while start > first && lines(start).is_some_and(|line| line.wrapped) {
		start -= 1;
	}
	let mut end = at.line;
	while lines(end + 1).is_some_and(|line| line.wrapped) {
		end += 1;
	}
	(Place { line: start, column: 0 }, Place { line: end, column: usize::MAX / 2 })
}

/// A place on the screen or in history: a line's number and a column.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Place {
	pub line: i64,
	pub column: usize,
}

fn parse_color(value: Option<&Value>) -> Option<Color> {
	match value? {
		Value::Number(number) => number.as_u64().and_then(|index| u8::try_from(index).ok()).map(Color::Index),
		Value::String(text) => text.strip_prefix('#').and_then(|hex| u32::from_str_radix(hex, 16).ok()).map(Color::Rgb),
		_ => None,
	}
}

fn parse_style(value: &Value) -> Style {
	let letters = value.get("a").and_then(Value::as_str).unwrap_or("");
	let has = |letter: char| letters.contains(letter);
	let underline = match value.get("l").and_then(Value::as_u64) {
		Some(2) => Underline::Double,
		Some(3) => Underline::Curly,
		Some(4) => Underline::Dotted,
		Some(5) => Underline::Dashed,
		_ if has('u') => Underline::Single,
		_ => Underline::None,
	};
	Style {
		fg: parse_color(value.get("f")),
		bg: parse_color(value.get("b")),
		underline_color: parse_color(value.get("u")),
		bold: has('b'),
		dim: has('d'),
		italic: has('i'),
		underline,
		reverse: has('r'),
		strike: has('s'),
		overline: has('o'),
		blink: has('k'),
		hidden: has('h'),
		wide: value.get("w").and_then(Value::as_u64) == Some(2),
	}
}

#[cfg(test)]
mod tests {
	use serde_json::json;

	use super::*;

	fn step(value: Value) -> Step {
		serde_json::from_value(value).expect("a step")
	}

	fn shown(screen: &Screen) -> Vec<String> {
		(0..screen.rows).map(|y| screen.row(y).map(|line| line.text(&screen.styles, 0..usize::MAX)).unwrap_or_default()).collect()
	}

	#[test]
	fn rebuilds_the_screen_from_its_steps() {
		let mut screen = Screen::new();
		screen.apply(step(json!({"n": 1, "size": [10, 3], "styles": {"1": {"f": 2, "a": "b"}, "2": {"w": 2}}, "lines": [0, 0],
			"rows": [[0, ["$ ", 0, "ls", 1]], [1, ["a", 0, ["界", "e\u{301}"], 2]]], "cursor": [0, 4, 2, true], "modes": {"mouse": "drag"}})));
		assert_eq!(shown(&screen), ["$ ls", "a界e\u{301}", ""]);
		assert_eq!(screen.styles[&1], Style { fg: Some(Color::Index(2)), bold: true, ..Style::default() });
		let columns: Vec<usize> = screen.row(1).expect("a row").columns(&screen.styles).map(|(at, _, _)| at).collect();
		assert_eq!(columns, [0, 1, 3]);
		assert_eq!((screen.cursor.x, screen.modes.mouse), (4, Some(Mouse::Drag)));

		// Lines that scroll off the normal screen are history.
		let news = screen.apply(step(json!({"n": 2, "scroll": 2, "lines": [0, 2], "rows": [[1, ["more"]], [2, ["end", 0]]], "modes": {}})));
		assert_eq!(shown(&screen), ["", "more", "end"]);
		assert!(news.history && news.rows == [0, 1, 2]);
		assert_eq!(screen.line(0).map(|line| line.text(&screen.styles, 0..99)).as_deref(), Some("$ ls"));
		assert_eq!(screen.modes.mouse, None);
		assert_eq!(screen.missing(0..2), None);

		// What wraps is one line again when it is copied.
		screen.apply(step(json!({"n": 3, "rows": [[0, ["see https://x.org/a"]], [1, ["/b done.  "], true]]})));
		let text = screen.text(Place { line: 2, column: 0 }, Place { line: 3, column: 99 }, false);
		assert_eq!(text, "see https://x.org/a/b done.");
		assert_eq!(screen.links(2), vec![(4..19, "https://x.org/a".to_owned())]);
		assert_eq!(screen.word(Place { line: 3, column: 4 }), (Place { line: 3, column: 3 }, Place { line: 3, column: 7 }));

		// History is asked for and kept, and is gone once the computer forgets it.
		screen.apply(step(json!({"n": 4, "lines": [0, 40]})));
		assert_eq!(screen.missing(0..40), Some(2..40));
		screen.add_history(History { rows: vec![json!([5, ["five"]])], styles: None });
		assert_eq!(screen.missing(5..40), Some(6..40));
		screen.apply(step(json!({"n": 5, "lines": [6, 40], "sizes": false})));
		assert!(screen.line(5).is_none() && screen.only_looks);
	}
}
