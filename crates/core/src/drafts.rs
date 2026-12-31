//! What the user writes and has not sent: by conversation, not by the view that shows it, so that it stays with the
//! conversation it was written for while views come and go and a terminal goes on with another conversation.

use std::collections::HashMap;

use crate::copy::Image;
use crate::note::{Note, Passage};

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Draft {
	pub text: String,
	/// The question shown when the text last changed: a number in it answers that question or none.
	pub typed_for: Option<String>,
	/// Comments, each with the passage it is on.
	pub notes: Vec<(Passage, Note)>,
	/// Pictures that go with the message, in the order they were pasted.
	pub pictures: Vec<Picture>,
}

/// A pasted picture, which has its place in the draft from the paste on; its image comes once it is read.
#[derive(Debug, Clone, PartialEq)]
pub struct Picture {
	pub id: u64,
	pub image: Option<Image>,
}

impl Draft {
	/// A picture is still being read: the message waits for it.
	pub fn is_reading(&self) -> bool {
		self.pictures.iter().any(|picture| picture.image.is_none())
	}

	pub fn images(&self) -> Vec<Image> {
		self.pictures.iter().filter_map(|picture| picture.image.clone()).collect()
	}
}

/// The drafts of one computer, by conversation.
#[derive(Debug, Default)]
pub struct Drafts {
	by: HashMap<String, Draft>,
	pictures: u64,
}

/// The name a draft is kept under: the conversation's id, or its process while it has none yet.
pub fn key(session_id: Option<&str>, pid: i64) -> String {
	session_id.map_or_else(|| format!("pid {pid}"), str::to_owned)
}

impl Drafts {
	pub fn get(&self, key: &str) -> Draft {
		self.by.get(key).cloned().unwrap_or_default()
	}

	pub fn set_text(&mut self, key: &str, text: String, typed_for: Option<String>) {
		let draft = self.by.entry(key.to_owned()).or_default();
		draft.text = text;
		draft.typed_for = typed_for;
		self.prune(key);
	}

	/// Words and pictures that come back into the field, behind what is written there.
	pub fn add(&mut self, key: &str, text: &str, images: Vec<Image>) {
		let draft = self.by.entry(key.to_owned()).or_default();
		draft.text = [draft.text.as_str(), text].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n\n");
		draft.typed_for = None;
		for image in images {
			self.pictures += 1;
			draft.pictures.push(Picture { id: self.pictures, image: Some(image) });
		}
		self.prune(key);
	}

	/// A place for a picture that is being read, so that it goes with this draft and no later one.
	pub fn reserve(&mut self, key: &str) -> u64 {
		self.pictures += 1;
		self.by.entry(key.to_owned()).or_default().pictures.push(Picture { id: self.pictures, image: None });
		self.pictures
	}

	/// The picture that was read for its place, wherever the draft is kept by now; `None` when it could not be read.
	/// A place that is gone, as when the message went out without it, takes nothing.
	pub fn fill(&mut self, id: u64, image: Option<Image>) {
		let Some((key, draft)) = self.by.iter_mut().find(|(_, draft)| draft.pictures.iter().any(|picture| picture.id == id)) else { return };
		let key = key.clone();
		match image {
			Some(image) => draft.pictures.iter_mut().filter(|picture| picture.id == id).for_each(|picture| picture.image = Some(image.clone())),
			None => draft.pictures.retain(|picture| picture.id != id),
		}
		self.prune(&key);
	}

	pub fn remove_picture(&mut self, key: &str, id: u64) {
		if let Some(draft) = self.by.get_mut(key) {
			draft.pictures.retain(|picture| picture.id != id);
		}
		self.prune(key);
	}

	/// The message went out with these pictures; one pasted meanwhile stays.
	pub fn sent_pictures(&mut self, key: &str, sent: &[u64]) {
		if let Some(draft) = self.by.get_mut(key) {
			draft.pictures.retain(|picture| !sent.contains(&picture.id));
		}
		self.prune(key);
	}

	pub fn add_note(&mut self, key: &str, passage: Passage, note: Note) {
		self.by.entry(key.to_owned()).or_default().notes.push((passage, note));
	}

	/// The comments that went out, and no others: one written meanwhile stays.
	pub fn remove_notes(&mut self, key: &str, ids: &[String]) {
		if let Some(draft) = self.by.get_mut(key) {
			draft.notes.retain(|(_, note)| !ids.contains(&note.id));
		}
		self.prune(key);
	}

	/// A conversation that got its id keeps what was written while it had none.
	pub fn named(&mut self, before: &str, now: &str) {
		if before != now
			&& let Some(draft) = self.by.remove(before) {
				let kept = self.by.entry(now.to_owned()).or_default();
				if kept.text.is_empty() {
					kept.text = draft.text;
					kept.typed_for = draft.typed_for;
				}
				kept.notes.extend(draft.notes);
				kept.pictures.extend(draft.pictures);
			}
	}

	fn prune(&mut self, key: &str) {
		if self.by.get(key).is_some_and(|draft| draft.text.is_empty() && draft.notes.is_empty() && draft.pictures.is_empty()) {
			self.by.remove(key);
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn image(data: &str) -> Image {
		Image { data: data.as_bytes().into(), mime_type: "image/png".into() }
	}

	#[test]
	fn what_was_written_without_an_id_goes_with_the_conversation_and_sending_keeps_a_later_picture() {
		let mut drafts = Drafts::default();
		drafts.set_text("pid 7", "2".into(), Some("q1".into()));
		let first = drafts.reserve("pid 7");
		drafts.named("pid 7", "s1");
		// Read after the conversation got its id: it goes where its draft is now.
		drafts.fill(first, Some(image("a")));
		let draft = drafts.get("s1");
		assert_eq!((draft.text.as_str(), draft.typed_for.as_deref(), draft.images()), ("2", Some("q1"), vec![image("a")]));
		let second = drafts.reserve("s1");
		assert!(drafts.get("s1").is_reading());
		drafts.set_text("s1", String::new(), None);
		drafts.sent_pictures("s1", &[first]);
		drafts.fill(second, Some(image("b")));
		assert_eq!(drafts.get("s1").images(), [image("b")]);
		drafts.remove_picture("s1", second);
		assert!(!drafts.by.contains_key("s1"));
	}

	#[test]
	fn a_picture_read_after_its_message_went_takes_no_place() {
		let mut drafts = Drafts::default();
		let late = drafts.reserve("s1");
		drafts.sent_pictures("s1", &[late]);
		drafts.fill(late, Some(image("a")));
		assert_eq!(drafts.get("s1"), Draft::default());
		let unread = drafts.reserve("s1");
		drafts.fill(unread, None);
		assert_eq!(drafts.get("s1"), Draft::default());
	}
}
