//! The Markdown a model writes: its blocks, and the styles within a line. A reply that is still being written must
//! read as well as a whole one.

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
			blocks.push(MarkdownBlock::Paragraph(paragraph.join("\n")));
		}
		paragraph.clear();
	}
	while let Some(line) = lines.pop_front() {
		let trimmed = line.trim_start_matches([' ', '\t']);
		let indent = line.chars().count() - trimmed.chars().count();
		if let Some(fence) = ["```", "~~~"].into_iter().find(|fence| trimmed.starts_with(fence)) {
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

/// The runs of one line of Markdown: emphasis, code, links and addresses written as they are.
pub fn inline(text: &str) -> Vec<Run> {
	let mut runs = Vec::new();
	parse_inline(text, &Style::default(), &mut runs);
	let mut linked = Vec::with_capacity(runs.len());
	for run in runs {
		if run.style.code || run.style.link.is_some() || !run.text.contains("://") {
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
		Some(last) if last.style == style => last.text.push_str(&text),
		_ => runs.push(Run { text, style }),
	}
}

fn parse_inline(text: &str, style: &Style, runs: &mut Vec<Run>) {
	let mut plain = String::new();
	let mut at = 0;
	while at < text.len() {
		let rest = &text[at..];
		let c = rest.chars().next().unwrap_or_default();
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

/// Where the mark that closes `marker` stands in `rest`, skipping code.
fn closing(rest: &str, marker: &str) -> Option<usize> {
	let mut at = 0;
	while at < rest.len() {
		let tail = &rest[at..];
		if tail.starts_with('`') {
			let ticks = tail.chars().take_while(|c| *c == '`').count();
			at += ticks * 2 + tail[ticks..].find(&"`".repeat(ticks))?;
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
				if marks.is_empty() { run.text.clone() } else { format!("{}={marks}", run.text) }
			})
			.collect()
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
