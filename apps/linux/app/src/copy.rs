//! Where the app keeps what it has of a computer, to open full and to read without a connection: the list, when each
//! session was looked at, and the copies of conversations the core asks to keep, with every message that was written
//! and not confirmed yet.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{Sender, channel};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::SystemTime;

use futures_channel::oneshot;
use omoi_core::copy::{Found, Kept, Note};
use omoi_core::hub::HubSession;
use serde::Serialize;
use serde::de::DeserializeOwned;

const CONVERSATIONS: usize = 30;

type Done = Box<dyn FnOnce(Result<(), String>) + Send>;

enum Job {
	/// A conversation's copy, as it was saved last: `done` hears once that save, or a newer one, is on disk.
	Conversation { file: PathBuf, save: u64, done: Done },
	Write { file: PathBuf, data: Vec<u8> },
	Remove { file: PathBuf },
	/// Answers once everything saved before is on disk, or with why something is not.
	Flush(Done),
	/// The conversations with something to send, read on the writer so that nobody waits for it.
	Pending(Box<dyn FnOnce(Vec<String>) + Send>),
	RemoveAll,
}

/// Copies saved and not on disk yet, as they were saved last, and why one could not be written.
#[derive(Default)]
struct Unwritten {
	conversations: HashMap<PathBuf, (u64, Vec<u8>)>,
	failed: HashMap<PathBuf, String>,
}

/// The files of one computer. Writes go one after another on a thread of their own, so an older state never lands on a
/// newer one; what is saved can be read back at once, written or not. A copy that could not be written stays here, is
/// tried again, and makes a flush fail until it is on disk.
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
						Job::Conversation { file, save, done } => {
							if written.get(&file).is_none_or(|on_disk| *on_disk < save) {
								write_conversation(&root, &pending, &file, &mut written);
								prune(&root);
							}
							let failure = pending.lock().expect("the copy's lock").failed.get(&file).cloned();
							let on_disk = written.get(&file).is_some_and(|on_disk| *on_disk >= save);
							done(if on_disk { Ok(()) } else { Err(failure.unwrap_or_else(|| "It was not written.".to_owned())) });
						}
						Job::Write { file, data } => {
							if let Err(error) = write(&root, &file, &data) {
								eprintln!("omoi: {} was not saved: {error}", file.display());
							}
						}
						Job::Remove { file } => {
							if let Err(error) = fs::remove_file(&file).or_else(|error| if error.kind() == std::io::ErrorKind::NotFound { Ok(()) } else { Err(error) }) {
								eprintln!("omoi: {} was not removed: {error}", file.display());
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

	/// The copy of a conversation as it was saved last, also while that is still being written.
	pub fn conversation(&self, session_id: &str) -> Found {
		let file = self.file(&format!("c-{session_id}"));
		let unwritten = self.unwritten.lock().expect("the copy's lock").conversations.get(&file).map(|(_, bytes)| bytes.clone());
		match unwritten {
			Some(bytes) => Found::Bytes(bytes),
			None if !file.exists() => Found::Nothing,
			None => fs::read(&file).map_or(Found::Unreadable, Found::Bytes),
		}
	}

	/// Keeps the copy of a conversation; the newest save wins. Settles once it, or a newer save, is on disk, or with why
	/// it is not.
	pub fn save_conversation(&self, session_id: &str, bytes: Vec<u8>) -> impl Future<Output = Result<(), String>> + use<> {
		let file = self.file(&format!("c-{session_id}"));
		let save = {
			let mut saves = self.saves.lock().expect("the copy's lock");
			*saves += 1;
			*saves
		};
		self.unwritten.lock().expect("the copy's lock").conversations.insert(file.clone(), (save, bytes));
		let (done, wait) = oneshot::channel();
		let sent = self.jobs.send(Job::Conversation {
			file,
			save,
			done: Box::new(move |result| {
				let _ = done.send(result);
			}),
		});
		async move {
			sent.map_err(|_| "Saving has stopped working.".to_owned())?;
			wait.await.unwrap_or_else(|_| Err("Saving has stopped working.".to_owned()))
		}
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

	/// Keeps what was written in session `pid` before it knew its conversation, in place of the note before.
	pub fn save_note(&self, pid: i64, bytes: Vec<u8>) {
		let _ = self.jobs.send(Job::Write { file: self.file(&format!("starting-{pid}")), data: bytes });
	}

	/// What was written in session `pid` before a restart, while it did not know its conversation.
	pub fn note(&self, pid: i64) -> Option<Note> {
		Note::read(&fs::read(self.file(&format!("starting-{pid}"))).ok()?)
	}

	pub fn remove_note(&self, pid: i64) {
		let _ = self.jobs.send(Job::Remove { file: self.file(&format!("starting-{pid}")) });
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
		serde_json::from_slice(&fs::read(self.file(name)).ok()?).ok()
	}

	fn write_value(&self, name: &str, value: &impl Serialize) {
		let data = serde_json::to_vec(value).expect("what the copy keeps is JSON");
		let _ = self.jobs.send(Job::Write { file: self.file(name), data });
	}
}

/// Writes a copy as it was saved last, which is the save asked for or a newer one; one that cannot be written stays to
/// be tried again.
fn write_conversation(folder: &Path, unwritten: &Mutex<Unwritten>, file: &Path, written: &mut HashMap<PathBuf, u64>) {
	let Some((at, bytes)) = unwritten.lock().expect("the copy's lock").conversations.get(file).cloned() else { return };
	let result = write(folder, file, &bytes);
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
	let saved: HashMap<PathBuf, Vec<u8>> = unwritten.lock().expect("the copy's lock").conversations.iter().map(|(file, (_, bytes))| (file.clone(), bytes.clone())).collect();
	let listing = fs::read_dir(folder).into_iter().flatten().flatten().map(|item| item.path());
	let files: std::collections::HashSet<PathBuf> = listing.chain(saved.keys().cloned()).collect();
	let mut found: Vec<String> = files
		.into_iter()
		.filter_map(|file| {
			let id = file.file_stem()?.to_str()?.strip_prefix("c-")?.to_owned();
			let kept = saved.get(&file).cloned().or_else(|| fs::read(&file).ok()).and_then(|bytes| Kept::read(&bytes))?;
			(!kept.outbox.is_empty()).then_some(id)
		})
		.collect();
	found.sort();
	found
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
		let Some(conversation) = fs::read(&file).ok().and_then(|bytes| Kept::read(&bytes)) else { continue };
		if conversation.outbox.is_empty() {
			let _ = fs::remove_file(file);
		}
	}
}

#[cfg(test)]
mod tests {
	use futures_executor::block_on;
	use omoi_core::copy::Pending;

	use super::*;

	fn folder() -> PathBuf {
		std::env::temp_dir().join(format!("omoi-test-{}-{:?}", std::process::id(), std::thread::current().id()))
	}

	fn waiting(id: &str, text: &str, sent: bool) -> Vec<u8> {
		let mut message = Pending::new(id.into(), text.into(), vec![]);
		message.sent = sent;
		Kept { outbox: vec![message], ..Kept::default() }.bytes()
	}

	/// A save is answered once it, or a newer one of its file, is on disk; one queued after it does not answer for it.
	#[test]
	fn a_save_answers_once_it_is_on_disk() {
		let root = folder();
		let copy = LocalCopy::new(root.clone());
		let first = copy.save_conversation("c", waiting("1", "A", true));
		let flushed = copy.flush();
		let second = copy.save_conversation("c", waiting("2", "B", true));
		block_on(first).expect("on disk");
		block_on(flushed).expect("on disk");
		block_on(second).expect("on disk");
		let on_disk = Kept::read(&fs::read(root.join("c-c.json")).expect("the file")).expect("a conversation");
		assert!(on_disk.outbox.iter().all(|message| message.sent && message.text == "B"));
		let _ = fs::remove_dir_all(root);
	}

	/// What waits to be sent is found again after a restart, whatever the list says first; read at once, a copy is what
	/// was saved, written or not.
	#[test]
	fn pending_messages_are_found_on_disk() {
		let root = folder();
		let copy = LocalCopy::new(root.clone());
		let saved = copy.save_conversation("waits", waiting("1", "later", false));
		assert_eq!(copy.conversation("waits"), Found::Bytes(waiting("1", "later", false)));
		let _ = copy.save_conversation("done", Kept::default().bytes());
		assert_eq!(block_on(copy.pending()), ["waits"]);
		block_on(saved).expect("on disk");
		block_on(copy.flush()).expect("on disk");
		assert_eq!(block_on(LocalCopy::new(root.clone()).pending()), ["waits"]);
		assert_eq!(copy.conversation("never"), Found::Nothing);
		let _ = fs::remove_dir_all(root);
	}

	fn outbox(copy: &LocalCopy, session_id: &str) -> Option<Vec<String>> {
		let Found::Bytes(bytes) = copy.conversation(session_id) else { return None };
		Kept::read(&bytes).map(|kept| kept.outbox.into_iter().map(|message| message.text).collect())
	}

	/// The list and a conversation read back as they were saved; of the conversations, the newest are kept, and every
	/// one with something to send.
	#[test]
	fn the_copy_keeps_the_newest_conversations_and_what_was_not_sent() {
		let root = folder();
		let copy = LocalCopy::new(root.clone());
		let list: Vec<HubSession> = serde_json::from_str(
			r#"[{"pid":7,"sessionId":"s","project":"/a/b","status":"idle","line":"Done.","since":1798420925405,"runningAgents":0,"controllable":true}]"#,
		)
		.expect("a list");
		copy.save_sessions(&list);
		let entry: omoi_core::entry::Entry = serde_json::from_str(
			r#"{"type":"message","id":"1","message":{"role":"assistant","content":[{"type":"thinking","thinking":"Hm","elided":3},{"type":"toolCall","id":"c","name":"bash","arguments":{"command":"ls"}}]}}"#,
		)
		.expect("an entry");
		let kept = Kept { entries: vec![entry.clone()], has_more: true, outbox: vec![Pending::new("1".into(), "later".into(), vec![])], ..Kept::default() };
		block_on(copy.save_conversation("s", kept.bytes())).expect("on disk");
		block_on(copy.flush()).expect("on disk");
		assert_eq!(copy.sessions(), list);
		let Found::Bytes(bytes) = copy.conversation("s") else { panic!("the copy of s") };
		assert_eq!(Kept::read(&bytes).map(|kept| kept.entries), Some(vec![entry]));

		let _ = copy.save_conversation("waits", waiting("2", "still here", false));
		let _ = copy.save_conversation("old", Kept::default().bytes());
		for number in 0..40 {
			std::thread::sleep(std::time::Duration::from_millis(2));
			let _ = copy.save_conversation(&format!("later-{number}"), Kept::default().bytes());
		}
		block_on(copy.flush()).expect("on disk");
		assert_eq!(copy.conversation("old"), Found::Nothing);
		assert_ne!(copy.conversation("later-39"), Found::Nothing);
		assert_eq!(outbox(&copy, "waits"), Some(vec!["still here".to_owned()]));
		let _ = fs::remove_dir_all(root);
	}

	/// A save that cannot be written says why, and is written once the folder takes it again.
	#[test]
	fn a_save_that_is_not_written_says_why() {
		use std::os::unix::fs::PermissionsExt;
		let root = folder();
		fs::create_dir_all(&root).expect("a folder");
		let copy = LocalCopy::new(root.clone());
		fs::set_permissions(&root, fs::Permissions::from_mode(0o500)).expect("the folder");
		block_on(copy.save_conversation("a", waiting("1", "kept?", true))).expect_err("the folder takes nothing");
		assert_eq!(block_on(copy.pending()), ["a"]);
		fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).expect("the folder");
		block_on(copy.flush()).expect("written now");
		assert!(root.join("c-a.json").exists());
		let _ = fs::remove_dir_all(root);
	}
}
