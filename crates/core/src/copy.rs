//! What an app keeps of a conversation, to open it full and to read it without a connection: its newest entries and
//! every message that was written and not confirmed yet. The core says what to keep, as bytes; the app keeps them where
//! its platform keeps files, and tells how that went. The copies the Swift apps wrote before the core was theirs read the
//! same: the same names, their pictures as bare Base64 of a JPEG.

use std::sync::Arc;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::value::{RawValue, to_raw_value};

use crate::entry::Entry;

/// The newest entries of a conversation that are kept, and how far back that goes for a screen full of what was said: the
/// steps between two texts show as one line, and an agent can take hundreds of them.
const ENTRIES: usize = 80;
const TEXTS: usize = 12;
const MOST_ENTRIES: usize = 800;

/// Where the entries that are kept begin.
pub fn kept_from(entries: &[Entry]) -> usize {
	let says = |entry: &Entry| matches!(entry.role(), Some("user" | "assistant")) && !entry.text().trim().is_empty();
	let mut texts = entries.iter().enumerate().rev().filter(|(_, entry)| says(entry)).map(|(at, _)| at);
	let enough = texts.nth(TEXTS - 1).unwrap_or(0).min(entries.len().saturating_sub(ENTRIES));
	enough.max(entries.len().saturating_sub(MOST_ENTRIES))
}

/// A picture of a message: its bytes, which cross to the core once and are shared, not copied, from then on; the
/// computer gets them as Base64.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Image {
	pub data: Arc<[u8]>,
	pub mime_type: String,
}

impl Image {
	pub fn base64(&self) -> String {
		STANDARD.encode(&self.data)
	}
}

#[derive(Serialize, Deserialize)]
#[serde(untagged)]
enum StoredImage {
	Typed {
		data: String,
		#[serde(rename = "mimeType")]
		mime_type: String,
	},
	/// The Swift apps kept the JPEG alone.
	Jpeg(String),
}

impl Serialize for Image {
	fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
		StoredImage::Typed { data: self.base64(), mime_type: self.mime_type.clone() }.serialize(serializer)
	}
}

impl<'de> Deserialize<'de> for Image {
	fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
		let (data, mime_type) = match StoredImage::deserialize(deserializer)? {
			StoredImage::Typed { data, mime_type } => (data, mime_type),
			StoredImage::Jpeg(data) => (data, "image/jpeg".to_owned()),
		};
		Ok(Image { data: STANDARD.decode(data).map_err(serde::de::Error::custom)?.into(), mime_type })
	}
}

/// New words for a message that waits in the computer's line, and pictures where they change.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Edit {
	/// This change among the others of the same message, made by the app as it makes a UUID: an answer settles its own
	/// only. Those kept before changes had one read as "".
	#[serde(default)]
	pub id: String,
	pub text: String,
	/// None keeps its pictures, an empty list takes them away, a list puts these in their place.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub images: Option<Vec<Image>>,
}

/// The words of a change that did not take, kept until the app gave them back to the user, once.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NotTaken {
	/// The message it was a change of.
	pub submission: String,
	pub edit: Edit,
	/// Kept before the reason was: those were all changes that came too late.
	#[serde(default)]
	pub why: Why,
}

/// A change whose message came into the conversation so cut that its entry could not tell whether it took: its answer
/// tells, or the whole entry, asked for while the session is followed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Unsettled {
	pub submission: String,
	pub edit: Edit,
	/// The message's entry.
	pub entry: String,
}

/// What a message's entry tells of a change of it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Outcome {
	Took,
	NotTaken,
	/// The entry came cut where the old words and the new would both come so.
	Unknown,
}

/// Why words come back, which the message field tells.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Why {
	/// A change came too late: the agent had the message, the computer said no, or it was written in its old words.
	#[default]
	Late,
	/// The user took the message back before the agent had it.
	TakenBack,
}

/// Why a message waits here, and goes by itself once that is over. Only true while the app runs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Waits {
	/// The app could not write down that it goes out.
	Unwritten(String),
	/// The session does not know its conversation yet, so nothing can be noted under it.
	Starting,
}

impl Waits {
	/// What the user reads after "Not sent yet:".
	pub fn sentence(&self) -> String {
		match self {
			Waits::Unwritten(why) => format!("it could not be saved ({why}). It goes once it can."),
			Waits::Starting => "this session is still starting.".to_owned(),
		}
	}
}

/// A message the conversation does not show yet.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pending {
	/// Also its number for the computer (`submission`): made once by the app, the same on every try.
	pub id: String,
	pub text: String,
	#[serde(default, skip_serializing_if = "Vec::is_empty")]
	pub images: Vec<Image>,
	/// It went out, and may have arrived.
	#[serde(default)]
	pub sent: bool,
	/// The last try carried its number to a session that knows numbers, which takes it once: it may go again by itself.
	/// One that did not, to an older session or from an app before numbers, never does: the owner decides.
	#[serde(default, rename = "isNumbered")]
	pub(crate) numbered: bool,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub problem: Option<String>,
	/// The computer took it, and has not written it down yet: a session that has to compact first, or is slow to begin,
	/// writes it down much later.
	#[serde(default, rename = "isTaken")]
	pub taken: bool,
	/// The computer told of it among what it took: gone from there without its entry, it was taken back at the terminal.
	#[serde(default, rename = "isListed")]
	pub(crate) listed: bool,
	/// Taken back at the terminal: it goes again only when the user says so.
	#[serde(default, rename = "isTakenBack")]
	pub taken_back: bool,
	/// Nothing tells whether it arrived: it goes again only when the user says so.
	#[serde(default, rename = "isInDoubt")]
	pub in_doubt: bool,
	/// In an older session: a user message came after it was taken, which may be this one in other words; the agent's
	/// answer after it tells that it is in the conversation.
	#[serde(skip)]
	pub(crate) followed: bool,
	/// A change of it that went to the computer and whose outcome is not known yet: kept on disk until it is.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub editing: Option<Edit>,
	/// It went out before a break whose history is not all read yet: until it is, nothing is concluded of it.
	#[serde(default, rename = "isBeforeGap")]
	pub(crate) before_gap: bool,
	#[serde(skip)]
	pub waits: Option<Waits>,
}

impl Pending {
	/// `id` is the message's number on every try: the app makes it, once, as it makes a UUID.
	pub fn new(id: String, text: String, images: Vec<Image>) -> Pending {
		Pending {
			id,
			text,
			images,
			sent: false,
			numbered: false,
			problem: None,
			taken: false,
			listed: false,
			taken_back: false,
			in_doubt: false,
			followed: false,
			editing: None,
			before_gap: false,
			waits: None,
		}
	}

	/// A command, a template or a skill, also a skill named within the text: it goes without a number, and nothing tells
	/// of it by one (CONTRACT 3c).
	pub fn is_command(&self) -> bool {
		self.text.starts_with('/') || self.text.contains("/skill:")
	}

	/// The owner decides whether it goes again: "Send again", not "Try again".
	pub fn asks(&self) -> bool {
		self.taken_back || self.in_doubt
	}

	/// Nothing tells whether it arrived, or a command ran: the owner decides.
	pub(crate) fn doubt(&mut self, why: &str) {
		(self.sent, self.taken, self.listed, self.followed, self.in_doubt) = (false, false, false, false, true);
		self.problem = Some(why.to_owned());
	}

	/// Goes out again by itself: it is known not to be on the computer, or the computer takes it once only.
	pub(crate) fn again(&mut self) {
		(self.sent, self.taken, self.listed, self.followed, self.in_doubt) = (false, false, false, false, false);
		self.problem = None;
	}

	/// It left what the computer took without coming into the conversation: the user took it back at the terminal. A
	/// change of it whose answer was lost is settled here: its words are the user's last on it, so they show, and they
	/// are what goes if it goes again.
	pub(crate) fn taken_back(&mut self) {
		if let Some(edit) = self.editing.take() {
			self.text = edit.text;
			if let Some(images) = edit.images {
				self.images = images;
			}
		}
		(self.sent, self.taken, self.listed, self.followed, self.taken_back) = (false, false, false, false, true);
		self.problem = Some("Taken back at the terminal.".to_owned());
	}

	/// The user asked for it to go again.
	pub(crate) fn retry(&mut self) {
		(self.taken_back, self.in_doubt) = (false, false);
		self.problem = None;
	}

	/// The words and pictures of a user entry are this message's: the computer cuts long texts and says how much it left
	/// out, counting in UTF-16, so also within a character.
	pub(crate) fn matches(&self, words: &str, left: i64, pictures: usize) -> bool {
		if self.images.len() != pictures || words.is_empty() && pictures == 0 {
			return false;
		}
		says(&self.text, words, left)
	}

	/// What its entry tells of `change`, a change of it: the entry comes cut where the message is long, and tells nothing
	/// when the old words and the new would come the same.
	pub(crate) fn outcome(&self, change: &Edit, entry: &Entry) -> Outcome {
		let (words, left) = (entry.text(), cut(entry));
		if left == 0 {
			return if words == change.text { Outcome::Took } else { Outcome::NotTaken };
		}
		match (says(&change.text, &words, left), says(&self.text, &words, left)) {
			(false, _) => Outcome::NotTaken,
			(true, true) => Outcome::Unknown,
			(true, false) => Outcome::Took,
		}
	}
}

/// How much of the text of a user entry the computer left out, in UTF-16 units.
pub(crate) fn cut(entry: &Entry) -> i64 {
	entry.blocks().iter().filter(|block| block.kind == "text").map(|block| block.elided.unwrap_or(0)).sum()
}

/// `words` are the start of `text`, of which `left` UTF-16 units were left out: the computer counts so, also within a
/// character.
fn says(text: &str, words: &str, left: i64) -> bool {
	let (text, words): (Vec<u16>, Vec<u16>) = (text.encode_utf16().collect(), words.encode_utf16().collect());
	text.starts_with(&words) && i64::try_from(text.len() - words.len()).is_ok_and(|cut| cut == left)
}

/// What was written in a session that did not know its conversation yet, by its process and folder: after a restart it
/// is a draft, never a message that goes out by itself.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Note {
	pub pid: i64,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub folder: Option<String>,
	pub messages: Vec<Pending>,
}

impl Note {
	/// What `bytes` hold, when they hold a note.
	pub fn read(bytes: &[u8]) -> Option<Note> {
		serde_json::from_slice(bytes).ok()
	}

	pub fn bytes(&self) -> Vec<u8> {
		serde_json::to_vec(self).expect("a note is JSON")
	}

	/// What the user wrote, as one text.
	pub fn text(&self) -> String {
		let texts: Vec<&str> = self.messages.iter().map(|message| message.text.as_str()).filter(|text| !text.is_empty()).collect();
		texts.join("\n\n")
	}
}

/// A conversation as it is kept, its entries as they are or already written out.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Stored<Entries> {
	pub entries: Entries,
	pub has_more: bool,
	/// The last line of the transcript it goes up to; without it the computer sends the conversation anew.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub leaf: Option<String>,
	#[serde(default)]
	pub outbox: Vec<Pending>,
	/// The entry known last before a break whose history is not read yet: until it is, nothing that waits is taken for
	/// taken back or for never arrived, also after a restart.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub gap: Option<String>,
	#[serde(default, skip_serializing_if = "Vec::is_empty")]
	pub edits_not_taken: Vec<NotTaken>,
	/// Changes their entries could not tell of, until their answer or their whole entry does.
	#[serde(default, skip_serializing_if = "Vec::is_empty")]
	pub edits_unsettled: Vec<Unsettled>,
}

pub type Kept = Stored<Vec<Entry>>;

impl Kept {
	/// What `bytes` hold, when they hold a conversation.
	pub fn read(bytes: &[u8]) -> Option<Kept> {
		let mut kept: Kept = serde_json::from_slice(bytes).ok()?;
		// An older app got a long stretch of steps as a line, whose steps cannot be opened: from there on up it is read anew.
		if let Some(line) = kept.entries.iter().rposition(|entry| entry.custom_type.as_deref() == Some("steps")) {
			kept.entries.drain(..=line);
			kept.has_more = true;
		}
		Some(kept)
	}
}

impl<Entries: Serialize> Stored<Entries> {
	pub fn bytes(&self) -> Vec<u8> {
		serde_json::to_vec(self).expect("a conversation is JSON")
	}
}

/// The entries kept last, each with its JSON: a save writes out only those that came or changed since. One send saves up
/// to three times, and wrote a few hundred steps anew each time, on the thread that draws.
#[derive(Debug, Default)]
pub struct Written(Vec<(Entry, Box<RawValue>)>);

impl Written {
	pub fn write(&mut self, entries: &[Entry]) -> Vec<&RawValue> {
		// A conversation grows at its end, and lets go of what it began with.
		let gone = entries.first().and_then(|first| self.0.iter().position(|(entry, _)| entry.id == first.id)).unwrap_or(self.0.len());
		self.0.drain(..gone);
		let same = self.0.iter().zip(entries).take_while(|((before, _), now)| before == *now).count();
		self.0.truncate(same);
		self.0.extend(entries[same..].iter().map(|entry| (entry.clone(), to_raw_value(entry).expect("an entry is JSON"))));
		self.0.iter().map(|(_, json)| &**json).collect()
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

#[cfg(test)]
mod tests {
	use super::*;

	/// What an older app kept of a stretch of steps is read anew, with what is above it; the rest shows at once.
	#[test]
	fn a_line_an_older_app_got_for_steps_is_read_anew() {
		let entry = |id: &str, custom_type: Option<&str>| Entry { custom_type: custom_type.map(str::to_owned), ..Entry::new(if custom_type.is_some() { "custom_message" } else { "message" }, id, None) };
		let kept = |entries: Vec<Entry>, has_more: bool| Kept { entries, has_more, leaf: Some("d".into()), ..Kept::default() };
		let older = kept(vec![entry("a", None), entry("b", Some("steps")), entry("c", None), entry("d", None)], false);
		assert_eq!(Kept::read(&older.bytes()), Some(kept(vec![entry("c", None), entry("d", None)], true)));
		let own = kept(vec![entry("a", None), entry("d", Some("notice"))], false);
		assert_eq!(Kept::read(&own.bytes()), Some(own));
	}

	/// What is put together from saves before is what one save of it all would be, whatever came, changed or went.
	#[test]
	fn entries_written_bit_by_bit_are_the_list() {
		let entry = |id: usize, text: &str| Entry { summary: Some(text.to_owned()), ..Entry::new("message", &format!("e{id}"), None) };
		let all: Vec<Entry> = (0..9).map(|id| entry(id, "a \"word\", ü")).collect();
		let mut changed = all.clone();
		changed[4] = entry(4, "another");
		let lists: [&[Entry]; 11] = [&[], &all[..3], &all[..3], &all[..7], &all[2..8], &changed[2..8], &changed[4..], &all[..2], &all[6..], &[], &all];
		let mut written = Written::default();
		for (step, entries) in lists.into_iter().enumerate() {
			let bytes = Stored { entries: written.write(entries), has_more: true, ..Stored::default() }.bytes();
			assert_eq!(String::from_utf8(bytes), String::from_utf8(Kept { entries: entries.to_vec(), has_more: true, ..Kept::default() }.bytes()), "step {step}");
		}
	}

	/// A copy the Swift app wrote reads as the core's own: numbers and flags by their names, a change on its way, the
	/// gap, the words of changes that did not take, and pictures that were JPEG bytes. One of the first app, without
	/// any of that, reads too.
	#[test]
	fn the_swift_apps_copies_read() {
		let swift = br#"{"entries":[{"type":"message","id":"e1","message":{"role":"user","content":[{"type":"text","text":"hi"}]}}],"hasMore":true,"leaf":"e1","gap":"e0",
			"outbox":[{"id":"6F9619FF-8B86-D011-B42D-00C04FC964FF","text":"look","images":["/9j/AA=="],"sent":true,"isNumbered":true,"isTaken":true,"isListed":true,"isTakenBack":false,"isInDoubt":false,"editing":{"text":"look here"},"isBeforeGap":true}],
			"editsNotTaken":[{"submission":"A","edit":{"text":"other words","images":[]}},{"submission":"B","edit":{"id":"C1","text":"mine"},"why":"takenBack"}],
			"editsUnsettled":[{"submission":"D","edit":{"id":"C2","text":"cut"},"entry":"u4"}]}"#;
		let kept = Kept::read(swift).expect("the Swift app's copy");
		let message = &kept.outbox[0];
		assert_eq!(message.images, [Image { data: vec![0xFF, 0xD8, 0xFF, 0].into(), mime_type: "image/jpeg".into() }]);
		assert!(message.sent && message.numbered && message.taken && message.listed && message.before_gap && !message.asks());
		assert_eq!(message.editing, Some(Edit { id: String::new(), text: "look here".into(), images: None }));
		assert_eq!((kept.edits_not_taken[1].edit.id.as_str(), kept.edits_unsettled[0].edit.id.as_str(), kept.edits_unsettled[0].entry.as_str()), ("C1", "C2", "u4"));
		assert_eq!((kept.gap.as_deref(), kept.edits_not_taken[0].edit.images.as_deref()), (Some("e0"), Some(&[][..])));
		assert_eq!(kept.edits_not_taken.iter().map(|words| words.why).collect::<Vec<_>>(), [Why::Late, Why::TakenBack]);
		let first = br#"{"entries":[],"hasMore":false,"outbox":[{"id":"6F9619FF-8B86-D011-B42D-00C04FC964FF","text":"old","images":[],"sent":true}]}"#;
		let old = Kept::read(first).expect("the first app's copy");
		assert!(old.outbox[0].sent && !old.outbox[0].numbered && !old.outbox[0].taken);
		// What the core writes, it reads again as it was.
		assert_eq!(Kept::read(&kept.bytes()), Some(kept));
	}

	#[test]
	fn a_message_is_known_by_its_words_and_pictures() {
		let picture = Image { data: vec![1].into(), mime_type: "image/png".into() };
		let message = Pending::new("1".into(), "see \u{2764}\u{FE0F}".into(), vec![picture]);
		assert!(message.matches("see \u{2764}", 1, 1));
		assert!(!message.matches("see \u{2764}", 1, 0) && !message.matches("see", 0, 1));
		assert!(!Pending::new("2".into(), String::new(), vec![]).matches("", 0, 0));
	}
}
