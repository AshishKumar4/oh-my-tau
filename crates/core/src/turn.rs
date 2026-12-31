//! One request and everything that came of it, in the order it came.

use std::collections::HashMap;

use crate::entry::{Entry, Job, NoticeFile, NoticeNote};
use crate::step::Step;
use crate::tally::Tally;
use crate::text::without_model_tags;

#[derive(Debug, Clone, PartialEq)]
pub enum Work {
	/// What the model thought, and how much of it is left out here.
	Thought { id: String, text: String, elided: i64 },
	Step(Step),
	/// Something the model said along the way.
	Said { id: String, text: String },
	Event(Event),
	/// A stretch of work that is on the computer alone, but for what it adds up to.
	Kept(Stretch),
}

/// Work the computer keeps back until the reader opens it: its entries from `from` to `to`.
#[derive(Debug, Clone, PartialEq)]
pub struct Stretch {
	pub from: String,
	pub to: String,
	pub tally: Tally,
}

impl Work {
	pub fn id(&self) -> &str {
		match self {
			Work::Thought { id, .. } | Work::Said { id, .. } => id,
			Work::Step(step) => &step.id,
			Work::Event(event) => &event.id,
			Work::Kept(stretch) => &stretch.tally.id,
		}
	}

	/// Matters to the reader on its own: a question, a failure, a break in the conversation.
	pub fn stands_alone(&self) -> bool {
		match self {
			Work::Step(step) => step.kind == crate::step::Kind::Ask,
			Work::Event(event) => matches!(event.kind, EventKind::Failure { .. } | EventKind::Stopped | EventKind::Compacted { .. }),
			_ => false,
		}
	}
}

/// What happened beside the model's own work.
#[derive(Debug, Clone, PartialEq)]
pub struct Event {
	pub id: String,
	pub kind: EventKind,
}

#[derive(Debug, Clone, PartialEq)]
pub enum EventKind {
	Jobs(Vec<Job>),
	/// An agent is done, and what it wrote.
	Report(Job),
	Message { from: String, text: String },
	Advice(Vec<NoticeNote>),
	Files(Vec<NoticeFile>),
	Compacted { summary: String },
	Model(String),
	Thinking(String),
	Command { command: String, output: String, failed: bool },
	Stopped,
	/// And how many times in a row it failed that way.
	Failure { text: String, times: usize },
	Note(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Prompt {
	pub text: String,
	pub images: usize,
}

/// Where a turn stands among the entries: its own, one after another, and the results that end its calls and came
/// in later turns. An app that builds a turn's work itself reads these, and builds again only the turns that changed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnBounds {
	/// The id of its first entry, as `Turn::id`.
	pub id: String,
	/// Its entries: `count` of them from `first`.
	pub first: usize,
	pub count: usize,
	/// Entries of later turns that are the results of its calls.
	pub results: Vec<usize>,
}

/// The turns of the entries as `Turn::turns` makes them, without what is in them: a turn begins with each user message,
/// or with the first entry; a result belongs to the last call of its number before it. Entries are added at the end and
/// taken back from the end, so that an entry written there costs the same however many came before it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Turns {
	bounds: Vec<TurnBounds>,
	/// The turns of the calls of each number, the last one last.
	calls: HashMap<String, Vec<usize>>,
	/// Each call's entry and number, in order: what taking entries back takes back.
	called: Vec<(usize, String)>,
	/// How many entries the turns are of.
	entries: usize,
}

impl Turns {
	pub fn of(entries: &[Entry]) -> Turns {
		let mut turns = Turns::default();
		for entry in entries {
			turns.add(entry);
		}
		turns
	}

	pub fn bounds(&self) -> &[TurnBounds] {
		&self.bounds
	}

	/// Adds the next entry; the first turn it changed.
	pub fn add(&mut self, entry: &Entry) -> usize {
		let at = self.entries;
		self.entries += 1;
		if entry.role() == Some("user") || self.bounds.is_empty() {
			self.bounds.push(TurnBounds { id: entry.id.clone(), first: at, count: 0, results: Vec::new() });
		}
		let last = self.bounds.len() - 1;
		self.bounds[last].count += 1;
		if entry.role() == Some("assistant") {
			for block in entry.blocks().iter().filter(|block| block.kind == "toolCall") {
				let call = block.id.clone().unwrap_or_default();
				self.calls.entry(call.clone()).or_default().push(last);
				self.called.push((at, call));
			}
		}
		let call = entry.message.as_ref().and_then(|message| message.tool_call_id.as_deref());
		match call.and_then(|call| self.calls.get(call)?.last()) {
			Some(&turn) if turn != last => {
				self.bounds[turn].results.push(at);
				turn
			}
			_ => last,
		}
	}

	/// Takes back the entries from `at` on, as if they had never been added; the first turn that changed.
	pub fn take_back(&mut self, at: usize) -> Option<usize> {
		if at >= self.entries {
			return None;
		}
		self.entries = at;
		while let Some((_, call)) = self.called.pop_if(|(entry, _)| *entry >= at) {
			if let Some(turns) = self.calls.get_mut(&call) {
				turns.pop();
			}
		}
		let kept = self.bounds.partition_point(|turn| turn.first < at);
		self.bounds.truncate(kept);
		// The turn `at` was in: gone, or now shorter.
		let mut changed = kept;
		if let Some(last) = self.bounds.last_mut().filter(|last| last.first + last.count > at) {
			last.count = at - last.first;
			changed = kept - 1;
		}
		for (turn, bounds) in self.bounds.iter_mut().enumerate() {
			if bounds.results.last().is_some_and(|&result| result >= at) {
				bounds.results.retain(|&result| result < at);
				changed = changed.min(turn);
			}
		}
		Some(changed)
	}
}

#[derive(Debug, Clone, PartialEq)]
pub struct Turn {
	pub id: String,
	pub prompt: Option<Prompt>,
	pub work: Vec<Work>,
	pub started_at: Option<f64>,
	pub ended_at: Option<f64>,
	pub cost: f64,
}

impl Turn {
	fn new(id: &str, prompt: Option<Prompt>, started_at: Option<f64>) -> Turn {
		Turn { id: id.to_owned(), prompt, work: Vec::new(), started_at, ended_at: None, cost: 0.0 }
	}

	/// Where the text after the last step starts: what is left to read once the turn is over. Notices can follow it.
	pub fn answer_start(&self) -> usize {
		let done = self.work.iter().rposition(|item| matches!(item, Work::Step(_) | Work::Thought { .. } | Work::Kept(_))).map_or(0, |at| at + 1);
		let is_said = |item: &Work| matches!(item, Work::Said { .. });
		if self.work[done..].iter().any(is_said) { done } else { self.work.iter().rposition(is_said).unwrap_or(done) }
	}

	pub fn steps(&self) -> impl Iterator<Item = &Step> {
		self.work.iter().filter_map(|item| if let Work::Step(step) = item { Some(step) } else { None })
	}

	/// The turn that stands at `bounds`: its own entries, and the results of its calls that came in later turns. The
	/// same as `turns` makes of all of them, for this one alone.
	pub fn at(bounds: &TurnBounds, entries: &[Entry]) -> Turn {
		let mut turn = Turn::turns(&entries[bounds.first..bounds.first + bounds.count]).into_iter().next().expect("a turn has its first entry");
		for &at in &bounds.results {
			let result = &entries[at];
			let Some(call) = result.message.as_ref().and_then(|message| message.tool_call_id.as_deref()) else { continue };
			if let Some(Work::Step(step)) = turn.work.iter_mut().rev().find(|item| matches!(item, Work::Step(step) if step.call == call)) {
				step.end(result);
			}
		}
		turn
	}

	pub fn turns(entries: &[Entry]) -> Vec<Turn> {
		// Where the last call of each number stands: a result belongs to the call before it.
		let mut calls: HashMap<String, (usize, usize)> = HashMap::new();
		let mut turns: Vec<Turn> = Vec::new();
		for entry in entries {
			let role = entry.role();
			if role == Some("user") {
				let images = entry.blocks().iter().filter(|block| block.kind == "image").count();
				turns.push(Turn::new(&entry.id, Some(Prompt { text: entry.text(), images }), entry.date()));
				continue;
			}
			if turns.is_empty() {
				turns.push(Turn::new(&entry.id, None, entry.date()));
			}
			let last = turns.len() - 1;
			if let Some(date) = entry.date() {
				turns[last].ended_at = Some(date);
			}
			if let (Some(to), Some(tally)) = (&entry.to, &entry.tally) {
				turns[last].ended_at = tally.ended_at.or(turns[last].ended_at);
				turns[last].cost += tally.cost;
				turns[last].work.push(Work::Kept(Stretch { from: entry.id.clone(), to: to.clone(), tally: tally.clone() }));
				continue;
			}
			if role == Some("assistant") {
				turns[last].cost += entry.message.as_ref().and_then(|message| message.cost).unwrap_or(0.0);
				for (index, block) in entry.blocks().iter().enumerate() {
					let id = format!("{}.{index}", entry.id);
					match block.kind.as_str() {
						"thinking" => {
							let text = block.thinking.as_deref().unwrap_or("").trim();
							if !text.is_empty() {
								turns[last].work.push(Work::Thought { id, text: text.to_owned(), elided: block.elided.unwrap_or(0) });
							}
						}
						"text" => {
							if let Some(text) = block.text.as_deref().filter(|text| !text.trim().is_empty()) {
								turns[last].work.push(Work::Said { id, text: text.trim().to_owned() });
							}
						}
						"toolCall" => {
							// The time of a message in parts is when its last part was written.
							let date = if entry.id.contains('#') { None } else { entry.date() };
							let step = Step::new(block, id, Some(entry.id.clone()), date);
							calls.insert(step.call.clone(), (last, turns[last].work.len()));
							turns[last].work.push(Work::Step(step));
						}
						_ => {}
					}
				}
			}
			if let Some(call) = entry.message.as_ref().and_then(|message| message.tool_call_id.as_ref())
				&& let Some(&(turn, item)) = calls.get(call)
					&& let Work::Step(step) = &mut turns[turn].work[item] {
						step.end(entry);
					}
			for event in events_of(entry) {
				turns[last].work.push(Work::Event(event));
			}
		}
		turns
	}
}

/// The events an entry tells of; most entries tell of none.
fn events_of(entry: &Entry) -> Vec<Event> {
	if let Some(jobs) = entry.notice.as_ref().and_then(|notice| notice.jobs.as_ref()).filter(|jobs| !jobs.is_empty()) {
		let (tasks, rest): (Vec<&Job>, Vec<&Job>) = jobs.iter().partition(|job| job.kind.as_deref() == Some("task"));
		let mut events: Vec<Event> = tasks
			.into_iter()
			.enumerate()
			.map(|(index, job)| Event { id: format!("{}.{index}", entry.id), kind: EventKind::Report(job.clone()) })
			.collect();
		if !rest.is_empty() {
			events.push(Event { id: format!("{}.jobs", entry.id), kind: EventKind::Jobs(rest.into_iter().cloned().collect()) });
		}
		return events;
	}
	let message = entry.message.as_ref();
	let kind = match (entry.kind.as_str(), message.map(|message| message.role.as_str())) {
		("compaction" | "branch_summary", _) => Some(EventKind::Compacted { summary: entry.summary.clone().unwrap_or_default() }),
		("model_change", _) => entry.model.clone().map(EventKind::Model),
		("thinking_level_change", _) => entry.thinking_level.clone().map(EventKind::Thinking),
		("custom_message", _) => notice(entry),
		(_, Some("assistant")) => {
			let message = message.expect("an assistant entry has a message");
			if message.stop_reason.as_deref() == Some("aborted") {
				Some(EventKind::Stopped)
			} else {
				message.error_message.clone().filter(|text| !text.is_empty()).map(|text| EventKind::Failure { text, times: 1 })
			}
		}
		(_, Some("bashExecution" | "pythonExecution")) => {
			let message = message.expect("an execution entry has a message");
			Some(EventKind::Command {
				command: message.command.clone().or(message.code.clone()).unwrap_or_default(),
				output: entry.text(),
				failed: message.exit_code.unwrap_or(0) != 0,
			})
		}
		_ => None,
	};
	kind.map(|kind| vec![Event { id: format!("{}.event", entry.id), kind }]).unwrap_or_default()
}

fn notice(entry: &Entry) -> Option<EventKind> {
	let notice = entry.notice.as_ref();
	if let Some(from) = notice.and_then(|notice| notice.from.clone()) {
		return Some(EventKind::Message { from, text: notice.and_then(|notice| notice.message.clone()).unwrap_or_else(|| entry.text()) });
	}
	if let Some(notes) = notice.and_then(|notice| notice.notes.clone()).filter(|notes| !notes.is_empty()) {
		return Some(EventKind::Advice(notes));
	}
	if let Some(files) = notice.and_then(|notice| notice.files.clone()).filter(|files| !files.is_empty()) {
		return Some(EventKind::Files(files));
	}
	// What was written for the model has tags around it.
	let text = without_model_tags(&entry.text());
	(!text.is_empty()).then_some(EventKind::Note(text))
}
