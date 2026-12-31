//! What a session asks, read and answered by the core for the apps: one reader of its dialog, one answer builder.

use std::collections::{HashMap, HashSet};

use omoi_core::question::{self, Control, Question};
use omp_rpc::ExtensionUiRequest;

/// A question, read from the dialog it came in (`dialog`, its JSON as the session sent it).
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct SessionQuestion {
	pub id: String,
	pub title: String,
	/// Text above the controls.
	pub context: Vec<String>,
	pub parts: Vec<QuestionPart>,
	/// Answers preset by the session, by part.
	pub preset_answers: HashMap<String, Vec<String>>,
	pub prefill: HashMap<String, String>,
	/// Checkboxes: the session asks again after each choice, until one says that it is enough.
	pub is_checklist: bool,
	/// What one key can answer, if anything.
	pub quick: Option<QuickChoice>,
	pub dialog: String,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct QuestionPart {
	pub id: String,
	pub label: String,
	pub control: QuestionControl,
	pub required: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum QuestionControl {
	Choice { options: Vec<QuestionChoice>, many: bool, other: bool },
	Text { placeholder: String, multiline: bool },
	Card { yes: String, no: String },
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct QuestionChoice {
	pub id: String,
	pub label: String,
	pub detail: Option<String>,
	/// Never answered: not by key, tap, number or quick answer.
	pub disabled: bool,
	/// Of a checklist: whether the session has it ticked now, apart from what is picked to toggle; none for an action.
	pub mark: Option<bool>,
}

/// One choice to make, of at most nine options, that one key answers: the part's, with the field's own question beside
/// the title, and whether an answer of one's own may be written.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct QuickChoice {
	pub part: String,
	pub asks: Option<String>,
	pub other: bool,
}

fn read(dialog: &str) -> Option<Question> {
	Question::new(&serde_json::from_str::<ExtensionUiRequest>(dialog).ok()?)
}

fn choice(choice: &question::Choice) -> QuestionChoice {
	QuestionChoice { id: choice.id.clone(), label: choice.label.clone(), detail: choice.detail.clone(), disabled: choice.disabled, mark: choice.mark }
}

/// The question a session's dialog asks, or none where it asks nothing the apps answer.
#[uniffi::export]
pub fn question_of(dialog: String) -> Option<SessionQuestion> {
	let question = read(&dialog)?;
	let parts = question
		.parts
		.iter()
		.map(|part| QuestionPart {
			id: part.id.clone(),
			label: part.label.clone(),
			control: match &part.control {
				Control::Choice { options, many, other, .. } => QuestionControl::Choice { options: options.iter().map(choice).collect(), many: *many, other: *other },
				Control::Text { placeholder, multiline } => QuestionControl::Text { placeholder: placeholder.clone(), multiline: *multiline },
				Control::Card { yes, no } => QuestionControl::Card { yes: yes.clone(), no: no.clone() },
			},
			required: part.required,
		})
		.collect();
	let quick = question.quick().map(|quick| QuickChoice { part: question.parts[0].id.clone(), asks: quick.asks.map(str::to_owned), other: quick.other });
	Some(SessionQuestion {
		id: question.id.clone(),
		title: question.title.clone(),
		context: question.context.clone(),
		parts,
		preset_answers: question.preset.iter().map(|(part, chosen)| (part.clone(), chosen.iter().cloned().collect())).collect(),
		prefill: question.prefill.clone(),
		is_checklist: question.is_checklist(),
		quick,
		dialog,
	})
}

/// The answer, as JSON, to what was chosen and written by part; none while something required is missing.
#[uniffi::export]
pub fn question_response(question: SessionQuestion, choices: HashMap<String, Vec<String>>, texts: HashMap<String, String>) -> Option<String> {
	let choices: HashMap<String, HashSet<String>> = choices.into_iter().map(|(part, chosen)| (part, chosen.into_iter().collect())).collect();
	read(&question.dialog)?.response(&choices, &texts).map(|answer| answer.to_string())
}

/// The answer, as JSON, that gives the one choice `choice` of a question one key answers.
#[uniffi::export]
pub fn question_quick_answer(question: SessionQuestion, choice: String) -> Option<String> {
	let read = read(&question.dialog)?;
	let chosen = read.quick()?.choices.iter().find(|each| each.id == choice)?.clone();
	read.quick_answer(&chosen).map(|answer| answer.to_string())
}

/// What marks the choice of writing an answer of one's own; no option can carry it.
#[uniffi::export]
pub fn question_other() -> String {
	question::OTHER.to_owned()
}
