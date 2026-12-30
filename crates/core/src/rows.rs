//! A conversation as its list shows it: pieces of turns, the earlier ones folded down to their answers.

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
				rows.extend(work_rows(&turn.work, !is_last || !is_working));
				continue;
			}
			let open = is_open(turn);
			rows.push(Row::Past { turn: turn.clone(), is_open: open });
			rows.extend(work_rows(if open { &turn.work } else { &turn.work[answer..] }, true));
		}
		if is_working
			&& let Some(Row::Thoughts { is_newest, .. }) = rows.iter_mut().rev().find(|row| matches!(row, Row::Thoughts { .. })) {
				*is_newest = true;
			}
		rows
	}
}

fn work_rows(work: &[Work], is_over: bool) -> Vec<Row> {
	let mut rows: Vec<Row> = Vec::new();
	for item in folded(work) {
		match item {
			Work::Thought { id, text, .. } => {
				if let Some(Row::Thoughts { texts, .. }) = rows.last_mut() {
					texts.push(text);
				} else {
					rows.push(Row::Thoughts { id, texts: vec![text], is_newest: false });
				}
			}
			Work::Said { id, text } => rows.push(Row::Text { id, text }),
			Work::Step(mut step) => {
				step.is_over = is_over;
				// Waiting for nothing says nothing.
				if step.kind == Kind::Wait && !step.is_running() && !step.failed {
					continue;
				}
				add(Work::Step(step), &mut rows);
			}
			event @ Work::Event(_) => add(event, &mut rows),
		}
	}
	rows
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

fn add(item: Work, rows: &mut Vec<Row>) {
	if let Some(Row::Work { items, .. }) = rows.last_mut()
		&& !item.stands_alone() && !items[0].stands_alone() {
			items.push(item);
			return;
		}
	rows.push(Row::Work { id: format!("{}.work", item.id()), items: vec![item] });
}

/// "Ran 4 commands, edited 2 files, 3 messages".
pub fn summary(items: &[Work]) -> String {
	let mut order: Vec<&'static str> = Vec::new();
	let mut counts: Vec<usize> = Vec::new();
	let mut count = |what: &'static str, number: usize| match order.iter().position(|known| *known == what) {
		Some(at) => counts[at] += number,
		None => {
			order.push(what);
			counts.push(number);
		}
	};
	for item in items {
		match item {
			Work::Step(step) => match step.kind {
				Kind::Run | Kind::Code => count("ran % command", 1),
				Kind::Read => count("read % file", 1),
				Kind::Search => count("% search", 1),
				Kind::Edit => count("edited % file", 1),
				Kind::Web => count("% web search", 1),
				Kind::Agent => count("started % agent", step.facts.agents.as_ref().map_or(1, |agents| agents.len().max(1))),
				Kind::Message => count("wrote % message", 1),
				Kind::Todo => count("updated the todos", 1),
				Kind::Wait | Kind::Memory | Kind::Ask | Kind::Other => count("% other step", 1),
			},
			Work::Event(event) => match &event.kind {
				EventKind::Message { .. } => count("got % message", 1),
				EventKind::Report(_) => count("% agent finished", 1),
				EventKind::Jobs(jobs) => count("% job finished", jobs.len()),
				_ => count("% notice", 1),
			},
			_ => {}
		}
	}
	const REST: &str = "% other step";
	let mut parts: Vec<String> = Vec::new();
	let ordered = order.iter().zip(&counts).filter(|(what, _)| **what != REST).chain(order.iter().zip(&counts).filter(|(what, _)| **what == REST));
	for (what, number) in ordered {
		if !what.contains('%') {
			parts.push((*what).to_owned());
			continue;
		}
		let words: Vec<&str> = what.split(' ').collect();
		let noun_at = words.iter().position(|word| *word == "finished").map_or(words.len() - 1, |at| at - 1);
		let noun = words[noun_at];
		let many = if *number == 1 {
			noun.to_owned()
		} else if noun.ends_with("search") {
			format!("{noun}es")
		} else {
			format!("{noun}s")
		};
		let phrase: Vec<String> = words
			.iter()
			.enumerate()
			.map(|(at, word)| if *word == "%" { number.to_string() } else if at == noun_at { many.clone() } else { (*word).to_owned() })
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
