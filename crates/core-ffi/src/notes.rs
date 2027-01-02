//! Comments on a text, as the apps make them: their places count UTF-16 units, as the texts of `AppKit` and `UIKit` do.

use std::ops::Range;

use omoi_core::note::{self, Feedback, FeedbackComment, FeedbackQuote, Note};

/// A part of a text, in UTF-16 units from its start.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Record)]
pub struct NoteRange {
	pub location: u64,
	pub length: u64,
}

/// Where a comment is in the text as it is shown, and the words it is on; none for all of it.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct NotePlace {
	pub range: Option<NoteRange>,
	pub quote: Option<String>,
}

/// A comment as it goes out: the words it is on, if any, and whose text they are.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct NoteText {
	pub quote: Option<String>,
	pub text: String,
	pub source: Option<String>,
}

/// The characters of `range`; none where it does not begin and end between characters of `shown`.
fn characters(shown: &str, range: NoteRange) -> Option<Range<usize>> {
	let (start, end) = (range.location, range.location.checked_add(range.length)?);
	let (mut units, mut from) = (0_u64, None);
	for (at, c) in shown.chars().chain(std::iter::once('\0')).enumerate() {
		if units == start {
			from = Some(at);
		}
		if units == end {
			return Some(from?..at);
		}
		if units > end {
			return None;
		}
		units += c.len_utf16() as u64;
	}
	None
}

fn units(shown: &str, range: Range<usize>) -> NoteRange {
	let count = |chars: usize| shown.chars().take(chars).map(|c| c.len_utf16() as u64).sum::<u64>();
	let location = count(range.start);
	NoteRange { location, length: count(range.end) - location }
}

/// A comment on `range` of `shown`, as the Mac makes it: the words without the line ends around them; on all of it where
/// `range` is empty or not a part of `shown`.
#[uniffi::export]
pub fn note_on(shown: String, range: Option<NoteRange>) -> NotePlace {
	let made = Note::new(String::new(), range.and_then(|range| characters(&shown, range)), &shown, String::new());
	NotePlace { range: made.range.map(|range| units(&shown, range)), quote: made.quote }
}

/// Where a comment on `quote` at `range` is in `shown`, a text that may have grown since: where it was if its words are
/// still there, else where they are first; none where they are not any more.
#[uniffi::export]
pub fn note_anchored(shown: String, range: NoteRange, quote: String) -> Option<NoteRange> {
	// A place that is no part of the text any more holds no words: they are looked for.
	let at = characters(&shown, range).unwrap_or(usize::MAX..usize::MAX);
	let note = Note { id: String::new(), range: Some(at), quote: Some(quote), text: String::new(), source: None };
	note.anchored(&shown).range.map(|range| units(&shown, range))
}

/// What goes out as the user sends `text` while these comments wait: one message of both; none where they do not go
/// with it, as with a command.
#[uniffi::export]
pub fn message_with_notes(text: String, notes: Vec<NoteText>) -> Option<String> {
	let notes: Vec<Note> = notes.into_iter().map(|said| Note::on_words(String::new(), said.quote, said.text, said.source)).collect();
	note::message(&text, &notes)
}

#[uniffi::remote(Record)]
pub struct Feedback {
	pub source: Option<String>,
	pub comments: Vec<FeedbackComment>,
	pub overall: Option<String>,
}

#[uniffi::remote(Record)]
pub struct FeedbackComment {
	pub source: Option<String>,
	pub quote: Vec<FeedbackQuote>,
	pub text: String,
}

#[uniffi::remote(Enum)]
pub enum FeedbackQuote {
	Words(String),
	Table(Vec<Vec<String>>),
}

/// The comments in a message, as `notes_feedback` made them; none when it is any other message.
#[uniffi::export]
pub fn read_feedback(message: String) -> Option<Feedback> {
	note::read(&message)
}

/// What a passage is, for the message its comments go out in: `your reply that begins with "The new client…"`.
#[uniffi::export]
pub fn passage_source(kind: String, passage: String) -> String {
	note::source(&kind, &passage)
}

/// The start of a quote, as much as about `lines` lines hold; none when that is all of it.
#[uniffi::export]
pub fn quote_start(quote: Vec<FeedbackQuote>, lines: u32) -> Option<Vec<FeedbackQuote>> {
	note::quote_start(&quote, lines as usize)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn places_count_utf16_units() {
		let shown = "Café 🚀 plan";
		// The rocket is two units.
		let rocket = NoteRange { location: 5, length: 2 };
		assert_eq!(characters(shown, rocket), Some(5..6));
		assert_eq!(units(shown, 5..6), rocket);
		assert_eq!(characters(shown, NoteRange { location: 6, length: 1 }), None, "half of the rocket");
		assert_eq!(characters(shown, NoteRange { location: 0, length: 13 }), None, "past the end");
		assert_eq!(characters(shown, NoteRange { location: 0, length: 12 }), Some(0..11));
		assert_eq!(note_on(shown.into(), Some(rocket)).quote.as_deref(), Some("🚀"));
	}
}
