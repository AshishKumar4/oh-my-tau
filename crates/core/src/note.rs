//! Comments on a text: on a part of it, or on all of it, sent together as one message.

use std::ops::Range;

use unicode_segmentation::UnicodeSegmentation;

use crate::text::first_line;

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

/// A text that is commented on: what kind of text it is, and all of it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Passage {
	pub kind: String,
	pub text: String,
}

/// The comments on each passage as one message of their own, in the order the passages were first commented on, with
/// the ids of the comments in each.
pub fn messages(notes: &[(Passage, Note)]) -> Vec<(String, Vec<String>)> {
	let mut passages: Vec<&Passage> = Vec::new();
	for (passage, _) in notes {
		if !passages.contains(&passage) {
			passages.push(passage);
		}
	}
	passages
		.into_iter()
		.map(|passage| {
			let own: Vec<Note> = notes.iter().filter(|(of, _)| of == passage).map(|(_, note)| note.clone()).collect();
			(feedback(&own, &source(&passage.kind, &passage.text)), own.into_iter().map(|note| note.id).collect())
		})
		.collect()
}

/// All of them as one message, set as omp sets the comments of its own `/annotate`.
pub fn feedback(notes: &[Note], source: &str) -> String {
	let parts = notes.iter().enumerate().map(|(index, note)| note.part(index + 1, None));
	std::iter::once(format!("# Feedback on {source}")).chain(parts).collect::<Vec<_>>().join("\n\n")
}

/// Comments that may be on several texts: on one, as `feedback`; on more, each says which it is on.
pub fn feedback_on_each(notes: &[Note]) -> String {
	let mut sources: Vec<&str> = notes.iter().filter_map(|note| note.source.as_deref()).collect();
	sources.sort_unstable();
	sources.dedup();
	if sources.len() <= 1 {
		return feedback(notes, sources.first().copied().unwrap_or("your reply"));
	}
	let parts = notes.iter().enumerate().map(|(index, note)| note.part(index + 1, note.source.as_deref()));
	std::iter::once("# Feedback".to_owned()).chain(parts).collect::<Vec<_>>().join("\n\n")
}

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
		let one = [on(Some("a b"), "Why?", "your reply"), on(None, "Shorter.", "your reply")];
		assert_eq!(feedback_on_each(&one), feedback(&one, "your reply"));
		let two = [on(Some("a b"), "Why?", "your reply"), on(None, "All of it.", "my message")];
		assert_eq!(
			feedback_on_each(&two),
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
			feedback(&notes, "your reply"),
			"# Feedback on your reply\n\n## 1. Feedback on this part:\n\n\"🚀 plan\"\n\nWhich one?\n\n## 2. Feedback on this part:\n\n```text\nUse `x`\nand y\n```\n\nOnly y.\n\n## 3. General feedback\n\nShorter, please."
		);
	}

	/// Comments on two passages go out as two messages, each naming the passage it is on.
	#[test]
	fn comments_keep_their_passage() {
		let reply = "The new client sends the same key for every try of a charge, so twice is never charged.";
		let other = "The new client sends the same key for every try of a charge, and logs it.";
		let mine = "Move payments";
		assert_eq!(source("your reply", reply), "your reply that begins with \"The new client sends the same key for every try…\"");
		let passage = |kind: &str, text: &str| Passage { kind: kind.into(), text: text.into() };
		let notes = [
			(passage("your reply", reply), Note::new("n5".into(), Some(4..14), reply, "Which?".into())),
			(passage("my message", mine), Note::new("n6".into(), None, mine, "All of it.".into())),
			(passage("your reply", reply), Note::new("n7".into(), None, reply, "Shorter.".into())),
			(passage("your reply", other), Note::new("n8".into(), None, other, "And this one?".into())),
		];
		let sent = messages(&notes);
		// Two replies that begin alike are two passages.
		assert_eq!(sent.len(), 3);
		assert!(sent[0].0.starts_with("# Feedback on your reply that begins with") && sent[0].1 == [notes[0].1.id.clone(), notes[2].1.id.clone()]);
		assert!(sent[1].0.starts_with("# Feedback on my message that begins with \"Move payments\""));
	}
}
