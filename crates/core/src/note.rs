//! Comments on a text: on a part of it, or on all of it, sent together as one message.

use std::ops::Range;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Note {
	pub id: String,
	/// Where the part is in the text as it is shown, in characters; `None` stands for all of it.
	pub range: Option<Range<usize>>,
	pub quote: Option<String>,
	pub text: String,
}

fn part(shown: &str, range: &Range<usize>) -> Option<String> {
	let count = shown.chars().count();
	(range.start < range.end && range.end <= count).then(|| shown.chars().skip(range.start).take(range.end - range.start).collect())
}

impl Note {
	/// `id` is made by the app, as it makes a UUID.
	pub fn new(id: String, range: Option<Range<usize>>, shown: &str, text: String) -> Note {
		let found = range.as_ref().and_then(|range| part(shown, range));
		Note {
			id,
			// The spaces before a line of code belong to it.
			quote: found.as_deref().map(|part| part.trim_matches('\n').to_owned()),
			range: found.and(range),
			text,
		}
	}

	/// The same note on a text that may have grown since. A part that is not there any more keeps its words, not its
	/// place.
	pub fn anchored(&self, shown: &str) -> Note {
		let (Some(range), Some(quote)) = (&self.range, &self.quote) else { return self.clone() };
		if part(shown, range).is_some_and(|part| part.trim_matches('\n') == quote) {
			return self.clone();
		}
		let range = shown.find(quote.as_str()).map(|at| {
			let start = shown[..at].chars().count();
			start..start + quote.chars().count()
		});
		Note { range, ..self.clone() }
	}
}

/// What a passage is, for the message its comments go out in: `your reply that begins with "The new client…"`.
pub fn source(kind: &str, passage: &str) -> String {
	let line = passage.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or("");
	let start: String = line.chars().take(48).collect();
	let words = if start.chars().count() < line.chars().count() { format!("{}…", start.rsplit_once(' ').map_or(start.as_str(), |(words, _)| words)) } else { start };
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
	let mut parts = vec![format!("# Feedback on {source}")];
	for (index, note) in notes.iter().enumerate() {
		parts.push(match &note.quote {
			None => format!("## {}. General feedback\n\n{}", index + 1, note.text),
			Some(quote) => {
				let is_inline = !quote.contains(['\n', '`']);
				let shown = if is_inline { format!("\"{quote}\"") } else { fenced(quote) };
				format!("## {}. Feedback on this part:\n\n{shown}\n\n{}", index + 1, note.text)
			}
		});
	}
	parts.join("\n\n")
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
