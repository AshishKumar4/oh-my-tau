//! A session's conversation, drawn by the app: a virtual list of its rows, the reply as it is written, what it asks,
//! and where the user writes. Long conversations load page by page as they are scrolled up.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use adw::prelude::*;
use gtk::glib::{self, BoxedAnyObject, ControlFlow};
use gtk::{gdk, gio};
use omoi_core::conversation::BlockKind;
use omoi_core::copy::Image;
use omoi_core::drafts;
use omoi_core::note::{Note, Passage, messages};
use omoi_core::question::{Number, Question, number};
use omoi_core::rows::Row;
use omoi_core::step::Kind;

use crate::chat::{Chat, ChatChange};
use crate::computer::{Change, Computer, State};
use crate::look::hue_class;
use crate::markdown::{self, escape, line_label, text_label};
use crate::pictures::THUMBNAIL;
use crate::question;
use crate::rows::{self, RowContext, kind_icon};
use crate::settings::Detail;

enum Item {
	Row(Row),
	/// The reply being written and what waits to be sent; one widget that follows the conversation by itself.
	Tail,
}

/// Wide enough to read, never wider.
const READING_WIDTH: i32 = 860;
/// From here up the reading width grows more slowly than the window, the same for the list and the composer.
const TIGHTENING: i32 = 640;

pub struct ConversationView {
	pub root: gtk::Box,
	pub chat: Rc<Chat>,
	pub computer: Rc<Computer>,
	store: gio::ListStore,
	list: gtk::ListView,
	scroller: gtk::ScrolledWindow,
	tail: gtk::Box,
	/// What each piece of the tail shows; a piece that shows the same stays, with what is selected in it.
	tail_keys: RefCell<Vec<String>>,
	/// The user drags a selection: what comes meanwhile waits until they let go.
	selecting: Cell<bool>,
	held_rows: Cell<bool>,
	held_live: Cell<bool>,
	rows: RefCell<Vec<Row>>,
	/// Turns that show their work when others do not, or the other way round.
	turned: RefCell<HashSet<String>>,
	context: RefCell<Option<RowContext>>,
	at_end: Cell<bool>,
	detail: Cell<Detail>,
	composer: gtk::TextView,
	placeholder: gtk::Label,
	model: gtk::Label,
	stop: gtk::Button,
	note: gtk::Label,
	question: adw::Bin,
	/// The question on the screen, and the one that was there when the composer was last written in.
	shown_question: RefCell<Option<String>>,
	/// The composer shows a draft that is put back: that changes nothing in the draft.
	restoring: Cell<bool>,
	/// Pasted pictures as they are drawn, by their place in a draft, and those being read from their PNG.
	thumbnails: RefCell<HashMap<u64, gdk::Texture>>,
	drawing: RefCell<HashSet<u64>>,
	/// The conversation the composer and the comments are kept for: what is written belongs to it, not to this view.
	draft_key: RefCell<String>,
	notes_tray: gtk::Box,
	notes_label: gtk::Label,
	images_tray: gtk::Box,
	/// What an empty conversation shows.
	fresh: gtk::Box,
	toast: Rc<dyn Fn(String)>,
	closed: Cell<bool>,
}

impl ConversationView {
	pub fn new(computer: &Rc<Computer>, pid: i64, detail: Detail, toast: Rc<dyn Fn(String)>) -> Rc<ConversationView> {
		let chat = computer.conversation(pid);
		let store = gio::ListStore::new::<BoxedAnyObject>();
		let factory = gtk::SignalListItemFactory::new();
		let selection = gtk::NoSelection::new(Some(store.clone()));
		let list = gtk::ListView::builder().model(&selection).factory(&factory).build();
		list.set_can_focus(false);
		let clamp = adw::ClampScrollable::builder().maximum_size(READING_WIDTH).tightening_threshold(TIGHTENING).child(&list).build();
		let scroller = gtk::ScrolledWindow::builder().hscrollbar_policy(gtk::PolicyType::Never).vexpand(true).child(&clamp).build();
		let root = gtk::Box::builder().orientation(gtk::Orientation::Vertical).css_classes(["conversation"]).build();
		let overlay = gtk::Overlay::builder().child(&scroller).vexpand(true).build();
		root.append(&overlay);

		let composer = gtk::TextView::builder().wrap_mode(gtk::WrapMode::WordChar).accepts_tab(false).hexpand(true).build();
		composer.update_property(&[gtk::accessible::Property::Label("Message")]);
		let placeholder = line_label("", &["placeholder"]);
		placeholder.set_can_target(false);
		let field = gtk::Overlay::builder().child(&gtk::ScrolledWindow::builder().child(&composer).hscrollbar_policy(gtk::PolicyType::Never)
					// A visible bar would make the field as tall as the bar's least height.
					.vscrollbar_policy(gtk::PolicyType::External)
					.propagate_natural_height(true)
					.max_content_height(240).hexpand(true).build()).build();
		field.add_overlay(&placeholder);
		placeholder.set_halign(gtk::Align::Start);
		placeholder.set_valign(gtk::Align::Start);
		let mark = gtk::Label::builder().label("›").css_classes(["prompt-mark"]).valign(gtk::Align::Start).build();
		let model = line_label("", &["model"]);
		model.set_valign(gtk::Align::Start);
		let stop = gtk::Button::builder().icon_name("media-playback-stop-symbolic").tooltip_text("Stop").css_classes(["circular", "destructive-action"]).valign(gtk::Align::Center).visible(false).build();
		let bar = gtk::Box::builder().orientation(gtk::Orientation::Horizontal).spacing(10).css_classes(["composer"]).build();
		bar.append(&mark);
		bar.append(&field);
		bar.append(&model);
		bar.append(&stop);
		let note = text_label("", &["composer-note"]);
		note.set_visible(false);
		let notes_label = line_label("", &[]);
		notes_label.set_hexpand(true);
		let notes_tray = gtk::Box::builder().orientation(gtk::Orientation::Horizontal).spacing(8).css_classes(["notes-tray"]).visible(false).build();
		notes_tray.append(&notes_label);
		let images_tray = gtk::Box::builder().orientation(gtk::Orientation::Horizontal).spacing(8).css_classes(["images-tray"]).visible(false).build();
		let question = adw::Bin::new();
		let writing = gtk::Box::builder().orientation(gtk::Orientation::Vertical).spacing(8).margin_start(18).margin_end(18).margin_top(6).margin_bottom(16).build();
		writing.append(&question);
		writing.append(&notes_tray);
		writing.append(&images_tray);
		writing.append(&bar);
		writing.append(&note);
		root.append(&adw::Clamp::builder().maximum_size(READING_WIDTH).tightening_threshold(TIGHTENING).child(&writing).build());

		let fresh = gtk::Box::builder().orientation(gtk::Orientation::Vertical).spacing(10).halign(gtk::Align::Center).valign(gtk::Align::Center).visible(false).can_target(false).build();
		overlay.add_overlay(&fresh);
		let jump = gtk::Button::builder().icon_name("go-down-symbolic").tooltip_text("To the latest").css_classes(["circular", "osd", "jump"]).halign(gtk::Align::Center).valign(gtk::Align::End).margin_bottom(12).visible(false).build();
		overlay.add_overlay(&jump);

		let tail = gtk::Box::builder().orientation(gtk::Orientation::Vertical).spacing(8).margin_bottom(10).build();
		let view = Rc::new(ConversationView {
			root,
			chat,
			computer: computer.clone(),
			store,
			list,
			scroller,
			tail,
			tail_keys: RefCell::new(Vec::new()),
			selecting: Cell::new(false),
			held_rows: Cell::new(false),
			held_live: Cell::new(false),
			rows: RefCell::new(Vec::new()),
			turned: RefCell::new(HashSet::new()),
			context: RefCell::new(None),
			at_end: Cell::new(true),
			detail: Cell::new(detail),
			composer,
			placeholder,
			model,
			stop,
			note,
			question,
			shown_question: RefCell::new(None),
			restoring: Cell::new(false),
			thumbnails: RefCell::new(HashMap::new()),
			drawing: RefCell::new(HashSet::new()),
			draft_key: RefCell::new(String::new()),
			notes_tray,
			notes_label,
			images_tray,
			fresh,
			toast,
			closed: Cell::new(false),
		});
		view.root.add_css_class(&hue_class(&view.name()));
		*view.context.borrow_mut() = Some(view.row_context());
		view.connect_factory(&factory);
		view.connect_scrolling(&jump);
		view.connect_composer();
		view.connect_pictures();
		view.connect_notes();
		view.follow_draft();
		view.listen();
		view.update_rows();
		view.update_live();
		view.update_question();
		view.update_writing();
		view.computer.look_at(view.chat.pid());
		view
	}

	/// The name the list gives it, for its color.
	pub fn name(&self) -> String {
		self.computer.session_info(self.chat.pid()).map(|session| crate::sidebar::row_name(&self.computer, &session)).unwrap_or_else(|| "session".into())
	}

	pub fn focus(&self) {
		self.composer.grab_focus();
	}

	/// The view is gone; the conversation is let go once nothing waits to be sent.
	pub fn close(&self) {
		if !self.closed.replace(true) {
			self.computer.put_away(&self.chat);
		}
	}

	pub fn set_detail(self: &Rc<Self>, detail: Detail) {
		self.detail.set(detail);
		self.turned.borrow_mut().clear();
		self.update_rows();
	}

	/// The look changed: everything is drawn again in its colors.
	pub fn redraw(self: &Rc<Self>) {
		self.rows.borrow_mut().clear();
		let count = self.store.n_items();
		self.store.splice(0, count, &[] as &[BoxedAnyObject]);
		self.update_rows();
		self.update_live();
		self.update_question();
	}

	fn row_context(self: &Rc<Self>) -> RowContext {
		let weak = Rc::downgrade(self);
		let comment = Rc::downgrade(self);
		RowContext {
			chat: self.chat.clone(),
			opened: Rc::new(RefCell::new(HashSet::new())),
			toggle_turn: Rc::new(move |id: &str| {
				if let Some(view) = weak.upgrade() {
					let mut turned = view.turned.borrow_mut();
					if !turned.remove(id) {
						turned.insert(id.to_owned());
					}
					drop(turned);
					view.update_rows();
				}
			}),
			comment: Rc::new(move |label: &gtk::Label, kind: &'static str| {
				if let Some(view) = comment.upgrade() {
					view.comment_on(label, kind);
				}
			}),
		}
	}

	fn connect_factory(self: &Rc<Self>, factory: &gtk::SignalListItemFactory) {
		factory.connect_setup(|_, item| {
			let item = item.downcast_ref::<gtk::ListItem>().expect("a list item");
			let holder = gtk::Box::builder().orientation(gtk::Orientation::Vertical).margin_start(18).margin_end(18).build();
			item.set_child(Some(&holder));
			item.set_activatable(false);
			item.set_selectable(false);
			item.set_focusable(false);
		});
		let weak = Rc::downgrade(self);
		factory.connect_bind(move |_, item| {
			let item = item.downcast_ref::<gtk::ListItem>().expect("a list item");
			let (Some(view), Some(holder)) = (weak.upgrade(), item.child().and_downcast::<gtk::Box>()) else { return };
			let Some(object) = item.item().and_downcast::<BoxedAnyObject>() else { return };
			let entry = object.borrow::<Item>();
			match &*entry {
				Item::Row(row) => {
					let context = view.context.borrow().clone().expect("the rows' context");
					holder.append(&rows::build(row, &context));
				}
				Item::Tail => {
					if let Some(parent) = view.tail.parent().and_downcast::<gtk::Box>() {
						parent.remove(&view.tail);
					}
					holder.append(&view.tail);
				}
			}
		});
		factory.connect_unbind(|_, item| {
			let item = item.downcast_ref::<gtk::ListItem>().expect("a list item");
			if let Some(holder) = item.child().and_downcast::<gtk::Box>() {
				while let Some(child) = holder.first_child() {
					holder.remove(&child);
				}
			}
		});
	}

	fn connect_scrolling(self: &Rc<Self>, jump: &gtk::Button) {
		// A press in the text may start a selection; nothing it covers changes until the button is up again.
		let pointer = gtk::EventControllerLegacy::new();
		pointer.set_propagation_phase(gtk::PropagationPhase::Capture);
		let weak = Rc::downgrade(self);
		pointer.connect_event(move |_, event| {
			let Some(view) = weak.upgrade() else { return glib::Propagation::Proceed };
			match event.event_type() {
				gdk::EventType::ButtonPress if event.downcast_ref::<gdk::ButtonEvent>().is_some_and(|press| press.button() == gdk::BUTTON_PRIMARY) => view.selecting.set(true),
				gdk::EventType::ButtonRelease if view.selecting.replace(false) => {
					if view.held_rows.replace(false) {
						view.update_rows();
					}
					if view.held_live.replace(false) {
						view.update_live();
						view.update_writing();
					}
				}
				_ => {}
			}
			glib::Propagation::Proceed
		});
		self.scroller.add_controller(pointer);
		let adjustment = self.scroller.vadjustment();
		// Only the reader leaves the end, with the wheel or the scroll bar: rows that are measured anew or load above
		// move the content, not the reader.
		let wheel = gtk::EventControllerScroll::new(gtk::EventControllerScrollFlags::VERTICAL);
		wheel.set_propagation_phase(gtk::PropagationPhase::Capture);
		let weak = Rc::downgrade(self);
		wheel.connect_scroll(move |_, _, dy| {
			if dy < 0.0
				&& let Some(view) = weak.upgrade() {
					view.at_end.set(false);
				}
			glib::Propagation::Proceed
		});
		self.scroller.add_controller(wheel);
		let drag = gtk::GestureDrag::new();
		let weak = Rc::downgrade(self);
		drag.connect_drag_begin(move |_, _, _| {
			if let Some(view) = weak.upgrade() {
				view.at_end.set(false);
			}
		});
		self.scroller.vscrollbar().add_controller(drag);
		let weak = Rc::downgrade(self);
		let jump_button = jump.clone();
		adjustment.connect_value_changed(move |adjustment| {
			let Some(view) = weak.upgrade() else { return };
			if adjustment.value() + adjustment.page_size() >= adjustment.upper() - 48.0 {
				view.at_end.set(true);
			}
			jump_button.set_visible(!view.at_end.get());
			if adjustment.value() < 400.0 && view.chat.conversation.borrow().has_more {
				view.chat.load_older();
			}
		});
		// Any change of the content's height or of the window's, once the list is measured.
		// The list sets the adjustment while it allocates; the end is taken once that is done.
		let weak = Rc::downgrade(self);
		adjustment.connect_changed(move |adjustment| {
			let at_bottom = adjustment.value() + adjustment.page_size() >= adjustment.upper() - 1.0;
			if at_bottom || !weak.upgrade().is_some_and(|view| view.at_end.get()) {
				return;
			}
			let weak = weak.clone();
			glib::idle_add_local_once(move || {
				if let Some(view) = weak.upgrade().filter(|view| view.at_end.get()) {
					let adjustment = view.scroller.vadjustment();
					adjustment.set_value(adjustment.upper() - adjustment.page_size());
				}
			});
		});
		let weak = Rc::downgrade(self);
		jump.connect_clicked(move |_| {
			if let Some(view) = weak.upgrade() {
				view.to_end();
			}
		});
	}

	/// Shows the end, also before the list is allocated.
	pub fn to_end(&self) {
		self.at_end.set(true);
		let count = self.store.n_items();
		if count > 0 {
			self.list.scroll_to(count - 1, gtk::ListScrollFlags::NONE, None);
		}
	}

	fn listen(self: &Rc<Self>) {
		let weak = Rc::downgrade(self);
		self.chat.listen(move |change| {
			let Some(view) = weak.upgrade() else { return ControlFlow::Break };
			if view.closed.get() {
				return ControlFlow::Break;
			}
			match change {
				ChatChange::Rows if view.selecting.get() => view.held_rows.set(true),
				ChatChange::Rows => view.update_rows(),
				ChatChange::Live | ChatChange::State if view.selecting.get() => view.held_live.set(true),
				ChatChange::Live | ChatChange::State => {
					view.follow_draft();
					view.update_live();
					view.update_writing();
				}
			}
			ControlFlow::Continue
		});
		let weak = Rc::downgrade(self);
		self.computer.listen(move |change| {
			let Some(view) = weak.upgrade() else { return ControlFlow::Break };
			if view.closed.get() {
				return ControlFlow::Break;
			}
			if matches!(change, Change::Sessions | Change::State) {
				view.update_question();
				view.update_writing();
				// What it does while it is open is seen.
				view.computer.look_at(view.chat.pid());
			}
			ControlFlow::Continue
		});
	}

	fn update_rows(self: &Rc<Self>) {
		let conversation = self.chat.conversation.borrow();
		let detail = self.detail.get();
		let turned = self.turned.borrow();
		let next = Row::rows(conversation.turns(), conversation.is_working(), detail == Detail::Answers, |turn| (detail == Detail::Everything) != turned.contains(&turn.id));
		drop(turned);
		drop(conversation);
		// Only what differs is replaced: new rows at the end as a reply goes on, older pages at the start. The list
		// keeps what the reader sees in place.
		let mut rows = self.rows.borrow_mut();
		let start = rows.iter().zip(&next).take_while(|(a, b)| a == b).count();
		let end = rows[start..].iter().rev().zip(next[start..].iter().rev()).take_while(|(a, b)| a == b).count();
		let added: Vec<BoxedAnyObject> = next[start..next.len() - end].iter().map(|row| BoxedAnyObject::new(Item::Row(row.clone()))).collect();
		let removed = rows.len() - start - end;
		let had_tail = self.store.n_items() as usize > rows.len();
		*rows = next;
		drop(rows);
		self.store.splice(start as u32, removed as u32, &added);
		if !had_tail {
			self.store.append(&BoxedAnyObject::new(Item::Tail));
			self.to_end();
		}
		// A page that did not fill the view above the reader asks for the next one.
		let adjustment = self.scroller.vadjustment();
		if adjustment.value() < 400.0 && !self.at_end.get() && self.chat.conversation.borrow().has_more {
			self.chat.load_older();
		}
	}

	/// An empty conversation asks what it should do; one that is not known yet says it is on its way.
	fn update_fresh(&self) {
		while let Some(child) = self.fresh.first_child() {
			self.fresh.remove(&child);
		}
		let conversation = self.chat.conversation.borrow();
		let is_empty = conversation.turns().is_empty() && conversation.outbox().is_empty() && conversation.reply.is_none();
		self.fresh.set_visible(is_empty);
		if !is_empty {
			return;
		}
		if conversation.is_current {
			self.fresh.append(&gtk::Label::builder().use_markup(true).label(crate::sidebar::brand_markup()).css_classes(["empty-title"]).build());
			let folder = self.computer.session_info(self.chat.pid()).map(|session| omoi_core::list::shortened(session.cwd.as_deref().unwrap_or(&session.project), self.computer.home().as_deref())).unwrap_or_default();
			let lines: [(&str, &[&str]); 2] = [("What should it do?", &["empty-title"]), (&folder, &["empty-detail", "mono"])];
			for (text, classes) in lines {
				let label = line_label(text, classes);
				label.set_xalign(0.5);
				self.fresh.append(&label);
			}
		} else {
			self.fresh.append(&adw::Spinner::builder().width_request(24).height_request(24).build());
		}
	}

	/// The reply as it is written, what it does now, and what waits to be sent. Only the pieces that changed are made
	/// anew: as a reply streams, that is its last one.
	fn update_live(self: &Rc<Self>) {
		self.update_fresh();
		let conversation = self.chat.conversation.borrow();
		let context = self.context.borrow().clone().expect("the rows' context");
		type Build<'a> = Box<dyn FnOnce() -> gtk::Widget + 'a>;
		let mut pieces: Vec<(String, Build)> = Vec::new();
		if let Some(reply) = &conversation.reply {
			let last = reply.blocks.last().map(|block| block.id);
			let mut calls: Vec<&omoi_core::conversation::ReplyBlock> = Vec::new();
			let calls_piece = |calls: &[&omoi_core::conversation::ReplyBlock], is_last: bool| -> Option<(String, Build)> {
				let call = *calls.last()?;
				let kind = Kind::of(call.tool.as_deref().unwrap_or(""));
				let title = if is_last {
					call.intent.clone().unwrap_or_else(|| format!("Preparing {}", call.tool.as_deref().unwrap_or("a step")))
				} else if calls.len() == 1 {
					call.intent.clone().or(call.tool.clone()).unwrap_or_else(|| "1 step".into())
				} else {
					format!("{} steps", calls.len())
				};
				let lines = call.lines;
				let key = format!("calls {} {is_last} {lines} {title}", calls[0].id);
				let build: Build = Box::new(move || {
					let line = gtk::Box::new(gtk::Orientation::Horizontal, 8);
					let (name, tint) = kind_icon(kind);
					let class = format!("ink-{}", tint.name());
					line.append(&gtk::Image::builder().icon_name(name).css_classes(["icon", class.as_str()]).build());
					line.append(&line_label(&title, &[if is_last { "title" } else { "quiet" }]));
					if is_last {
						line.append(&adw::Spinner::builder().width_request(13).height_request(13).build());
						if lines > 1 {
							line.append(&line_label(&format!("{lines} lines"), &["time"]));
						}
					}
					line.set_margin_start(4);
					line.upcast()
				});
				Some((key, build))
			};
			for block in reply.blocks.iter().rev().take(40).collect::<Vec<_>>().into_iter().rev() {
				if block.kind == BlockKind::Call {
					calls.push(block);
					continue;
				}
				pieces.extend(calls_piece(&calls, false));
				calls.clear();
				match block.kind {
					BlockKind::Thinking => {
						let is_live = Some(block.id) == last;
						let text = if is_live { omoi_core::text::end_of(&block.text, 420) } else { block.text.clone() };
						let key = format!("thought {} {is_live} {text}", block.id);
						let context = &context;
						pieces.push((key, Box::new(move || {
							let thought = rows::thoughts(&format!("live.{}", block.id), &text, is_live, context);
							if is_live {
								thought.add_css_class("live");
							}
							thought.upcast()
						})));
					}
					_ => pieces.push((format!("said {} {}", block.id, block.text), Box::new(|| markdown::view(&block.text, &["reading"]).upcast()))),
				}
			}
			let is_last = calls.last().is_some_and(|call| Some(call.id) == last);
			pieces.extend(calls_piece(&calls, is_last));
		}
		let waiting = conversation.is_working()
			&& conversation.reply.as_ref().is_none_or(|reply| reply.blocks.is_empty())
			&& conversation.turns().last().and_then(|turn| turn.steps().last().map(|step| step.result.is_some())).unwrap_or(true);
		if conversation.status.compacting == Some(true) {
			pieces.push(("live Compacting".into(), Box::new(|| live_label("Compacting the context"))));
		} else if waiting {
			pieces.push(("live Thinking".into(), Box::new(|| live_label("Thinking"))));
		}
		// The end of what the running command puts out.
		let running = conversation.turns().last().and_then(|turn| turn.steps().filter(|step| step.is_running() && step.kind == Kind::Run).last().map(|step| step.call.clone()));
		if let Some(output) = running.and_then(|call| conversation.tools.get(&call)).filter(|tool| !tool.output.is_empty() && !tool.done) {
			let text = omoi_core::text::last_lines(&output.output, 4).join("\n");
			if let Some(widget) = markdown::output(&text) {
				widget.set_margin_start(26);
				pieces.push((format!("output {text}"), Box::new(move || widget)));
			}
		}
		if let Some(notice) = conversation.notices.last() {
			let key = format!("notice {} {}", notice.is_problem, notice.text);
			pieces.push((key, Box::new(|| text_label(&escape(&notice.text), &["notice", "small", if notice.is_problem { "problem" } else { "quiet" }]).upcast())));
		}
		// What is not on disk says so: it is lost if the app ends before it goes.
		let waits = match conversation.unkept() {
			Some(why) => format!("{why}. Quitting now loses it."),
			None if conversation.is_current => "Sending".to_owned(),
			None => "Waiting for the computer".to_owned(),
		};
		for message in conversation.outbox() {
			// The computer took it: a session that compacts first, or is slow to begin, writes it down later.
			let waits = if message.taken { "On your PC, waits for the agent".to_owned() } else { waits.clone() };
			let key = format!("out {} {} {waits} {:?} {}", message.id, message.images.len(), message.problem, message.text);
			let context = &context;
			pieces.push((key, Box::new(move || self.pending(message, &waits, context))));
		}
		let mut keys = self.tail_keys.borrow_mut();
		let same = keys.iter().zip(&pieces).take_while(|(old, (new, _))| *old == new).count();
		let mut child = self.tail.first_child();
		for _ in 0..same {
			child = child.and_then(|kept| kept.next_sibling());
		}
		while let Some(gone) = child {
			child = gone.next_sibling();
			self.tail.remove(&gone);
		}
		*keys = pieces.iter().map(|(key, _)| key.clone()).collect();
		for (_, build) in pieces.into_iter().skip(same) {
			self.tail.append(&build());
		}
	}

	/// A message that waits to be sent, or could not be.
	fn pending(&self, message: &omoi_core::copy::Pending, waits: &str, context: &RowContext) -> gtk::Widget {
		let column = gtk::Box::new(gtk::Orientation::Vertical, 6);
		column.append(&rows::prompt_view(&message.text, message.images.len(), &message.images, true, context));
		match &message.problem {
			Some(problem) => {
				column.append(&text_label(&escape(problem), &["pending-problem", "small"]));
				let actions = gtk::Box::builder().orientation(gtk::Orientation::Horizontal).spacing(6).halign(gtk::Align::End).build();
				let discard = gtk::Button::builder().label("Discard").css_classes(["flat"]).build();
				let retry = gtk::Button::builder().label("Send again").css_classes(["flat", "accent"]).build();
				let id = message.id.clone();
				let chat = self.chat.clone();
				discard.connect_clicked(move |_| chat.discard(&id));
				let id = message.id.clone();
				let chat = self.chat.clone();
				retry.connect_clicked(move |_| chat.retry(&id));
				actions.append(&discard);
				actions.append(&retry);
				column.append(&actions);
			}
			None => {
				let label = line_label(waits, &["faint", "small"]);
				label.set_halign(gtk::Align::End);
				column.append(&label);
			}
		}
		column.upcast()
	}

	fn update_question(self: &Rc<Self>) {
		let session = self.computer.session_info(self.chat.pid());
		*self.shown_question.borrow_mut() = session.as_ref().and_then(Question::of).map(|question| question.id);
		let card = session.and_then(|session| question::card(&self.computer, &session, self.toast.clone()));
		self.question.set_visible(card.is_some());
		self.question.set_child(card.as_ref());
	}

	/// What the composer says, and whether one can write here.
	fn update_writing(self: &Rc<Self>) {
		let session = self.computer.session_info(self.chat.pid());
		let conversation = self.chat.conversation.borrow();
		let asks = session.as_ref().is_some_and(|session| session.dialog.is_some() || session.asks.is_some());
		self.placeholder.set_label(if asks {
			"Answer, or write something else"
		} else if conversation.is_working() {
			"Steer this session"
		} else {
			"Message"
		});
		self.model.set_label(conversation.status.model.as_ref().map(|model| model.name.as_str()).or(session.as_ref().and_then(|session| session.model.as_deref())).unwrap_or(""));
		self.stop.set_visible(conversation.is_working());
		let state = self.computer.state();
		let note = if conversation.has_ended {
			Some(format!("Not running on {}. Resume it to go on.", self.computer.name()))
		} else if session.as_ref().is_some_and(|session| !session.controllable) {
			Some("Read only. Restart omp in its terminal to write from here.".to_owned())
		} else if state != State::Live && state != State::Connecting {
			Some(format!("{} is not connected. What you write goes out when it is.", self.computer.name()))
		} else {
			None
		};
		let read_only = conversation.has_ended || session.as_ref().is_some_and(|session| !session.controllable);
		drop(conversation);
		self.note.set_visible(note.is_some());
		self.note.set_label(note.as_deref().unwrap_or(""));
		self.composer.set_sensitive(!read_only);
		self.placeholder.set_visible(self.composer.buffer().char_count() == 0);
	}

	fn connect_composer(self: &Rc<Self>) {
		let buffer = self.composer.buffer();
		let placeholder = self.placeholder.clone();
		let weak = Rc::downgrade(self);
		buffer.connect_changed(move |buffer| {
			placeholder.set_visible(buffer.char_count() == 0);
			// A number answers the question that was there while it was written; the text is the conversation's.
			if let Some(view) = weak.upgrade().filter(|view| !view.restoring.get()) {
				let text = buffer.text(&buffer.start_iter(), &buffer.end_iter(), false).to_string();
				let key = view.draft_key.borrow().clone();
				let shown = view.shown_question.borrow().clone();
				view.computer.drafts.borrow_mut().set_text(&key, text, shown);
			}
		});
		let keys = gtk::EventControllerKey::new();
		keys.set_propagation_phase(gtk::PropagationPhase::Capture);
		let weak = Rc::downgrade(self);
		keys.connect_key_pressed(move |_, key, _, modifiers| {
			let Some(view) = weak.upgrade() else { return glib::Propagation::Proceed };
			let is_enter = matches!(key, gdk::Key::Return | gdk::Key::KP_Enter);
			if is_enter && !modifiers.intersects(gdk::ModifierType::SHIFT_MASK | gdk::ModifierType::ALT_MASK) {
				view.submit();
				return glib::Propagation::Stop;
			}
			glib::Propagation::Proceed
		});
		self.composer.add_controller(keys);
		let weak = Rc::downgrade(self);
		self.stop.connect_clicked(move |_| {
			let Some(view) = weak.upgrade() else { return };
			let chat = view.chat.clone();
			let toast = view.toast.clone();
			glib::spawn_future_local(async move {
				if let Err(failure) = chat.stop().await {
					toast(failure.to_string());
				}
			});
		});
	}

	/// Sends what was written: a number answers the question, anything else is a message.
	fn submit(self: &Rc<Self>) {
		let buffer = self.composer.buffer();
		let text = buffer.text(&buffer.start_iter(), &buffer.end_iter(), false).to_string();
		let key = self.draft_key.borrow().clone();
		let draft = self.computer.drafts.borrow().get(&key);
		if draft.is_reading() {
			(self.toast)("The picture is still loading. Press Enter again when it shows.".into());
			return;
		}
		let images = draft.images();
		if text.trim().is_empty() && images.is_empty() {
			return;
		}
		if let (true, Ok(typed)) = (images.is_empty(), text.trim().parse::<usize>()) {
			let session = self.computer.session_info(self.chat.pid());
			match (number(session.as_ref(), typed, draft.typed_for.as_deref()), session) {
				(Number::Answer(response), Some(session)) => {
					let toast = self.toast.clone();
					question::answer(&self.computer, session.pid, response, move |text| toast(text));
					buffer.set_text("");
					return;
				}
				(Number::Changed, _) => {
					// It stays; sent again on purpose it is for what is on the screen now.
					let shown = self.shown_question.borrow().clone();
					let now = if shown.is_some() { "The question changed, so your number answered nothing. Press Enter again to answer the new one." } else { "The question is gone, so your number answered nothing. Press Enter again to send it as a message." };
					self.computer.drafts.borrow_mut().set_text(&key, text, shown);
					(self.toast)(now.into());
					return;
				}
				_ => {}
			}
		}
		let sent: Vec<u64> = draft.pictures.iter().map(|picture| picture.id).collect();
		match self.chat.send_for(&key, text, images) {
			Ok(()) => {
				buffer.set_text("");
				self.computer.drafts.borrow_mut().sent_pictures(&key, &sent);
				self.update_images();
				self.to_end();
			}
			Err(why) => (self.toast)(why),
		}
	}

	/// The composer and the comments are those of the conversation shown: one that got its id keeps what was written,
	/// one that goes on as another conversation shows what was written for that one.
	fn follow_draft(self: &Rc<Self>) {
		let now = drafts::key(self.chat.session_id().as_deref(), self.chat.pid());
		let before = self.draft_key.replace(now.clone());
		if before == now {
			return;
		}
		if before.starts_with("pid ") {
			self.computer.drafts.borrow_mut().named(&before, &now);
		}
		let text = self.computer.drafts.borrow().get(&now).text;
		let buffer = self.composer.buffer();
		if buffer.text(&buffer.start_iter(), &buffer.end_iter(), false) != text {
			// Put back as it was, with the question its number was typed for.
			self.restoring.set(true);
			buffer.set_text(&text);
			self.restoring.set(false);
		}
		self.update_notes();
		self.update_images();
	}

	// MARK: Pictures

	/// A picture pasted into the composer goes with the message of the conversation it was pasted for: its place in
	/// that draft is taken at the paste, so that a message sent meanwhile goes without it and no later one gets it.
	/// Something that is text too, as cells of a spreadsheet, is pasted as text.
	fn connect_pictures(self: &Rc<Self>) {
		let weak = Rc::downgrade(self);
		self.composer.connect_paste_clipboard(move |composer| {
			let Some(view) = weak.upgrade() else { return };
			let clipboard = composer.clipboard();
			let formats = clipboard.formats();
			if !formats.contains_type(gdk::Texture::static_type()) || formats.contains_type(String::static_type()) {
				return;
			}
			composer.stop_signal_emission_by_name("paste-clipboard");
			let key = view.draft_key.borrow().clone();
			let id = view.computer.drafts.borrow_mut().reserve(&key);
			view.update_images();
			// The place is filled or given up also when the view is gone: the draft is the computer's.
			let (computer, weak, toast) = (Rc::downgrade(&view.computer), Rc::downgrade(&view), view.toast.clone());
			clipboard.read_texture_async(gio::Cancellable::NONE, move |read| {
				let texture = match read {
					Ok(Some(texture)) => texture,
					failed => {
						toast(match failed {
							Err(failure) => format!("The picture could not be pasted: {failure}"),
							_ => "The clipboard has no picture any more.".into(),
						});
						if let Some(computer) = computer.upgrade() {
							computer.drafts.borrow_mut().fill(id, None);
						}
						if let Some(view) = weak.upgrade() {
							view.update_images();
						}
						return;
					}
				};
				glib::spawn_future_local(async move {
					// A picture as large as a screen takes a while to write as PNG: not on the thread that draws.
					let drawn = texture.clone();
					let data = gio::spawn_blocking(move || glib::base64_encode(&texture.save_to_png_bytes()).to_string()).await.expect("writing a PNG does not panic");
					if let Some(computer) = computer.upgrade() {
						computer.drafts.borrow_mut().fill(id, Some(Image { data, mime_type: "image/png".into() }));
					}
					if let Some(view) = weak.upgrade() {
						view.thumbnails.borrow_mut().insert(id, drawn);
						view.update_images();
					}
				});
			});
		});
	}

	/// The pictures of the draft shown, each with a button that takes it away; one still being read shows that it is.
	fn update_images(self: &Rc<Self>) {
		let key = self.draft_key.borrow().clone();
		let pictures = self.computer.drafts.borrow().get(&key).pictures;
		self.thumbnails.borrow_mut().retain(|id, _| pictures.iter().any(|picture| picture.id == *id));
		while let Some(child) = self.images_tray.first_child() {
			self.images_tray.remove(&child);
		}
		for picture in &pictures {
			let drawn = self.thumbnails.borrow().get(&picture.id).cloned();
			let shown: gtk::Widget = match (drawn, &picture.image) {
				(Some(texture), _) => {
					let shown = gtk::Image::builder().paintable(&texture).pixel_size(THUMBNAIL).tooltip_text("Open the picture").build();
					let click = gtk::GestureClick::new();
					click.connect_released(move |click, _, _, _| {
						if let Some(widget) = click.widget() {
							crate::pictures::open(&widget, &texture);
						}
					});
					shown.add_controller(click);
					shown.upcast()
				}
				(None, image) => {
					// One kept from another view is drawn from its PNG, once, off the thread that draws.
					if let Some(image) = image.as_ref().filter(|_| self.drawing.borrow_mut().insert(picture.id)) {
						self.draw_thumbnail(picture.id, image.data.clone());
					}
					adw::Spinner::builder().width_request(THUMBNAIL).height_request(THUMBNAIL).build().upcast()
				}
			};
			let remove = gtk::Button::builder().icon_name("window-close-symbolic").tooltip_text("Remove").css_classes(["circular", "osd"]).halign(gtk::Align::End).valign(gtk::Align::Start).margin_top(4).margin_end(4).build();
			remove.update_property(&[gtk::accessible::Property::Label("Remove the picture")]);
			let weak = Rc::downgrade(self);
			let (key, id) = (key.clone(), picture.id);
			remove.connect_clicked(move |_| {
				let Some(view) = weak.upgrade() else { return };
				view.computer.drafts.borrow_mut().remove_picture(&key, id);
				view.update_images();
			});
			let frame = gtk::Overlay::builder().child(&shown).overflow(gtk::Overflow::Hidden).css_classes(["pasted"]).halign(gtk::Align::Start).build();
			frame.add_overlay(&remove);
			self.images_tray.append(&frame);
		}
		self.images_tray.set_visible(!pictures.is_empty());
	}

	fn draw_thumbnail(self: &Rc<Self>, id: u64, data: String) {
		let weak = Rc::downgrade(self);
		glib::spawn_future_local(async move {
			let texture = gio::spawn_blocking(move || gdk::Texture::from_bytes(&glib::Bytes::from_owned(glib::base64_decode(&data))))
				.await
				.expect("reading a PNG does not panic")
				.expect("a pasted picture is a PNG that this app made");
			if let Some(view) = weak.upgrade() {
				view.drawing.borrow_mut().remove(&id);
				view.thumbnails.borrow_mut().insert(id, texture);
				view.update_images();
			}
		});
	}

	// MARK: Notes

	fn connect_notes(self: &Rc<Self>) {
		let send = gtk::Button::builder().label("Send").css_classes(["flat", "accent"]).build();
		let clear = gtk::Button::builder().label("Clear").css_classes(["flat"]).build();
		self.notes_tray.append(&clear);
		self.notes_tray.append(&send);
		let weak = Rc::downgrade(self);
		send.connect_clicked(move |_| {
			let Some(view) = weak.upgrade() else { return };
			let key = view.draft_key.borrow().clone();
			let notes = view.computer.drafts.borrow().get(&key).notes;
			// The comments on each passage go as one message; each goes from the tray once it is kept to be sent.
			for (message, ids) in messages(&notes) {
				match view.chat.send_for(&key, message, Vec::new()) {
					Ok(()) => view.computer.drafts.borrow_mut().remove_notes(&key, &ids),
					Err(why) => (view.toast)(why),
				}
			}
			view.to_end();
			view.update_notes();
		});
		let weak = Rc::downgrade(self);
		clear.connect_clicked(move |_| {
			if let Some(view) = weak.upgrade() {
				let key = view.draft_key.borrow().clone();
				let ids: Vec<String> = view.computer.drafts.borrow().get(&key).notes.into_iter().map(|(_, note)| note.id).collect();
				view.computer.drafts.borrow_mut().remove_notes(&key, &ids);
				view.update_notes();
			}
		});
	}

	fn update_notes(&self) {
		let key = self.draft_key.borrow().clone();
		let count = self.computer.drafts.borrow().get(&key).notes.len();
		self.notes_tray.set_visible(count > 0);
		self.notes_label.set_label(&if count == 1 { "1 comment".to_owned() } else { format!("{count} comments") });
	}

	/// A comment on what is selected in a label, kept until the comments are sent together.
	fn comment_on(self: &Rc<Self>, label: &gtk::Label, kind: &'static str) {
		let shown = label.text().to_string();
		let range = label.selection_bounds().map(|(start, end)| start.min(end) as usize..start.max(end) as usize);
		let quote: String = range.as_ref().map(|range| shown.chars().skip(range.start).take(range.end - range.start).collect()).unwrap_or_default();
		let entry = gtk::Entry::builder().placeholder_text("Your comment").activates_default(true).build();
		let alert = adw::AlertDialog::builder()
			.heading("Comment")
			.body(if quote.trim().is_empty() { "On all of it".to_owned() } else { format!("“{}”", omoi_core::text::start_of(quote.trim(), 160, 3)) })
			.extra_child(&entry)
			.default_response("add")
			.close_response("cancel")
			.build();
		alert.add_responses(&[("cancel", "Cancel"), ("add", "Add")]);
		alert.set_response_appearance("add", adw::ResponseAppearance::Suggested);
		// The comment is on this conversation, whichever one the view shows when it is added.
		let key = self.draft_key.borrow().clone();
		let weak = Rc::downgrade(self);
		let written = entry.clone();
		alert.connect_response(None, move |_, response| {
			let Some(view) = weak.upgrade() else { return };
			let text = written.text().to_string();
			if response == "add" && !text.trim().is_empty() {
				let range = range.clone().filter(|range| range.start < range.end);
				let passage = Passage { kind: kind.to_owned(), text: shown.clone() };
				view.computer.drafts.borrow_mut().add_note(&key, passage, Note::new(glib::uuid_string_random().into(), range, &shown, text));
				view.update_notes();
			}
		});
		alert.present(Some(&self.root));
		entry.grab_focus();
	}
}

fn live_label(text: &str) -> gtk::Widget {
	let row = gtk::Box::new(gtk::Orientation::Horizontal, 8);
	row.append(&adw::Spinner::builder().width_request(13).height_request(13).build());
	row.append(&line_label(text, &["live-label"]));
	row.set_margin_start(4);
	row.upcast()
}
