//! The rows of a conversation as widgets: prompts, thoughts, text, and work folded as on the phone, each line opening
//! to what is behind it.

use std::cell::{Cell, RefCell};
use std::collections::HashSet;
use std::rc::Rc;

use gtk::glib;
use gtk::prelude::*;
use omoi_core::copy::Image;
use omoi_core::entry::{Job, Phase};
use omoi_core::note::{self, Feedback, FeedbackQuote};
use omoi_core::rows::Row;
use omoi_core::step::{Kind, Step};
use omoi_core::tally::Tally;
use omoi_core::text::{first_line, span, start_of};
use omoi_core::theme::Tint;
use omoi_core::turn::{EventKind, Stretch, Turn, Work};

use crate::chat::Chat;
use crate::look::{hue_class, own_color};
use crate::markdown::{self, code_markup, copy_button, delta, escape, line_label, output, text_label};

/// What a row needs beyond itself.
#[derive(Clone)]
pub struct RowContext {
	pub chat: Rc<Chat>,
	/// Items and turns that were opened, by id: they stay open while the list is redrawn. Of the phases, those that are not
	/// as `shows_work` has them.
	pub opened: Rc<RefCell<HashSet<String>>>,
	/// Phases stand open, and thoughts whole, until the user closes them.
	pub shows_work: Rc<Cell<bool>>,
	/// Folds or unfolds an earlier turn.
	pub toggle_turn: Rc<dyn Fn(&str)>,
	/// The text of a reply or prompt that was selected, for a note, and what kind of text it is.
	pub comment: Rc<dyn Fn(&gtk::Label, &'static str)>,
	/// What is selected in a label goes to the agents as a pin (`/keep`).
	pub pin: Rc<dyn Fn(&gtk::Label)>,
	/// Enabled while the session pins: an omp that has `/keep`. Each label's own way to pin follows it.
	pub pins: gtk::gio::SimpleAction,
}

impl RowContext {
	fn is_open(&self, id: &str) -> bool {
		self.opened.borrow().contains(id)
	}

	/// Whether a phase, or a long thought, stands open.
	fn is_shown(&self, id: &str) -> bool {
		self.shows_work.get() != self.is_open(id)
	}

	/// Opens or closes it, and tells which.
	fn turn(&self, id: &str) -> bool {
		self.shows_work.get() != self.toggle(id)
	}

	fn toggle(&self, id: &str) -> bool {
		let mut opened = self.opened.borrow_mut();
		if !opened.remove(id) {
			opened.insert(id.to_owned());
			true
		} else {
			false
		}
	}
}

pub fn now() -> f64 {
	std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |time| time.as_secs_f64())
}

pub fn build(row: &Row, context: &RowContext) -> gtk::Widget {
	match row {
		Row::Prompt { id, prompt } => prompt_view(&prompt.text, prompt.images, &context.chat.pictures(id), false, context),
		Row::Thoughts { id, texts, is_newest } => thoughts(id, &texts.join("\n\n"), *is_newest, context),
		Row::Text { text, .. } => said(text, context),
		Row::Work { id, items } => {
			if let [item] = items.as_slice()
				&& !matches!(item, Work::Kept(_))
			{
				item_view(item, context)
			} else {
				work(id, items, context)
			}
		}
		Row::Past { turn, is_open } => past(turn, *is_open, context),
	}
}

/// How long after a selection a press may go on with it, as a third click does, before the comment is offered.
const SELECTED: std::time::Duration = std::time::Duration::from_millis(250);

/// A reply or prompt takes comments on what is selected in it: a selection by the pointer offers one at once.
fn with_notes(label: &gtk::Label, kind: &'static str, context: &RowContext) {
	let menu = gtk::gio::Menu::new();
	menu.append(Some("Comment on the selection…"), Some("row.comment"));
	// Only where the session has `/keep`.
	let pin = gtk::gio::MenuItem::new(Some("Pin for the Agents"), Some("row.pin"));
	pin.set_attribute_value("hidden-when", Some(&"action-disabled".to_variant()));
	menu.append_item(&pin);
	label.set_extra_menu(Some(&menu));
	let group = gtk::gio::SimpleActionGroup::new();
	let action = gtk::gio::SimpleAction::new("comment", None);
	let comment = context.comment.clone();
	let target = label.downgrade();
	action.connect_activate(move |_, _| {
		if let Some(label) = target.upgrade() {
			comment(&label, kind);
		}
	});
	group.add_action(&action);
	let action = gtk::gio::SimpleAction::new("pin", None);
	context.pins.bind_property("enabled", &action, "enabled").sync_create().build();
	let (pin, target) = (context.pin.clone(), label.downgrade());
	action.connect_activate(move |_, _| {
		if let Some(label) = target.upgrade() {
			pin(&label);
		}
	});
	group.add_action(&action);
	label.insert_action_group("row", Some(&group));
	// The label's own gestures take the pointer; this only hears when it is let go of.
	let pointer = gtk::EventControllerLegacy::builder().propagation_phase(gtk::PropagationPhase::Capture).build();
	let (target, comment, presses) = (label.downgrade(), context.comment.clone(), Rc::new(Cell::new(0u64)));
	pointer.connect_event(move |_, event| {
		match event.event_type() {
			gtk::gdk::EventType::ButtonPress => presses.set(presses.get() + 1),
			gtk::gdk::EventType::ButtonRelease => {
				let (target, comment, presses, this) = (target.clone(), comment.clone(), presses.clone(), presses.get());
				glib::timeout_add_local_once(SELECTED, move || {
					if let Some(label) = target.upgrade().filter(|label| presses.get() == this && label.selection_bounds().is_some()) {
						comment(&label, kind);
					}
				});
			}
			_ => {}
		}
		glib::Propagation::Proceed
	});
	label.add_controller(pointer);
}

fn noted(widget: &gtk::Widget, kind: &'static str, context: &RowContext) {
	let mut child = widget.first_child();
	while let Some(current) = child {
		if let Some(label) = current.downcast_ref::<gtk::Label>() {
			if label.is_selectable() {
				with_notes(label, kind, context);
			}
		} else {
			noted(&current, kind, context);
		}
		child = current.next_sibling();
	}
}

/// A message of the user's. Its pictures show small when the app still has them, as one sent from here; otherwise
/// how many there are.
pub fn prompt_view(text: &str, images: usize, pictures: &[Image], waiting: bool, context: &RowContext) -> gtk::Widget {
	let card = gtk::Box::builder().orientation(gtk::Orientation::Vertical).spacing(8).css_classes(["prompt"]).build();
	if waiting {
		card.add_css_class("waiting");
	}
	if !pictures.is_empty() {
		card.append(&crate::pictures::strip(pictures));
	} else if images > 0 {
		card.append(&line_label(&if images == 1 { "1 picture".to_owned() } else { format!("{images} pictures") }, &["faint", "small"]));
	}
	if let Some(feedback) = note::read(text) {
		card.append(&feedback_view(&feedback, context));
	} else if !text.is_empty() {
		card.append(&prompt_text(text, context));
	}
	noted(card.upcast_ref(), "my message", context);
	card.upcast()
}

/// The user's words; of long ones the start, until they are opened.
fn prompt_text(text: &str, context: &RowContext) -> gtk::Box {
	if text.chars().count() <= 700 && text.matches('\n').count() <= 14 {
		return markdown::view(text, &["reading"]);
	}
	let (text, context) = (text.to_owned(), context.clone());
	opening(move |is_open| {
		let shown = if is_open { markdown::view(&text, &["reading"]) } else { markdown::view(&start_of(&text, 520, 12), &["reading"]) };
		if is_open {
			noted(shown.upcast_ref(), "my message", &context);
		}
		shown
	})
}

/// What `make` shows closed, and under it the button that shows all of it.
fn opening(make: impl Fn(bool) -> gtk::Box + 'static) -> gtk::Box {
	let holder = gtk::Box::new(gtk::Orientation::Vertical, 8);
	holder.append(&make(false));
	let more = gtk::Button::builder().label("Show all").css_classes(["flat", "accent"]).halign(gtk::Align::Start).build();
	// The button is in the holder: it holds it weakly, or the holder would never go.
	let weak = holder.downgrade();
	more.connect_clicked(move |button| {
		let Some(holder) = weak.upgrade() else { return };
		if let Some(shown) = holder.first_child() {
			holder.remove(&shown);
		}
		holder.prepend(&make(true));
		button.set_visible(false);
	});
	holder.append(&more);
	holder
}

/// A message of comments as what it says: each comment in the user's words, below the words it is on.
fn feedback_view(feedback: &Feedback, context: &RowContext) -> gtk::Box {
	// Comments on the agent's last answer need not say so.
	let named = |source: &Option<String>| source.clone().filter(|source| source != "your reply");
	let column = gtk::Box::new(gtk::Orientation::Vertical, 14);
	let count = feedback.comments.len();
	let what = if count == 1 { "Comment".to_owned() } else { format!("{count} comments") };
	let on = named(&feedback.source).map_or_else(String::new, |source| format!(" on {source}"));
	column.append(&line_label(&format!("{what}{on}"), &["comment-head", "small"]));
	for comment in &feedback.comments {
		let one = gtk::Box::new(gtk::Orientation::Vertical, 8);
		if let Some(source) = named(&comment.source) {
			one.append(&line_label(&format!("On {source}"), &["quiet", "small"]));
		}
		if !comment.quote.is_empty() {
			one.append(&quoted_words(&comment.quote));
		}
		one.append(&prompt_text(&comment.text, context));
		column.append(&one);
	}
	if let Some(overall) = &feedback.overall {
		column.append(&gtk::Separator::new(gtk::Orientation::Horizontal));
		column.append(&prompt_text(overall, context));
	}
	column
}

/// The words a comment is on, quiet beside a bar: their start, until they are opened.
fn quoted_words(quote: &[FeedbackQuote]) -> gtk::Box {
	let parts = |quote: &[FeedbackQuote]| {
		let column = gtk::Box::new(gtk::Orientation::Vertical, 6);
		for part in quote {
			match part {
				FeedbackQuote::Words(words) => column.append(&quoted_label(words)),
				FeedbackQuote::Table(rows) => {
					let grid = gtk::Grid::builder().column_spacing(18).row_spacing(5).halign(gtk::Align::Start).build();
					for (y, row) in rows.iter().enumerate() {
						for (x, cell) in row.iter().enumerate() {
							let label = quoted_label(cell);
							// A first line with no name of its own holds the names of the columns.
							if x == 0 || y == 0 && row[0].is_empty() {
								label.add_css_class("name");
							}
							grid.attach(&label, x as i32, y as i32, 1, 1);
						}
					}
					column.append(&grid);
				}
			}
		}
		column
	};
	let view = match note::quote_start(quote, 6) {
		None => parts(quote),
		Some(start) => {
			let quote = quote.to_vec();
			opening(move |is_open| parts(if is_open { &quote } else { &start }))
		}
	};
	view.add_css_class("quoted");
	view
}

fn quoted_label(words: &str) -> gtk::Label {
	gtk::Label::builder().label(words).xalign(0.0).yalign(0.0).wrap(true).wrap_mode(gtk::pango::WrapMode::WordChar).build()
}

fn said(text: &str, context: &RowContext) -> gtk::Widget {
	let view = markdown::view(text, &["reading"]);
	view.set_margin_top(6);
	view.set_margin_bottom(6);
	noted(view.upcast_ref(), "your reply", context);
	view.upcast()
}

/// What the model thinks, set as in the terminal: in italics, and quieter than what it says.
pub fn thoughts(id: &str, text: &str, is_newest: bool, context: &RowContext) -> gtk::Widget {
	let lines = if is_newest { 6 } else { 2 };
	let (markup, formulas) = markdown::inline_words(&omoi_core::text::tight(text));
	let label = text_label(&markup, &["thought"]);
	label.set_selectable(false);
	label.set_margin_top(4);
	label.set_margin_bottom(4);
	let is_long = text.chars().count() > lines * 60 || text.matches('\n').count() >= lines;
	if is_long && !context.is_shown(id) {
		label.set_lines(lines as i32);
		label.set_ellipsize(gtk::pango::EllipsizeMode::End);
	}
	if is_long {
		let click = gtk::GestureClick::new();
		let context = context.clone();
		let id = id.to_owned();
		let target = label.downgrade();
		click.connect_released(move |_, _, _, _| {
			let Some(label) = target.upgrade() else { return };
			let open = context.turn(&id);
			label.set_lines(if open { -1 } else { lines as i32 });
			label.set_ellipsize(if open { gtk::pango::EllipsizeMode::None } else { gtk::pango::EllipsizeMode::End });
		});
		label.add_controller(click);
		label.set_cursor_from_name(Some("pointer"));
	}
	crate::formula::Words::around(label, formulas)
}

/// An earlier turn: how long it took, over its answer.
fn past(turn: &Turn, is_open: bool, context: &RowContext) -> gtk::Widget {
	let steps = turn.steps().count();
	let failed = turn.steps().filter(|step| step.failed).count();
	let work = if steps == 0 { "Thought".to_owned() } else { format!("{steps} step{}", if steps == 1 { "" } else { "s" }) };
	let label = match (turn.started_at, turn.ended_at) {
		(Some(start), Some(end)) if end > start => format!("{work} in {}", span(((end - start).round() as i64).max(1))),
		_ => work,
	};
	let (button, line) = quiet_line(is_open);
	line.append(&line_label(&label, &["faint"]));
	if failed > 0 {
		line.append(&line_label(&format!("{failed} failed"), &["failed-count"]));
	}
	line.append(&chevron(is_open));
	let toggle = context.toggle_turn.clone();
	let id = turn.id.clone();
	button.connect_clicked(move |_| toggle(&id));
	button.set_margin_top(4);
	button.upcast()
}

/// A flat button holding one line.
fn quiet_line(is_open: bool) -> (gtk::Button, gtk::Box) {
	let line = gtk::Box::new(gtk::Orientation::Horizontal, 8);
	let button = gtk::Button::builder().child(&line).css_classes(["line"]).halign(gtk::Align::Start).build();
	if is_open {
		button.add_css_class("open");
	}
	(button, line)
}

fn chevron(is_open: bool) -> gtk::Image {
	gtk::Image::builder().icon_name(if is_open { "pan-down-symbolic" } else { "pan-end-symbolic" }).css_classes(["chevron"]).build()
}

fn icon(name: &str, tint: Tint) -> gtk::Image {
	let class = format!("ink-{}", tint.name());
	gtk::Image::builder().icon_name(name).css_classes(["icon", class.as_str()]).build()
}

pub fn kind_icon(kind: Kind) -> (&'static str, Tint) {
	match kind {
		Kind::Run => ("utilities-terminal-symbolic", Tint::Green),
		Kind::Code => ("applications-engineering-symbolic", Tint::Warning),
		Kind::Read => ("text-x-generic-symbolic", Tint::Blue2),
		Kind::Search => ("system-search-symbolic", Tint::Cyan),
		Kind::Edit => ("document-edit-symbolic", Tint::Yellow),
		Kind::Web => ("preferences-system-network-symbolic", Tint::Blue),
		Kind::Agent => ("system-users-symbolic", Tint::Magenta),
		Kind::Message => ("mail-send-symbolic", Tint::Magenta),
		Kind::Todo => ("checkbox-checked-symbolic", Tint::Accent),
		Kind::Wait => ("alarm-symbolic", Tint::Quiet),
		Kind::Ask => ("dialog-question-symbolic", Tint::Warning),
		Kind::Memory => ("document-open-recent-symbolic", Tint::Magenta2),
		Kind::Other => ("preferences-system-symbolic", Tint::Quiet),
	}
}

/// A label that counts the seconds since `start`, while it is on screen.
fn clock(start: f64) -> gtk::Label {
	let label = gtk::Label::builder().label(span((now() - start).max(0.0) as i64)).css_classes(["time"]).build();
	let target = label.downgrade();
	glib::timeout_add_seconds_local(1, move || match target.upgrade() {
		Some(label) => {
			label.set_label(&span((now() - start).max(0.0) as i64));
			glib::ControlFlow::Continue
		}
		None => glib::ControlFlow::Break,
	});
	label
}

fn running() -> adw::Spinner {
	adw::Spinner::builder().width_request(13).height_request(13).valign(gtk::Align::Center).build()
}

fn step_time(step: &Step, line: &gtk::Box) {
	if step.is_running() {
		if let Some(start) = step.started_at {
			line.append(&clock(start));
		}
	} else if let Some(seconds) = step.seconds().filter(|seconds| *seconds >= 0.95) {
		line.append(&line_label(&span(seconds.round() as i64), &["time"]));
	}
}

/// Everything done between two pieces of text, on one line; opens to a line for each.
fn work(id: &str, items: &[Work], context: &RowContext) -> gtk::Widget {
	let column = gtk::Box::new(gtk::Orientation::Vertical, 2);
	let tally = Tally::of(items);
	let running_step = items.iter().rev().find_map(|item| if let Work::Step(step) = item { step.is_running().then_some(step) } else { None });
	let (added, removed) = tally.changes.iter().fold((0, 0), |(added, removed), file| (added + file.added, removed + file.removed));
	let is_open = context.is_shown(id);
	let (button, line) = quiet_line(is_open);
	let kind = running_step.map(|step| step.kind).or(tally.kind());
	let (name, tint) = kind.map_or(("mail-send-symbolic", Tint::Magenta), kind_icon);
	line.append(&icon(name, tint));
	match running_step {
		Some(step) => {
			line.append(&line_label(&step.title(), &["title", "running"]));
			line.append(&running());
		}
		None => line.append(&line_label(&tally.words(), &["title"])),
	}
	if added + removed > 0 {
		line.append(&delta(added, removed));
	}
	if tally.failed > 0 {
		line.append(&line_label(&format!("{} failed", tally.failed), &["failed-count"]));
	}
	if let Some(start) = running_step.and_then(|step| step.started_at) {
		line.append(&clock(start));
	}
	line.append(&chevron(is_open));
	column.append(&button);
	let list = gtk::Box::builder().orientation(gtk::Orientation::Vertical).spacing(2).css_classes(["work-items"]).visible(is_open).build();
	if is_open {
		for item in items {
			list.append(&item_view(item, context));
		}
	}
	column.append(&list);
	let context = context.clone();
	let id = id.to_owned();
	let items = items.to_vec();
	button.connect_clicked(move |button| {
		let open = context.turn(&id);
		// Opened, it shows its newest steps at once.
		if open && let Some(from) = items.iter().rev().find_map(|item| if let Work::Kept(stretch) = item { Some(&stretch.from) } else { None }) {
			context.chat.unfold(from);
		}
		if open && list.first_child().is_none() {
			for item in &items {
				list.append(&item_view(item, &context));
			}
		}
		list.set_visible(open);
		if let Some(line) = button.child().and_downcast::<gtk::Box>()
			&& let Some(chevron) = line.last_child().and_downcast::<gtk::Image>() {
				chevron.set_icon_name(Some(if open { "pan-down-symbolic" } else { "pan-end-symbolic" }));
			}
		if open {
			button.add_css_class("open");
		} else {
			button.remove_css_class("open");
		}
	});
	column.upcast()
}

/// A line that opens to what is behind it.
fn opening_line(id: &str, head: gtk::Box, detail: impl Fn() -> gtk::Widget + 'static, context: &RowContext) -> gtk::Widget {
	let column = gtk::Box::new(gtk::Orientation::Vertical, 4);
	let is_open = context.is_open(id);
	let button = gtk::Button::builder().child(&head).css_classes(["line"]).halign(gtk::Align::Start).build();
	if is_open {
		button.add_css_class("open");
	}
	head.append(&chevron(is_open));
	column.append(&button);
	let holder = gtk::Box::builder().orientation(gtk::Orientation::Vertical).css_classes(["detail"]).visible(is_open).build();
	if is_open {
		holder.append(&detail());
	}
	column.append(&holder);
	let context = context.clone();
	let id = id.to_owned();
	button.connect_clicked(move |button| {
		let open = context.toggle(&id);
		if open && holder.first_child().is_none() {
			holder.append(&detail());
		}
		holder.set_visible(open);
		if let Some(chevron) = head.last_child().and_downcast::<gtk::Image>() {
			chevron.set_icon_name(Some(if open { "pan-down-symbolic" } else { "pan-end-symbolic" }));
		}
		if open {
			button.add_css_class("open");
		} else {
			button.remove_css_class("open");
		}
	});
	column.upcast()
}

fn head_line() -> gtk::Box {
	gtk::Box::new(gtk::Orientation::Horizontal, 8)
}

/// One step or event.
pub fn item_view(item: &Work, context: &RowContext) -> gtk::Widget {
	match item {
		Work::Step(step) if step.kind == Kind::Ask => asked(step),
		Work::Step(step) => {
			let head = head_line();
			let (name, tint) = if step.failed { ("window-close-symbolic", Tint::Bad) } else { kind_icon(step.kind) };
			head.append(&icon(name, tint));
			let is_command = step.command().is_some();
			let title = line_label(&step.title(), &["title"]);
			if is_command {
				title.add_css_class("command");
			}
			if step.is_running() {
				title.add_css_class("running");
			}
			head.append(&title);
			if step.is_running() {
				head.append(&running());
			}
			if let Some((added, removed)) = step.delta() {
				head.append(&delta(added, removed));
			}
			step_time(step, &head);
			let shown = step.clone();
			let chat = context.chat.clone();
			let line = opening_line(&step.id, head, move || step_detail(&shown, &chat), context);
			// The file it read or changed opens beside the conversation, at its lines.
			match step.targets().first() {
				Some(target) if step.is_over || step.result.is_some() => {
					let row = gtk::Box::new(gtk::Orientation::Horizontal, 2);
					line.set_hexpand(false);
					row.append(&line);
					row.append(&open_file_button(target));
					row.upcast()
				}
				_ => line,
			}
		}
		Work::Event(event) => event_view(&event.id, &event.kind, context),
		Work::Thought { id, text, .. } => thoughts(id, text, false, context),
		Work::Said { text, .. } => said(text, context),
		Work::Kept(stretch) => kept(stretch, context),
	}
}

/// Steps the computer keeps back: a click brings the last of them.
fn kept(stretch: &Stretch, context: &RowContext) -> gtk::Widget {
	let (button, line) = quiet_line(false);
	line.append(&icon("view-more-horizontal-symbolic", Tint::Faint));
	line.append(&line_label(&format!("Earlier: {}", stretch.tally.words()), &["title"]));
	let (chat, from) = (context.chat.clone(), stretch.from.clone());
	button.connect_clicked(move |_| chat.unfold(&from));
	button.upcast()
}

fn face(name: &str) -> gtk::Label {
	let class = hue_class(name);
	gtk::Label::builder().label(name.chars().next().map(|c| c.to_uppercase().to_string()).unwrap_or_default()).css_classes(["tile", class.as_str()]).build()
}

fn named(name: &str) -> gtk::Label {
	let label = line_label(name, &["title"]);
	label.set_markup(&format!("<span foreground=\"{}\" weight=\"bold\">{}</span>", own_color(name), escape(name)));
	label
}

fn event_view(id: &str, kind: &EventKind, context: &RowContext) -> gtk::Widget {
	match kind {
		EventKind::Message { from, text } => {
			let head = head_line();
			head.append(&face(from));
			head.append(&named(from));
			head.append(&line_label(&first_line(text), &["faint"]));
			let text = text.clone();
			opening_line(id, head, move || markdown::view(&text, &[]).upcast(), context)
		}
		EventKind::Report(job) => {
			let name = job.id.clone().unwrap_or_else(|| "Agent".into());
			let head = head_line();
			head.append(&face(&name));
			head.append(&named(&name));
			head.append(&line_label(if job.status.as_deref() == Some("completed") { "finished" } else { job.status.as_deref().unwrap_or("ended") }, &["faint"]));
			let output = job.output.clone().unwrap_or_default();
			opening_line(id, head, move || markdown::view(&output, &[]).upcast(), context)
		}
		EventKind::Jobs(jobs) => {
			let failed = jobs.iter().any(|job| job.status.as_deref() == Some("failed") || job.exit_code.unwrap_or(0) != 0);
			let head = head_line();
			head.append(&icon(if failed { "window-close-symbolic" } else { "object-select-symbolic" }, if failed { Tint::Bad } else { Tint::Good }));
			let first = jobs.first().and_then(|job| job.intent.clone().or(job.id.clone()).or(job.label.clone())).unwrap_or_else(|| "A job".into());
			head.append(&line_label(&first, &["title"]));
			head.append(&line_label(if failed { "failed" } else { "finished" }, &["faint"]));
			let jobs = jobs.clone();
			opening_line(id, head, move || jobs_detail(&jobs), context)
		}
		EventKind::Advice(notes) => {
			let head = head_line();
			head.append(&icon("dialog-information-symbolic", Tint::Warning));
			head.append(&line_label("Advisor", &["title"]));
			head.append(&line_label(&first_line(notes.first().and_then(|note| note.note.as_deref()).unwrap_or("")), &["faint"]));
			let texts: Vec<String> = notes.iter().filter_map(|note| note.note.clone()).collect();
			opening_line(id, head, move || markdown::view(&texts.join("\n\n"), &[]).upcast(), context)
		}
		EventKind::Files(files) => {
			let head = head_line();
			head.append(&icon("dialog-warning-symbolic", Tint::Warning));
			let first = files.first().and_then(|file| file.path.as_deref()).map(|path| path.rsplit('/').next().unwrap_or(path).to_owned()).unwrap_or_else(|| "Files".into());
			head.append(&line_label(&first, &["title"]));
			head.append(&line_label(files.first().and_then(|file| file.summary.as_deref()).unwrap_or(""), &["faint"]));
			let lines: Vec<String> = files.iter().map(|file| format!("{} {}", file.path.as_deref().unwrap_or(""), file.summary.as_deref().unwrap_or(""))).collect();
			opening_line(id, head, move || text_label(&escape(&lines.join("\n")), &["mono", "quiet", "small"]).upcast(), context)
		}
		EventKind::Compacted { summary } => {
			let head = head_line();
			head.append(&line_label("Context compacted", &["compacted"]));
			let summary = summary.clone();
			opening_line(id, head, move || markdown::view(&summary, &[]).upcast(), context)
		}
		EventKind::Model(name) => notice("preferences-system-symbolic", name.rsplit('/').next().unwrap_or(name)),
		EventKind::Thinking(level) => notice("dialog-information-symbolic", &format!("Thinking {level}")),
		EventKind::Command { command, output: text, failed } => {
			let head = head_line();
			head.append(&icon("utilities-terminal-symbolic", if *failed { Tint::Bad } else { Tint::Accent }));
			head.append(&line_label("You ran", &["title"]));
			let shown = line_label(command, &["faint", "mono"]);
			head.append(&shown);
			let text = text.clone();
			opening_line(id, head, move || output(&text).unwrap_or_else(|| line_label("No output", &["faint"]).upcast()), context)
		}
		EventKind::Stopped => {
			let row = head_line();
			row.append(&icon("media-playback-stop-symbolic", Tint::Warning));
			row.append(&line_label("Stopped", &["stopped"]));
			row.set_margin_top(4);
			row.set_margin_bottom(4);
			row.upcast()
		}
		EventKind::Failure { text, times } => {
			let row = gtk::Box::new(gtk::Orientation::Horizontal, 9);
			row.add_css_class("failure");
			let mark = icon("dialog-warning-symbolic", Tint::Bad);
			mark.set_valign(gtk::Align::Start);
			row.append(&mark);
			let column = gtk::Box::new(gtk::Orientation::Vertical, 3);
			let label = text_label(&escape(text), &["failure"]);
			column.append(&label);
			if *times > 1 {
				column.append(&line_label(&format!("{times} times in a row"), &["failure", "small"]));
			}
			row.append(&column);
			row.set_margin_top(4);
			row.set_margin_bottom(4);
			row.upcast()
		}
		EventKind::Note(text) => {
			let head = head_line();
			head.append(&icon("dialog-information-symbolic", Tint::Faint));
			head.append(&line_label(&first_line(text), &["title"]));
			let text = text.clone();
			opening_line(id, head, move || text_label(&escape(&text), &["quiet"]).upcast(), context)
		}
	}
}

fn notice(icon_name: &str, text: &str) -> gtk::Widget {
	let row = head_line();
	row.append(&icon(icon_name, Tint::Faint));
	row.append(&line_label(text, &["faint"]));
	row.set_margin_start(4);
	row.set_margin_top(2);
	row.set_margin_bottom(2);
	row.upcast()
}

fn jobs_detail(jobs: &[Job]) -> gtk::Widget {
	let column = gtk::Box::new(gtk::Orientation::Vertical, 8);
	for job in jobs {
		if let Some(label) = &job.label {
			let shown = gtk::Label::builder().use_markup(true).xalign(0.0).wrap(true).css_classes(["mono", "small"]).build();
			shown.set_markup(&code_markup(label, omoi_core::highlight::Language::Shell));
			column.append(&shown);
		}
		if let Some(widget) = job.output.as_deref().and_then(output) {
			column.append(&widget);
		}
	}
	column.upcast()
}

/// What the session asked, and what was answered.
fn asked(step: &Step) -> gtk::Widget {
	let column = gtk::Box::builder().orientation(gtk::Orientation::Vertical).spacing(9).css_classes(["asked"]).build();
	column.set_margin_top(6);
	column.set_margin_bottom(6);
	let answers: Vec<(String, Option<String>)> = match step.facts.answers.as_ref().filter(|answers| !answers.is_empty()) {
		Some(answers) => answers.iter().map(|answer| (answer.question.clone().unwrap_or_default(), answer.answer.clone())).collect(),
		None => step
			.arguments
			.get("questions")
			.and_then(|questions| questions.as_array())
			.map(|questions| questions.iter().filter_map(|question| question.get("question")?.as_str()).map(|text| (text.to_owned(), None)).collect())
			.unwrap_or_default(),
	};
	for (question, answer) in answers {
		let part = gtk::Box::new(gtk::Orientation::Vertical, 3);
		part.append(&text_label(&escape(&question), &["quiet"]));
		match answer {
			Some(answer) => part.append(&text_label(&escape(&answer), &["answer"])),
			None if step.is_running() => part.append(&line_label("Waits for your answer", &["waits"])),
			None if step.failed => part.append(&line_label("Not answered", &["waits"])),
			None => {}
		}
		column.append(&part);
	}
	column.upcast()
}

/// A button that opens a file a step read or changed, beside the conversation, at its lines.
fn open_file_button(target: &omoi_core::files::Target) -> gtk::Button {
	let (first, last) = target.lines.map_or((0, 0), |lines| (lines.first as i32, lines.last as i32));
	gtk::Button::builder()
		.child(&line_label("Open", &["quiet", "small"]))
		.tooltip_text(format!("Open {}", target.label()))
		.css_classes(["flat", "open-file"])
		.valign(gtk::Align::Center)
		.action_name("files.open")
		.action_target(&(target.path.clone(), first, last).to_variant())
		.build()
}

/// What is behind a step: its code, what came out, or what it changed. The page has the start; the computer has the
/// rest, which is asked for once the step is opened.
fn step_detail(step: &Step, chat: &Rc<Chat>) -> gtk::Widget {
	let holder = gtk::Box::new(gtk::Orientation::Vertical, 0);
	holder.append(&detail_of(step));
	if let (Some(source), Some(result)) = (step.source.clone(), step.result.clone()) {
		let chat = chat.clone();
		let shown = step.clone();
		let holder = holder.clone();
		glib::spawn_future_local(async move {
			let (Ok(called), Ok(ended)) = (chat.whole(&source).await, chat.whole(&result).await) else { return };
			let mut whole = called
				.blocks()
				.iter()
				.find(|block| block.id.as_deref() == Some(shown.call.as_str()))
				.map(|block| Step::new(block, shown.id.clone(), Some(source.clone()), shown.started_at))
				.unwrap_or_else(|| shown.clone());
			whole.end(&ended);
			if whole != shown {
				while let Some(child) = holder.first_child() {
					holder.remove(&child);
				}
				holder.append(&detail_of(&whole));
			}
		});
	}
	holder.upcast()
}

fn detail_of(step: &Step) -> gtk::Widget {
	let column = gtk::Box::new(gtk::Orientation::Vertical, 10);
	let changes = step.facts.changes.clone().unwrap_or_default();
	match step.kind {
		Kind::Edit if !changes.is_empty() => {
			let targets = step.targets();
			for change in &changes {
				// Each file it changed opens from above its change.
				if changes.len() > 1
					&& let Some(target) = targets.iter().find(|target| Some(&target.path) == change.path.as_ref()) {
						let open = open_file_button(target);
						open.set_child(Some(&line_label(&format!("Open {}", omoi_core::files::name_of(&target.path)), &["quiet", "small"])));
						open.set_halign(gtk::Align::Start);
						column.append(&open);
					}
				column.append(&markdown::change(change, Some(40)));
			}
		}
		Kind::Todo => {
			for phase in step.facts.todos.iter().flatten() {
				todo_lines(phase, &column);
			}
		}
		Kind::Agent => {
			for (index, agent) in step.facts.agents.iter().flatten().enumerate() {
				let name = agent.id.clone().unwrap_or_else(|| format!("Agent {}", index + 1));
				let row = gtk::Box::new(gtk::Orientation::Horizontal, 10);
				let tile = face(&name);
				tile.add_css_class("big");
				tile.set_valign(gtk::Align::Start);
				row.append(&tile);
				let text = gtk::Box::new(gtk::Orientation::Vertical, 2);
				text.append(&named(&name));
				text.append(&text_label(&escape(agent.task.as_deref().unwrap_or("")), &["quiet", "small"]));
				row.append(&text);
				column.append(&row);
			}
		}
		Kind::Message => column.append(&markdown::view(step.body.as_deref().unwrap_or(""), &[])),
		Kind::Web if step.facts.sources.is_some() => {
			for source in step.facts.sources.iter().flatten() {
				let url = source.url.clone().unwrap_or_default();
				let link = gtk::LinkButton::builder().uri(&url).label(source.title.clone().unwrap_or_else(|| url.clone())).halign(gtk::Align::Start).build();
				column.append(&link);
			}
		}
		_ => {
			if let Some(body) = step.body.clone().or_else(|| (!step.subject.is_empty()).then(|| step.subject.clone())) {
				let code = gtk::Label::builder().use_markup(true).xalign(0.0).wrap(true).wrap_mode(gtk::pango::WrapMode::WordChar).selectable(true).css_classes(["mono", "small"]).build();
				code.set_focus_on_click(false);
				code.set_markup(&code_markup(&start_of(&body, 4000, 24), step.language()));
				column.append(&code);
			}
			let text = [step.output.as_str(), step.output_tail.as_deref().unwrap_or("")].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n…\n");
			if let Some(widget) = output(&text) {
				column.append(&widget);
			}
		}
	}
	if let Some(body) = &step.body {
		let actions = gtk::Box::new(gtk::Orientation::Horizontal, 6);
		actions.append(&copy_button(body));
		column.append(&actions);
	}
	column.upcast()
}

fn todo_lines(phase: &Phase, column: &gtk::Box) {
	for task in &phase.tasks {
		let row = gtk::Box::new(gtk::Orientation::Horizontal, 9);
		let (name, tint) = match task.status.as_str() {
			"completed" => ("object-select-symbolic", Tint::Good),
			"in_progress" => ("media-playback-start-symbolic", Tint::Accent),
			"abandoned" => ("list-remove-symbolic", Tint::Faint),
			_ => ("radio-symbolic", Tint::Faint),
		};
		row.append(&icon(name, tint));
		let text = line_label(&task.content, &[match task.status.as_str() {
			"in_progress" => "title",
			"pending" => "quiet",
			_ => "faint",
		}]);
		row.append(&text);
		column.append(&row);
	}
}
