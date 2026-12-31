//! A conversation as its list shows it: pieces of turns, the earlier ones folded down to their answers.

use std::collections::HashSet;

use unicode_segmentation::UnicodeSegmentation;

use crate::step::Kind;
use crate::turn::{EventKind, Prompt, Turn, Work};

#[derive(Debug, Clone, PartialEq)]
pub enum Row {
	Prompt { id: String, prompt: Prompt },
	/// One thought after another, without anything between them; the newest ones are what it works on now.
	Thoughts { id: String, texts: Vec<String>, is_newest: bool },
	Text { id: String, text: String },
	/// Everything done between two pieces of text, in order.
	Work { id: String, items: Vec<Work> },
	/// An earlier turn, folded down to its answer.
	Past { turn: Turn, is_open: bool },
}

impl Row {
	pub fn id(&self) -> String {
		match self {
			Row::Prompt { id, .. } | Row::Thoughts { id, .. } | Row::Text { id, .. } | Row::Work { id, .. } => id.clone(),
			Row::Past { turn, .. } => format!("{}.past", turn.id),
		}
	}

	/// The rows of every turn, as the apps show them: its prompt, then its work in phases.
	///
	/// - `is_working`: a step without a result is running, if it is one of the last turn.
	pub fn phases(turns: &[Turn], is_working: bool) -> Vec<Row> {
		let last = turns.last().map(|turn| turn.id.as_str());
		turns.iter().flat_map(|turn| Row::of_turn(turn, is_working && Some(turn.id.as_str()) == last)).collect()
	}

	/// The rows of one turn: its prompt, then its work in phases; `is_running` while it is the last and works.
	pub fn of_turn(turn: &Turn, is_running: bool) -> Vec<Row> {
		turn.prompt.iter().map(|prompt| Row::Prompt { id: turn.id.clone(), prompt: prompt.clone() }).chain(phases(&turn.work, is_running)).collect()
	}

	/// The rows of every turn with the earlier ones folded down to their answers, as the Linux app shows them: a folded
	/// turn is one row, and its answer in phases after it.
	///
	/// - `is_working`: a step without a result is running, if it is one of the last turn.
	/// - `folds_all`: the last turn folds too, once it is over.
	/// - `is_open`: whether a folded turn shows its work.
	pub fn rows(turns: &[Turn], is_working: bool, folds_all: bool, is_open: impl Fn(&Turn) -> bool) -> Vec<Row> {
		let mut rows: Vec<Row> = Vec::new();
		let last_id = turns.last().map(|turn| turn.id.as_str());
		for turn in turns {
			if let Some(prompt) = &turn.prompt {
				rows.push(Row::Prompt { id: turn.id.clone(), prompt: prompt.clone() });
			}
			let is_last = Some(turn.id.as_str()) == last_id;
			let answer = turn.answer_start();
			// An answer that took no work has nothing to fold.
			let folds = (!is_last || folds_all && !is_working) && turn.work[..answer].iter().any(|item| !matches!(item, Work::Event(_)));
			if !folds {
				rows.extend(phases(&turn.work, is_working && is_last));
				continue;
			}
			let open = is_open(turn);
			rows.push(Row::Past { turn: turn.clone(), is_open: open });
			rows.extend(phases(if open { &turn.work } else { &turn.work[answer..] }, false));
		}
		rows
	}
}

/// The work of a turn in phases: each text the model said is a row of its own, and what came between two texts, if
/// anything was done in it, is one row. While the turn runs, all it says shows, and the thoughts after its last step are
/// not part of a phase yet. Once it is over, what it only said in passing goes into the phases (`passing`).
fn phases(work: &[Work], is_running: bool) -> Vec<Row> {
	let mut rows: Vec<Row> = Vec::new();
	let mut phase: Vec<Work> = Vec::new();
	let passing = if is_running { HashSet::new() } else { passing(work) };
	/// What came since the last text is a phase, if anything was done in it; while the turn runs, the thoughts after its
	/// last step are thoughts of their own, the newest.
	fn close(phase: &mut Vec<Work>, rows: &mut Vec<Row>, is_now: bool) {
		let done = phase.iter().rposition(|item| !matches!(item, Work::Thought { .. })).map_or(0, |last| if is_now { last + 1 } else { phase.len() });
		if done > 0 {
			rows.push(Row::Work { id: format!("{}.work", phase[0].id()), items: phase[..done].to_vec() });
		}
		let thoughts: Vec<String> = phase[done..].iter().filter_map(|item| if let Work::Thought { text, .. } = item { Some(text.clone()) } else { None }).collect();
		if !thoughts.is_empty() {
			rows.push(Row::Thoughts { id: phase[done].id().to_owned(), texts: thoughts, is_newest: is_now });
		}
		phase.clear();
	}
	for mut item in folded(work) {
		if let Work::Said { id, text } = &item
			&& !passing.contains(id.as_str())
		{
			close(&mut phase, &mut rows, false);
			rows.push(Row::Text { id: id.clone(), text: text.clone() });
			continue;
		}
		if let Work::Step(step) = &mut item {
			step.is_over = !is_running;
			// Waiting for nothing says nothing.
			if step.kind == Kind::Wait && !step.is_running() && !step.failed {
				continue;
			}
		}
		if item.stands_alone() {
			close(&mut phase, &mut rows, false);
			rows.push(Row::Work { id: format!("{}.work", item.id()), items: vec![item] });
		} else {
			phase.push(item);
		}
	}
	close(&mut phase, &mut rows, is_running);
	rows
}

/// Of a long turn, the texts that only led to the next step: not the last one, nor the longest fifth, nor any that is
/// long in itself (400 characters a reader sees). A turn of up to three texts keeps them all.
fn passing(work: &[Work]) -> HashSet<&str> {
	let said: Vec<(&str, usize)> = work.iter().filter_map(|item| if let Work::Said { id, text } = item { Some((id.as_str(), text.graphemes(true).count())) } else { None }).collect();
	if said.len() <= 3 {
		return HashSet::new();
	}
	let mut earlier = said[..said.len() - 1].to_vec();
	earlier.sort_by_key(|(_, length)| std::cmp::Reverse(*length));
	earlier.into_iter().skip(said.len().div_ceil(5)).filter(|(_, length)| *length < 400).map(|(id, _)| id).collect()
}

/// The same failure again and again, with only news between, is one failure.
fn folded(work: &[Work]) -> Vec<Work> {
	let mut folded: Vec<Work> = Vec::new();
	let mut before: Option<usize> = None;
	for item in work {
		let Work::Event(event) = item else {
			before = None;
			folded.push(item.clone());
			continue;
		};
		let mut event = event.clone();
		if let EventKind::Failure { text, .. } = &event.kind {
			if let Some(at) = before
				&& let Work::Event(earlier) = &folded[at]
					&& let EventKind::Failure { text: earlier_text, times } = &earlier.kind
						&& earlier_text == text {
							event.kind = EventKind::Failure { text: text.clone(), times: times + 1 };
							folded.remove(at);
						}
			before = Some(folded.len());
		}
		folded.push(Work::Event(event));
	}
	folded
}

