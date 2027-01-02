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
	let path = link_target(address).filter(|_| length == rest.len())?.path;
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
	row = row.strip_suffix('|').unwrap_or(row);
	// `\|` is a bar in a cell, not its end.
	row.replace("\\|", "\u{1}").split('|').map(|cell| cell.replace('\u{1}', "|").trim().to_owned()).collect()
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
	let end = lines.iter().position(|line| alone(line, closer))?;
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
	let mut at = 0;
	while at < text.len() {
		let rest = &text[at..];
		if let Some((formula, length)) = formula_at(rest) {
			found.push((at, formula, at + length));
			at += length;
		} else if let Some(length) = escape_at(rest).or_else(|| code_at(rest)) {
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

/// Code at the start of `rest`, between runs of as many backticks: how long it is with them.
fn code_at(rest: &str) -> Option<usize> {
	let ticks = rest.bytes().take_while(|byte| *byte == b'`').count();
	if ticks == 0 {
		return None;
	}
	rest[ticks..].find(&"`".repeat(ticks)).map(|end| ticks * 2 + end)
}

/// The formula that opens at the start of `rest`, whose escapes before it are read already, and how long it is with
/// its marks. Of `$…$`, as a text of money or a shell's variable is not one: the opening `$` is followed by something
/// other than a space, the closing one has none before it and no digit after it, and the two stand in one line. A
/// `$$` opens as itself before a single `$`. What holds a backtick is prose that only looks like TeX.
pub(crate) fn formula_at(rest: &str) -> Option<(Formula, usize)> {
	let (mark, closer) = if rest.starts_with("$$") {
		("$$", "$$")
	} else if rest.starts_with('$') {
		("$", "$")
	} else if rest.starts_with("\\(") {
		("\\(", "\\)")
	} else if rest.starts_with("\\[") {
		("\\[", "\\]")
	} else {
		return None;
	};
	let body = &rest[mark.len()..];
	let end = if mark == "$" { dollar_closer(body)? } else { closer_in(body, closer)? };
	let tex = &body[..end];
	if tex.contains('`') || (mark.starts_with('$') && tex.trim().is_empty()) {
		return None;
	}
	Some((Formula { tex: tex.to_owned(), display: mark.len() == 2 && mark != "\\(" }, mark.len() + end + closer.len()))
}

/// Where the `$` that closes a `$…$` stands in `body`, what follows the opening `$`.
fn dollar_closer(body: &str) -> Option<usize> {
	if body.is_empty() || body.starts_with([' ', '\t', '\n', '$']) {
		return None;
	}
	let bytes = body.as_bytes();
	let mut at = 0;
	while at < bytes.len() {
		match bytes[at] {
			b'\\' => at += 1,
			b'\n' => return None,
			b'$' => {
				if matches!(bytes[at - 1], b' ' | b'\t') {
					return None;
				}
				// Money: `$20 and $30`.
				if !bytes.get(at + 1).is_some_and(u8::is_ascii_digit) {
					return Some(at);
				}
			}
			_ => {}
		}
		at += 1;
	}
	None
}

/// Where `closer` first stands in `body` without a backslash escaping it: in `\(a \\) b\)` the `\\` is a break of a
/// TeX row, and the span closes at the last `\)`.
fn closer_in(body: &str, closer: &str) -> Option<usize> {
	let mut from = 0;
	while let Some(found) = body[from..].find(closer) {
		let at = from + found;
		let backslashes = body[..at].bytes().rev().take_while(|byte| *byte == b'\\').count();
		if backslashes % 2 == 0 {
			return Some(at);
		}
		from = at + 1;
	}
	None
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
	let mut at = 0;
	while at < text.len() {
		let rest = &text[at..];
		let c = rest.chars().next().unwrap_or_default();
		if (c == '$' || c == '\\')
			&& let Some((formula, length)) = formula_at(rest) {
				push(runs, std::mem::take(&mut plain), style.clone());
				push(runs, rest[..length].to_owned(), Style { math: Some(formula), ..style.clone() });
				at += length;
				continue;
			}
		if c == '\\'
			&& let Some(next) = rest[1..].chars().next().filter(|next| next.is_ascii_punctuation()) {
				plain.push(next);
				at += 1 + next.len_utf8();
				continue;
			}
		if c == '`' {
			let ticks = rest.chars().take_while(|c| *c == '`').count();
			if let Some(end) = rest[ticks..].find(&"`".repeat(ticks)) {
				push(runs, std::mem::take(&mut plain), style.clone());
				let code = &rest[ticks..ticks + end];
				let code = if code.len() > 2 && code.starts_with(' ') && code.ends_with(' ') { &code[1..code.len() - 1] } else { code };
				let file = style.file.clone().or_else(|| code_target(code).map(|target| Named { target, is_link: false }));
				push(runs, code.to_owned(), Style { code: true, file, ..style.clone() });
				at += ticks + end + ticks;
				continue;
			}
		}
		if c == '['
			&& let Some((label, url, length)) = link_at(rest) {
				push(runs, std::mem::take(&mut plain), style.clone());
				let opens = url.starts_with("http") || url.starts_with("mailto:");
				let file = if opens { None } else { link_target(url).map(|target| Named { target, is_link: true }) };
				let inner = Style { link: opens.then(|| url.to_owned()), code: style.code || !opens, file: file.or_else(|| style.file.clone()), ..style.clone() };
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
	let before_is_word = text[..at].chars().next_back().is_some_and(char::is_alphanumeric);
	if rest.starts_with("__") && !before_is_word {
		return Some((&rest[..2], strong));
	}
	if rest.starts_with('*') {
		return Some((&rest[..1], emphasis));
	}
	if rest.starts_with('_') && !before_is_word {
		return Some((&rest[..1], emphasis));
	}
	None
}

/// Where the mark that closes `marker` stands in `rest`, skipping code, formulas and escaped marks.
fn closing(rest: &str, marker: &str) -> Option<usize> {
	let mut at = 0;
	while at < rest.len() {
		let tail = &rest[at..];
		if tail.starts_with('`') {
			let ticks = tail.chars().take_while(|c| *c == '`').count();
			at += ticks * 2 + tail[ticks..].find(&"`".repeat(ticks))?;
			continue;
		}
		if let Some(length) = formula_at(tail).map(|(_, length)| length).or_else(|| escape_at(tail)) {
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
			let in_word = marker == "_" && after.chars().next().is_some_and(char::is_alphanumeric);
			if !in_word && at > 0 {
				return Some(at);
			}
		}
		at += tail.chars().next().map_or(1, char::len_utf8);
	}
	None
}

/// `[label](url)` at the start of `text`: the label, the address, and how long it all is.
fn link_at(text: &str) -> Option<(&str, &str, usize)> {
	let mut depth = 0;
	let mut close = None;
	for (at, c) in text.char_indices() {
		match c {
			'[' => depth += 1,
			']' => {
				depth -= 1;
				if depth == 0 {
					close = Some(at);
					break;
				}
			}
			_ => {}
		}
	}
	let close = close?;
	let after = &text[close + 1..];
	let inside = after.strip_prefix('(')?;
	let end = inside.find(')')?;
	let url = inside[..end].split_whitespace().next().unwrap_or("");
	Some((&text[1..close], url, close + 1 + 1 + end + 1))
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
		assert_eq!(shown(&inline("see [docs](https://x.org/a) or [file](src/a.ts)")), vec!["see ", "docs=@https://x.org/a", " or ", "file=c#src/a.ts"]);
		// Code written as a file's name opens it; code of a program does not.
		assert_eq!(shown(&inline("in `src/a.ts:3`, not `x.map`")), vec!["in ", "src/a.ts:3=c#src/a.ts:3?", ", not ", "x.map=c"]);
		assert_eq!(shown(&inline("at https://x.org/a_(b). Done")), vec!["at ", "https://x.org/a_(b)=@https://x.org/a_(b)", ". Done"]);
		assert_eq!(shown(&inline("2 * 3 * 4 and **open")), vec!["2 * 3 * 4 and **open"]);
		assert_eq!(shown(&inline("~~gone~~ \\*kept\\*")), vec!["gone=s", " *kept*"]);
	}
}
