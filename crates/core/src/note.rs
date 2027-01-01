//! Comments on a text: on a part of it, or on all of it, sent together as one message.

use std::ops::Range;

use unicode_segmentation::UnicodeSegmentation;

use crate::text::{first_line, start_of, tight};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Note {
	pub id: String,
	/// Where the part is in the text as it is shown, in characters; `None` stands for all of it.
	pub range: Option<Range<usize>>,
	pub quote: Option<String>,
	pub text: String,
	/// Whose text it is, where comments on several texts go out together.
	pub source: Option<String>,
}

fn part(shown: &str, range: &Range<usize>) -> Option<String> {
	let count = shown.chars().count();
	(range.start < range.end && range.end <= count).then(|| shown.chars().skip(range.start).take(range.end - range.start).collect())
}

/// The line ends as the Mac's text has them: line feed, vertical tab, form feed, return, next line, line and paragraph
/// separators.
fn is_line_end(c: char) -> bool {
	matches!(c, '\n' | '\u{b}' | '\u{c}' | '\r' | '\u{85}' | '\u{2028}' | '\u{2029}')
}

/// Without the line ends before and after it: the spaces before a line of code belong to it.
fn quoted(part: &str) -> String {
	part.trim_matches(is_line_end).to_owned()
}

impl Note {
	/// `id` is made by the app, as it makes a UUID.
	pub fn new(id: String, range: Option<Range<usize>>, shown: &str, text: String) -> Note {
		let found = range.as_ref().and_then(|range| part(shown, range));
		Note { id, quote: found.as_deref().map(quoted), range: found.and(range), text, source: None }
	}

	/// A comment on words as they were selected, in the text `source` names; `None` for all of it.
	pub fn on_words(id: String, quote: Option<String>, text: String, source: Option<String>) -> Note {
		Note { id, range: None, quote, text, source }
	}

	/// The same note on a text that may have grown since. A part that is not there any more keeps its words, not its
	/// place.
	pub fn anchored(&self, shown: &str) -> Note {
		let (Some(range), Some(quote)) = (&self.range, &self.quote) else { return self.clone() };
		if part(shown, range).is_some_and(|part| quoted(&part) == *quote) {
			return self.clone();
		}
		// Words that are only line ends are nowhere, as the Mac finds them.
		let range = shown.find(quote.as_str()).filter(|_| !quote.is_empty()).map(|at| {
			let start = shown[..at].chars().count();
			start..start + quote.chars().count()
		});
		Note { range, ..self.clone() }
	}
}

/// What a passage is, for the message its comments go out in: `your reply that begins with "The new client…"`.
pub fn source(kind: &str, passage: &str) -> String {
	let line = first_line(passage);
	let start: String = line.graphemes(true).take(48).collect();
	let words = if start.len() < line.len() { format!("{}…", start.rsplit_once(' ').map_or(start.as_str(), |(words, _)| words)) } else { start };
	format!("{kind} that begins with \"{words}\"")
}

/// What goes out as the user sends `text` while comments wait: one message of both. None where they do not go with it:
/// there are none, or `text` is a command, which goes alone and leaves them for the next message.
pub fn message(text: &str, notes: &[Note]) -> Option<String> {
	let is_command = text.trim_start().strip_prefix('/').is_some_and(|rest| {
		let name = rest.split_whitespace().next().unwrap_or_default();
		rest.starts_with(name) && !name.contains('/')
	});
	(!notes.is_empty() && !is_command).then(|| feedback(notes, text))
}

/// All of them as one message, set as omp sets the comments of its own `/annotate`, with what the user has to say
/// beside them at its end, if anything. On one text, the title names it; on several, each comment says which it is on.
pub fn feedback(notes: &[Note], overall: &str) -> String {
	let mut sources: Vec<&str> = notes.iter().map(|note| note.source.as_deref().unwrap_or("your reply")).collect();
	sources.sort_unstable();
	sources.dedup();
	let (title, names) = if let [source] = sources[..] { (format!("# Feedback on {source}"), false) } else { ("# Feedback".to_owned(), true) };
	let parts = notes.iter().enumerate().map(|(index, note)| note.part(index + 1, note.source.as_deref().filter(|_| names)));
	let overall = Some(overall.trim()).filter(|overall| !overall.is_empty()).map(|overall| format!("{OVERALL}{overall}"));
	std::iter::once(title).chain(parts).chain(overall).collect::<Vec<_>>().join("\n\n")
}

/// The heading of what goes beside the comments.
const OVERALL: &str = "## Overall\n\n";

impl Note {
	/// One comment of a message of comments, with the words it is on, and the text it is on where several are.
	fn part(&self, number: usize, of: Option<&str>) -> String {
		let Some(quote) = &self.quote else {
			let on = of.map_or_else(|| "General feedback".to_owned(), |source| format!("Feedback on all of {source}"));
			return format!("## {number}. {on}\n\n{}", self.text);
		};
		let is_inline = !quote.contains(|c| is_line_end(c) || c == '`');
		let shown = if is_inline { format!("\"{quote}\"") } else { fenced(quote) };
		let of = of.map(|source| format!(" of {source}")).unwrap_or_default();
		format!("## {number}. Feedback on this part{of}:\n\n{shown}\n\n{}", self.text)
	}
}

/// In a fence longer than any in it.
fn fenced(text: &str) -> String {
	let mut longest = 2;
	let mut run = 0;
	for c in text.chars() {
		run = if c == '`' { run + 1 } else { 0 };
		if run >= 3 {
			longest = longest.max(run);
		}
	}
	let fence = "`".repeat(longest + 1);
	format!("{fence}text\n{text}\n{fence}")
}

/// A message of comments, read back from what [`feedback`] writes: an app shows each comment
/// under the words it is on, and not the headings and fences they travel in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Feedback {
	/// What all of it is on, where the message says so: `your reply`, or `your reply that begins with "The…"`.
	pub source: Option<String>,
	pub comments: Vec<FeedbackComment>,
	/// What the user said beside the comments.
	pub overall: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeedbackComment {
	/// What this one is on, where comments on several texts came together.
	pub source: Option<String>,
	/// The words it is on; none when it is on all of the text.
	pub quote: Vec<FeedbackQuote>,
	pub text: String,
}

/// A stretch of quoted words.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FeedbackQuote {
	Words(String),
	/// Lines selected in a table, whose cells come with tabs between; every line has as many cells as the longest.
	Table(Vec<Vec<String>>),
}

/// The comments in `message`; none when it is any other message.
pub fn read(message: &str) -> Option<Feedback> {
	let (title, mut rest) = message.split_once("\n\n")?;
	let source = match title.strip_prefix("# Feedback")? {
		"" => None,
		on => Some(on.strip_prefix(" on ")?.to_owned()),
	};
	let mut comments = Vec::new();
	loop {
		let (on, after) = rest.strip_prefix(&format!("## {}. ", comments.len() + 1))?.split_once("\n\n")?;
		let (of, quote, after) = match on.strip_prefix("Feedback on this part") {
			Some(part) => {
				let (quote, after) = quote_in(after)?;
				(part.strip_suffix(':')?.strip_prefix(" of ").map(str::to_owned), quoted_parts(quote), after)
			}
			None if on == "General feedback" => (None, Vec::new(), after),
			None => (Some(on.strip_prefix("Feedback on all of ")?.to_owned()), Vec::new(), after),
		};
		let next = ["Feedback on ", "General feedback\n"].iter().filter_map(|on| after.find(&format!("\n\n## {}. {on}", comments.len() + 2))).min();
		let said = &after[..next.unwrap_or(after.len())];
		let overall = if next.is_none() { said.split_once(&format!("\n\n{OVERALL}")) } else { None };
		comments.push(FeedbackComment { source: of, quote, text: overall.map_or(said, |(said, _)| said).to_owned() });
		match next {
			Some(next) => rest = &after[next + 2..],
			None => return Some(Feedback { source, comments, overall: overall.map(|(_, overall)| overall.to_owned()) }),
		}
	}
}

/// How many letters of a quote go in a line, about.
const QUOTE_LINE: usize = 72;

/// The start of a quote, as much as about `lines` lines hold; none when that is all of it.
pub fn quote_start(quote: &[FeedbackQuote], lines: usize) -> Option<Vec<FeedbackQuote>> {
	let (mut start, mut room) = (Vec::new(), lines);
	for part in quote {
		if room == 0 {
			return Some(start);
		}
		let (shown, takes) = match part {
			FeedbackQuote::Words(words) => {
				let takes = words.split('\n').map(|line| 1 + line.chars().count() / QUOTE_LINE).sum();
				(FeedbackQuote::Words(if takes > room { start_of(&tight(words), room * QUOTE_LINE, room) } else { words.clone() }), takes)
			}
			FeedbackQuote::Table(rows) => (FeedbackQuote::Table(rows.iter().take(room).cloned().collect()), rows.len()),
		};
		start.push(shown);
		if takes > room {
			return Some(start);
		}
		room -= takes;
	}
	None
}

/// The quote `text` begins with, in quotation marks or in a fence, and what is after it.
fn quote_in(text: &str) -> Option<(&str, &str)> {
	if let Some(line) = text.strip_prefix('"') {
		return line.split_once("\"\n\n");
	}
	let fence = &text[..text.len() - text.trim_start_matches('`').len()];
	text[fence.len()..].strip_prefix("text\n").filter(|_| fence.len() > 2)?.split_once(&format!("\n{fence}\n\n"))
}

/// A tab before a line is how far code is set in, and no cell.
fn quoted_parts(quote: &str) -> Vec<FeedbackQuote> {
	let is_cells = |line: &&str| line.contains('\t') && !line.starts_with('\t');
	let lines: Vec<&str> = quote.split(is_line_end).collect();
	let mut parts = Vec::new();
	for lines in lines.chunk_by(|a, b| is_cells(a) == is_cells(b)) {
		if lines.len() == 1 || !is_cells(&lines[0]) {
			let words = lines.join("\n");
			match parts.last_mut() {
				Some(FeedbackQuote::Words(before)) => *before = format!("{before}\n{words}"),
				_ => parts.push(FeedbackQuote::Words(words)),
			}
			continue;
		}
		let mut rows: Vec<Vec<String>> = lines.iter().map(|line| line.split('\t').map(str::to_owned).collect()).collect();
		let columns = rows.iter().map(Vec::len).max().unwrap_or_default();
		for (number, row) in rows.iter_mut().enumerate() {
			// The empty corner of a table is not selected with its first line; elsewhere the last cells are missing.
			let missing = vec![String::new(); columns - row.len()];
			let at = if number == 0 { 0 } else { row.len() };
			row.splice(at..at, missing);
		}
		parts.push(FeedbackQuote::Table(rows));
	}
	for part in &mut parts {
		if let FeedbackQuote::Words(words) = part {
			*words = quoted(words);
		}
	}
	parts.retain(|part| !matches!(part, FeedbackQuote::Words(words) if words.is_empty()));
	parts
}

#[cfg(test)]
mod tests {
	use super::*;

	fn at(shown: &str, words: &str) -> Range<usize> {
		let start = shown[..shown.find(words).expect("the words")].chars().count();
		start..start + words.chars().count()
	}

	#[test]
	fn a_note_stays_with_its_words_when_the_text_grows() {
		let shown = "One\n    two = 2\nthree";
		let note = Note::new("n1".into(), Some(at(shown, "    two = 2\n")), shown, "Why?".into());
		assert_eq!(note.quote.as_deref(), Some("    two = 2"));
		assert_eq!(note.anchored(&format!("{shown} and four")), note);
		let moved = note.anchored(&format!("Zero\n{shown}"));
		assert_eq!((moved.id.as_str(), moved.range.clone(), moved.text.as_str()), (note.id.as_str(), Some(9..20), "Why?"));
		let gone = note.anchored("Short");
		assert_eq!((gone.range, gone.quote.as_deref()), (None, Some("    two = 2")));
	}

	/// Comments on several texts say which text each is on; on one, they are as on that text.
	#[test]
	fn comments_on_several_texts_name_theirs() {
		let on = |quote: Option<&str>, text: &str, source: &str| Note::on_words(text.into(), quote.map(Into::into), text.into(), Some(source.into()));
		let one = [on(Some("a b"), "Why?", "what Ana wrote"), on(None, "Shorter.", "what Ana wrote")];
		assert!(feedback(&one, "").starts_with("# Feedback on what Ana wrote\n\n## 1. Feedback on this part:\n\n"));
		let two = [on(Some("a b"), "Why?", "your reply"), on(None, "All of it.", "my message")];
		assert_eq!(
			feedback(&two, " \n"),
			"# Feedback\n\n## 1. Feedback on this part of your reply:\n\n\"a b\"\n\nWhy?\n\n## 2. Feedback on all of my message\n\nAll of it."
		);
		// Words that are only line ends are not found again elsewhere.
		let blank = Note::new("n".into(), Some(0..1), "\nab", "?".into());
		assert_eq!((blank.quote.as_deref(), blank.anchored("Zero\nab").range), (Some(""), None));
	}

	#[test]
	fn comments_become_one_message() {
		let shown = "Café 🚀 plan\nUse `x`\nand y\nEnd";
		let notes = [
			Note::new("n2".into(), Some(at(shown, "🚀 plan")), shown, "Which one?".into()),
			Note::new("n3".into(), Some(at(shown, "Use `x`\nand y\n")), shown, "Only y.".into()),
			Note::new("n4".into(), Some(4..4), shown, "Shorter, please.".into()),
		];
		assert_eq!(notes.iter().map(|note| note.range.clone()).collect::<Vec<_>>(), [Some(at(shown, "🚀 plan")), Some(at(shown, "Use `x`\nand y\n")), None]);
		assert_eq!(
			feedback(&notes, "Then go on.\n"),
			"# Feedback on your reply\n\n## 1. Feedback on this part:\n\n\"🚀 plan\"\n\nWhich one?\n\n## 2. Feedback on this part:\n\n```text\nUse `x`\nand y\n```\n\nOnly y.\n\n## 3. General feedback\n\nShorter, please.\n\n## Overall\n\nThen go on."
		);
	}

	/// Whatever was quoted and written, a message of comments is read back as it was made, also a comment on a message of
	/// comments; any other message is none.
	#[test]
	fn a_message_of_comments_is_read_back() {
		let on = |quote: Option<&str>, text: &str, source: &str| Note::on_words(text.into(), quote.map(Into::into), text.into(), Some(source.into()));
		let words = |words: &str| vec![FeedbackQuote::Words(words.into())];
		let inner = feedback(&[on(Some("a\n```text\nb\n```"), "First.", "your reply"), on(None, "Second.", "your reply")], "And go on.");
		let notes = [
			on(Some("a \"b\" c"), "Why?\n\n## 2. Not a comment of mine\n\nStill the first.", "your reply"),
			on(None, "Shorter.", "my message"),
			on(Some(&inner), "", "your reply"),
			on(Some("\tif x {\n\t\ty()\n\t}"), "Code.", "your reply"),
		];
		let read_back = read(&feedback(&notes, "All of it:\n\n- soon")).expect("comments");
		assert_eq!((read_back.source, read_back.overall.as_deref()), (None, Some("All of it:\n\n- soon")));
		let shown: Vec<_> = read_back.comments.iter().map(|comment| (comment.source.as_deref(), comment.text.as_str())).collect();
		assert_eq!(shown, notes.iter().map(|note| (note.source.as_deref(), note.text.as_str())).collect::<Vec<_>>());
		let quotes: Vec<_> = read_back.comments.into_iter().map(|comment| comment.quote).collect();
		assert_eq!(quotes, [words("a \"b\" c"), vec![], words(&inner), words("\tif x {\n\t\ty()\n\t}")]);

		let table = "How:\n\nChat\tShared\nagy\tEasiest\tUnclear\npi\tRPC";
		let one = read(&feedback(&[on(Some(table), "All of them do.", "your reply")], "")).expect("a comment");
		let cells = |row: [&str; 3]| row.map(str::to_owned).to_vec();
		assert_eq!((one.source.as_deref(), one.overall), (Some("your reply"), None));
		assert_eq!(one.comments[0].quote, [FeedbackQuote::Words("How:".into()), FeedbackQuote::Table(vec![cells(["", "Chat", "Shared"]), cells(["agy", "Easiest", "Unclear"]), cells(["pi", "RPC", ""])])]);

		let (words, table) = (&one.comments[0].quote[0], &one.comments[0].quote[1]);
		assert_eq!(quote_start(&one.comments[0].quote, 4), None);
		let FeedbackQuote::Table(rows) = table else { panic!("a table") };
		assert_eq!(quote_start(&one.comments[0].quote, 3), Some(vec![words.clone(), FeedbackQuote::Table(rows[..2].to_vec())]));
		assert!(matches!(quote_start(&[FeedbackQuote::Words("word ".repeat(200))], 2).as_deref(), Some([FeedbackQuote::Words(start)]) if start.len() < 200));

		for other in ["", "# Feedback", "# Feedback on the site\n\nIt is good.", "Hello\n\n## 1. General feedback\n\nNo."] {
			assert_eq!(read(other), None, "{other}");
		}
	}

	/// Comments go with whatever the user sends next, also with nothing beside them; only a command goes without them.
	#[test]
	fn comments_go_with_the_next_message() {
		let notes = [Note::on_words("n".into(), Some("a b".into()), "Why?".into(), None)];
		let alone = "# Feedback on your reply\n\n## 1. Feedback on this part:\n\n\"a b\"\n\nWhy?";
		assert_eq!(message(" \n", &notes).as_deref(), Some(alone));
		for said in ["Go on.", "/home/me/a.rs is wrong", "/ is the root"] {
			assert_eq!(message(said, &notes), Some(format!("{alone}\n\n## Overall\n\n{said}")));
		}
		assert_eq!((message("/reground", &notes), message("/goal ship it", &notes), message("Go on.", &[])), (None, None, None));
	}

	/// What a passage is called, for the comments on it: by how it begins.
	#[test]
	fn a_passage_is_named_by_its_beginning() {
		let reply = "The new client sends the same key for every try of a charge, so twice is never charged.";
		assert_eq!(source("your reply", reply), "your reply that begins with \"The new client sends the same key for every try…\"");
		assert_eq!(source("my message", "Move payments"), "my message that begins with \"Move payments\"");
	}
}
