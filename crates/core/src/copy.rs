//! What an app keeps of a conversation, to open it full and to read it without a connection: its newest entries and
//! every message that was written and not confirmed yet. The core says what to keep, as bytes; the app keeps them where
//! its platform keeps files, and tells how that went.

use serde::{Deserialize, Serialize};

use crate::entry::Entry;

/// The newest entries of a conversation that are kept.
pub const ENTRIES: usize = 80;

/// A message the conversation does not show yet.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Pending {
	pub id: String,
	pub text: String,
	#[serde(default, skip_serializing_if = "Vec::is_empty")]
	pub images: Vec<Image>,
	/// It went out, but the connection was lost before the answer.
	#[serde(default)]
	pub sent: bool,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub problem: Option<String>,
	/// The computer took it, and has not told of it yet: a session that has to compact first, or is slow to begin, writes
	/// it down much later. Kept: after a restart it shows until its entry, the computer's line or, in an older session,
	/// the agent's next answer tells of it, and it does not go again by itself.
	#[serde(default)]
	pub taken: bool,
	/// A session that knows submissions listed it among what it took: gone from there without its entry, the user took
	/// it back at the terminal. Kept, so that after a restart a message taken back is not sent again.
	#[serde(default)]
	pub(crate) listed: bool,
	/// Its try went with its number to a session that knows numbers, which takes it once at most: it may go again by
	/// itself. Any other try, as to an older session, could make a second message, and the owner decides.
	#[serde(default)]
	pub(crate) numbered: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Image {
	/// Base64.
	pub data: String,
	pub mime_type: String,
}

impl Pending {
	/// `id` is the message's number on every try: the app makes it, once, as it makes a UUID.
	pub fn new(id: String, text: String, images: Vec<Image>) -> Pending {
		Pending { id, text, images, sent: false, problem: None, taken: false, listed: false, numbered: false }
	}

	/// A command, a template or a skill, also a skill named within the text: it goes without a number, and nothing tells
	/// of it by one (CONTRACT 3c).
	pub fn is_command(&self) -> bool {
		self.text.starts_with('/') || self.text.contains("/skill:")
	}

	/// The session did not take it, or let it go without writing it down: the user decides whether it goes again.
	pub(crate) fn taken_back(&mut self) {
		(self.sent, self.taken, self.listed) = (false, false, false);
		self.problem = Some("Taken back at the terminal".to_owned());
	}

	/// Whether an item in the computer's line is this message: by its whole text, as an older session tells it, or by a
	/// label, as one that knows submissions does: its first line, of 200 characters at most.
	pub fn is(&self, queued: &str) -> bool {
		let first = self.text.trim_start().split('\n').next().unwrap_or_default();
		queued == self.text || queued.chars().eq(first.chars().take(200))
	}

	/// Nothing tells whether it has arrived, or a command ran, so the owner decides.
	pub fn doubt(&mut self) {
		(self.sent, self.taken, self.listed) = (false, false, false);
		let why = if self.is_command() { "It may have run already." } else { "The connection broke while it was sent. It may have arrived." };
		self.problem = Some(why.to_owned());
	}
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Kept {
	pub entries: Vec<Entry>,
	pub has_more: bool,
	/// The last line of the transcript it goes up to; without it the computer sends the conversation anew.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub leaf: Option<String>,
	#[serde(default)]
	pub outbox: Vec<Pending>,
}

impl Kept {
	/// What `bytes` hold, when they hold a conversation.
	pub fn read(bytes: &[u8]) -> Option<Kept> {
		serde_json::from_slice(bytes).ok()
	}

	pub fn bytes(&self) -> Vec<u8> {
		serde_json::to_vec(self).expect("a conversation is JSON")
	}
}

/// What the app found of a conversation's copy.
#[derive(Debug, Clone, PartialEq)]
pub enum Found {
	/// None: a conversation new here, or one whose copy was let go.
	Nothing,
	/// The bytes saved last, written or still being written.
	Bytes(Vec<u8>),
	/// There is a copy, and it cannot be read now: a phone that is locked, a file that refuses.
	Unreadable,
}
