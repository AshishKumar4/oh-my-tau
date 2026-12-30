//! Measures the calls an app makes, on the frames `conversation` wrote: opening the conversation from its copy and the
//! first snapshot, the whole of it at once, a reply word by word, an entry and a status written into it. Prints times,
//! counts and a hash of what the app was given, never what is in it. Usage: `measure <folder> [rounds]`.

use std::fs;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::Path;
use std::time::{Duration, Instant};

use omoi_core::conversation::Change;
use omoi_core::copy::Found;
use omoi_core_ffi::{Conversation, Update, View};

fn read(folder: &Path, name: &str) -> Vec<u8> {
	fs::read(folder.join(name)).unwrap_or_else(|error| panic!("{name}: {error}"))
}

fn took(times: &mut [Duration]) -> String {
	times.sort();
	let at = |percent: usize| times[(times.len() - 1) * percent / 100];
	format!("median {:>9.1?}  p99 {:>9.1?}  max {:>9.1?}  ({} times)", at(50), at(99), times[times.len() - 1], times.len())
}

/// What the app was given, as a number that is the same for the same conversation.
fn hash(view: &View) -> u64 {
	let mut hasher = DefaultHasher::new();
	for entry in &view.entries {
		serde_json::to_string(entry).expect("an entry is JSON").hash(&mut hasher);
	}
	hasher.finish()
}

fn changed(update: &Update) -> usize {
	update.changes.iter().filter(|change| !matches!(change, Change::Reply(None))).count()
}

fn main() {
	let mut arguments = std::env::args().skip(1);
	let folder = std::path::PathBuf::from(arguments.next().expect("usage: measure <folder> [rounds]"));
	let rounds: usize = arguments.next().map_or(20, |rounds| rounds.parse().expect("a number of rounds"));
	let (copy, open, long, entry, status) = (read(&folder, "copy.json"), read(&folder, "open.json"), read(&folder, "long.json"), read(&folder, "entry.json"), read(&folder, "status.json"));
	let reply: Vec<Vec<u8>> = fs::read_to_string(folder.join("reply.jsonl")).expect("reply.jsonl").lines().filter(|line| !line.is_empty()).map(|line| line.as_bytes().to_vec()).collect();
	let session = Some("s-bench".to_owned());

	let mut opening = Vec::new();
	let mut view = None;
	for _ in 0..rounds {
		let start = Instant::now();
		let conversation = Conversation::new(1, session.clone(), Found::Bytes(copy.clone()));
		conversation.read(open.clone()).expect("the first snapshot");
		view = Some(conversation.view());
		opening.push(start.elapsed());
	}
	let view = view.expect("a round");
	println!("open, copy and first snapshot: {}  entries {} hash {:016x}", took(&mut opening), view.entries.len(), hash(&view));

	let mut whole = Vec::new();
	let mut conversation = None;
	for _ in 0..rounds.min(5) {
		let start = Instant::now();
		let opened = Conversation::new(1, session.clone(), Found::Nothing);
		opened.read(long.clone()).expect("the long snapshot");
		let view = opened.view();
		whole.push(start.elapsed());
		conversation = Some((opened, view.entries.len(), hash(&view)));
	}
	let (conversation, entries, hashed) = conversation.expect("a round");
	println!("open, all of it at once:       {}  entries {entries} hash {hashed:016x}", took(&mut whole));

	let mut words = Vec::new();
	let mut changes = 0;
	for frame in &reply {
		let start = Instant::now();
		let update = conversation.read(frame.clone()).expect("a reply frame");
		words.push(start.elapsed());
		changes += changed(&update);
	}
	println!("a reply's frame, long open:    {}  changes {changes}", took(&mut words));

	let mut written = Vec::new();
	for _ in 0..rounds {
		let start = Instant::now();
		let update = conversation.read(entry.clone()).expect("an entry");
		written.push(start.elapsed());
		assert_eq!(changed(&update), 1);
	}
	println!("an entry written, long open:   {}", took(&mut written));

	let mut statuses = Vec::new();
	for _ in 0..rounds {
		let start = Instant::now();
		conversation.read(status.clone()).expect("a status");
		statuses.push(start.elapsed());
	}
	println!("one agent changed, all named:  {}  bytes {}", took(&mut statuses), status.len());

	let mut calls = Vec::new();
	for _ in 0..rounds * 100 {
		let start = Instant::now();
		conversation.set_takes_messages(false);
		calls.push(start.elapsed());
	}
	println!("a call that changes nothing:   {}", took(&mut calls));
}
