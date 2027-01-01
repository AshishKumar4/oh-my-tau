//! A session's conversation, drawn by the app: a virtual list of its rows, the reply as it is written, what it asks,
//! and where the user writes. Long conversations load page by page as they are scrolled up.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::time::{Duration, Instant};

use adw::prelude::*;
use gtk::glib::{self, BoxedAnyObject, ControlFlow};
use gtk::{gdk, gio};
use omoi_core::conversation::{BlockKind, Conversation, Ours, Outcome};
use omoi_core::copy::{Image, Pending};
use omoi_core::drafts;
use omoi_core::note::{self, Note};
use omoi_core::question::{Number, Question, number};
use omoi_core::rows::Row;
use omoi_core::step::Kind;
use omp_rpc::{FollowPin, FollowWaitingKind};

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

/// How long an Enter can still be meant for a field that went away.
const HELD: Duration = Duration::from_millis(1500);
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
	/// The waiting message whose words are being changed.
	changing: RefCell<Option<Changing>>,
	/// When words last came into the message field while the user wrote them elsewhere.
	given_back: Cell<Option<Instant>>,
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
	/// Opens the session's folder beside the conversation, where the computer shows its files.
	files: gtk::Button,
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
	/// What the user pinned for the agents, one click away, and the pins it shows with whether they could be unpinned.
	pins_button: gtk::MenuButton,
	pins_shown: RefCell<Option<Vec<FollowPin>>>,
	/// Enabled while the session pins (`/keep`): the selection's menus offer it then.
	can_pin: gio::SimpleAction,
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
		// The session's folder, one click from its conversation: it opens beside it.
		let files = gtk::Button::builder().icon_name("folder-symbolic").tooltip_text("Files of this session (Ctrl+Shift+O)").css_classes(["flat", "circular", "files-button"]).valign(gtk::Align::Start).action_name("files.folder").visible(false).build();
		bar.append(&mark);
		bar.append(&field);
		bar.append(&model);
		bar.append(&files);
		bar.append(&stop);
		let note = text_label("", &["composer-note"]);
		note.set_visible(false);
		let notes_label = line_label("", &[]);
		notes_label.set_hexpand(true);
		let notes_tray = gtk::Box::builder().orientation(gtk::Orientation::Horizontal).spacing(8).css_classes(["notes-tray"]).visible(false).build();
		notes_tray.append(&notes_label);
		let images_tray = gtk::Box::builder().orientation(gtk::Orientation::Horizontal).spacing(8).css_classes(["images-tray"]).visible(false).build();
		let pins_button = gtk::MenuButton::builder().css_classes(["flat", "pins-button"]).halign(gtk::Align::Start).tooltip_text("What the agents keep word for word").popover(&gtk::Popover::new()).visible(false).build();
		let question = adw::Bin::new();
		let writing = gtk::Box::builder().orientation(gtk::Orientation::Vertical).spacing(8).margin_start(18).margin_end(18).margin_top(6).margin_bottom(16).build();
		writing.append(&question);
		writing.append(&pins_button);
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
			changing: RefCell::new(None),
			given_back: Cell::new(None),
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
			files,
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
			pins_button,
			pins_shown: RefCell::new(None),
			can_pin: gio::SimpleAction::new("can-pin", None),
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
		if let Some(context) = &*self.context.borrow() {
			context.opened.borrow_mut().clear();
			context.shows_work.set(detail == Detail::Everything);
		}
		self.redraw();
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
		let (comment, pin) = (Rc::downgrade(self), Rc::downgrade(self));
		RowContext {
			chat: self.chat.clone(),
			opened: Rc::new(RefCell::new(HashSet::new())),
			shows_work: Rc::new(Cell::new(self.detail.get() == Detail::Everything)),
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
			pin: Rc::new(move |label: &gtk::Label| {
				if let Some(view) = pin.upgrade() {
					view.pin_selection(label);
				}
			}),
			pins: self.can_pin.clone(),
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
			if adjustment.value() < 400.0 && view.chat.conversation.borrow().has_more() {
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
				ChatChange::Draft => view.show_draft(),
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
			}
			ControlFlow::Continue
		});
	}

	fn update_rows(self: &Rc<Self>) {
		let conversation = self.chat.conversation.borrow();
		let detail = self.detail.get();
		// The conversation's own rows, as on the Mac and the iPhone; for answers only, each turn folded down to its answer.
		let next = match detail {
			Detail::Answers => Row::rows(conversation.turns(), conversation.is_working(), true, |turn| self.turned.borrow().contains(&turn.id)),
			Detail::Steps | Detail::Everything => conversation.rows().to_vec(),
		};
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
		if adjustment.value() < 400.0 && !self.at_end.get() && self.chat.conversation.borrow().has_more() {
			self.chat.load_older();
		}
	}

	/// An empty conversation asks what it should do; one that is not known yet says it is on its way.
	fn update_fresh(&self) {
		while let Some(child) = self.fresh.first_child() {
			self.fresh.remove(&child);
		}
		let conversation = self.chat.conversation.borrow();
		let is_empty = conversation.turns().is_empty() && conversation.outbox().is_empty() && conversation.reply().is_none() && waiting_elsewhere(&conversation).next().is_none() && conversation.status().problem.is_none();
		self.fresh.set_visible(is_empty);
		if !is_empty {
			return;
		}
		if conversation.is_current() && !conversation.is_asking() {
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
		let ours = conversation.ours();
		type Build<'a> = Box<dyn FnOnce() -> gtk::Widget + 'a>;
		let mut pieces: Vec<(String, Build)> = Vec::new();
		if let Some(reply) = conversation.reply() {
			let last = reply.blocks.last().map(|block| block.id);
			let mut calls: Vec<&omoi_core::conversation::ReplyBlock> = Vec::new();
			let calls_piece = |calls: &[&omoi_core::conversation::ReplyBlock], is_last: bool| -> Option<(String, Build)> {
				let call = *calls.last()?;
				let steps = calls.iter().map(|call| call.steps).sum::<u32>();
				let kind = Kind::of(call.tool.as_deref().unwrap_or(""));
				let title = if is_last {
					call.intent.clone().unwrap_or_else(|| format!("Preparing {}", call.tool.as_deref().unwrap_or("a step")))
				} else if steps == 1 {
					call.intent.clone().or(call.tool.clone()).unwrap_or_else(|| "1 step".into())
				} else {
					format!("{steps} steps")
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
			for block in &reply.blocks {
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
		let state = conversation.state();
		if conversation.status().compacting == Some(true) {
			pieces.push(("live Compacting".into(), Box::new(|| live_label("Compacting the context"))));
		}
		// The end of what the running command puts out.
		let running = conversation.turns().last().and_then(|turn| turn.steps().filter(|step| step.is_running() && step.kind == Kind::Run).last().map(|step| step.call.clone()));
		if let Some(output) = running.and_then(|call| conversation.tools().get(&call)).filter(|tool| !tool.output.is_empty() && !tool.done) {
			let text = omoi_core::text::last_lines(&output.output, 4).join("\n");
			if let Some(widget) = markdown::output(&text) {
				widget.set_margin_start(26);
				pieces.push((format!("output {text}"), Box::new(move || widget)));
			}
		}
		if let Some(notice) = conversation.notices().last() {
			let key = format!("notice {} {}", notice.is_problem, notice.text);
			pieces.push((key, Box::new(|| text_label(&escape(&notice.text), &["notice", "small", if notice.is_problem { "problem" } else { "quiet" }]).upcast())));
		}
		// What is not on disk says so: it is lost if the app ends before it goes.
		let waits = match conversation.unkept() {
			Some(why) => format!("{why}. Quitting now loses it."),
			None if conversation.is_current() => "Sending".to_owned(),
			None => "Waiting for the computer".to_owned(),
		};
		let changing = self.changing.borrow().as_ref().map(|change| (change.id.clone(), change.root.clone()));
		// What the agent has stands before its thinking, and what waits until it is done after that.
		let (had, waiting): (Vec<_>, Vec<_>) = ours.iter().partition(|ours| state.with_agent.contains(&ours.message.id));
		let thinks = state.is_thinking && conversation.status().compacting != Some(true);
		for ours in had.into_iter().map(Some).chain([None]).chain(waiting.into_iter().map(Some)) {
			let Some(ours) = ours else {
				if thinks {
					pieces.push(("live Thinking".into(), Box::new(|| live_label("Thinking"))));
				}
				continue;
			};
			let message = &ours.message;
			// The field its words are changed in stays as it is while everything around it goes on.
			if let Some((_, field)) = changing.as_ref().filter(|(id, _)| *id == message.id) {
				let field = field.clone();
				pieces.push((format!("changing {}", message.id), Box::new(move || field.upcast())));
				continue;
			}
			let waits = place_in_line(&conversation, message).unwrap_or_else(|| waits.clone());
			let key = format!("out {} {} {waits} {:?} {} {} {:?} {}", message.id, message.images.len(), message.problem, ours.editable, ours.can_take_back, message.editing.as_ref().map(|edit| &edit.text), message.text);
			let context = &context;
			pieces.push((key, Box::new(move || self.pending(ours, &waits, context))));
		}
		// What waits there from another device, or from the terminal.
		for (text, kind) in waiting_elsewhere(&conversation) {
			let waits = place_named(kind);
			let context = &context;
			pieces.push((
				format!("elsewhere {waits} {text}"),
				Box::new(move || {
					let column = gtk::Box::new(gtk::Orientation::Vertical, 6);
					column.append(&rows::prompt_view(text, 0, &[], true, context));
					let line = line_label(waits, &["faint", "small"]);
					line.set_halign(gtk::Align::End);
					column.append(&line);
					column.upcast()
				}),
			));
		}
		// Why another agent's program does not run now, unless its last notice said it just above.
		let told = conversation.notices().last().map(|notice| notice.text.as_str());
		if let Some(problem) = conversation.status().problem.as_deref().filter(|problem| told != Some(problem)) {
			let why = format!("The agent is not running: {problem}");
			pieces.push((format!("stopped {problem}"), Box::new(move || text_label(&escape(&why), &["notice", "small", "problem"]).upcast())));
		}
		// What is the same at the start and at the end stays, with what is selected or written in it.
		let mut keys = self.tail_keys.borrow_mut();
		let start = keys.iter().zip(&pieces).take_while(|(old, (new, _))| *old == new).count();
		let end = keys[start..].iter().rev().zip(pieces[start..].iter().rev()).take_while(|(old, (new, _))| *old == new).count();
		let mut before: Option<gtk::Widget> = None;
		for _ in 0..start {
			before = before.map_or_else(|| self.tail.first_child(), |kept| kept.next_sibling());
		}
		for _ in start..keys.len() - end {
			if let Some(gone) = before.as_ref().map_or_else(|| self.tail.first_child(), |kept| kept.next_sibling()) {
				self.tail.remove(&gone);
			}
		}
		*keys = pieces.iter().map(|(key, _)| key.clone()).collect();
		let made = pieces.len() - start - end;
		for (_, build) in pieces.into_iter().skip(start).take(made) {
			let widget = build();
			self.tail.insert_child_after(&widget, before.as_ref());
			before = Some(widget);
		}
		drop((keys, conversation));
		self.settle_change(&ours);
	}

	/// A message that waits to be sent, or could not be.
	fn pending(self: &Rc<Self>, ours: &Ours, waits: &str, context: &RowContext) -> gtk::Widget {
		let message = &ours.message;
		let column = gtk::Box::new(gtk::Orientation::Vertical, 6);
		// A change on its way shows as it will be.
		let text = message.editing.as_ref().map_or(&message.text, |edit| &edit.text);
		column.append(&rows::prompt_view(text, message.images.len(), &message.images, true, context));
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
				let line = gtk::Box::builder().orientation(gtk::Orientation::Horizontal).spacing(6).halign(gtk::Align::End).build();
				line.append(&line_label(waits, &["faint", "small"]));
				if ours.editable {
					let change = gtk::Button::builder().label("Change").css_classes(["flat", "small"]).tooltip_text("New words, before the agent reads it").build();
					let (view, id, text) = (Rc::downgrade(self), message.id.clone(), message.text.clone());
					change.connect_clicked(move |_| {
						if let Some(view) = view.upgrade() {
							view.change(&id, &text);
						}
					});
					line.append(&change);
				}
				if ours.can_take_back {
					let back = gtk::Button::builder().label("Take back").css_classes(["flat", "small"]).tooltip_text("Into the message field, before the agent reads it").build();
					let (view, id) = (Rc::downgrade(self), message.id.clone());
					back.connect_clicked(move |_| {
						let Some(view) = view.upgrade() else { return };
						let (chat, id, toast) = (view.chat.clone(), id.clone(), view.toast.clone());
						glib::spawn_future_local(async move {
							match chat.take_back(&id).await {
								Outcome::Done(true) => {}
								Outcome::Done(false) => toast("The agent has it already.".into()),
								Outcome::Failed(why) => toast(format!("Not taken back: {why}")),
							}
						});
					});
					line.append(&back);
				}
				column.append(&line);
			}
		}
		column.upcast()
	}

	/// Opens a waiting message as a field, in its place: Enter keeps the new words, Escape the old ones.
	fn change(self: &Rc<Self>, id: &str, text: &str) {
		let field = gtk::TextView::builder().wrap_mode(gtk::WrapMode::WordChar).accepts_tab(false).hexpand(true).build();
		field.update_property(&[gtk::accessible::Property::Label("New words for the message")]);
		field.buffer().set_text(text);
		let root = gtk::Box::builder().orientation(gtk::Orientation::Vertical).spacing(8).css_classes(["prompt", "changing"]).build();
		root.append(&field);
		let actions = gtk::Box::builder().orientation(gtk::Orientation::Horizontal).spacing(6).halign(gtk::Align::End).build();
		let cancel = gtk::Button::builder().label("Cancel").css_classes(["flat"]).build();
		let save = gtk::Button::builder().label("Save").css_classes(["flat", "accent"]).build();
		actions.append(&cancel);
		actions.append(&save);
		root.append(&actions);
		let weak = Rc::downgrade(self);
		save.connect_clicked(move |_| {
			if let Some(view) = weak.upgrade() {
				view.save_change();
			}
		});
		let weak = Rc::downgrade(self);
		cancel.connect_clicked(move |_| {
			if let Some(view) = weak.upgrade() {
				view.leave_change();
			}
		});
		let keys = gtk::EventControllerKey::new();
		keys.set_propagation_phase(gtk::PropagationPhase::Capture);
		let weak = Rc::downgrade(self);
		keys.connect_key_pressed(move |_, key, _, modifiers| {
			let Some(view) = weak.upgrade() else { return glib::Propagation::Proceed };
			match key {
				gdk::Key::Return | gdk::Key::KP_Enter if !modifiers.intersects(gdk::ModifierType::SHIFT_MASK | gdk::ModifierType::ALT_MASK) => view.save_change(),
				gdk::Key::Escape => view.leave_change(),
				_ => return glib::Propagation::Proceed,
			}
			glib::Propagation::Stop
		});
		field.add_controller(keys);
		*self.changing.borrow_mut() = Some(Changing { id: id.to_owned(), before: text.to_owned(), field: field.clone(), root, is_sent: Cell::new(false) });
		// Nothing in the list takes the keys but this field, once it is there.
		self.list.set_can_focus(true);
		field.connect_map(|field| {
			field.grab_focus();
		});
		self.update_live();
	}

	/// The field is closed, and the message stands as the conversation has it.
	fn leave_change(self: &Rc<Self>) {
		if self.changing.borrow().as_ref().is_some_and(|change| !change.is_sent.get()) {
			self.changing.take();
			self.close_change();
		}
	}

	fn save_change(self: &Rc<Self>) {
		let Some((id, before, text)) = self.changing.borrow().as_ref().filter(|change| !change.is_sent.get()).map(|change| (change.id.clone(), change.before.clone(), change.text())) else { return };
		if text.is_empty() || text == before.trim() {
			return self.leave_change();
		}
		if let Some(change) = &*self.changing.borrow() {
			change.is_sent.set(true);
			change.field.set_sensitive(false);
		}
		let (chat, weak) = (self.chat.clone(), Rc::downgrade(self));
		glib::spawn_future_local(async move {
			// The agent took it already: nothing goes, and the words are the user's to send.
			let is_late = !chat.conversation.borrow().can_edit(&id);
			if let Some(view) = weak.upgrade().filter(|_| is_late) {
				view.changing.take();
				return view.too_late(&text);
			}
			let outcome = chat.edit(&id, text).await;
			let Some(view) = weak.upgrade() else { return };
			// The conversation holds a change that went, and gives back what did not take; one refused before it went is still
			// only in the field.
			let is_held = match &outcome {
				Outcome::Done(_) => true,
				Outcome::Failed(_) => {
					let conversation = view.chat.conversation.borrow();
					conversation.outbox().iter().any(|message| message.id == id && message.editing.is_some()) || !conversation.can_edit(&id)
				}
			};
			if let Some(change) = &*view.changing.borrow() {
				change.is_sent.set(false);
				change.field.set_sensitive(true);
			}
			if is_held {
				view.leave_change();
			}
			match outcome {
				Outcome::Done(true) => {}
				Outcome::Done(false) => (view.toast)("Too late: your change is in the message field.".into()),
				Outcome::Failed(why) => (view.toast)(format!("Not changed: {why}")),
			}
		});
	}

	/// The agent took the message while its words were being changed: what was written goes into the message field.
	fn settle_change(self: &Rc<Self>, ours: &[Ours]) {
		let left = self.changing.borrow().as_ref().is_some_and(|change| !change.is_sent.get() && !ours.iter().any(|ours| ours.message.id == change.id && ours.editable));
		if !left {
			return;
		}
		let Some(change) = self.changing.take() else { return };
		let text = change.text();
		if text.is_empty() || text == change.before.trim() {
			self.given_back.set(Some(Instant::now()));
			return self.close_change();
		}
		self.too_late(&text);
	}

	fn too_late(self: &Rc<Self>, text: &str) {
		self.chat.put_in_field(text, Vec::new());
		(self.toast)("Too late: your change is in the message field.".into());
		self.given_back.set(Some(Instant::now()));
		self.close_change();
	}

	/// The keys go back to the message field.
	fn close_change(self: &Rc<Self>) {
		self.list.set_can_focus(false);
		self.update_live();
		self.focus();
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
		self.model.set_label(conversation.status().model.as_ref().map(|model| model.name.as_str()).or(session.as_ref().and_then(|session| session.model.as_deref())).unwrap_or(""));
		self.stop.set_visible(conversation.is_working());
		self.files.set_visible(self.computer.has("files"));
		drop(conversation);
		self.chat.learn_commands();
		self.can_pin.set_enabled(self.chat.can_pin());
		self.update_pins();
		let conversation = self.chat.conversation.borrow();
		let state = self.computer.state();
		// What shows is from before while the computer has not told what is now: it stands there pale.
		let is_live = conversation.has_ended() || state == State::Live && conversation.state().shows_now;
		if is_live {
			self.scroller.remove_css_class("stale");
		} else {
			self.scroller.add_css_class("stale");
		}
		let note = if conversation.has_ended() {
			Some(format!("Not running on {}. Resume it to go on.", self.computer.name()))
		} else if session.as_ref().is_some_and(|session| !session.controllable) {
			Some("Read only. Restart omp in its terminal to write from here.".to_owned())
		} else if state != State::Live && state != State::Connecting {
			Some(format!("{} is not connected: this is from before. What you write goes out when it is.", self.computer.name()))
		} else {
			None
		};
		let read_only = conversation.has_ended() || session.as_ref().is_some_and(|session| !session.controllable);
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
				let is_empty = text.is_empty();
				view.computer.drafts.borrow_mut().set_text(&key, text, shown);
				if is_empty && view.chat.conversation.borrow().held_messages() > 0 {
					view.chat.emptied();
				}
			}
		});
		let keys = gtk::EventControllerKey::new();
		keys.set_propagation_phase(gtk::PropagationPhase::Capture);
		let weak = Rc::downgrade(self);
		keys.connect_key_pressed(move |_, key, _, modifiers| {
			let Some(view) = weak.upgrade() else { return glib::Propagation::Proceed };
			let is_enter = matches!(key, gdk::Key::Return | gdk::Key::KP_Enter);
			if is_enter && !modifiers.intersects(gdk::ModifierType::SHIFT_MASK | gdk::ModifierType::ALT_MASK) {
				// An Enter meant to save the change that just came back does not send it as a message of its own.
				if view.given_back.take().is_none_or(|at| at.elapsed() > HELD) {
					view.submit();
				}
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
		if text.trim().is_empty() && images.is_empty() && draft.notes.is_empty() {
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
		let with_notes = note::message(&text, &draft.notes);
		let noted: Vec<String> = if with_notes.is_some() { draft.notes.iter().map(|note| note.id.clone()).collect() } else { Vec::new() };
		match self.chat.send_for(&key, with_notes.unwrap_or(text), images, true) {
			Ok(()) => {
				buffer.set_text("");
				let mut drafts = self.computer.drafts.borrow_mut();
				drafts.sent_pictures(&key, &sent);
				drafts.remove_notes(&key, &noted);
				drop(drafts);
				self.update_images();
				self.update_notes();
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
		self.show_draft();
	}

	/// The message field as its draft has it.
	fn show_draft(self: &Rc<Self>) {
		let text = self.computer.drafts.borrow().get(&self.draft_key.borrow()).text;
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
					let data = gio::spawn_blocking(move || texture.save_to_png_bytes().to_vec()).await.expect("writing a PNG does not panic").into();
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

	fn draw_thumbnail(self: &Rc<Self>, id: u64, data: std::sync::Arc<[u8]>) {
		let weak = Rc::downgrade(self);
		glib::spawn_future_local(async move {
			let texture = gio::spawn_blocking(move || gdk::Texture::from_bytes(&glib::Bytes::from(&*data)))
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
		let clear = gtk::Button::builder().label("Clear").css_classes(["flat"]).build();
		self.notes_tray.append(&clear);
		let weak = Rc::downgrade(self);
		clear.connect_clicked(move |_| {
			if let Some(view) = weak.upgrade() {
				let key = view.draft_key.borrow().clone();
				let ids: Vec<String> = view.computer.drafts.borrow().get(&key).notes.into_iter().map(|note| note.id).collect();
				view.computer.drafts.borrow_mut().remove_notes(&key, &ids);
				view.update_notes();
			}
		});
	}

	fn update_notes(&self) {
		let key = self.draft_key.borrow().clone();
		let count = self.computer.drafts.borrow().get(&key).notes.len();
		self.notes_tray.set_visible(count > 0);
		self.notes_label.set_label(&if count == 1 { "1 comment goes with your next message".to_owned() } else { format!("{count} comments go with your next message") });
	}

	/// What is selected in a label goes to the agents as a pin (`/keep`), at once, and the selection goes.
	fn pin_selection(self: &Rc<Self>, label: &gtk::Label) {
		let Some((start, end)) = label.selection_bounds() else { return };
		let text: String = label.text().chars().skip(start.min(end) as usize).take(start.abs_diff(end) as usize).collect();
		self.pin(label, &text);
	}

	/// `text`, selected in `label`, goes to the agents as a pin, and the selection goes.
	fn pin(&self, label: &gtk::Label, text: &str) {
		if text.trim().is_empty() || !self.chat.can_pin() {
			return;
		}
		self.chat.pin(text);
		label.select_region(0, 0);
	}

	/// What the user pinned for the agents, above the message field: each whole on a click, with a way to unpin it. Made
	/// anew only when the pins changed, in the popover that may be open.
	fn update_pins(self: &Rc<Self>) {
		let pins = self.chat.pins();
		let can_unpin = self.computer.has("pins") && !self.chat.has_ended();
		if self.pins_shown.borrow().as_ref() == Some(&pins) {
			return;
		}
		self.pins_shown.replace(Some(pins.clone()));
		self.pins_button.set_visible(!pins.is_empty());
		let count = if pins.len() == 1 { "1 text".to_owned() } else { format!("{} texts", pins.len()) };
		let head = gtk::Box::new(gtk::Orientation::Horizontal, 6);
		head.append(&gtk::Image::from_icon_name("view-pin-symbolic"));
		head.append(&line_label(&format!("{count} pinned for the agents"), &["quiet", "small"]));
		self.pins_button.set_child(Some(&head));
		let list = gtk::Box::builder().orientation(gtk::Orientation::Vertical).spacing(4).width_request(360).build();
		for pin in &pins {
			let title = gtk::Box::new(gtk::Orientation::Horizontal, 8);
			let name = line_label(&omoi_core::text::first_line(&pin.text), &[]);
			name.set_hexpand(true);
			name.set_max_width_chars(40);
			title.append(&name);
			title.append(&line_label(&crate::files::time_text(pin.at), &["quiet", "small"]));
			let whole = text_label(&escape(&pin.text), &["pin-text"]);
			whole.set_selectable(true);
			let unpin = gtk::Button::builder().label("Unpin").css_classes(["flat", "small"]).halign(gtk::Align::End).visible(can_unpin).build();
			let (weak, pin) = (Rc::downgrade(self), pin.clone());
			unpin.connect_clicked(move |button| {
				// It goes by when it was pinned: a second click, or another device, drops that one too, and no other.
				let Some(view) = weak.upgrade() else { return };
				let Some(asked) = view.chat.unpin(&pin) else { return };
				button.set_sensitive(false);
				let (button, toast) = (button.downgrade(), view.toast.clone());
				glib::spawn_future_local(async move {
					if let Err(why) = asked.await {
						toast(format!("It was not unpinned: {why}"));
						if let Some(button) = button.upgrade() {
							button.set_sensitive(true);
						}
					}
				});
			});
			let body = gtk::Box::builder().orientation(gtk::Orientation::Vertical).spacing(6).margin_start(8).margin_bottom(6).build();
			body.append(&whole);
			body.append(&unpin);
			let pin = gtk::Expander::builder().label_widget(&title).child(&body).build();
			list.append(&pin);
		}
		let scroller = gtk::ScrolledWindow::builder().hscrollbar_policy(gtk::PolicyType::Never).propagate_natural_height(true).max_content_height(420).child(&list).build();
		if let Some(popover) = self.pins_button.popover() {
			popover.set_child(Some(&scroller));
			if pins.is_empty() {
				popover.popdown();
			}
		}
	}

	/// A field under what is selected in a label: what is written there is a comment on it, kept until the comments are
	/// sent together. Nothing selected, it is on all of the text.
	fn comment_on(self: &Rc<Self>, label: &gtk::Label, kind: &'static str) {
		let shown = label.text().to_string();
		let range = label.selection_bounds().map(|(start, end)| start.min(end) as usize..start.max(end) as usize).filter(|range| range.start < range.end);
		let quote: String = range.as_ref().map(|range| shown.chars().skip(range.start).take(range.end - range.start).collect()).unwrap_or_default();
		let field = gtk::Entry::builder().placeholder_text(if range.is_some() { "Comment on this" } else { "Comment on all of it" }).width_chars(34).build();
		let add = gtk::Button::builder().label("Add").css_classes(["suggested-action"]).sensitive(false).build();
		let row = gtk::Box::new(gtk::Orientation::Horizontal, 6);
		row.append(&field);
		row.append(&add);
		// Beside the comment, what is selected can go to the agents as a pin, where the session has `/keep`.
		let pin = gtk::Button::builder().label("Pin for the Agents").tooltip_text("It stays word for word before the agent and all its subagents").css_classes(["flat"]).visible(range.is_some() && self.chat.can_pin()).build();
		row.append(&pin);
		let popover = gtk::Popover::builder().child(&row).position(gtk::PositionType::Bottom).css_classes(["comment"]).build();
		// On the view, not the label: a row can be drawn anew while the comment is written.
		popover.set_parent(&self.root);
		popover.set_pointing_to(Some(&self.end_of_selection(label, range.as_ref().map(|range| range.end))));
		popover.connect_closed(|popover| {
			let popover = popover.clone();
			glib::idle_add_local_once(move || popover.unparent());
		});
		{
			let add = add.clone();
			field.connect_changed(move |field| add.set_sensitive(!field.text().trim().is_empty()));
		}
		// The comment is on this conversation, whichever one the view shows when it is added.
		let key = self.draft_key.borrow().clone();
		let write = {
			let (weak, field, popover) = (Rc::downgrade(self), field.downgrade(), popover.downgrade());
			Rc::new(move || {
				let text = field.upgrade().map(|field| field.text().to_string()).unwrap_or_default();
				let (Some(view), Some(popover), false) = (weak.upgrade(), popover.upgrade(), text.trim().is_empty()) else { return };
				let note = Note { source: Some(note::source(kind, &shown)), ..Note::new(glib::uuid_string_random().into(), range.clone(), &shown, text) };
				view.computer.drafts.borrow_mut().add_note(&key, note);
				view.update_notes();
				popover.popdown();
			})
		};
		let written = write.clone();
		field.connect_activate(move |_| written());
		add.connect_clicked(move |_| write());
		{
			// What was selected when it opened: the popover has the keyboard now.
			let (weak, label, popover, quote) = (Rc::downgrade(self), label.downgrade(), popover.downgrade(), quote.clone());
			pin.connect_clicked(move |_| {
				if let (Some(view), Some(label)) = (weak.upgrade(), label.upgrade()) {
					view.pin(&label, &quote);
				}
				if let Some(popover) = popover.upgrade() {
					popover.popdown();
				}
			});
		}
		// Ctrl+C still copies what is selected: the field has nothing of its own to copy yet.
		let keys = gtk::EventControllerKey::builder().propagation_phase(gtk::PropagationPhase::Capture).build();
		let (typed, closes) = (field.clone(), popover.downgrade());
		keys.connect_key_pressed(move |_, key, _, modifiers| {
			let copies = key.to_lower() == gtk::gdk::Key::c && modifiers.contains(gtk::gdk::ModifierType::CONTROL_MASK);
			if !copies || quote.is_empty() || !typed.text().is_empty() {
				return glib::Propagation::Proceed;
			}
			typed.clipboard().set_text(&quote);
			if let Some(popover) = closes.upgrade() {
				popover.popdown();
			}
			glib::Propagation::Stop
		});
		popover.add_controller(keys);
		popover.popup();
		field.grab_focus();
	}

	/// Where a character of a label ends, in the view; the label's foot without one.
	fn end_of_selection(&self, label: &gtk::Label, end: Option<usize>) -> gtk::gdk::Rectangle {
		let (x, y) = match end {
			Some(end) => {
				let text = label.text();
				let at = text.char_indices().nth(end).map_or(text.len(), |(at, _)| at);
				let place = label.layout().index_to_pos(at as i32);
				let (left, top) = label.layout_offsets();
				(left + place.x() / gtk::pango::SCALE, top + (place.y() + place.height()) / gtk::pango::SCALE)
			}
			None => (label.width() / 2, label.height()),
		};
		let point = label.compute_point(&self.root, &gtk::graphene::Point::new(x as f32, y as f32)).unwrap_or_else(|| gtk::graphene::Point::new(0.0, 0.0));
		gtk::gdk::Rectangle::new(point.x() as i32, point.y() as i32, 1, 1)
	}
}

/// A waiting message whose words are being changed, in its place.
struct Changing {
	id: String,
	/// What it said when the change began.
	before: String,
	field: gtk::TextView,
	root: gtk::Box,
	is_sent: Cell<bool>,
}

impl Changing {
	fn text(&self) -> String {
		let buffer = self.field.buffer();
		buffer.text(&buffer.start_iter(), &buffer.end_iter(), false).trim().to_owned()
	}
}

fn place_named(kind: FollowWaitingKind) -> &'static str {
	match kind {
		FollowWaitingKind::FollowUp => "After this, waits for the agent",
		_ => "Next, waits for the agent",
	}
}

/// The messages in the computer's line that are not of this app, by their first lines.
fn waiting_elsewhere(conversation: &Conversation) -> impl Iterator<Item = (&str, FollowWaitingKind)> {
	let is_ours = |id: &str| conversation.outbox().iter().any(|message| message.id == id);
	let elsewhere = conversation.status().waiting.iter().flatten().filter(move |item| !item.submission.as_deref().is_some_and(is_ours));
	elsewhere.map(|item| (item.text.as_str(), item.kind))
}

/// Where a message that the computer took stands now, in a few words; none for one that is still here.
fn place_in_line(conversation: &Conversation, message: &Pending) -> Option<String> {
	if message.editing.is_some() {
		return Some("Changing…".to_owned());
	}
	let place = conversation.status().waiting.iter().flatten().find(|item| item.submission.as_deref() == Some(&message.id)).map(|item| item.kind);
	let state = conversation.state();
	match place {
		Some(kind) => Some(place_named(kind).to_owned()),
		// The computer tells its line by number, and it is not in it, though not written down yet: the agent has it.
		None if message.taken && (state.can_edit_waiting || state.can_remove_waiting) => Some("The agent has it".to_owned()),
		None => message.taken.then(|| "On your PC, waits for the agent".to_owned()),
	}
}

fn live_label(text: &str) -> gtk::Widget {
	let row = gtk::Box::new(gtk::Orientation::Horizontal, 8);
	row.append(&adw::Spinner::builder().width_request(13).height_request(13).build());
	row.append(&line_label(text, &["live-label"]));
	row.set_margin_start(4);
	row.upcast()
}
