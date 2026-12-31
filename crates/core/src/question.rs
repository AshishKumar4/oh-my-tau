//! What a session asks, in one shape whichever dialog it came from, and the answer it takes.

use std::collections::{HashMap, HashSet};

use omp_rpc::{ExtensionUiRequest, FormBlock, FormField, FormSpan, SelectUiRequestSelectionMarker};
use serde_json::{Map, Value, json};

use crate::hub::HubSession;

#[derive(Debug, Clone, PartialEq)]
pub enum Control {
	/// `array`: the answer is a list of the values, as the PC takes it for this field (`isArrayChoice`); else one value.
	Choice { options: Vec<Choice>, many: bool, other: bool, array: bool },
	Text { placeholder: String, multiline: bool },
	Card { yes: String, no: String },
}

#[derive(Debug, Clone, PartialEq)]
pub struct Choice {
	pub id: String,
	pub label: String,
	pub detail: Option<String>,
	/// Never answered: not by key, tap, number or quick answer.
	pub disabled: bool,
	/// Of a checklist: whether the session has it ticked now; none for an option that is an action (Other, Done).
	pub mark: Option<bool>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Part {
	pub id: String,
	pub label: String,
	pub control: Control,
	pub required: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Question {
	pub id: String,
	pub title: String,
	/// Text above the controls.
	pub context: Vec<String>,
	pub parts: Vec<Part>,
	/// Answers preset by the session, by part.
	pub preset: HashMap<String, HashSet<String>>,
	pub prefill: HashMap<String, String>,
	is_form: bool,
	/// Checkboxes ask again after each choice, until one says that it is enough.
	is_checklist: bool,
}

/// What one key can answer.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Quick<'a> {
	/// The question of the field itself, below the title.
	pub asks: Option<&'a str>,
	pub choices: &'a [Choice],
	/// An answer of one's own may be written, in the whole form.
	pub other: bool,
}

/// What a number typed for a question does.
#[derive(Debug, Clone, PartialEq)]
pub enum Number {
	/// It answers the question that was shown while it was typed.
	Answer(Value),
	/// Another question is shown now than when it was typed: it answers nothing until it is sent again.
	Changed,
	/// It answers nothing; it is a message.
	Message,
}

/// What `number` does, typed while the question `shown` was on the screen. A number typed for a question answers
/// that question or nothing: once it is gone, also with its session, or another one is asked, it stays where it was
/// written.
pub fn number(session: Option<&HubSession>, number: usize, shown: Option<&str>) -> Number {
	let Some(shown) = shown else { return Number::Message };
	let question = session.and_then(Question::of);
	let Some(question) = question.filter(|question| question.id == shown) else { return Number::Changed };
	let Some(quick) = question.quick() else { return Number::Message };
	let Some(choice) = number.checked_sub(1).and_then(|at| quick.choices.get(at)).filter(|choice| !choice.disabled) else { return Number::Message };
	question.quick_answer(choice).map_or(Number::Message, Number::Answer)
}

/// Marks the free-text choice; no option can carry it.
pub const OTHER: &str = "\u{0}other";

fn plain(spans: &[FormSpan]) -> String {
	spans.iter().map(|span| span.text.as_str()).collect::<String>().trim().to_owned()
}

impl Question {
	pub fn of(session: &HubSession) -> Option<Question> {
		Question::new(&session.request()?)
	}

	pub fn new(request: &ExtensionUiRequest) -> Option<Question> {
		let mut question = Question {
			id: String::new(),
			title: String::new(),
			context: Vec::new(),
			parts: Vec::new(),
			preset: HashMap::new(),
			prefill: HashMap::new(),
			is_form: false,
			is_checklist: false,
		};
		match request {
			ExtensionUiRequest::Select(request) => {
				question.id = request.id.clone();
				question.title = request.title.clone();
				question.is_checklist = request.selection_marker == Some(SelectUiRequestSelectionMarker::Checkbox);
				let details = request.option_details.as_deref().unwrap_or(&[]);
				// A checklist's first `markableCount` options carry a box, ticked where the session says; the rest are actions.
				let markable = request.markable_count.map_or(request.options.len(), |count| usize::try_from(count).unwrap_or(0));
				let ticked = |index: usize| request.checked_indices.iter().flatten().any(|at| usize::try_from(*at) == Ok(index));
				let options = request
					.options
					.iter()
					.enumerate()
					.map(|(index, label)| Choice {
						id: label.clone(),
						label: label.clone(),
						detail: details.get(index).and_then(|detail| detail.description.clone()),
						disabled: false,
						mark: (question.is_checklist && index < markable).then(|| ticked(index)),
					})
					.collect();
				question.parts.push(Part {
					id: "value".into(),
					label: String::new(),
					control: Control::Choice { options, many: false, other: false, array: false },
					required: true,
				});
			}
			ExtensionUiRequest::Editor(request) => {
				question.id = request.id.clone();
				question.title = request.title.clone();
				question.parts.push(Part { id: "value".into(), label: String::new(), control: Control::Text { placeholder: String::new(), multiline: true }, required: false });
				if let Some(prefill) = &request.prefill {
					question.prefill.insert("value".into(), prefill.clone());
				}
			}
			ExtensionUiRequest::FormFields(request) => {
				question.id = request.id.clone();
				question.is_form = true;
				for section in &request.form.sections {
					if !section.title.is_empty() {
						if question.title.is_empty() {
							question.title = plain(&section.title);
						} else {
							question.context.push(plain(&section.title));
						}
					}
					for block in &section.blocks {
						question.add(block);
					}
				}
				for card in &request.form.cards {
					let text = card.blocks.iter().filter_map(text_of).collect::<Vec<_>>().join("\n");
					question.parts.push(Part { id: card.name.clone(), label: text, control: Control::Card { yes: card.yes.clone(), no: card.no.clone() }, required: false });
				}
				if question.title.is_empty() {
					question.title = if question.parts.len() == 1 && !question.parts[0].label.is_empty() {
						question.parts[0].label.clone()
					} else {
						"Your answer is needed".into()
					};
				}
				if question.parts.len() == 1 && question.parts[0].label == question.title {
					question.parts[0].label.clear();
				}
			}
			_ => return None,
		}
		Some(question)
	}

	fn add(&mut self, block: &FormBlock) {
		let FormBlock::Field(block) = block else {
			if let Some(text) = text_of(block) {
				self.context.push(text);
			}
			return;
		};
		match &block.field {
			FormField::Choice(field) => {
				let options = field
					.options
					.iter()
					.map(|option| {
						let label = plain(&option.label);
						// "Tea: a green one" is the choice and what it means.
						let rest = label.strip_prefix(option.value.as_str()).map(str::trim_start).unwrap_or("");
						match rest.chars().next().filter(|mark| ":—–-".contains(*mark)) {
							Some(mark) => Choice {
								id: option.value.clone(),
								label: option.value.clone(),
								detail: Some(rest[mark.len_utf8()..].trim().to_owned()),
								disabled: option.disabled,
								mark: None,
							},
							None => Choice { id: option.value.clone(), label, detail: None, disabled: option.disabled, mark: None },
						}
					})
					.collect();
				self.parts.push(Part {
					id: field.name.clone(),
					label: plain(&field.label),
					// As the PC's `isArrayChoice`: a group of several checkboxes, or a multiple select, answers a list.
					control: Control::Choice { options, many: field.multi, other: field.other, array: field.multi && field.options.len() > 1 },
					required: field.required,
				});
				// What the session checked, but for what can never be answered.
				self.preset.insert(field.name.clone(), field.options.iter().filter(|option| option.checked && !option.disabled).map(|option| option.value.clone()).collect());
			}
			FormField::Text(field) => {
				self.parts.push(Part {
					id: field.name.clone(),
					label: plain(&field.label),
					control: Control::Text { placeholder: field.placeholder.clone(), multiline: field.multiline },
					required: field.required,
				});
				self.prefill.insert(field.name.clone(), field.value.clone());
			}
		}
	}

	/// Checkboxes: the session asks again after each choice, until one says that it is enough.
	pub fn is_checklist(&self) -> bool {
		self.is_checklist
	}

	/// A question with only one choice to make, of at most nine options, that one key can answer: the field's own
	/// question when it has one beside the title, its choices, and whether an answer of one's own may be written.
	pub fn quick(&self) -> Option<Quick<'_>> {
		let [part] = self.parts.as_slice() else { return None };
		if self.is_checklist {
			return None;
		}
		match &part.control {
			Control::Choice { options, many: false, other, .. } if options.len() <= 9 && !options.is_empty() => {
				Some(Quick { asks: (!part.label.is_empty()).then_some(part.label.as_str()), choices: options, other: *other })
			}
			_ => None,
		}
	}

	/// The reply that gives this one choice.
	pub fn quick_answer(&self, choice: &Choice) -> Option<Value> {
		if choice.disabled {
			return None;
		}
		let part = self.quick().and(self.parts.first())?;
		self.response(&HashMap::from([(part.id.clone(), HashSet::from([choice.id.clone()]))]), &HashMap::new())
	}

	/// The reply, or `None` while something required is missing; in the shape the PC checks it in (rpc-mode.ts
	/// `parseFormDialogResponse`): a choice as one value or a list of them as the field takes it, only enabled options,
	/// each once, the own answer in place of a single one; a card as `true` or `false`.
	pub fn response(&self, choices: &HashMap<String, HashSet<String>>, texts: &HashMap<String, String>) -> Option<Value> {
		let mut data = Map::new();
		for part in &self.parts {
			let raw = texts.get(&part.id).cloned().unwrap_or_default();
			let text = raw.trim().to_owned();
			let chosen = choices.get(&part.id);
			match &part.control {
				Control::Text { .. } => {
					if part.required && text.is_empty() {
						return None;
					}
					data.insert(part.id.clone(), Value::String(if self.is_form { text } else { raw }));
				}
				Control::Card { .. } => {
					// A card may be skipped.
					match chosen.and_then(|chosen| chosen.iter().next()).map(String::as_str) {
						Some("true") => _ = data.insert(part.id.clone(), Value::Bool(true)),
						Some("false") => _ = data.insert(part.id.clone(), Value::Bool(false)),
						_ => {}
					}
				}
				Control::Choice { options, array, .. } => {
					let mut values: Vec<String> = Vec::new();
					for option in options {
						if !option.disabled && chosen.is_some_and(|chosen| chosen.contains(&option.id)) && !values.contains(&option.id) {
							values.push(option.id.clone());
						}
					}
					let own = (chosen.is_some_and(|chosen| chosen.contains(OTHER)) && !text.is_empty()).then_some(text);
					let value = if *array {
						values.extend(own);
						(!values.is_empty()).then(|| Value::Array(values.into_iter().map(Value::String).collect()))
					} else {
						own.or_else(|| values.into_iter().next()).map(Value::String)
					};
					match value {
						Some(value) => _ = data.insert(part.id.clone(), value),
						None if part.required => return None,
						None => {}
					}
				}
			}
		}
		// Every part may be optional, but an empty answer is only ever a slip.
		if self.is_form && data.values().all(|value| value.as_str() == Some("")) {
			return None;
		}
		if self.is_form {
			Some(json!({"id": self.id, "data": data}))
		} else {
			Some(json!({"id": self.id, "value": data.remove("value").unwrap_or(Value::String(String::new()))}))
		}
	}
}

fn text_of(block: &FormBlock) -> Option<String> {
	match block {
		FormBlock::Text(block) => Some(plain(&block.spans)),
		FormBlock::List(block) => Some(
			block
				.items
				.iter()
				.enumerate()
				.map(|(index, item)| format!("{} {}", if block.ordered { format!("{}.", index + 1) } else { "•".into() }, plain(item)))
				.collect::<Vec<_>>()
				.join("\n"),
		),
		FormBlock::Pre(block) => Some(block.text.clone()),
		FormBlock::Table(block) => {
			Some(block.rows.iter().map(|row| row.iter().map(|cell| plain(cell)).collect::<Vec<_>>().join("  ·  ")).collect::<Vec<_>>().join("\n"))
		}
		_ => None,
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	/// Every kind of field, answered as the PC takes it: its own parser accepts each answer (rpc-extension-ui.test.ts).
	#[test]
	fn answers_are_what_the_pc_takes() {
		let cases: Vec<Value> = serde_json::from_str(include_str!("../tests/fixtures/questions/forms.json")).expect("the cases");
		for case in cases {
			let request: ExtensionUiRequest = serde_json::from_value(case["request"].clone()).expect("a form");
			let question = Question::new(&request).expect("a question");
			let choices: HashMap<String, HashSet<String>> = serde_json::from_value(case["choices"].clone()).expect("choices");
			let texts: HashMap<String, String> = serde_json::from_value(case["texts"].clone()).expect("texts");
			assert_eq!(question.response(&choices, &texts), Some(json!({"id": "f", "data": case["data"]})), "{}", case["name"]);
		}
	}

	/// A checklist shows what the session has ticked, apart from what is picked to toggle; its actions carry no box. A
	/// disabled option is never answered, also not quickly.
	#[test]
	fn checklists_show_their_ticks_and_disabled_options_answer_nothing() {
		let request: ExtensionUiRequest = serde_json::from_value(json!({"type": "extension_ui_request", "method": "select", "id": "c", "title": "Which?",
			"options": ["A", "B", "C", "Done"], "selectionMarker": "checkbox", "checkedIndices": [1], "markableCount": 3}))
		.expect("a checklist");
		let question = Question::new(&request).expect("a question");
		let Control::Choice { options, .. } = &question.parts[0].control else { panic!("a choice") };
		assert_eq!(options.iter().map(|option| option.mark).collect::<Vec<_>>(), [Some(false), Some(true), Some(false), None]);
		assert!(question.quick().is_none(), "a checklist asks again after each choice");
		assert_eq!(question.response(&HashMap::from([("value".into(), HashSet::from(["B".into()]))]), &HashMap::new()), Some(json!({"id": "c", "value": "B"})));

		let form: ExtensionUiRequest = serde_json::from_value(json!({"type": "extension_ui_request", "method": "form_fields", "id": "f",
			"form": {"cards": [], "sections": [{"title": [{"text": "Pick"}], "fieldset": false, "blocks": [
				{"kind": "field", "field": {"kind": "choice", "name": "p", "multi": false, "select": false, "other": false, "required": true, "label": [],
					"options": [{"value": "a", "label": [{"text": "A"}], "checked": true, "disabled": true}, {"value": "b", "label": [{"text": "B"}], "checked": false, "disabled": false}]}}]}]}}))
		.expect("a form");
		let question = Question::new(&form).expect("a question");
		assert!(question.preset.get("p").is_some_and(HashSet::is_empty), "a disabled option is not preset");
		let quick = question.quick().expect("one key answers it");
		assert_eq!(question.quick_answer(&quick.choices[0]), None);
		assert_eq!(question.quick_answer(&quick.choices[1]), Some(json!({"id": "f", "data": {"p": "b"}})));
		let session: HubSession = serde_json::from_value(json!({"pid": 1, "project": "/a", "status": "asking", "since": 0, "runningAgents": 0, "controllable": true, "dialog": form}))
			.expect("a session");
		assert_eq!(number(Some(&session), 1, Some("f")), Number::Message, "a disabled option's number is a message");
	}

	#[test]
	fn a_question_takes_the_answer_its_dialog_wants() {
		let select: ExtensionUiRequest =
			serde_json::from_value(json!({"type": "extension_ui_request", "method": "select", "id": "q", "title": "Tea or coffee?", "options": ["Tea", "Coffee"], "optionDetails": [{"description": "Green"}]}))
				.expect("a select");
		let question = Question::new(&select).expect("a question");
		let quick = question.quick().expect("one key answers it").choices;
		assert_eq!((quick[0].detail.as_deref(), quick.len()), (Some("Green"), 2));
		assert_eq!(question.quick_answer(&quick[1]), Some(json!({"id": "q", "value": "Coffee"})));

		let form: ExtensionUiRequest = serde_json::from_value(json!({
			"type": "extension_ui_request", "method": "form_fields", "id": "f",
			"form": {"cards": [], "sections": [{"title": [{"text": "Which orders?"}], "fieldset": false, "blocks": [
				{"kind": "text", "heading": false, "spans": [{"text": "1.2 million are old."}]},
				{"kind": "field", "field": {"kind": "choice", "name": "scope", "multi": false, "select": false, "other": true, "required": true, "label": [],
					"options": [{"value": "Recent", "label": [{"text": "Recent: the last two years"}], "checked": false, "disabled": false},
						{"value": "All", "label": [{"text": "All"}], "checked": true, "disabled": false}]}}]}]}}))
		.expect("a form");
		let question = Question::new(&form).expect("a question");
		assert_eq!((question.title.as_str(), question.context.as_slice()), ("Which orders?", ["1.2 million are old.".to_owned()].as_slice()));
		let quick = question.quick().expect("one choice").choices;
		assert_eq!((quick[0].label.as_str(), quick[0].detail.as_deref()), ("Recent", Some("the last two years")));
		assert_eq!(question.quick_answer(&quick[0]), Some(json!({"id": "f", "data": {"scope": "Recent"}})));
		let other = HashMap::from([("scope".to_owned(), HashSet::from([OTHER.to_owned()]))]);
		assert_eq!(question.response(&other, &HashMap::new()), None);
		assert_eq!(question.response(&other, &HashMap::from([("scope".to_owned(), " Both ".to_owned())])), Some(json!({"id": "f", "data": {"scope": "Both"}})));
	}

	/// The field's own question and the answer of one's own are not lost when a title heads them.
	#[test]
	fn a_quick_question_keeps_what_it_asks() {
		let form: ExtensionUiRequest = serde_json::from_value(json!({
			"type": "extension_ui_request", "method": "form_fields", "id": "f",
			"form": {"cards": [], "sections": [{"title": [{"text": "Deployment"}], "fieldset": false, "blocks": [
				{"kind": "field", "field": {"kind": "choice", "name": "go", "multi": false, "select": false, "other": true, "required": true, "label": [{"text": "Replace production?"}],
					"options": [{"value": "Yes", "label": [{"text": "Yes"}], "checked": false, "disabled": false},
						{"value": "No", "label": [{"text": "No"}], "checked": false, "disabled": false}]}}]}]}}))
		.expect("a form");
		let question = Question::new(&form).expect("a question");
		let quick = question.quick().expect("one key answers it");
		assert_eq!((question.title.as_str(), quick.asks, quick.other), ("Deployment", Some("Replace production?"), true));
	}

	/// A number typed for one question answers nothing once another is shown.
	#[test]
	fn a_number_answers_only_the_question_it_was_typed_for() {
		let session = |id: &str| -> HubSession {
			serde_json::from_value(json!({"pid": 7, "project": "/p", "status": "asking", "line": "", "since": 1, "runningAgents": 0, "controllable": true,
				"dialog": {"type": "extension_ui_request", "method": "select", "id": id, "title": "Which?", "options": ["One", "Two"]}}))
			.expect("a session")
		};
		assert_eq!(number(Some(&session("b")), 1, Some("a")), Number::Changed);
		assert_eq!(number(Some(&session("b")), 1, Some("b")), Number::Answer(json!({"id": "b", "value": "One"})));
		assert_eq!(number(Some(&session("b")), 3, Some("b")), Number::Message);
		// The question it was typed for is gone: it answers nothing, and is not a message either.
		let answered: HubSession = serde_json::from_value(json!({"pid": 7, "project": "/p", "status": "working", "line": "", "since": 1, "runningAgents": 0, "controllable": true})).expect("a session");
		assert_eq!(number(Some(&answered), 1, Some("b")), Number::Changed);
		assert_eq!(number(Some(&answered), 1, None), Number::Message);
		// The session itself is gone: the number answers nothing rather than become a message.
		assert_eq!(number(None, 1, Some("b")), Number::Changed);
		assert_eq!(number(None, 1, None), Number::Message);
	}
}
