//! How texts are cut and cleaned for a line of the window.

/// The first line with words in it, without Markdown marks.
pub fn first_line(text: &str) -> String {
	let line = text.split('\n').find(|line| line.chars().any(char::is_alphabetic)).unwrap_or(text);
	let short: String = line.chars().take(200).filter(|c| !matches!(c, '*' | '`' | '#')).collect();
	short.trim().to_owned()
}

/// The first lines, up to about so many characters, cut between words.
pub fn start_of(text: &str, characters: usize, lines: usize) -> String {
	let head = text.split('\n').take(lines).collect::<Vec<_>>().join("\n");
	if head.chars().count() <= characters {
		return if head.len() < text.len() { format!("{head}…") } else { head };
	}
	let cut: String = head.chars().take(characters).collect();
	let end = cut.rfind(char::is_whitespace).unwrap_or(cut.len());
	format!("{}…", &cut[..end])
}

/// The last lines with something in them, each cut at 220 characters.
pub fn last_lines(text: &str, count: usize) -> Vec<String> {
	let lines: Vec<&str> = text.split('\n').filter(|line| line.chars().any(|c| !c.is_whitespace())).collect();
	lines[lines.len().saturating_sub(count)..].iter().map(|line| line.chars().take(220).collect()).collect()
}

/// Paragraphs without gaps between them.
pub fn tight(text: &str) -> String {
	let mut out = String::with_capacity(text.len());
	let mut lines = text.split('\n').peekable();
	while let Some(line) = lines.next() {
		out.push_str(line);
		if lines.peek().is_some() {
			out.push('\n');
			while lines.peek().is_some_and(|next| next.trim().is_empty()) {
				lines.next();
			}
		}
	}
	out
}

/// The last words, from the start of one.
pub fn end_of(text: &str, characters: usize) -> String {
	let count = text.chars().count();
	if count <= characters {
		return tight(text);
	}
	let tail: String = text.chars().skip(count - characters).collect();
	let start = tail.find(char::is_whitespace).unwrap_or(0);
	format!("…{}", tight(&tail[start..]))
}

const TRAILERS: [&str; 10] = [
	"Command exited with code ",
	"Wall time: ",
	"[took ",
	"[exit code ",
	"[next call: ",
	"[Some lines truncated",
	"[Output truncated",
	"[output summarized",
	"[raw output: ",
	"Full output: ",
];

/// Without the lines the harness adds for the model: how long it took, its exit code, where the whole output is. "\r\n"
/// ends a line as "\n" does; a "\r" alone within a line stays.
pub fn without_trailer(text: &str) -> String {
	let mut lines: Vec<&str> = text.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line)).collect();
	while let Some(last) = lines.last() {
		let line = last.trim();
		if !(line.is_empty() || TRAILERS.iter().any(|trailer| line.starts_with(trailer))) {
			break;
		}
		lines.pop();
	}
	lines.join("\n")
}

/// A command without the change of folder in front of it, which says nothing about it.
pub fn without_folder(command: &str) -> &str {
	if !command.starts_with("cd ") {
		return command;
	}
	let Some((at, length)) = command_break(command) else { return command };
	if command[..at].contains('|') {
		return command;
	}
	let rest = &command[at + length..];
	if rest.is_empty() { command } else { rest }
}

/// Where the first ` *(&&|;|\n)\s*` stands, and how long it is.
fn command_break(command: &str) -> Option<(usize, usize)> {
	let bytes = command.as_bytes();
	let mut index = 0;
	while index < bytes.len() {
		let mark = if bytes[index..].starts_with(b"&&") {
			2
		} else if matches!(bytes[index], b';' | b'\n') {
			1
		} else {
			0
		};
		if mark > 0 {
			let start = command[..index].trim_end_matches(' ').len();
			let after = &command[index + mark..];
			let spaces = after.len() - after.trim_start().len();
			return Some((start, index + mark + spaces - start));
		}
		index += 1;
	}
	None
}

/// Without the few HTML tags models write into Markdown; code and formulas keep them: `$0 < p < 1$ and $q > 0$` holds
/// no tag.
pub fn without_tags(text: &str) -> String {
	if !text.contains('<') {
		return text.to_owned();
	}
	text.split('`')
		.enumerate()
		.map(|(index, part)| if index % 2 == 0 { strip_tags(part) } else { part.to_owned() })
		.collect::<Vec<_>>()
		.join("`")
}

const DROPPED_TAGS: [&str; 11] = ["details", "summary", "sub", "sup", "kbd", "div", "span", "p", "center", "u", "br"];

fn strip_tags(text: &str) -> String {
	let mut out = String::with_capacity(text.len());
	let mut spans = crate::markdown::Spans::new(text);
	let mut at = 0;
	while at < text.len() {
		let rest = &text[at..];
		// A formula as a whole, or a mark escaped by its backslash.
		let escaped = || rest.strip_prefix('\\').and_then(|after| after.chars().next()).map(|next| 1 + next.len_utf8());
		let kept = spans.at(at, text.len()).map(|(_, stop)| stop - at).or_else(escaped);
		if let Some(length) = kept {
			out.push_str(&rest[..length]);
			at += length;
			continue;
		}
		if rest.starts_with('<')
			&& let Some(close) = rest.find('>')
			&& is_dropped(&rest[1..close])
		{
			if rest[1..close].trim_start_matches('/').to_ascii_lowercase().starts_with("br") {
				out.push_str(" \u{2028}");
			}
			at += close + 1;
			continue;
		}
		let c = rest.chars().next().unwrap_or_default();
		out.push(c);
		at += c.len_utf8();
	}
	out
}

fn is_dropped(inside: &str) -> bool {
	let name = inside.trim_start_matches('/').trim_end_matches('/').trim();
	let word: String = name.chars().take_while(|c| c.is_ascii_alphabetic()).collect::<String>().to_ascii_lowercase();
	DROPPED_TAGS.contains(&word.as_str()) && (word.len() == name.len() || name[word.len()..].starts_with(char::is_whitespace))
}

/// Removes tags such as `<irc>` that were written for the model.
pub fn without_model_tags(text: &str) -> String {
	let mut out = String::with_capacity(text.len());
	let mut rest = text;
	while let Some(open) = rest.find('<') {
		out.push_str(&rest[..open]);
		let tag = &rest[open + 1..];
		let name = tag.trim_start_matches('/');
		let is_tag = name.starts_with(|c: char| c.is_ascii_lowercase()) && tag.contains('>');
		if is_tag {
			let close = tag.find('>').unwrap_or(tag.len());
			rest = &tag[(close + 1).min(tag.len())..];
		} else {
			out.push('<');
			rest = tag;
		}
	}
	out.push_str(rest);
	out.trim().to_owned()
}

/// Seconds as a short span: `40s`, `3m`, `2h 10m`, `4d`.
pub fn span(seconds: i64) -> String {
	match seconds {
		..60 => format!("{}s", seconds.max(0)),
		60..3_600 => format!("{}m", seconds / 60),
		3_600..86_400 => {
			let minutes = seconds % 3_600 / 60;
			if minutes == 0 { format!("{}h", seconds / 3_600) } else { format!("{}h {minutes}m", seconds / 3_600) }
		}
		_ => format!("{}d", seconds / 86_400),
	}
}

/// How long ago, as the list says it: `now`, `2m`, `3h`, `1d`.
pub fn age(seconds: f64) -> String {
	let seconds = seconds.max(0.0) as i64;
	match seconds {
		..60 => "now".to_owned(),
		60..3_600 => format!("{}m", seconds / 60),
		3_600..86_400 => format!("{}h", seconds / 3_600),
		86_400..604_800 => format!("{}d", seconds / 86_400),
		_ => format!("{}w", seconds / 604_800),
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn cuts_and_cleans_lines() {
		assert_eq!(first_line("\n## **Plan**\nmore"), "Plan");
		assert_eq!(start_of("one two three", 8, 3), "one two…");
		assert_eq!(start_of("a\nb\nc", 100, 2), "a\nb…");
		assert_eq!(last_lines("a\n\n b\nc\n", 2), vec![" b", "c"]);
		assert_eq!(tight("a\n\n\nb\nc"), "a\nb\nc");
		assert_eq!(end_of("one two three four", 9), "… four");
		assert_eq!(without_trailer("out\n\n[took 4s]\n[exit code 1]\n"), "out");
		// Windows line ends end lines too, trailers after them as well; a "\r" alone stays.
		assert_eq!(without_trailer("ok\r\n"), "ok");
		assert_eq!(without_trailer("a\r\nb\r\n\r\n[exit code 1]\r\n"), "a\nb");
		assert_eq!(without_trailer("50%\r100%\n"), "50%\r100%");
		assert_eq!(without_folder("cd ~/x && bun test"), "bun test");
		assert_eq!(without_folder("cd ~/x | y && z"), "cd ~/x | y && z");
		assert_eq!(without_tags("a<br>b <details>c</details> `<div>`"), "a \u{2028}b c `<div>`");
		assert_eq!(without_model_tags("<irc>x</irc> 1 < 2"), "x 1 < 2");
		assert_eq!((span(40), span(190), span(7800), span(90_000)), ("40s".into(), "3m".into(), "2h 10m".into(), "1d".into()));
	}
}
