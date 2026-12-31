//! What a session asks: a card at the foot of its conversation, answered with one click or one number, and the whole
//! form in a dialog when it asks for more.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use adw::prelude::*;
use gtk::glib;
use omoi_core::hub::{HubSession, Request};
use omoi_core::question::{Control, OTHER, Question};
use serde_json::Value;

use crate::computer::Computer;
use crate::markdown::{escape, line_label, text_label};

/// Sends the answer; says what went wrong, if anything.
pub fn answer(computer: &Rc<Computer>, pid: i64, response: Value, toast: impl Fn(String) + 'static) {
	let call = computer.ask::<Value>(&Request::Answer { pid, response });
	glib::spawn_future_local(async move {
		if let Err(failure) = call.await {
			toast(failure.to_string());
		}
	});
}

/// The card for what `session` asks, or `None` when it asks nothing.
pub fn card(computer: &Rc<Computer>, session: &HubSession, toast: Rc<dyn Fn(String)>) -> Option<gtk::Widget> {
	let question = Question::of(session);
	if question.is_none() && session.asks.is_none() {
		return None;
	}
	let column = gtk::Box::builder().orientation(gtk::Orientation::Vertical).spacing(4).css_classes(["question"]).build();
	let Some(question) = question else {
		column.append(&text_label(&escape(session.asks.as_deref().unwrap_or("")), &["title"]));
		column.append(&line_label("It asks in its terminal. Answer it there.", &["context"]));
		return Some(column.upcast());
	};
	column.append(&text_label(&escape(&question.title), &["title"]));
	for line in &question.context {
		column.append(&text_label(&escape(line), &["context"]));
	}
	match question.quick() {
		Some(quick) => {
			if let Some(asks) = quick.asks {
				let label = text_label(&escape(asks), &["asks"]);
				label.set_margin_top(4);
				column.append(&label);
			}
			let choices = quick.choices;
			let options = gtk::Box::new(gtk::Orientation::Vertical, 1);
			options.set_margin_top(8);
			for (index, choice) in choices.iter().enumerate() {
				let row = gtk::Box::new(gtk::Orientation::Horizontal, 10);
				row.append(&gtk::Label::builder().label((index + 1).to_string()).css_classes(["number"]).valign(gtk::Align::BaselineFill).build());
				let label = line_label(&choice.label, &["label"]);
				label.set_valign(gtk::Align::BaselineFill);
				row.append(&label);
				if let Some(detail) = &choice.detail {
					let detail = line_label(detail, &["detail"]);
					detail.set_hexpand(true);
					detail.set_valign(gtk::Align::BaselineFill);
					row.append(&detail);
				}
				let button = gtk::Button::builder().child(&row).css_classes(["option"]).halign(gtk::Align::Fill).sensitive(!choice.disabled).build();
				let response = question.quick_answer(choice);
				let computer = computer.clone();
				let pid = session.pid;
				let toast = toast.clone();
				button.connect_clicked(move |_| {
					if let Some(response) = response.clone() {
						let toast = toast.clone();
						answer(&computer, pid, response, move |text| toast(text));
					}
				});
				options.append(&button);
			}
			column.append(&options);
			if quick.other {
				let own = gtk::Button::builder().label("Write my own answer…").css_classes(["flat", "accent"]).halign(gtk::Align::Start).build();
				let computer = computer.clone();
				let pid = session.pid;
				let whole = question.clone();
				own.connect_clicked(move |button| dialog(&computer, pid, whole.clone(), toast.clone()).present(Some(button)));
				column.append(&own);
			}
		}
		None => {
			let open = gtk::Button::builder().label("Answer…").css_classes(["suggested-action", "pill"]).halign(gtk::Align::Start).margin_top(8).build();
			let computer = computer.clone();
			let pid = session.pid;
			open.connect_clicked(move |button| dialog(&computer, pid, question.clone(), toast.clone()).present(Some(button)));
			column.append(&open);
		}
	}
	Some(column.upcast())
}

/// The whole question, part by part.
fn dialog(computer: &Rc<Computer>, pid: i64, question: Question, toast: Rc<dyn Fn(String)>) -> adw::Dialog {
	let choices: Rc<RefCell<HashMap<String, HashSet<String>>>> = Rc::new(RefCell::new(question.preset.clone()));
	let texts: Rc<RefCell<HashMap<String, String>>> = Rc::new(RefCell::new(question.prefill.clone()));
	let page = adw::PreferencesPage::new();
	if !question.context.is_empty() {
		let group = adw::PreferencesGroup::builder().description(question.context.join("\n")).build();
		page.add(&group);
	}
	let send = gtk::Button::builder().label("Send answer").css_classes(["suggested-action", "pill"]).halign(gtk::Align::Center).build();
	let question = Rc::new(question);
	let refresh = {
		let question = question.clone();
		let choices = choices.clone();
		let texts = texts.clone();
		let send = send.clone();
		Rc::new(move || send.set_sensitive(question.response(&choices.borrow(), &texts.borrow()).is_some()))
	};
	for part in &question.parts {
		let group = adw::PreferencesGroup::builder().title(escape(&part.label)).build();
		match &part.control {
			Control::Choice { options, many, other, .. } => {
				let mut first: Option<gtk::CheckButton> = None;
				let mut entries = options.iter().map(|option| (option.id.clone(), option.label.clone(), option.detail.clone(), option.disabled, option.mark)).collect::<Vec<_>>();
				if *other {
					entries.push((OTHER.to_owned(), "Write my own answer".into(), None, false, None));
				}
				for (id, label, detail, disabled, mark) in entries {
					let check = gtk::CheckButton::new();
					if !many {
						match &first {
							Some(first) => check.set_group(Some(first)),
							None => first = Some(check.clone()),
						}
					}
					check.set_active(choices.borrow().get(&part.id).is_some_and(|chosen| chosen.contains(&id)));
					let row = adw::ActionRow::builder().title(escape(&label)).activatable_widget(&check).sensitive(!disabled).build();
					if let Some(detail) = detail {
						row.set_subtitle(&escape(&detail));
					}
					row.add_prefix(&check);
					// A checklist's box as the session has it now; the button picks the one to toggle.
					if let Some(ticked) = mark {
						let icon = if ticked { "checkbox-checked-symbolic" } else { "checkbox-symbolic" };
						row.add_suffix(&gtk::Image::builder().icon_name(icon).tooltip_text(if ticked { "Ticked" } else { "Not ticked" }).build());
					}
					let part_id = part.id.clone();
					let choices = choices.clone();
					let refresh = refresh.clone();
					let many = *many;
					check.connect_toggled(move |check| {
						let mut all = choices.borrow_mut();
						let chosen = all.entry(part_id.clone()).or_default();
						if check.is_active() {
							if !many {
								chosen.clear();
							}
							chosen.insert(id.clone());
						} else {
							chosen.remove(&id);
						}
						drop(all);
						refresh();
					});
					group.add(&row);
				}
				if *other {
					group.add(&text_row(&part.id, "Your answer", &texts, &refresh));
				}
			}
			Control::Text { placeholder, .. } => group.add(&text_row(&part.id, if placeholder.is_empty() { "Your answer" } else { placeholder }, &texts, &refresh)),
			Control::Card { yes, no } => {
				let row = gtk::Box::builder().spacing(10).homogeneous(true).build();
				let no_button = gtk::ToggleButton::with_label(no);
				let yes_button = gtk::ToggleButton::with_label(yes);
				yes_button.set_group(Some(&no_button));
				for (button, value) in [(&no_button, "false"), (&yes_button, "true")] {
					let choices = choices.clone();
					let part_id = part.id.clone();
					let refresh = refresh.clone();
					button.connect_toggled(move |button| {
						if button.is_active() {
							choices.borrow_mut().insert(part_id.clone(), HashSet::from([value.to_owned()]));
							refresh();
						}
					});
					row.append(button);
				}
				group.add(&row);
			}
		}
		page.add(&group);
	}
	let footer = adw::PreferencesGroup::new();
	footer.add(&send);
	page.add(&footer);
	let header = adw::HeaderBar::new();
	let view = adw::ToolbarView::new();
	view.add_top_bar(&header);
	view.set_content(Some(&page));
	let dialog = adw::Dialog::builder().title(&question.title).content_width(520).content_height(560).child(&view).build();
	refresh();
	let computer = computer.clone();
	let target = dialog.downgrade();
	send.connect_clicked(move |_| {
		let Some(response) = question.response(&choices.borrow(), &texts.borrow()) else { return };
		let toast = toast.clone();
		answer(&computer, pid, response, move |text| toast(text));
		if let Some(dialog) = target.upgrade() {
			dialog.close();
		}
	});
	dialog
}

fn text_row(part: &str, title: &str, texts: &Rc<RefCell<HashMap<String, String>>>, refresh: &Rc<impl Fn() + 'static>) -> adw::EntryRow {
	let row = adw::EntryRow::builder().title(escape(title)).build();
	row.set_text(texts.borrow().get(part).map(String::as_str).unwrap_or(""));
	let texts = texts.clone();
	let part = part.to_owned();
	let refresh = refresh.clone();
	row.connect_changed(move |row| {
		texts.borrow_mut().insert(part.clone(), row.text().to_string());
		refresh();
	});
	row
}
