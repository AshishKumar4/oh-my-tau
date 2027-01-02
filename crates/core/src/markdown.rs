//! The Markdown a model writes: its blocks, and the styles within a line. A reply that is still being written must
//! read as well as a whole one.
//!
//! Formulas in TeX are found by the rules omp's terminal and its web pages follow (`pi-utils/math-delimiters`): `$…$`
//! and `\(…\)` in the line, `$$…$$` and `\[…\]` on lines of their own. What only looks like one stays text: money
//! (`$5 and $10`), a variable of a shell (`$HOME`), code, and a formula not closed yet in a reply being written. What
//! stands between the marks is kept as it is written: no emphasis, link, file name or escape is read in it.

use crate::files::{Kind, Target, code_target, kind_of, link_target};
use crate::text::without_tags;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MarkdownBlock {
	Paragraph(String),
	Heading(usize, String),
	/// In a list, as deep as the item it belongs to.
	Code { language: String, code: String, is_nested: bool },
	Item { depth: usize, marker: String, text: String },
	Quote(String),
	/// The first row is the head; `trailing` are the columns set to the right.
	Table { rows: Vec<Vec<String>>, trailing: Vec<usize> },
	/// A picture in a file of the computer, on a line of its own, and what it is said to show.
	Picture { path: String, text: String },
	Rule,
	/// A formula on lines of its own: its TeX, and all of it as written, marks and all, which is what is copied of it.
	Math { tex: String, source: String },
}

pub fn blocks(text: &str) -> Vec<MarkdownBlock> {
	let cleaned = without_tags(text);
	let mut lines: std::collections::VecDeque<&str> = cleaned.split('\n').collect();
	let mut blocks: Vec<MarkdownBlock> = Vec::new();
	let mut paragraph: Vec<&str> = Vec::new();
	// Where the items of each depth of the running list start.
	let mut indents: Vec<usize> = Vec::new();
	fn flush(paragraph: &mut Vec<&str>, blocks: &mut Vec<MarkdownBlock>) {
		if !paragraph.is_empty() {
			set_apart(&paragraph.join("\n"), blocks);
		}
		paragraph.clear();
	}
	while let Some(line) = lines.pop_front() {
		let trimmed = line.trim_start_matches([' ', '\t']);
		let indent = line.chars().count() - trimmed.chars().count();
		if let Some((tex, source)) = formula_lines(line, &mut lines) {
			flush(&mut paragraph, &mut blocks);
			blocks.push(MarkdownBlock::Math { tex, source });
		} else if let Some(fence) = ["```", "~~~"].into_iter().find(|fence| trimmed.starts_with(fence)) {
			flush(&mut paragraph, &mut blocks);
			let mut code: Vec<&str> = Vec::new();
			// A reply being written has no closing fence yet.
			while let Some(next) = lines.pop_front() {
				if next.trim_start_matches(' ').starts_with(fence) {
					break;
				}
				let spaces = next.len() - next.trim_start_matches(' ').len();
				code.push(&next[spaces.min(indent)..]);
			}
			let language = trimmed.trim_start_matches(['`', '~']).trim().to_owned();
			blocks.push(MarkdownBlock::Code { language, code: code.join("\n"), is_nested: indent > 0 && !indents.is_empty() });
		} else if trimmed.is_empty() {
			flush(&mut paragraph, &mut blocks);
		} else if let Some(level) = heading_level(trimmed) {
			flush(&mut paragraph, &mut blocks);
			blocks.push(MarkdownBlock::Heading(level, trimmed[level + 1..].to_owned()));
		} else if ["---", "***", "___"].contains(&trimmed.trim()) {
			flush(&mut paragraph, &mut blocks);
			blocks.push(MarkdownBlock::Rule);
		} else if let Some(picture) = picture(trimmed) {
			flush(&mut paragraph, &mut blocks);
			blocks.push(picture);
		} else if let Some(quoted) = trimmed.strip_prefix('>') {
			flush(&mut paragraph, &mut blocks);
			let line = quoted.trim_start_matches(' ');
			// `> [!NOTE]` names the kind of the quote.
			if let Some(kind) = line.strip_prefix("[!").and_then(|rest| rest.strip_suffix(']')) {
				blocks.push(MarkdownBlock::Quote(format!("**{}**", capitalized(kind))));
			} else if let Some(MarkdownBlock::Quote(before)) = blocks.last_mut() {
				before.push('\n');
				before.push_str(line);
			} else {
				blocks.push(MarkdownBlock::Quote(line.to_owned()));
			}
		} else if trimmed.starts_with('|') && lines.front().is_some_and(|next| is_divider(next)) {
			flush(&mut paragraph, &mut blocks);
			let mut rows = vec![cells(trimmed)];
			let divider = lines.pop_front().unwrap_or_default();
			let trailing: Vec<usize> =
				cells(divider).iter().enumerate().filter(|(_, cell)| cell.ends_with(':') && !cell.starts_with(':')).map(|(at, _)| at).collect();
			while lines.front().is_some_and(|row| row.trim_start_matches(' ').starts_with('|')) {
				rows.push(cells(lines.pop_front().unwrap_or_default()));
			}
			blocks.push(MarkdownBlock::Table { rows, trailing });
		} else if let Some((marker, rest)) = list_item(trimmed) {
			flush(&mut paragraph, &mut blocks);
			let continues = matches!(blocks.last(), Some(MarkdownBlock::Item { .. }) | Some(MarkdownBlock::Code { is_nested: true, .. }));
			if !continues && indent == 0 {
				indents.clear();
			}
			// Two, three or four spaces: what counts is which item it stands under.
			while indents.last().is_some_and(|last| *last > indent) {
				indents.pop();
			}
			if indents.last() != Some(&indent) {
				indents.push(indent);
			}
			blocks.push(MarkdownBlock::Item { depth: indents.len() - 1, marker, text: rest.to_owned() });
		} else if indent > 0 && paragraph.is_empty() && matches!(blocks.last(), Some(MarkdownBlock::Item { .. })) {
			if let Some(MarkdownBlock::Item { text, .. }) = blocks.last_mut() {
				text.push('\n');
				text.push_str(trimmed);
			}
		} else {
			paragraph.push(trimmed);
		}
	}
	flush(&mut paragraph, &mut blocks);
	blocks
}

/// `![what it shows](/a/chart.png)`, and nothing beside it. One of the web is a link like every other: the app asks no
/// server the reader did not.
fn picture(line: &str) -> Option<MarkdownBlock> {
	let rest = line.trim_end().strip_prefix('!').filter(|rest| rest.starts_with('['))?;
	let (text, address, length) = link_at(rest)?;
	let path = link_target(&address).filter(|_| length == rest.len())?.path;
	(kind_of(&path, None) == Kind::Image).then(|| MarkdownBlock::Picture { path, text: text.to_owned() })
}

fn heading_level(line: &str) -> Option<usize> {
	let level = line.chars().take_while(|c| *c == '#').count();
	((1..=6).contains(&level) && line[level..].starts_with(' ')).then_some(level)
}

fn capitalized(word: &str) -> String {
	let lower = word.to_lowercase();
	let mut chars = lower.chars();
	chars.next().map(|first| first.to_uppercase().chain(chars).collect()).unwrap_or_default()
}

fn list_item(line: &str) -> Option<(String, &str)> {
	let mut chars = line.chars();
	if let Some(bullet) = chars.next()
		&& "-*+".contains(bullet) && line[1..].starts_with(' ') {
			return Some(("•".to_owned(), &line[2..]));
		}
	let digits = line.chars().take_while(char::is_ascii_digit).count();
	if digits == 0 || digits >= 5 || !line[digits..].starts_with(". ") {
		return None;
	}
	Some((format!("{}.", &line[..digits]), &line[digits + 2..]))
}

fn is_divider(line: &str) -> bool {
	line.contains('-') && line.contains('|') && line.chars().all(|c| "|-: \t".contains(c))
}

fn cells(line: &str) -> Vec<String> {
	let mut row = line.trim();
	row = row.strip_prefix('|').unwrap_or(row);
	if row.ends_with('|') && !row.ends_with("\\|") {
		row = &row[..row.len() - 1];
	}
	// A bar in a formula is TeX (`$P(A|B)$`, `$\|x\|$`): cells end at the others, and `\|` is a bar in a cell.
	let (mut cells, mut cell, mut at) = (Vec::new(), String::new(), 0);
	let mut spans = Spans::new(row);
	while at < row.len() {
		let rest = &row[at..];
		if let Some((_, stop)) = spans.at(at, row.len()) {
			cell.push_str(&row[at..stop]);
			at = stop;
		} else if rest.starts_with("\\|") {
			cell.push('|');
			at += 2;
		} else if let Some(length) = escape_at(rest) {
			cell.push_str(&rest[..length]);
			at += length;
		} else if rest.starts_with('|') {
			cells.push(std::mem::take(&mut cell).trim().to_owned());
			at += 1;
		} else {
			let c = rest.chars().next().unwrap_or_default();
			cell.push(c);
			at += c.len_utf8();
		}
	}
	cells.push(cell.trim().to_owned());
	cells
}

/// The lines of a formula that stands alone from `first` on (`$$` or `\[` alone on a line, up to its closing line):
/// its TeX and all of it as written. None where it is not closed yet, or holds nothing; those lines stay where they
/// are, as text.
fn formula_lines(first: &str, lines: &mut std::collections::VecDeque<&str>) -> Option<(String, String)> {
	let alone = |line: &str, mark: &str| {
		let spaces = line.len() - line.trim_start_matches(' ').len();
		spaces <= 3 && line.trim_end_matches([' ', '\t', '\r']).trim_start_matches(' ') == mark
	};
	let closer = if alone(first, "$$") { "$$" } else if alone(first, "\\[") { "\\]" } else { return None };
	// Not past a fence: in a reply being written, a `$$` left open does not reach into a block of code, where `$$` is
	// a shell's own number.
	let fence = |line: &&str| line.trim_start_matches([' ', '\t']).starts_with("```") || line.trim_start_matches([' ', '\t']).starts_with("~~~");
	let end = lines.iter().take_while(|line| !fence(line)).position(|line| alone(line, closer))?;
	let body: Vec<&str> = lines.range(..end).map(|line| line.strip_suffix('\r').unwrap_or(line)).collect();
	let tex = body.join("\n");
	if tex.trim().is_empty() {
		return None;
	}
	let last = lines[end];
	let source = [first.trim_end(), &tex, last.trim_end()].join("\n");
	lines.drain(..=end);
	Some((tex, source))
}

/// A paragraph, with each formula written in it to stand on its own (`$$…$$`, `\[…\]`) set apart as a block of its
/// own between the words before and after it.
fn set_apart(paragraph: &str, blocks: &mut Vec<MarkdownBlock>) {
	let mut from = 0;
	for (at, formula, end) in formulas(paragraph) {
		if !formula.display {
			continue;
		}
		let before = paragraph[from..at].trim();
		if !before.is_empty() {
			blocks.push(MarkdownBlock::Paragraph(before.to_owned()));
		}
		blocks.push(MarkdownBlock::Math { tex: formula.tex, source: paragraph[at..end].to_owned() });
		from = end;
	}
	let after = paragraph[from..].trim();
	if !after.is_empty() {
		blocks.push(MarkdownBlock::Paragraph(if from == 0 { paragraph.to_owned() } else { after.to_owned() }));
	}
}

/// A formula in TeX, as a model writes it between `$…$`, `$$…$$`, `\(…\)` or `\[…\]`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Formula {
	/// What stands between the marks, as it is written.
	pub tex: String,
	/// Written to stand on a line of its own: `$$…$$` or `\[…\]`.
	pub display: bool,
}

/// The formulas of a text in their order, each with where it starts and ends, as the line's own runs find them: code
/// and escaped marks hold none.
fn formulas(text: &str) -> Vec<(usize, Formula, usize)> {
	let mut found = Vec::new();
	let mut spans = Spans::new(text);
	let mut at = 0;
	while at < text.len() {
		let rest = &text[at..];
		if let Some((formula, stop)) = spans.at(at, text.len()) {
			found.push((at, formula, stop));
			at = stop;
		} else if let Some(length) = escape_at(rest).or_else(|| code_or_ticks(rest)) {
			at += length;
		} else {
			at += rest.chars().next().map_or(1, char::len_utf8);
		}
	}
	found
}

/// `\` and the mark it stands for as itself at the start of `rest`: how long the two are.
fn escape_at(rest: &str) -> Option<usize> {
	let next = rest.strip_prefix('\\')?.chars().next().filter(char::is_ascii_punctuation)?;
	Some(1 + next.len_utf8())
}

/// Code at the start of `rest`, between runs of exactly as many backticks: how long it is with them.
fn code_at(rest: &str) -> Option<usize> {
	let ticks = backticks(rest);
	if ticks == 0 {
		return None;
	}
	let mut at = ticks;
	while let Some(found) = rest[at..].find('`') {
		let start = at + found;
		let run = backticks(&rest[start..]);
		if run == ticks {
			return Some(start + run);
		}
		at = start + run;
	}
	None
}

/// How many backticks `rest` starts with.
fn backticks(rest: &str) -> usize {
	rest.bytes().take_while(|byte| *byte == b'`').count()
}

/// Code at the start of `rest`, or the run of backticks it starts with where no run of its length closes it, which is
/// text, all of it: how long either is.
fn code_or_ticks(rest: &str) -> Option<usize> {
	code_at(rest).or_else(|| Some(backticks(rest)).filter(|ticks| *ticks > 0))
}

/// A formula's marks: `$…$`, `$$…$$`, `\(…\)`, `\[…\]`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Mark {
	Dollar,
	Dollars,
	Paren,
	Bracket,
}

impl Mark {
	/// The mark that opens at the start of `rest`: `$$` before a single `$`.
	fn at(rest: &str) -> Option<Mark> {
		let bytes = rest.as_bytes();
		match (bytes.first()?, bytes.get(1)) {
			(b'$', Some(b'$')) => Some(Mark::Dollars),
			(b'$', _) => Some(Mark::Dollar),
			(b'\\', Some(b'(')) => Some(Mark::Paren),
			(b'\\', Some(b'[')) => Some(Mark::Bracket),
			_ => None,
		}
	}

	fn opener(self) -> &'static str {
		match self {
			Mark::Dollar => "$",
			Mark::Dollars => "$$",
			Mark::Paren => "\\(",
			Mark::Bracket => "\\[",
		}
	}

	fn closer(self) -> &'static str {
		match self {
			Mark::Dollar => "$",
			Mark::Dollars => "$$",
			Mark::Paren => "\\)",
			Mark::Bracket => "\\]",
		}
	}
}

/// The formulas of one text, found as `pi-utils/math-delimiters` finds them (`MathSpans`): a text being read from its
/// start, with the escapes before each place read already. A scan for a closer answers for every opener of its kind that
/// it passed, which meets the same closer or none, so asking at every opener of a text reads it once, also a line of
/// prices (`$5,$10,…`) or of openers never closed.
pub(crate) struct Spans<'a> {
	text: &'a str,
	/// The last `$` a scan ran from, where it stopped, the `$` it closed at, and the last byte before that closer that is
	/// not white.
	dollar: Option<(usize, usize, Option<usize>, usize)>,
	/// For `$$`, `\(` and `\[`: the start of the body the last search ran from, and the closer it found.
	searched: [Option<(usize, Option<usize>)>; 3],
	/// Where the text's backticks stand, once asked for: whether a body holds one is looked up, not read again for each
	/// opener that meets the same closer.
	ticks: Option<Vec<usize>>,
}

impl<'a> Spans<'a> {
	pub(crate) fn new(text: &'a str) -> Spans<'a> {
		Spans { text, dollar: None, searched: [None; 3], ticks: None }
	}

	/// The span whose mark opens at `at` and closes by `end`: its mark, its body, and where it ends. What holds nothing
	/// but spaces between `$$` is none; `\(\)` and `\[\]` are.
	fn span(&mut self, at: usize, end: usize) -> Option<(Mark, &'a str, usize)> {
		let mark = Mark::at(&self.text[at..])?;
		let from = at + mark.opener().len();
		let close = match mark {
			Mark::Dollar => self.dollar_closer(at)?,
			Mark::Dollars => self.closer(0, mark, from)?,
			Mark::Paren => self.closer(1, mark, from)?,
			Mark::Bracket => self.closer(2, mark, from)?,
		};
		let stop = close + mark.closer().len();
		let body = &self.text[from..close];
		(stop <= end && !(mark == Mark::Dollars && body.trim().is_empty())).then_some((mark, body, stop))
	}

	/// The formula that opens at `at` and closes by `end`, and where it ends. What holds a backtick is prose that only
	/// looks like TeX, as the web pages of omp read it.
	pub(crate) fn at(&mut self, at: usize, end: usize) -> Option<(Formula, usize)> {
		let (mark, body, stop) = self.span(at, end)?;
		let from = at + mark.opener().len();
		let ticks = self.ticks.get_or_insert_with(|| self.text.match_indices('`').map(|(at, _)| at).collect());
		let ticked = ticks.get(ticks.partition_point(|tick| *tick < from)).is_some_and(|tick| *tick < from + body.len());
		(!ticked).then(|| (Formula { tex: body.to_owned(), display: matches!(mark, Mark::Dollars | Mark::Bracket) }, stop))
	}

	/// The `$` that closes the `$` at `open`, as money and a shell's variables do not: it is followed by something other
	/// than a space, the closer has none before it and no digit after it (`$5 and $10`), and the two stand in one line.
	fn dollar_closer(&mut self, open: usize) -> Option<usize> {
		if let Some((from, stop, close, solid)) = self.dollar
			&& from < open
			&& open < stop
		{
			// That scan passed this `$` and went on from the byte after it, where this one's starts.
			return close.filter(|_| dollar_opens(self.text, open) && solid > open);
		}
		let (close, stop) = scan_dollar(self.text, open);
		let solid = close.map_or(0, |close| self.text[..close].trim_end().len().saturating_sub(1));
		self.dollar = Some((open, stop, close, solid));
		close
	}

	/// The closer of `mark` from `from` on, the start of its body, that no backslash escapes: in `\(a \\) b\)` the `\\`
	/// is a break of a TeX row, and the span closes at the last `\)`.
	fn closer(&mut self, kind: usize, mark: Mark, from: usize) -> Option<usize> {
		// The backslashes before a closer never reach back past the opener: every later body start up to the closer
		// found finds that same closer, or none where none was found.
		if let Some((searched, found)) = self.searched[kind]
			&& searched <= from
			&& found.is_none_or(|found| from <= found)
		{
			return found;
		}
		let closer = mark.closer();
		let mut at = from;
		let found = loop {
			let Some(next) = self.text[at..].find(closer) else { break None };
			let place = at + next;
			let backslashes = self.text[from..place].bytes().rev().take_while(|byte| *byte == b'\\').count();
			if backslashes % 2 == 0 {
				break Some(place);
			}
			at = place + 1;
		};
		self.searched[kind] = Some((from, found));
		found
	}
}

/// Whether the `$` at `open` can open a span: something other than a space, a tab, a line's end or `$` follows it.
fn dollar_opens(text: &str, open: usize) -> bool {
	!matches!(text.as_bytes().get(open + 1), None | Some(b' ' | b'\t' | b'\n' | b'$'))
}

/// The `$` that closes a span opened at `open`, and where the scan stopped: at that `$`, or where it ruled a closer
/// out. Pandoc's rules against money: no white after the opener or before the closer, no digit after the closer, one
/// line; `\$` is a dollar. And against a shell's variables (`$HOME/$USER`, `$PATH:$HOME`, `$HOME/${USER}`): a `$`
/// before a letter, `_` or `{` closes only after a letter, a digit or a closing bracket, as `$n$th` does.
fn scan_dollar(text: &str, open: usize) -> (Option<usize>, usize) {
	if !dollar_opens(text, open) {
		return (None, open + 1);
	}
	let bytes = text.as_bytes();
	let mut at = open + 1;
	while at < bytes.len() {
		match bytes[at] {
			b'\\' => at += 1,
			b'\n' => return (None, at),
			b'$' => {
				let (before, after) = (bytes[at - 1], bytes.get(at + 1).copied());
				if matches!(before, b' ' | b'\t') {
					return (None, at);
				}
				let names = after.is_some_and(|after| after.is_ascii_alphabetic() || after == b'_' || after == b'{');
				let ends = text[..at].chars().next_back().is_some_and(|before| before.is_alphanumeric() || matches!(before, ')' | ']' | '}'));
				if !after.is_some_and(|after| after.is_ascii_digit()) && (!names || ends) {
					let solid = !text[open + 1..at].trim().is_empty();
					return (solid.then_some(at), at);
				}
			}
			_ => {}
		}
		at += 1;
	}
	(None, bytes.len())
}

/// How a run of text within a line is set.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Style {
	pub strong: bool,
	pub emphasis: bool,
	pub code: bool,
	pub strike: bool,
	/// Where it leads: a web or mail address.
	pub link: Option<String>,
	/// The file it names on the computer.
	pub file: Option<Named>,
	/// A formula: the run's text is all of it as written, marks and all.
	pub math: Option<Formula>,
}

/// A file a text names, and where in it: a link names one for sure ([`link_target`]); code written as a file's name
/// ([`code_target`]) may name none, and opens once the computer says it is there.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Named {
	pub target: Target,
	pub is_link: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Run {
	pub text: String,
	pub style: Style,
}

/// The runs of one line of Markdown: emphasis, code, links, addresses written as they are, and formulas.
pub fn inline(text: &str) -> Vec<Run> {
	let mut runs = Vec::new();
	parse_inline(text, &Style::default(), &mut runs);
	let mut linked = Vec::with_capacity(runs.len());
	for run in runs {
		if run.style.code || run.style.link.is_some() || run.style.math.is_some() || !run.text.contains("://") {
			push(&mut linked, run.text, run.style);
		} else {
			bare_links(run, &mut linked);
		}
	}
	linked
}

fn push(runs: &mut Vec<Run>, text: String, style: Style) {
	if text.is_empty() {
		return;
	}
	match runs.last_mut() {
		// Two formulas side by side stay two.
		Some(last) if last.style == style && style.math.is_none() => last.text.push_str(&text),
		_ => runs.push(Run { text, style }),
	}
}

fn parse_inline(text: &str, style: &Style, runs: &mut Vec<Run>) {
	let mut plain = String::new();
	let mut spans = Spans::new(text);
	let mut at = 0;
	while at < text.len() {
		let rest = &text[at..];
		let c = rest.chars().next().unwrap_or_default();
		if let Some((formula, stop)) = spans.at(at, text.len()) {
			push(runs, std::mem::take(&mut plain), style.clone());
			push(runs, text[at..stop].to_owned(), Style { math: Some(formula), ..style.clone() });
			at = stop;
			continue;
		}
		if c == '\\'
			&& let Some(next) = rest[1..].chars().next().filter(|next| next.is_ascii_punctuation()) {
				plain.push(next);
				at += 1 + next.len_utf8();
				continue;
			}
		if c == '`' {
			let ticks = backticks(rest);
			let Some(length) = code_at(rest) else {
				// No run of its length closes it: all of it is text.
				plain.push_str(&rest[..ticks]);
				at += ticks;
				continue;
			};
			push(runs, std::mem::take(&mut plain), style.clone());
			let code = &rest[ticks..length - ticks];
			let code = if code.len() > 2 && code.starts_with(' ') && code.ends_with(' ') { &code[1..code.len() - 1] } else { code };
			let file = style.file.clone().or_else(|| code_target(code).map(|target| Named { target, is_link: false }));
			push(runs, code.to_owned(), Style { code: true, file, ..style.clone() });
			at += length;
			continue;
		}
		if c == '['
			&& let Some((label, url, length)) = link_at(rest) {
				push(runs, std::mem::take(&mut plain), style.clone());
				let opens = is_web(&url);
				let file = if opens { None } else { link_target(&url).map(|target| Named { target, is_link: true }) };
				let inner = Style { link: opens.then_some(url), file: file.or_else(|| style.file.clone()), ..style.clone() };
				parse_inline(label, &inner, runs);
				at += length;
				continue;
			}
		if c == '<'
			&& let Some(end) = rest.find('>') {
				let inside = &rest[1..end];
				if (inside.starts_with("http://") || inside.starts_with("https://")) && !inside.contains(char::is_whitespace) {
					push(runs, std::mem::take(&mut plain), style.clone());
					push(runs, inside.to_owned(), Style { link: Some(inside.to_owned()), ..style.clone() });
					at += end + 1;
					continue;
				}
			}
		if let Some((marker, change)) = delimiter(rest, text, at)
			&& let Some(end) = closing(&rest[marker.len()..], marker) {
				let inner_text = &rest[marker.len()..marker.len() + end];
				if !inner_text.is_empty() && !inner_text.starts_with(char::is_whitespace) && !inner_text.ends_with(char::is_whitespace) {
					push(runs, std::mem::take(&mut plain), style.clone());
					let mut inner = style.clone();
					change(&mut inner);
					parse_inline(inner_text, &inner, runs);
					at += marker.len() * 2 + end;
					continue;
				}
			}
		plain.push(c);
		at += c.len_utf8();
	}
	push(runs, plain, style.clone());
}

type Change = fn(&mut Style);

/// An opening mark of emphasis at the start of `rest`; `_` only at the start of a word.
fn delimiter<'a>(rest: &'a str, text: &str, at: usize) -> Option<(&'a str, Change)> {
	let strong: Change = |style| style.strong = true;
	let emphasis: Change = |style| style.emphasis = true;
	let strike: Change = |style| style.strike = true;
	if rest.starts_with("**") {
		return Some((&rest[..2], strong));
	}
	if rest.starts_with("~~") {
		return Some((&rest[..2], strike));
	}
	// As CommonMark opens emphasis: a `*` where the run is left-flanking, a `_` also not within a word.
	let marker = if rest.starts_with("**") || rest.starts_with("__") { &rest[..2] } else if rest.starts_with(['*', '_']) { &rest[..1] } else { return None };
	let (before, after) = (text[..at].chars().next_back(), rest[marker.len()..].chars().next());
	let opens = if marker.starts_with('*') { left_flanking(before, after) } else { left_flanking(before, after) && (!right_flanking(before, after) || before.is_some_and(is_punctuation)) };
	opens.then_some((marker, if marker.len() == 2 { strong } else { emphasis }))
}

/// Punctuation as CommonMark counts it: of ASCII, and every other mark that is no letter, digit or space.
fn is_punctuation(c: char) -> bool {
	c.is_ascii_punctuation() || (!c.is_ascii() && !c.is_alphanumeric() && !c.is_whitespace())
}

/// A run of `*` or `_` between `before` and `after` that can open emphasis: no space after it, and after it no mark
/// unless a space or a mark stands before it.
fn left_flanking(before: Option<char>, after: Option<char>) -> bool {
	after.is_some_and(|after| !after.is_whitespace() && (!is_punctuation(after) || before.is_none_or(|before| before.is_whitespace() || is_punctuation(before))))
}

/// One that can close it: the same, the other way round.
fn right_flanking(before: Option<char>, after: Option<char>) -> bool {
	left_flanking(after, before)
}

/// Where the mark that closes `marker` stands in `rest`, skipping code, formulas and escaped marks.
fn closing(rest: &str, marker: &str) -> Option<usize> {
	let mut spans = Spans::new(rest);
	let mut at = 0;
	while at < rest.len() {
		let tail = &rest[at..];
		if let Some(length) = code_or_ticks(tail) {
			at += length;
			continue;
		}
		if let Some((_, stop)) = spans.at(at, rest.len()) {
			at = stop;
			continue;
		}
		if let Some(length) = escape_at(tail) {
			at += length;
			continue;
		}
		if let Some(after) = tail.strip_prefix(marker) {
			let mark = &marker[..1];
			// `**a*b**`: a single mark followed by another of its kind is part of the longer one; `***` closes `**`
			// with its last two.
			if after.starts_with(mark) {
				at += if marker.len() == 1 { 2 } else { 1 };
				continue;
			}
			let (before, next) = (rest[..at].chars().next_back(), after.chars().next());
			let closes = if mark == "*" { right_flanking(before, next) } else { right_flanking(before, next) && (!left_flanking(before, next) || next.is_some_and(is_punctuation)) };
			if closes && at > 0 {
				return Some(at);
			}
		}
		at += tail.chars().next().map_or(1, char::len_utf8);
	}
	None
}

/// Whether a link's destination is of the web or of mail, by its scheme (`http.rs` is a file).
fn is_web(url: &str) -> bool {
	["http://", "https://", "mailto:"].iter().any(|scheme| url.get(..scheme.len()).is_some_and(|start| start.eq_ignore_ascii_case(scheme)))
}

/// `[label](destination "title")` at the start of `text`, as CommonMark reads it: the label, the destination with its
/// escapes read, and how long it all is. A destination is written in `<…>`, spaces and all, or without spaces, its
/// parentheses in pairs (`https://en.wikipedia.org/wiki/Function_(mathematics)`); a title after it is left out.
fn link_at(text: &str) -> Option<(&str, String, usize)> {
	let close = label_end(text)?;
	let mut at = close + 1;
	let rest = text[at..].strip_prefix('(')?;
	at += 1 + (rest.len() - skip_space(rest).len());
	let (url, length) = if text[at..].starts_with('<') { angled(&text[at..])? } else { bare_destination(&text[at..])? };
	at += length;
	let spaced = text.len() - skip_space(&text[at..]).len();
	if spaced > at {
		at = title_end(&text[spaced..]).map_or(spaced, |length| spaced + length);
		at = text.len() - skip_space(&text[at..]).len();
	}
	text[at..].starts_with(')').then(|| (&text[1..close], url, at + 1))
}

/// Where the `]` that closes the label opened at the start of `text` stands: brackets in pairs, escaped ones and those
/// in code not counted.
fn label_end(text: &str) -> Option<usize> {
	let mut depth = 0;
	let mut at = 0;
	while at < text.len() {
		let rest = &text[at..];
		if let Some(length) = escape_at(rest).or_else(|| code_or_ticks(rest)) {
			at += length;
			continue;
		}
		match rest.as_bytes()[0] {
			b'[' => depth += 1,
			b']' => {
				depth -= 1;
				if depth == 0 {
					return Some(at);
				}
			}
			_ => {}
		}
		at += rest.chars().next().map_or(1, char::len_utf8);
	}
	None
}

/// Spaces and tabs, and one line's end among them, at the start of `text` left out.
fn skip_space(text: &str) -> &str {
	let rest = text.trim_start_matches([' ', '\t']);
	rest.strip_prefix('\n').map_or(rest, |rest| rest.trim_start_matches([' ', '\t']))
}

/// A destination in `<…>` at the start of `text`: what it holds, escapes read, and how long it is with its marks.
fn angled(text: &str) -> Option<(String, usize)> {
	let mut url = String::new();
	let mut chars = text.char_indices().skip(1);
	while let Some((at, c)) = chars.next() {
		match c {
			'>' => return Some((url, at + 1)),
			'<' | '\n' => return None,
			'\\' if text[at + 1..].starts_with(|next: char| next.is_ascii_punctuation()) => url.push(chars.next()?.1),
			_ => url.push(c),
		}
	}
	None
}

/// A destination without spaces at the start of `text`, its parentheses in pairs: escapes read, and how long it is.
fn bare_destination(text: &str) -> Option<(String, usize)> {
	let mut url = String::new();
	let mut depth = 0usize;
	let mut chars = text.char_indices().peekable();
	while let Some(&(at, c)) = chars.peek() {
		match c {
			c if c.is_whitespace() || c.is_control() => return (depth == 0).then_some((url, at)),
			'(' => depth += 1,
			')' if depth == 0 => return Some((url, at)),
			')' => depth -= 1,
			'\\' if text[at + 1..].starts_with(|next: char| next.is_ascii_punctuation()) => {
				chars.next();
				url.push(chars.next()?.1);
				continue;
			}
			_ => {}
		}
		url.push(c);
		chars.next();
	}
	None
}

/// A link's title at the start of `text` (`"…"`, `'…'` or `(…)`): how long it is.
fn title_end(text: &str) -> Option<usize> {
	let close = match text.chars().next()? {
		'"' => '"',
		'\'' => '\'',
		'(' => ')',
		_ => return None,
	};
	let mut chars = text.char_indices().skip(1);
	while let Some((at, c)) = chars.next() {
		if c == '\\' {
			chars.next();
		} else if c == close {
			return Some(at + 1);
		}
	}
	None
}

/// Addresses written as they are, in a run without links.
fn bare_links(run: Run, out: &mut Vec<Run>) {
	let text = &run.text;
	let mut at = 0;
	while let Some(found) = ["https://", "http://"].iter().filter_map(|scheme| text[at..].find(scheme)).min() {
		let start = at + found;
		let tail = &text[start..];
		let mut end = tail.find(|c: char| c.is_whitespace() || "<>\"'`".contains(c)).unwrap_or(tail.len());
		// What ends a sentence is not part of the address.
		while end > 0 && tail[..end].ends_with(['.', ',', ';', ':', '!', '?', ')', ']']) {
			let trimmed = tail[..end].chars().next_back().unwrap_or(' ');
			if trimmed == ')' && tail[..end].matches('(').count() >= tail[..end].matches(')').count() {
				break;
			}
			end -= trimmed.len_utf8();
		}
		push(out, text[at..start].to_owned(), run.style.clone());
		let url = &tail[..end];
		push(out, url.to_owned(), Style { link: Some(url.to_owned()), ..run.style.clone() });
		at = start + end.max(1);
	}
	push(out, text[at..].to_owned(), run.style.clone());
}

#[cfg(test)]
mod tests {
	use super::*;
	use MarkdownBlock::*;

	#[test]
	fn reads_markdown_while_it_is_still_being_written() {
		let text = "## Plan\nTwo *steps*:\n- first\n  goes on\n  1. nested\n\n| a | b |\n|---|:-:|\n| 1 | 2 |\n\n```swift\nlet x = 1";
		assert_eq!(
			blocks(text),
			vec![
				Heading(2, "Plan".into()),
				Paragraph("Two *steps*:".into()),
				Item { depth: 0, marker: "•".into(), text: "first\ngoes on".into() },
				Item { depth: 1, marker: "1.".into(), text: "nested".into() },
				Table { rows: vec![vec!["a".into(), "b".into()], vec!["1".into(), "2".into()]], trailing: vec![] },
				Code { language: "swift".into(), code: "let x = 1".into(), is_nested: false },
			]
		);
		let table = "1. One\n   ```sh\n   ls\n   ```\n   - deeper\n2. Two\n\n> [!NOTE]\n> Mind\n> this\n\n| Name | Count |\n| --- | ---: |\n| `a \\| b` | 12<br>13 |";
		assert_eq!(
			blocks(table),
			vec![
				Item { depth: 0, marker: "1.".into(), text: "One".into() },
				Code { language: "sh".into(), code: "ls".into(), is_nested: true },
				Item { depth: 1, marker: "•".into(), text: "deeper".into() },
				Item { depth: 0, marker: "2.".into(), text: "Two".into() },
				Quote("**Note**\nMind\nthis".into()),
				Table { rows: vec![vec!["Name".into(), "Count".into()], vec!["`a | b`".into(), "12 \u{2028}13".into()]], trailing: vec![1] },
			]
		);
	}

	fn shown(runs: &[Run]) -> Vec<String> {
		runs.iter()
			.map(|run| {
				let mut marks = String::new();
				if run.style.strong {
					marks.push('b');
				}
				if run.style.emphasis {
					marks.push('i');
				}
				if run.style.code {
					marks.push('c');
				}
				if run.style.strike {
					marks.push('s');
				}
				if let Some(link) = &run.style.link {
					marks.push_str(&format!("@{link}"));
				}
				if let Some(file) = &run.style.file {
					marks.push_str(&format!("#{}{}", file.target.label(), if file.is_link { "" } else { "?" }));
				}
				if let Some(formula) = &run.style.math {
					marks.push_str(&format!("{}[{}]", if formula.display { "M" } else { "m" }, formula.tex));
				}
				if marks.is_empty() { run.text.clone() } else { format!("{}={marks}", run.text) }
			})
			.collect()
	}

	/// What an agent wrote of a gate in a model (the formulas of a real reply, with neutral names).
	const GATE: &str = r"$$\gamma_k = \sigma\!\left(\frac{\mathrm{RMSNorm}(z_{\text{in}})^\top w_{\text{in}}(\tau_k) + \dots}{\sqrt{d}} + b(\tau_k)\right), \qquad z_{\text{new}} = z_{\text{in}} + \gamma_k\,\Delta$$";

	#[test]
	fn a_reply_keeps_its_formulas_as_they_are_written() {
		let reply = format!("For each $k \\ge 2$ the step is $\\Delta = z_{{\\text{{cand}}}} - z_{{\\text{{in}}}}$, and the gate\n{GATE}\nmixes it in.");
		let found = blocks(&reply);
		let tex = &GATE[2..GATE.len() - 2];
		assert_eq!(
			found,
			vec![
				Paragraph("For each $k \\ge 2$ the step is $\\Delta = z_{\\text{cand}} - z_{\\text{in}}$, and the gate".into()),
				Math { tex: tex.into(), source: GATE.into() },
				Paragraph("mixes it in.".into()),
			]
		);
		// The backslashes before marks (`\!`, `\,`) are TeX there, not escapes of Markdown.
		assert!(tex.contains(r"\sigma\!\left(") && tex.contains(r"\gamma_k\,\Delta"));
		let Paragraph(first) = &found[0] else { unreachable!() };
		assert_eq!(
			shown(&inline(first)),
			vec![
				"For each ",
				r"$k \ge 2$=m[k \ge 2]",
				" the step is ",
				r"$\Delta = z_{\text{cand}} - z_{\text{in}}$=m[\Delta = z_{\text{cand}} - z_{\text{in}}]",
				", and the gate"
			]
		);
		// On lines of its own, a blank line and all; `\[…\]` as well.
		assert_eq!(blocks("Two rows:\n\n  $$\na & b \\\\\n\nc & d\n  $$\nafter"), vec![
			Paragraph("Two rows:".into()),
			Math { tex: "a & b \\\\\n\nc & d".into(), source: "  $$\na & b \\\\\n\nc & d\n  $$".into() },
			Paragraph("after".into()),
		]);
		assert_eq!(blocks("\\[\nx^2\n\\]"), vec![Math { tex: "x^2".into(), source: "\\[\nx^2\n\\]".into() }]);
		// In a list, a quote and a table, in the line.
		assert_eq!(shown(&inline("each \\(x_i\\) and \\[y\\]")), vec!["each ", "\\(x_i\\)=m[x_i]", " and ", "\\[y\\]=M[y]"]);
		let Table { rows, .. } = &blocks("| a | b |\n|---|---|\n| $x^2$ | $0 < p < 1$ and $q > 0$ |")[0] else { unreachable!() };
		assert_eq!(shown(&inline(&rows[1][1])), vec!["$0 < p < 1$=m[0 < p < 1]", " and ", "$q > 0$=m[q > 0]"]);
	}

	/// The cases `pi-utils/math-delimiters` runs over too: the apps' core and omp's terminal find the same formulas.
	#[test]
	fn finds_the_formulas_omps_terminal_finds() {
		let cases: Vec<serde_json::Value> = serde_json::from_str(include_str!("../../../packages/utils/test/fixtures/math-spans.json")).expect("the cases");
		for case in cases {
			let source = case["source"].as_str().expect("a source");
			let wanted: Vec<(String, String)> = serde_json::from_value(case["spans"].clone()).expect("spans");
			let (mut spans, mut found, mut at) = (Spans::new(source), Vec::new(), 0);
			while at < source.len() {
				if let Some((mark, body, stop)) = spans.span(at, source.len()) {
					found.push((mark.opener().to_owned(), body.to_owned()));
					at = stop;
				} else {
					at += escape_at(&source[at..]).unwrap_or_else(|| source[at..].chars().next().map_or(1, char::len_utf8));
				}
			}
			assert_eq!(found, wanted, "{source}");
		}
	}

	#[test]
	fn what_only_looks_like_a_formula_stays_text() {
		// Money, a shell's variable, an escaped mark, code.
		assert_eq!(shown(&inline("It costs $5 and $10, or $20 and $30 total")), vec!["It costs $5 and $10, or $20 and $30 total"]);
		assert_eq!(shown(&inline("echo $HOME and $PATH")), vec!["echo $HOME and $PATH"]);
		assert_eq!(shown(&inline("\\$x$ and \\\\(y\\)")), vec!["$x$ and \\(y)"]);
		assert_eq!(shown(&inline("run `echo $a$` and $ x$")), vec!["run ", "echo $a$=c", " and $ x$"]);
		assert_eq!(shown(&inline("$x `y` z$")), vec!["$x ", "y=c", " z$"]);
		// A reply being written: what is not closed yet is text, and becomes a formula once it is.
		assert_eq!(shown(&inline("so $E = mc^")), vec!["so $E = mc^"]);
		assert_eq!(blocks("The gate:\n$$\n\\gamma_k = \\sigma"), vec![Paragraph("The gate:\n$$\n\\gamma_k = \\sigma".into())]);
		assert_eq!(blocks("The gate:\n$$\n\\gamma_k = \\sigma\n$$"), vec![Paragraph("The gate:".into()), Math { tex: "\\gamma_k = \\sigma".into(), source: "$$\n\\gamma_k = \\sigma\n$$".into() }]);
	}

	#[test]
	fn links_are_read_as_commonmark_reads_them() {
		// Parentheses in pairs, a destination with spaces in `<…>`, titles.
		assert_eq!(shown(&inline("see [Function](https://en.wikipedia.org/wiki/Function_(mathematics)) now")), vec![
			"see ",
			"Function=@https://en.wikipedia.org/wiki/Function_(mathematics)",
			" now"
		]);
		assert_eq!(shown(&inline("[Report](</tmp/My Report.pdf>), [a](src/a.rs \"the file\")")), vec!["Report=#/tmp/My Report.pdf", ", ", "a=#src/a.rs"]);
		// A website by its scheme: `http.rs` is a file.
		assert_eq!(shown(&inline("[source](http.rs) and [mail](MAILTO:a@b.org)")), vec!["source=#http.rs", " and ", "mail=@MAILTO:a@b.org"]);
		assert_eq!(shown(&inline("[docs](https://x.org/a 'The docs') and [b](<https://x.org/b> (B))")), vec!["docs=@https://x.org/a", " and ", "b=@https://x.org/b"]);
		assert_eq!(shown(&inline("[a \\] b](https://x.org/(c)) and [not](a link")), vec!["a ] b=@https://x.org/(c)", " and [not](a link"]);
		// A formula in a link's words leads where they lead.
		assert_eq!(shown(&inline("[\\(x\\)](https://example.org/) and [$y$](src/a.rs)")), vec![
			"\\(x\\)=@https://example.org/m[x]",
			" and ",
			"$y$=#src/a.rsm[y]"
		]);
		assert_eq!(blocks("![the chart](<charts/loss (week).png> \"Loss\")"), vec![Picture { path: "charts/loss (week).png".into(), text: "the chart".into() }]);
	}

	#[test]
	fn a_shell_a_fence_and_a_table_keep_their_dollars_and_bars() {
		// A shell's variables and paths.
		assert_eq!(shown(&inline("Open $HOME/$USER/config, or $PATH:$HOME and $OUT/result_$N.csv")), vec!["Open $HOME/$USER/config, or $PATH:$HOME and $OUT/result_$N.csv"]);
		assert_eq!(shown(&inline("Open $HOME/${USER}/config")), vec!["Open $HOME/${USER}/config"]);
		assert_eq!(shown(&inline("the $n$th and $x_i$s")), vec!["the ", "$n$=m[n]", "th and ", "$x_i$=m[x_i]", "s"]);
		// A `$$` left open in a reply being written does not reach into a fence, where `$$` is a shell's own number.
		assert_eq!(blocks("$$\nnot closed yet\n```sh\necho $$\n```"), vec![
			Paragraph("$$\nnot closed yet".into()),
			Code { language: "sh".into(), code: "echo $$".into(), is_nested: false },
		]);
		// A bar in a formula is TeX; `\|` elsewhere is a bar in a cell.
		let Table { rows, .. } = &blocks("| a | b | c |\n|---|---|---|\n| $P(A|B)$ | $\\|x\\|$ | a \\| b |")[0] else { unreachable!() };
		assert_eq!(rows[1], vec!["$P(A|B)$", "$\\|x\\|$", "a | b"]);
		// A line of prices is read once, not once for each of its dollars, also where it ends in code whose dollar looks
		// like a closer.
		let prices = "$5,".repeat(100_000);
		let start = std::time::Instant::now();
		assert_eq!(shown(&inline(&prices)), vec![prices.clone()]);
		assert_eq!(blocks(&format!("<br>{prices}")).len(), 1);
		assert_eq!(shown(&inline(&format!("{prices} `a$b`"))), vec![format!("{prices} "), "a$b=c".to_owned()]);
		assert!(start.elapsed() < std::time::Duration::from_secs(1), "{:?}", start.elapsed());
	}

	#[test]
	fn a_formula_is_never_read_for_emphasis_links_or_files() {
		assert_eq!(shown(&inline("*where $a*b$ holds*")), vec!["where =i", "$a*b$=im[a*b]", " holds=i"]);
		assert_eq!(shown(&inline("$a_1$ and $b_2$, $[x](y)$ at $\\text{https://x.org/src/a.rs}$")), vec![
			"$a_1$=m[a_1]",
			" and ",
			"$b_2$=m[b_2]",
			", ",
			"$[x](y)$=m[[x](y)]",
			" at ",
			"$\\text{https://x.org/src/a.rs}$=m[\\text{https://x.org/src/a.rs}]",
		]);
		// Two side by side are two.
		assert_eq!(shown(&inline("$a$$a$")), vec!["$a$=m[a]", "$a$=m[a]"]);
		// An escaped mark closes no emphasis.
		assert_eq!(shown(&inline("*a \\* b*")), vec!["a * b=i"]);
	}

	#[test]
	fn a_picture_of_the_computer_has_a_line_of_its_own() {
		let shown = blocks("Look:\n![The loss, by step](file:///w/loss%20a.png)\nIt falls. ![inline](a.png) stays.\n\n![](https://x.org/a.png)\n![notes](notes.md)\n![](plots/b.webp) \n!\u{6ce8}\u{610f} [\u{56f3}](plot.png)");
		let picture = |path: &str, text: &str| MarkdownBlock::Picture { path: path.into(), text: text.into() };
		assert_eq!(
			shown,
			vec![
				MarkdownBlock::Paragraph("Look:".into()),
				picture("/w/loss a.png", "The loss, by step"),
				MarkdownBlock::Paragraph("It falls. ![inline](a.png) stays.".into()),
				MarkdownBlock::Paragraph("![](https://x.org/a.png)\n![notes](notes.md)".into()),
				picture("plots/b.webp", ""),
				MarkdownBlock::Paragraph("!\u{6ce8}\u{610f} [\u{56f3}](plot.png)".into()),
			]
		);
	}

	#[test]
	fn sets_emphasis_code_and_links_within_a_line() {
		assert_eq!(shown(&inline("a **bold *both*** and `co*de` x")), vec!["a ", "bold =b", "both=bi", " and ", "co*de=c", " x"]);
		assert_eq!(shown(&inline("snake_case_name and _it_")), vec!["snake_case_name and ", "it=i"]);
		assert_eq!(shown(&inline("see [docs](https://x.org/a) or [file](src/a.ts)")), vec!["see ", "docs=@https://x.org/a", " or ", "file=#src/a.ts"]);
		// Code written as a file's name opens it; code of a program does not.
		assert_eq!(shown(&inline("in `src/a.ts:3`, not `x.map`")), vec!["in ", "src/a.ts:3=c#src/a.ts:3?", ", not ", "x.map=c"]);
		assert_eq!(shown(&inline("at https://x.org/a_(b). Done")), vec!["at ", "https://x.org/a_(b)=@https://x.org/a_(b)", ". Done"]);
		assert_eq!(shown(&inline("2 * 3 * 4 and **open")), vec!["2 * 3 * 4 and **open"]);
		assert_eq!(shown(&inline("~~gone~~ \\*kept\\*")), vec!["gone=s", " *kept*"]);
		// As CommonMark reads them: code closes at a run of exactly as many backticks, and a `*` after a word and before
		// a mark opens nothing.
		assert_eq!(shown(&inline("a ``` mark and `` x")), vec!["a ``` mark and `` x"]);
		assert_eq!(shown(&inline("in-band ` ```thinking ` fences")), vec!["in-band ", "```thinking=c", " fences"]);
		assert_eq!(shown(&inline("models glm-4.5*, glm-4.7*, and *this*")), vec!["models glm-4.5*, glm-4.7*, and ", "this=i"]);
	}
}
