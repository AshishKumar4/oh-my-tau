//! What the app keeps of a computer, to open full and to read without a connection: the list, the conversations that
//! were open, and every message that was written and not confirmed yet.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{Sender, channel};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::SystemTime;

use futures_channel::oneshot;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::entry::Entry;
use crate::hub::HubSession;

const CONVERSATIONS: usize = 30;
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
	pub fn new(text: String, images: Vec<Image>) -> Pending {
		Pending { id: new_id(), text, images, sent: false, problem: None, taken: false, listed: false, numbered: false }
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

/// An id no other message has.
pub fn new_id() -> String {
	use std::hash::{BuildHasher, Hasher};
	let mut high = std::collections::hash_map::RandomState::new().build_hasher();
	high.write_u128(SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map_or(0, |time| time.as_nanos()));
	let low = std::collections::hash_map::RandomState::new().build_hasher().finish();
	format!("{:016x}{low:016x}", high.finish())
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

enum Job {
	/// A conversation, made JSON here rather than where it was saved.
	Conversation { file: PathBuf, save: u64 },
	Write { file: PathBuf, data: Vec<u8> },
	/// Answers once everything saved before is on disk, or with why something is not.
	Flush(Box<dyn FnOnce(Result<(), String>) + Send>),
	/// The conversations with something to send, read on the writer so that nobody waits for it.
	Pending(Box<dyn FnOnce(Vec<String>) + Send>),
	RemoveAll,
}

/// Conversations saved and not on disk yet, as they were saved last, and why one could not be written.
#[derive(Default)]
struct Unwritten {
	conversations: HashMap<PathBuf, (u64, Kept)>,
	failed: HashMap<PathBuf, String>,
}

/// The files of one computer. Writes go one after another on a thread of their own, so an older state never lands on a
/// newer one; what is saved can be read back at once, written or not. A conversation that could not be written stays
/// here, is tried again, and makes a flush fail until it is on disk.
#[derive(Clone)]
pub struct LocalCopy {
	folder: PathBuf,
	jobs: Sender<Job>,
	unwritten: Arc<Mutex<Unwritten>>,
	saves: Arc<Mutex<u64>>,
}

impl LocalCopy {
	pub fn new(folder: PathBuf) -> LocalCopy {
		let (jobs, receive) = channel::<Job>();
		let unwritten: Arc<Mutex<Unwritten>> = Arc::default();
		let pending = unwritten.clone();
		let root = folder.clone();
		thread::Builder::new()
			.name("local copy".into())
			.spawn(move || {
				// The save of each file that is on disk: a job for an older one has nothing left to do.
				let mut written: HashMap<PathBuf, u64> = HashMap::new();
				for job in receive {
					match job {
						Job::Conversation { file, save } => {
							if written.get(&file).is_none_or(|on_disk| *on_disk < save) {
								write_conversation(&root, &pending, &file, &mut written);
								prune(&root);
							}
						}
						Job::Write { file, data } => {
							if let Err(error) = write(&root, &file, &data) {
								eprintln!("omoi: {} was not saved: {error}", file.display());
							}
						}
						Job::Flush(done) => {
							// Every save before this one was written, or a newer one of its file, or failed: those are
							// tried again.
							let failed: Vec<PathBuf> = pending.lock().expect("the copy's lock").failed.keys().cloned().collect();
							for file in failed {
								write_conversation(&root, &pending, &file, &mut written);
							}
							let failure = pending.lock().expect("the copy's lock").failed.values().next().cloned();
							done(failure.map_or(Ok(()), Err));
						}
						Job::Pending(done) => done(pending_in(&root, &pending)),
						Job::RemoveAll => {
							let _ = fs::remove_dir_all(&root);
						}
					}
				}
			})
			.expect("a thread for the local copy");
		LocalCopy { folder, jobs, unwritten, saves: Arc::default() }
	}

	/// Settles once everything saved so far is on disk, or with why it is not.
	pub fn flush(&self) -> impl Future<Output = Result<(), String>> + use<> {
		let (done, wait) = oneshot::channel();
		let sent = self.jobs.send(Job::Flush(Box::new(move |result| {
			let _ = done.send(result);
		})));
		async move {
			sent.map_err(|_| "Saving has stopped working.".to_owned())?;
			wait.await.unwrap_or_else(|_| Err("Saving has stopped working.".to_owned()))
		}
	}

	pub fn sessions(&self) -> Vec<HubSession> {
		self.read("sessions").unwrap_or_default()
	}

	pub fn save_sessions(&self, sessions: &[HubSession]) {
		self.write_value("sessions", &sessions);
	}

	/// When each session was last looked at, by its id: epoch milliseconds.
	pub fn seen(&self) -> HashMap<String, f64> {
		self.read("seen").unwrap_or_default()
	}

	pub fn save_seen(&self, seen: &HashMap<String, f64>) {
		self.write_value("seen", seen);
	}

	/// As it was saved last, also while that is still being written.
	pub fn conversation(&self, session_id: &str) -> Option<Kept> {
		let file = self.file(&format!("c-{session_id}"));
		let unwritten = self.unwritten.lock().expect("the copy's lock").conversations.get(&file).map(|(_, kept)| kept.clone());
		unwritten.or_else(|| read_file(&file))
	}

	/// There is a copy, and it cannot be read now.
	pub fn is_closed(&self, session_id: &str) -> bool {
		let file = self.file(&format!("c-{session_id}"));
		file.exists() && fs::read(&file).is_err()
	}

	/// Keeps the newest entries of a conversation and everything it has to send; the newest save wins.
	pub fn save_conversation(&self, kept: Kept, session_id: &str) {
		let file = self.file(&format!("c-{session_id}"));
		let save = {
			let mut saves = self.saves.lock().expect("the copy's lock");
			*saves += 1;
			*saves
		};
		self.unwritten.lock().expect("the copy's lock").conversations.insert(file.clone(), (save, kept));
		let _ = self.jobs.send(Job::Conversation { file, save });
	}

	/// The conversations with messages that were written and not confirmed, by their session ids, once the writer
	/// read them.
	pub fn pending(&self) -> impl Future<Output = Vec<String>> + use<> {
		let (done, wait) = oneshot::channel();
		let _ = self.jobs.send(Job::Pending(Box::new(move |found| {
			let _ = done.send(found);
		})));
		async move { wait.await.unwrap_or_default() }
	}

	/// Removes everything kept of this computer.
	pub fn remove(&self) {
		let _ = self.jobs.send(Job::RemoveAll);
	}

	fn file(&self, name: &str) -> PathBuf {
		// A session id comes from the computer; it stays a plain file name.
		let plain: String = name.chars().filter(|c| c.is_alphanumeric() || *c == '-' || *c == '_').collect();
		self.folder.join(format!("{plain}.json"))
	}

	fn read<Value: DeserializeOwned>(&self, name: &str) -> Option<Value> {
		read_file(&self.file(name))
	}

	fn write_value(&self, name: &str, value: &impl Serialize) {
		let data = serde_json::to_vec(value).expect("what the copy keeps is JSON");
		let _ = self.jobs.send(Job::Write { file: self.file(name), data });
	}
}

/// Writes a conversation as it was saved last, which is the save asked for or a newer one; one that cannot be written
/// stays to be tried again.
fn write_conversation(folder: &Path, unwritten: &Mutex<Unwritten>, file: &Path, written: &mut HashMap<PathBuf, u64>) {
	let Some((at, kept)) = unwritten.lock().expect("the copy's lock").conversations.get(file).cloned() else { return };
	let data = serde_json::to_vec(&kept).expect("a conversation is JSON");
	let result = write(folder, file, &data);
	let mut unwritten = unwritten.lock().expect("the copy's lock");
	match result {
		Ok(()) => {
			written.insert(file.to_owned(), at);
			unwritten.failed.remove(file);
			if unwritten.conversations.get(file).is_some_and(|(newest, _)| *newest == at) {
				unwritten.conversations.remove(file);
			}
		}
		Err(error) => {
			unwritten.failed.insert(file.to_owned(), format!("{} could not be saved: {error}", file.display()));
		}
	}
}

fn pending_in(folder: &Path, unwritten: &Mutex<Unwritten>) -> Vec<String> {
	let saved: HashMap<PathBuf, Kept> = unwritten.lock().expect("the copy's lock").conversations.iter().map(|(file, (_, kept))| (file.clone(), kept.clone())).collect();
	let listing = fs::read_dir(folder).into_iter().flatten().flatten().map(|item| item.path());
	let files: std::collections::HashSet<PathBuf> = listing.chain(saved.keys().cloned()).collect();
	let mut found: Vec<String> = files
		.into_iter()
		.filter_map(|file| {
			let id = file.file_stem()?.to_str()?.strip_prefix("c-")?.to_owned();
			let kept = saved.get(&file).cloned().or_else(|| read_file::<Kept>(&file))?;
			(!kept.outbox.is_empty()).then_some(id)
		})
		.collect();
	found.sort();
	found
}

fn read_file<Value: DeserializeOwned>(file: &Path) -> Option<Value> {
	serde_json::from_slice(&fs::read(file).ok()?).ok()
}

fn write(folder: &Path, file: &Path, data: &[u8]) -> std::io::Result<()> {
	fs::create_dir_all(folder)?;
	let temporary = file.with_extension("json.new");
	fs::write(&temporary, data)?;
	fs::rename(&temporary, file)
}

fn prune(folder: &Path) {
	let Ok(listing) = fs::read_dir(folder) else { return };
	let mut kept: Vec<(PathBuf, SystemTime)> = listing
		.flatten()
		.filter(|item| item.file_name().to_string_lossy().starts_with("c-") && item.path().extension().is_some_and(|end| end == "json"))
		.map(|item| (item.path(), item.metadata().and_then(|meta| meta.modified()).unwrap_or(SystemTime::UNIX_EPOCH)))
		.collect();
	kept.sort_by_key(|item| std::cmp::Reverse(item.1));
	for (file, _) in kept.into_iter().skip(CONVERSATIONS) {
		// What was written and not sent yet is nowhere else, so one that cannot be read stays.
		let Some(conversation) = read_file::<Kept>(&file) else { continue };
		if conversation.outbox.is_empty() {
			let _ = fs::remove_file(file);
		}
	}
}

#[cfg(test)]
mod tests {
	use futures_executor::block_on;

	use super::*;

	/// A save queued after a flush does not let the flush answer for an older save that was never written: the flush
	/// answers once that save, or a newer one, is on disk.
	#[test]
	fn a_flush_answers_for_what_was_saved_before_it() {
		let root = std::env::temp_dir().join(format!("omoi-test-{}", new_id()));
		let copy = LocalCopy::new(root.clone());
		let marked = |text: &str| Kept { outbox: vec![Pending { sent: true, ..Pending::new(text.into(), vec![]) }], ..Kept::default() };
		copy.save_conversation(marked("A"), "c");
		let flushed = copy.flush();
		copy.save_conversation(marked("B"), "c");
		block_on(flushed).expect("on disk");
		let on_disk: Kept = serde_json::from_slice(&fs::read(root.join("c-c.json")).expect("the file")).expect("a conversation");
		assert!(on_disk.outbox.iter().all(|message| message.sent));
		let _ = std::fs::remove_dir_all(root);
	}

	/// What waits to be sent is found again after a restart, whatever the list says first.
	#[test]
	fn pending_messages_are_found_on_disk() {
		let root = std::env::temp_dir().join(format!("omoi-test-{}", new_id()));
		let copy = LocalCopy::new(root.clone());
		copy.save_conversation(Kept { outbox: vec![Pending::new("later".into(), vec![])], ..Kept::default() }, "waits");
		copy.save_conversation(Kept::default(), "done");
		assert_eq!(block_on(copy.pending()), ["waits"]);
		block_on(copy.flush()).expect("on disk");
		assert_eq!(block_on(LocalCopy::new(root.clone()).pending()), ["waits"]);
		let _ = std::fs::remove_dir_all(root);
	}
}
