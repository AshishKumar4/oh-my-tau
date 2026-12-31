//! What a stretch of work adds up to: all that its one closed line shows. The computer counts a stretch that way when it
//! keeps the steps back until the reader opens it, and the app counts what it has: with the same code.

use std::collections::HashSet;
use std::ops::Range;

use serde::{Deserialize, Serialize};

use crate::entry::Entry;
use crate::rows::Row;
use crate::step::{Kind, Step};
use crate::turn::{EventKind, Turn, Work};

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Tally {
	/// The id of its first piece, by which its row is known.
	pub id: String,
	/// What was done, in the order it first came.
	pub done: Vec<Done>,
	/// How many steps failed.
	pub failed: i64,
	/// The files that changed, each once.
	pub changes: Vec<ChangedFile>,
	/// The tool of its last step.
	#[serde(skip_serializing_if = "Option::is_none")]
	pub last: Option<String>,
	/// Seconds since 1970 from the start of its first step to the end of its last.
	#[serde(skip_serializing_if = "Option::is_none")]
	pub started_at: Option<f64>,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub ended_at: Option<f64>,
	pub cost: f64,
}

/// Something done, and how often: "ran % command", 4.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Done {
	pub what: String,
	pub times: i64,
}

/// Fewer entries than this are not worth keeping back.
const SHORTEST: usize = 8;

/// A stretch of a page that one entry stands for: `count` of its entries from `first`.
#[derive(Debug, Clone, PartialEq)]
pub struct Folded {
	pub first: usize,
	pub count: usize,
	pub entry: Entry,
}

/// The stretches of a page's entries that the computer keeps back: long ones, in which nothing stands that a reader
/// reads by itself. A call keeps its result beside it, so one that still runs stays, for the result to come.
pub fn stretches(entries: &[Entry]) -> Vec<Folded> {
	// Numbers of calls come again: a result belongs to the last call of its number before it.
	let mut results: HashSet<&str> = HashSet::new();
	let mut runs: Vec<bool> = entries.iter().rev().map(|entry| {
		results.extend(answered(entry));
		calls(entry).filter(|call| !results.remove(call)).count() > 0
	}).collect();
	runs.reverse();
	let mut found = Vec::new();
	let mut shown: HashSet<&str> = HashSet::new();
	let mut first = 0;
	for (at, entry) in entries.iter().enumerate() {
		let is_kept = answered(entry).map_or_else(|| !runs[at] && is_work(entry), |call| !shown.contains(call));
		if is_kept {
			for call in calls(entry) {
				shown.remove(call);
			}
			continue;
		}
		shown.extend(calls(entry));
		found.extend(stretch(entries, first..at));
		first = at + 1;
	}
	found.extend(stretch(entries, first..entries.len()));
	found
}

/// The calls of a message, by their numbers.
fn calls(entry: &Entry) -> impl Iterator<Item = &str> {
	entry.blocks().iter().filter(|block| block.kind == "toolCall").filter_map(|block| block.id.as_deref())
}

/// The call an entry is the result of.
fn answered(entry: &Entry) -> Option<&str> {
	entry.message.as_ref()?.tool_call_id.as_deref()
}

fn stretch(entries: &[Entry], range: Range<usize>) -> Option<Folded> {
	// At the end, the thoughts after its last step can be what it thinks now; a wait between them shows nothing.
	let is_end = range.end == entries.len();
	let thoughts = entries[range.clone()].iter().rev().take_while(|entry| is_end && thinks(entry)).count();
	let kept = &entries[range.start..range.end - thoughts];
	if kept.len() < SHORTEST {
		return None;
	}
	// The results of a message come with it, in whatever order they were written.
	let to = kept.iter().rev().find(|entry| answered(entry).is_none())?;
	let entry = Entry { to: Some(to.id.clone()), tally: Some(Tally::of_entries(kept)?), ..Entry::new("steps", &kept[0].id, kept[0].timestamp.clone()) };
	Some(Folded { first: range.start, count: kept.len(), entry })
}

/// The model thinks or waits in it, and does nothing.
fn thinks(entry: &Entry) -> bool {
	let waits = |tool: Option<&str>| tool.is_some_and(|tool| Kind::of(tool) == Kind::Wait);
	match entry.role() {
		Some("assistant") => entry.blocks().iter().filter(|block| block.kind == "toolCall").all(|block| waits(block.name.as_deref())),
		Some("toolResult") => waits(entry.message.as_ref().and_then(|message| message.tool_name.as_deref())),
		_ => false,
	}
}

/// Steps, thoughts and news alone.
fn is_work(entry: &Entry) -> bool {
	entry.role() != Some("user") && Turn::turns(std::slice::from_ref(entry)).iter().all(|turn| turn.work.iter().all(|item| !matches!(item, Work::Said { .. }) && !item.stands_alone()))
}

/// What became of a file, counted.
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ChangedFile {
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub path: Option<String>,
	pub added: i64,
	pub removed: i64,
}

impl Tally {
	pub fn of(items: &[Work]) -> Tally {
		let mut tally = Tally { id: items.first().map(|item| item.id().to_owned()).unwrap_or_default(), ..Tally::default() };
		for item in items {
			match item {
				Work::Step(step) => tally.step(step),
				Work::Event(event) => match &event.kind {
					EventKind::Message { .. } => tally.count("got % message", 1),
					EventKind::Report(_) => tally.count("% agent finished", 1),
					EventKind::Jobs(jobs) => tally.count("% job finished", jobs.len()),
					_ => tally.count("% notice", 1),
				},
				Work::Said { .. } => tally.count("% remark", 1),
				Work::Thought { .. } => {}
				Work::Kept(stretch) => tally.add(&stretch.tally),
			}
		}
		tally
	}

	/// What a stretch of one turn's entries adds up to; none when a reader would see something of its own in it, or
	/// thoughts alone.
	fn of_entries(entries: &[Entry]) -> Option<Tally> {
		let turns = Turn::turns(entries);
		let [turn] = turns.as_slice() else { return None };
		let rows = Row::of_turn(turn, false);
		let [Row::Work { items, .. }] = rows.as_slice() else { return None };
		Some(Tally { cost: turn.cost, ..Tally::of(items) })
	}

	fn step(&mut self, step: &Step) {
		match step.kind {
			Kind::Run | Kind::Code => self.count("ran % command", 1),
			Kind::Read => self.count("read % file", 1),
			Kind::Search => self.count("% search", 1),
			Kind::Edit => self.count("edited % file", 1),
			Kind::Web => self.count("% web search", 1),
			Kind::Agent => self.count("started % agent", step.facts.agents.as_ref().map_or(1, |agents| agents.len().max(1))),
			Kind::Message => self.count("wrote % message", 1),
			Kind::Todo => self.count("updated the todos", 1),
			Kind::Wait | Kind::Memory | Kind::Ask | Kind::Other => self.count("% other step", 1),
		}
		self.failed += i64::from(step.failed);
		for change in step.facts.changes.iter().flatten() {
			self.change(&ChangedFile { path: change.path.clone(), added: change.added, removed: change.removed });
		}
		self.last = Some(step.tool.clone());
		if let (Some(start), Some(took)) = (step.started_at, step.seconds()) {
			self.span(start, start + took);
		}
	}

	/// What came after it, too.
	fn add(&mut self, other: &Tally) {
		for done in &other.done {
			self.count_more(&done.what, done.times);
		}
		self.failed += other.failed;
		for change in &other.changes {
			self.change(change);
		}
		self.last = other.last.clone().or(self.last.take());
		if let (Some(start), Some(end)) = (other.started_at, other.ended_at) {
			self.span(start, end);
		}
		self.cost += other.cost;
	}

	fn count(&mut self, what: &str, times: usize) {
		self.count_more(what, i64::try_from(times).expect("a count fits 64 bits"));
	}

	fn count_more(&mut self, what: &str, times: i64) {
		match self.done.iter_mut().find(|known| known.what == what) {
			Some(known) => known.times += times,
			None => self.done.push(Done { what: what.to_owned(), times }),
		}
	}

	fn change(&mut self, change: &ChangedFile) {
		match self.changes.iter_mut().find(|known| known.path == change.path) {
			Some(known) => {
				known.added += change.added;
				known.removed += change.removed;
			}
			None => self.changes.push(change.clone()),
		}
	}

	fn span(&mut self, start: f64, end: f64) {
		self.started_at = Some(self.started_at.map_or(start, |known| known.min(start)));
		self.ended_at = Some(self.ended_at.map_or(end, |known| known.max(end)));
	}

	/// "Ran 4 commands, edited 2 files, 3 messages".
	pub fn words(&self) -> String {
		const REST: &str = "% other step";
		let mut parts: Vec<String> = Vec::new();
		let ordered = self.done.iter().filter(|done| done.what != REST).chain(self.done.iter().filter(|done| done.what == REST));
		for Done { what, times } in ordered {
			if !what.contains('%') {
				parts.push(what.clone());
				continue;
			}
			let words: Vec<&str> = what.split(' ').collect();
			let noun_at = words.iter().position(|word| *word == "finished").map_or(words.len() - 1, |at| at - 1);
			let noun = words[noun_at];
			let many = if *times == 1 {
				noun.to_owned()
			} else if noun.ends_with("search") {
				format!("{noun}es")
			} else {
				format!("{noun}s")
			};
			let phrase: Vec<String> = words
				.iter()
				.enumerate()
				.map(|(at, word)| if *word == "%" { times.to_string() } else if at == noun_at { many.clone() } else { (*word).to_owned() })
				.collect();
			parts.push(phrase.join(" "));
		}
		let text = parts.join(", ");
		let mut chars = text.chars();
		match chars.next() {
			Some(first) => first.to_uppercase().chain(chars).collect(),
			None => text,
		}
	}

	/// How long it took, once that is worth telling.
	pub fn seconds(&self) -> Option<f64> {
		Some(self.ended_at? - self.started_at?).filter(|seconds| *seconds >= 0.95)
	}

	/// What its last step was.
	pub fn kind(&self) -> Option<Kind> {
		self.last.as_deref().map(Kind::of)
	}
}
