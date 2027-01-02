//! The window beside the sidebar: one part, or several side by side in any mix, each showing a conversation or a
//! terminal of any computer. A part has a line naming what it shows when there is more than one, and always for a
//! terminal, which fills its part; the window's own buttons stand in the line at their corner, whichever side the
//! desktop puts them on.

use std::cell::{Cell, RefCell};
use std::rc::{Rc, Weak};

use adw::prelude::*;
use gtk::glib::{self, ControlFlow};
use gtk::{gdk, gio};
use omoi_core::hub::{PaneRef, Terminal};
use omoi_core::list::{ListRow, rows};
use omoi_core::wire::Input;

use crate::computer::{Change, Computer};
use crate::conversation::ConversationView;
use crate::look::hue_class;
use crate::markdown::line_label;
use crate::early::{Early, Pasted};
use crate::files::{FilesView, Place};
use crate::pane::{Press, press};
use crate::settings::Detail;
use crate::sidebar::Entry;
use crate::terminal::{Around, TerminalView};

/// What is dragged to a part: an entry by its key, from its row or from the part that shows it.
#[derive(Debug, Clone, glib::Boxed)]
#[boxed_type(name = "OmoiDragged")]
pub struct Dragged(pub String);

/// Where in a part something is dropped: at an edge it opens beside it, in the middle in its place.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Side {
	Left,
	Right,
	Up,
	Down,
	Middle,
}

impl Side {
	/// The edge nearest to a point, in the outer third.
	fn of(x: f64, y: f64, width: f64, height: f64) -> Side {
		if width <= 0.0 || height <= 0.0 {
			return Side::Middle;
		}
		let edges = [(Side::Left, x / width), (Side::Right, 1.0 - x / width), (Side::Up, y / height), (Side::Down, 1.0 - y / height)];
		edges.into_iter().min_by(|(_, a), (_, b)| a.total_cmp(b)).filter(|(_, share)| *share < 0.3).map_or(Side::Middle, |(side, _)| side)
	}

	/// How it splits the part, and whether what is dropped comes first.
	fn split(self) -> Option<(gtk::Orientation, bool)> {
		match self {
			Side::Left => Some((gtk::Orientation::Horizontal, true)),
			Side::Right => Some((gtk::Orientation::Horizontal, false)),
			Side::Up => Some((gtk::Orientation::Vertical, true)),
			Side::Down => Some((gtk::Orientation::Vertical, false)),
			Side::Middle => None,
		}
	}
}

pub enum Content {
	Empty,
	Conversation(Rc<ConversationView>),
	Terminal(Rc<TerminalView>),
	/// A file or folder of a computer.
	Files(Rc<FilesView>),
	/// A terminal on its way.
	Starting(Rc<Starting>),
}

/// A part whose terminal is on its way: it has the keys, and keeps what is done in it until the terminal's pane is
/// there. Keys work in it as in a pane: the prefix and paste.
pub struct Starting {
	root: gtk::Box,
	/// The computer the terminal starts on: taken away, it takes the part's wait with it.
	computer: Rc<Computer>,
	early: RefCell<Vec<Early>>,
	say: Rc<dyn Fn(String)>,
}

impl Starting {
	fn new(computer: &Rc<Computer>, say: Rc<dyn Fn(String)>) -> Rc<Starting> {
		let root = gtk::Box::builder().orientation(gtk::Orientation::Vertical).spacing(12).halign(gtk::Align::Center).valign(gtk::Align::Center).hexpand(true).vexpand(true).focusable(true).css_classes([STARTING]).build();
		root.append(&adw::Spinner::builder().width_request(24).height_request(24).build());
		root.append(&line_label("Starting a terminal", &["quiet"]));
		let starting = Rc::new(Starting { root, computer: computer.clone(), early: RefCell::new(Vec::new()), say });
		let im = gtk::IMMulticontext::new();
		im.set_client_widget(Some(&starting.root));
		let keys = gtk::EventControllerKey::new();
		keys.set_im_context(Some(&im));
		let kept = Rc::downgrade(&starting);
		im.connect_commit(move |_, text| {
			if let Some(starting) = kept.upgrade() {
				// One character may be a key of the prefix table; more is text.
				let early = if text.chars().count() == 1 { Early::Key { view: None, name: text.to_owned() } } else { Early::Input { view: None, input: vec![Input::Text(text.to_owned())] } };
				starting.early.borrow_mut().push(early);
			}
		});
		let kept = Rc::downgrade(&starting);
		keys.connect_key_pressed(move |_, key, _, modifiers| {
			let (Some(starting), Some(press)) = (kept.upgrade(), press(key, modifiers)) else { return glib::Propagation::Proceed };
			match press {
				Press::Paste => starting.paste(&starting.root.clipboard()),
				Press::PastePrimary => starting.paste(&starting.root.primary_clipboard()),
				// Nothing is shown yet to copy or to page through.
				Press::Copy | Press::Page(_) => {}
				Press::Key(name) => starting.early.borrow_mut().push(Early::Key { view: None, name }),
			}
			glib::Propagation::Stop
		});
		starting.root.add_controller(keys);
		let focus = gtk::EventControllerFocus::new();
		let entered = im.clone();
		focus.connect_enter(move |_| entered.focus_in());
		focus.connect_leave(move |_| im.focus_out());
		starting.root.add_controller(focus);
		starting
	}

	/// The paste has its place among what is typed at once; its text comes when the clipboard has it.
	fn paste(&self, clipboard: &gdk::Clipboard) {
		let text = Rc::new(RefCell::new(Pasted::Reading));
		self.early.borrow_mut().push(Early::Paste { view: None, text: text.clone() });
		clipboard.read_text_async(None::<&gio::Cancellable>, move |read| Pasted::fill(&text, read.ok().flatten().map(|read| read.to_string())));
	}

	/// The wait ends without a terminal: what was typed for it is not sent, and the user hears so.
	fn give_up(&self) {
		if !self.early.borrow().is_empty() {
			(self.say)("What you typed while it started was not sent.".into());
		}
	}
}

/// How a terminal comes into a part: with the keys where a command of the user's put them, and what was done in it
/// before it was there.
#[derive(Default)]
pub struct Arrival {
	pub awaiting: Option<(u64, PaneRef)>,
	pub early: Vec<Early>,
}

/// The class of the part whose terminal is on its way, by which the window knows that keys there are a terminal's.
pub const STARTING: &str = "terminal-starting";

pub struct Part {
	pub root: gtk::Box,
	head: gtk::Box,
	tile: gtk::Label,
	name: gtk::Label,
	topic: gtk::Label,
	facts: gtk::Label,
	/// The window's buttons, in the parts at the top corners.
	start_controls: gtk::WindowControls,
	end_controls: gtk::WindowControls,
	close: gtk::Button,
	slot: adw::Bin,
	content: RefCell<Content>,
	/// The entry it shows, as the sidebar knows it.
	entry: RefCell<Option<Entry>>,
	hue: RefCell<String>,
}

impl Part {
	fn new(deck: &Rc<Deck>) -> Rc<Part> {
		let root = gtk::Box::builder().orientation(gtk::Orientation::Vertical).css_classes(["part"]).hexpand(true).vexpand(true).build();
		let head = gtk::Box::builder().orientation(gtk::Orientation::Horizontal).spacing(10).css_classes(["part-head"]).visible(false).build();
		let start_controls = gtk::WindowControls::builder().side(gtk::PackType::Start).visible(false).build();
		let tile = gtk::Label::builder().css_classes(["tile"]).build();
		let name = line_label("", &["name"]);
		let topic = line_label("", &["topic"]);
		topic.set_hexpand(true);
		let facts = line_label("", &["facts"]);
		let close = gtk::Button::builder().icon_name("window-close-symbolic").tooltip_text("Close this part").css_classes(["flat", "circular", "close-part"]).build();
		let end_controls = gtk::WindowControls::builder().side(gtk::PackType::End).visible(false).build();
		for widget in [start_controls.upcast_ref::<gtk::Widget>(), tile.upcast_ref(), name.upcast_ref(), topic.upcast_ref(), facts.upcast_ref(), close.upcast_ref(), end_controls.upcast_ref()] {
			head.append(widget);
		}
		// The line also moves the window, as a title bar does.
		let handle = gtk::WindowHandle::builder().child(&head).build();
		let slot = adw::Bin::builder().vexpand(true).hexpand(true).build();
		root.append(&handle);
		// Where what is dragged over it would open.
		let hint = gtk::Box::builder().css_classes(["drop-hint"]).visible(false).can_target(false).build();
		let over = gtk::Overlay::builder().child(&slot).vexpand(true).hexpand(true).build();
		over.add_overlay(&hint);
		root.append(&over);
		let part = Rc::new(Part {
			root,
			head,
			tile,
			name,
			topic,
			facts,
			start_controls,
			end_controls,
			close: close.clone(),
			slot,
			content: RefCell::new(Content::Empty),
			entry: RefCell::new(None),
			hue: RefCell::new(String::new()),
		});
		part.show_empty();
		let focus = gtk::EventControllerFocus::new();
		let (weak_deck, weak_part) = (Rc::downgrade(deck), Rc::downgrade(&part));
		focus.connect_enter(move |_| {
			if let (Some(deck), Some(part)) = (weak_deck.upgrade(), weak_part.upgrade()) {
				deck.focus(&part, false);
			}
		});
		part.root.add_controller(focus);
		let click = gtk::GestureClick::new();
		click.set_propagation_phase(gtk::PropagationPhase::Capture);
		let (weak_deck, weak_part) = (Rc::downgrade(deck), Rc::downgrade(&part));
		click.connect_pressed(move |_, _, _, _| {
			if let (Some(deck), Some(part)) = (weak_deck.upgrade(), weak_part.upgrade()) {
				deck.focus(&part, false);
			}
		});
		part.root.add_controller(click);
		let drop = gtk::DropTarget::new(Dragged::static_type(), gdk::DragAction::COPY);
		// Before what the part shows: a message field or a terminal takes other drops, not these.
		drop.set_propagation_phase(gtk::PropagationPhase::Capture);
		// Held weakly: what hears the drop belongs to the part's own room.
		let (shown, room) = (hint.clone(), over.downgrade());
		drop.connect_motion(move |_, x, y| {
			let Some(room) = room.upgrade() else { return gdk::DragAction::empty() };
			let (width, height) = (f64::from(room.width()), f64::from(room.height()));
			let (across, down) = (room.width() / 2, room.height() / 2);
			let [start, end, top, bottom] = match Side::of(x, y, width, height) {
				Side::Left => [0, across, 0, 0],
				Side::Right => [across, 0, 0, 0],
				Side::Up => [0, 0, 0, down],
				Side::Down => [0, 0, down, 0],
				Side::Middle => [0; 4],
			};
			shown.set_margin_start(start);
			shown.set_margin_end(end);
			shown.set_margin_top(top);
			shown.set_margin_bottom(bottom);
			shown.set_visible(true);
			gdk::DragAction::COPY
		});
		let shown = hint.clone();
		drop.connect_leave(move |_| shown.set_visible(false));
		let (weak_deck, weak_part, room) = (Rc::downgrade(deck), Rc::downgrade(&part), over.downgrade());
		drop.connect_drop(move |_, value, x, y| {
			hint.set_visible(false);
			let (Some(deck), Some(part), Some(room), Ok(Dragged(key))) = (weak_deck.upgrade(), weak_part.upgrade(), room.upgrade(), value.get::<Dragged>()) else { return false };
			let side = Side::of(x, y, f64::from(room.width()), f64::from(room.height()));
			// Once the drop is over: the part it came from can go with it.
			glib::idle_add_local_once(move || deck.drop(&part, side, &key));
			true
		});
		over.add_controller(drop);
		// By its tile a part goes to another place, as a row of the sidebar does.
		let drag = gtk::DragSource::builder().actions(gdk::DragAction::COPY).build();
		let weak_part = Rc::downgrade(&part);
		drag.connect_prepare(move |drag, x, y| {
			let part = weak_part.upgrade()?;
			drag.set_icon(Some(&gtk::WidgetPaintable::new(Some(&part.head))), x as i32, y as i32);
			Some(gdk::ContentProvider::for_value(&Dragged(part.key()?).to_value()))
		});
		part.tile.add_controller(drag);
		let (weak_deck, weak_part) = (Rc::downgrade(deck), Rc::downgrade(&part));
		close.connect_clicked(move |_| {
			if let (Some(deck), Some(part)) = (weak_deck.upgrade(), weak_part.upgrade()) {
				deck.focus(&part, false);
				deck.close_focused();
			}
		});
		part.install_file_actions(deck);
		part
	}

	/// What a click on a file in the part does, as its labels and lines ask: `files.open` opens a file a link or a step
	/// names, `files.find` one that code names once the computer says it is there, `files.folder` the folder of the
	/// session. Each opens beside this part, in the part that shows files already if there is one.
	fn install_file_actions(self: &Rc<Self>, deck: &Rc<Deck>) {
		let actions = gio::SimpleActionGroup::new();
		for (name, sure) in [("open", true), ("find", false)] {
			let action = gio::SimpleAction::new(name, Some(glib::VariantTy::new("(sii)").expect("a variant type")));
			let (weak_deck, weak_part) = (Rc::downgrade(deck), Rc::downgrade(self));
			action.connect_activate(move |_, parameter| {
				let (Some(deck), Some(part), Some((path, first, last))) = (weak_deck.upgrade(), weak_part.upgrade(), parameter.and_then(|parameter| parameter.get::<(String, i32, i32)>())) else { return };
				let lines = u32::try_from(first).ok().and_then(|first| omoi_core::files::Lines::new(first, u32::try_from(last).ok()));
				deck.open_named(&part, &path, lines, sure);
			});
			actions.add_action(&action);
		}
		let folder = gio::SimpleAction::new("folder", None);
		let (weak_deck, weak_part) = (Rc::downgrade(deck), Rc::downgrade(self));
		folder.connect_activate(move |_, _| {
			if let (Some(deck), Some(part)) = (weak_deck.upgrade(), weak_part.upgrade()) {
				deck.open_folder_of(&part);
			}
		});
		actions.add_action(&folder);
		self.root.insert_action_group("files", Some(&actions));
	}

	/// The folder a file it shows names others from: a session's own, or where a file or folder shown is.
	pub fn base_folder(&self) -> Option<String> {
		match &*self.content.borrow() {
			Content::Conversation(view) => {
				let computer = self.entry.borrow().as_ref()?.computer.clone();
				let session = computer.session_info(view.chat.pid())?;
				Some(session.cwd.clone().unwrap_or_else(|| session.project.clone()))
			}
			Content::Terminal(view) => Some(view.folder()),
			Content::Files(view) => Some(view.place().folder()),
			_ => None,
		}
	}

	pub fn files(&self) -> Option<Rc<FilesView>> {
		match &*self.content.borrow() {
			Content::Files(view) => Some(view.clone()),
			_ => None,
		}
	}

	/// Shows a file or folder of `computer`, with its own way back.
	fn show_files(self: &Rc<Self>, computer: &Rc<Computer>, place: Place, deck: &Rc<Deck>) {
		self.release();
		let view = FilesView::new(computer, place, deck.toast.clone());
		let weak = Rc::downgrade(self);
		*view.named.borrow_mut() = Some(Box::new(move || {
			if let Some(part) = weak.upgrade() {
				part.name_files();
			}
		}));
		self.slot.set_child(Some(&view.root));
		*self.content.borrow_mut() = Content::Files(view);
		self.set_hue(None);
		self.name_files();
	}

	fn name_files(&self) {
		let Some(view) = self.files() else { return };
		let (name, folder) = view.names();
		for class in self.tile.css_classes() {
			if class.starts_with("hue-") {
				self.tile.remove_css_class(&class);
			}
		}
		self.tile.add_css_class("hue-quiet");
		self.tile.set_label(&name.chars().find(|c| c.is_alphanumeric()).map(|c| c.to_uppercase().collect::<String>()).unwrap_or_else(|| "/".into()));
		self.name.set_label(&name);
		self.topic.set_label(&folder);
		self.facts.set_label("");
	}

	fn set_hue(&self, name: Option<&str>) {
		let old = self.hue.replace(name.map(hue_class).unwrap_or_default());
		if !old.is_empty() {
			self.root.remove_css_class(&old);
		}
		let hue = self.hue.borrow();
		if !hue.is_empty() {
			self.root.add_css_class(&hue);
		}
	}

	fn show_empty(&self) {
		self.release();
		// It takes the keys when its part has them, so that they go nowhere rather than to another part.
		let page = adw::StatusPage::builder().title("Nothing open here").description("Choose a session or a terminal in the sidebar, or find one with Ctrl+K.").vexpand(true).build();
		let holder = gtk::Box::builder().orientation(gtk::Orientation::Vertical).focusable(true).hexpand(true).vexpand(true).build();
		holder.append(&page);
		self.slot.set_child(Some(&holder));
		self.set_hue(None);
		self.tile.set_label("·");
		self.name.set_label("Nothing open");
		self.topic.set_label("");
		self.facts.set_label("");
	}

	/// Lets go of what it shows.
	fn release(&self) {
		self.entry.borrow_mut().take();
		match self.content.replace(Content::Empty) {
			Content::Conversation(view) => view.close(),
			Content::Terminal(view) => view.close(),
			Content::Files(view) => view.close(),
			Content::Starting(starting) => starting.give_up(),
			Content::Empty => {}
		}
	}

	/// Waits for a terminal that is starting on `computer`, with the keys.
	fn show_starting(&self, computer: &Rc<Computer>, say: Rc<dyn Fn(String)>) -> Rc<Starting> {
		self.release();
		let starting = Starting::new(computer, say);
		self.slot.set_child(Some(&starting.root));
		*self.content.borrow_mut() = Content::Starting(starting.clone());
		self.set_hue(None);
		self.tile.set_label("·");
		self.name.set_label("New terminal");
		self.topic.set_label("");
		self.facts.set_label("");
		starting
	}

	pub fn key(&self) -> Option<String> {
		self.entry.borrow().as_ref().map(Entry::key)
	}

	pub fn entry(&self) -> Option<Entry> {
		self.entry.borrow().clone()
	}

	fn waits_for(&self, starting: &Rc<Starting>) -> bool {
		matches!(&*self.content.borrow(), Content::Starting(waiting) if Rc::ptr_eq(waiting, starting))
	}

	fn shows_terminal(&self, view: &TerminalView) -> bool {
		matches!(&*self.content.borrow(), Content::Terminal(shown) if std::ptr::eq(shown.as_ref(), view))
	}

	pub fn is_terminal(&self) -> bool {
		matches!(&*self.content.borrow(), Content::Terminal(_))
	}

	/// The computer of what it shows, also of a terminal on its way.
	pub fn computer(&self) -> Option<Rc<Computer>> {
		match &*self.content.borrow() {
			Content::Starting(starting) => Some(starting.computer.clone()),
			Content::Files(view) => Some(view.computer.clone()),
			_ => self.entry.borrow().as_ref().map(|entry| entry.computer.clone()),
		}
	}

	/// Shows the entry as a conversation, or as a terminal: a session's own pane when `as_terminal`.
	fn show(self: &Rc<Self>, entry: &Entry, as_terminal: bool, arrival: Arrival, deck: &Rc<Deck>) {
		self.release();
		*self.entry.borrow_mut() = Some(entry.clone());
		self.set_hue(Some(&entry.row.name));
		match (&entry.row.session, &entry.row.terminal) {
			(Some(session), terminal) if !as_terminal || terminal.is_none() => {
				let view = ConversationView::new(&entry.computer, session.pid, deck.detail.get(), deck.toast.clone());
				self.slot.set_child(Some(&view.root));
				*self.content.borrow_mut() = Content::Conversation(view);
			}
			(_, Some(terminal)) => {
				let focus = entry.row.pane.as_ref().map(|pane| pane.id.as_str());
				let view = TerminalView::new(&entry.computer, terminal, focus, arrival.awaiting, arrival.early, deck.around(entry.computer.clone(), self));
				self.slot.set_child(Some(&view.root));
				*self.content.borrow_mut() = Content::Terminal(view);
			}
			_ => {}
		}
		self.update_head(&entry.row);
	}

	fn update_head(&self, row: &ListRow) {
		self.tile.set_label(&row.name.chars().find(|c| c.is_alphanumeric()).map(|c| c.to_uppercase().collect::<String>()).unwrap_or_default());
		for class in self.tile.css_classes() {
			if class.starts_with("hue-") {
				self.tile.remove_css_class(&class);
			}
		}
		self.tile.add_css_class(&if row.session.is_some() { hue_class(&row.name) } else { "hue-quiet".into() });
		self.name.set_label(&row.name);
		self.topic.set_label(row.about());
		let facts = match (&row.session, &row.terminal) {
			(Some(session), _) if !self.is_terminal() => session.context_percent.map(|percent| format!("{percent}%")).unwrap_or_default(),
			_ => String::new(),
		};
		self.facts.set_label(&facts);
	}

	pub fn focus_content(&self) {
		match &*self.content.borrow() {
			Content::Conversation(view) => view.focus(),
			Content::Terminal(view) => view.focus(),
			Content::Files(view) => view.focus(),
			Content::Starting(starting) => {
				starting.root.grab_focus();
			}
			Content::Empty => {
				if let Some(page) = self.slot.child() {
					page.grab_focus();
				}
			}
		}
	}

	pub fn conversation(&self) -> Option<Rc<ConversationView>> {
		match &*self.content.borrow() {
			Content::Conversation(view) => Some(view.clone()),
			_ => None,
		}
	}

	pub fn terminal(&self) -> Option<Rc<TerminalView>> {
		match &*self.content.borrow() {
			Content::Terminal(view) => Some(view.clone()),
			_ => None,
		}
	}
}

enum Node {
	Leaf(Rc<Part>),
	Split(gtk::Orientation, Box<Node>, Box<Node>),
}

impl Node {
	fn parts(&self, into: &mut Vec<Rc<Part>>) {
		match self {
			Node::Leaf(part) => into.push(part.clone()),
			Node::Split(_, a, b) => {
				a.parts(into);
				b.parts(into);
			}
		}
	}

	/// Puts `new` beside `at`, before or after it.
	fn split(&mut self, at: &Rc<Part>, new: &Rc<Part>, orientation: gtk::Orientation, before: bool) -> bool {
		match self {
			Node::Leaf(part) if Rc::ptr_eq(part, at) => {
				let old = Box::new(std::mem::replace(self, Node::Leaf(new.clone())));
				let new = Box::new(Node::Leaf(new.clone()));
				*self = if before { Node::Split(orientation, new, old) } else { Node::Split(orientation, old, new) };
				true
			}
			Node::Leaf(_) => false,
			Node::Split(_, a, b) => a.split(at, new, orientation, before) || b.split(at, new, orientation, before),
		}
	}

	/// Takes `part` out; its neighbor takes its room.
	fn remove(self, part: &Rc<Part>) -> Option<Node> {
		match self {
			Node::Leaf(leaf) if Rc::ptr_eq(&leaf, part) => None,
			Node::Leaf(leaf) => Some(Node::Leaf(leaf)),
			Node::Split(orientation, a, b) => match (a.remove(part), b.remove(part)) {
				(Some(a), Some(b)) => Some(Node::Split(orientation, Box::new(a), Box::new(b))),
				(Some(one), None) | (None, Some(one)) => Some(one),
				(None, None) => None,
			},
		}
	}

	/// The part at the top left corner, and the one at the top right.
	fn corners(&self) -> (Rc<Part>, Rc<Part>) {
		match self {
			Node::Leaf(part) => (part.clone(), part.clone()),
			Node::Split(gtk::Orientation::Horizontal, start, end) => (start.corners().0, end.corners().1),
			Node::Split(_, start, _) => start.corners(),
		}
	}

	fn widget(&self) -> gtk::Widget {
		match self {
			Node::Leaf(part) => {
				if let Some(parent) = part.root.parent() {
					if let Some(paned) = parent.downcast_ref::<gtk::Paned>() {
						if paned.start_child().as_ref() == Some(part.root.upcast_ref()) {
							paned.set_start_child(None::<&gtk::Widget>);
						} else {
							paned.set_end_child(None::<&gtk::Widget>);
						}
					} else if let Some(bin) = parent.downcast_ref::<adw::Bin>() {
						bin.set_child(None::<&gtk::Widget>);
					}
				}
				part.root.clone().upcast()
			}
			Node::Split(orientation, a, b) => {
				let paned = gtk::Paned::builder()
					.orientation(*orientation)
					.wide_handle(false)
					.resize_start_child(true)
					.resize_end_child(true)
					.shrink_start_child(false)
					.shrink_end_child(false)
					.css_classes(["parts"])
					.build();
				paned.set_start_child(Some(&a.widget()));
				paned.set_end_child(Some(&b.widget()));
				paned.upcast()
			}
		}
	}
}

/// What the deck asks of the window around it.
pub struct Window {
	/// The entry the focused part shows, for the sidebar.
	pub focused: Rc<dyn Fn(Option<String>)>,
	pub show_sidebar: Rc<dyn Fn()>,
	/// The entry of the list under that key.
	pub entry: Rc<dyn Fn(&str) -> Option<Entry>>,
}

pub struct Deck {
	pub root: gtk::Overlay,
	bin: adw::Bin,
	tree: RefCell<Option<Node>>,
	focused: RefCell<Option<Rc<Part>>>,
	zoomed: Cell<bool>,
	pub detail: Cell<Detail>,
	toast: Rc<dyn Fn(String)>,
	window: RefCell<Option<Window>>,
	/// The window's buttons over a corner whose part has no line.
	start_controls: gtk::WindowHandle,
	end_controls: gtk::WindowHandle,
	/// The full sidebar stands beside the parts and has the buttons of the left side.
	sidebar_beside: Cell<bool>,
	me: Weak<Deck>,
}

impl Deck {
	pub fn new(detail: Detail, toast: Rc<dyn Fn(String)>) -> Rc<Deck> {
		let bin = adw::Bin::builder().hexpand(true).vexpand(true).build();
		let root = gtk::Overlay::builder().child(&bin).build();
		let corner = |side: gtk::PackType, align: gtk::Align| {
			let controls = gtk::WindowControls::builder().side(side).build();
			let handle = gtk::WindowHandle::builder().child(&controls).halign(align).valign(gtk::Align::Start).margin_top(6).margin_start(6).margin_end(6).build();
			root.add_overlay(&handle);
			handle
		};
		let start_controls = corner(gtk::PackType::Start, gtk::Align::Start);
		let end_controls = corner(gtk::PackType::End, gtk::Align::End);
		let deck = Rc::new_cyclic(|me| Deck {
			root,
			bin,
			tree: RefCell::new(None),
			focused: RefCell::new(None),
			zoomed: Cell::new(false),
			detail: Cell::new(detail),
			toast,
			window: RefCell::new(None),
			start_controls,
			end_controls,
			sidebar_beside: Cell::new(true),
			me: me.clone(),
		});
		let first = Part::new(&deck);
		*deck.tree.borrow_mut() = Some(Node::Leaf(first.clone()));
		*deck.focused.borrow_mut() = Some(first);
		deck.rebuild();
		deck
	}

	pub fn set_window(&self, window: Window) {
		*self.window.borrow_mut() = Some(window);
	}

	pub fn set_sidebar_beside(&self, beside: bool) {
		self.sidebar_beside.set(beside);
		self.heads();
	}

	/// Follows a computer's lists for the lines of the parts that show its entries.
	pub fn watch(self: &Rc<Self>, computer: &Rc<Computer>) {
		let weak = Rc::downgrade(self);
		let me = Rc::downgrade(computer);
		computer.listen(move |change| {
			let (Some(deck), Some(computer)) = (weak.upgrade(), me.upgrade()) else { return ControlFlow::Break };
			if matches!(change, Change::Sessions | Change::Terminals) {
				deck.update_heads(&computer);
			}
			ControlFlow::Continue
		});
	}

	/// A computer the owner took away: the parts that show its entries show nothing, and let it go.
	pub fn forget(&self, computer: &Rc<Computer>) {
		for part in self.parts() {
			if part.computer().is_some_and(|shown| Rc::ptr_eq(&shown, computer)) {
				part.show_empty();
			}
		}
		self.heads();
		self.tell_focus();
	}

	/// What a terminal asks of the deck: another window in its part, or the sidebar.
	fn around(&self, computer: Rc<Computer>, part: &Rc<Part>) -> Around {
		let deck = self.me.clone();
		let sidebar = self.me.clone();
		let part = Rc::downgrade(part);
		Around {
			// Only while the part still shows the terminal that asks: one that the user replaced meanwhile, as with another
			// computer's, stays replaced.
			open: Box::new(move |from, id, awaiting| {
				let (Some(deck), Some(part)) = (deck.upgrade(), part.upgrade()) else { return };
				if part.shows_terminal(from) {
					deck.open_terminal(&part, &computer, &id, Arrival { awaiting, early: Vec::new() });
				}
			}),
			sidebar: Box::new(move || {
				let show = sidebar.upgrade().and_then(|deck| deck.window.borrow().as_ref().map(|window| window.show_sidebar.clone()));
				if let Some(show) = show {
					show();
				}
			}),
			say: self.toast.clone(),
		}
	}

	pub fn parts(&self) -> Vec<Rc<Part>> {
		let mut parts = Vec::new();
		if let Some(tree) = &*self.tree.borrow() {
			tree.parts(&mut parts);
		}
		parts
	}

	/// The parts on the screen: one alone hides the others.
	pub fn shown(&self) -> Vec<Rc<Part>> {
		if self.zoomed.get() { vec![self.focused()] } else { self.parts() }
	}

	pub fn focused(&self) -> Rc<Part> {
		self.focused.borrow().clone().expect("a deck always has a part")
	}

	fn rebuild(&self) {
		let widget = if self.zoomed.get() {
			Node::Leaf(self.focused()).widget()
		} else {
			self.tree.borrow().as_ref().expect("a deck always has parts").widget()
		};
		self.bin.set_child(Some(&widget));
		self.heads();
	}

	/// The lines of the parts, and where the window's buttons stand.
	fn heads(&self) {
		let parts = self.parts();
		let several = parts.len() > 1 && !self.zoomed.get();
		let (top_left, top_right) = if self.zoomed.get() { (self.focused(), self.focused()) } else { self.tree.borrow().as_ref().expect("a deck always has parts").corners() };
		for part in &parts {
			let shown = several || part.is_terminal();
			part.head.set_visible(shown);
			part.close.set_visible(several);
			let focused = several && Rc::ptr_eq(part, &self.focused());
			if focused {
				part.root.add_css_class("focused");
			} else {
				part.root.remove_css_class("focused");
			}
			part.end_controls.set_visible(shown && Rc::ptr_eq(part, &top_right));
			part.start_controls.set_visible(shown && Rc::ptr_eq(part, &top_left) && !self.sidebar_beside.get());
		}
		self.end_controls.set_visible(!top_right.head.is_visible());
		self.start_controls.set_visible(!top_left.head.is_visible() && !self.sidebar_beside.get());
	}

	pub fn focus(&self, part: &Rc<Part>, grab: bool) {
		let changed = !Rc::ptr_eq(&self.focused(), part);
		*self.focused.borrow_mut() = Some(part.clone());
		if changed {
			// Alone on the screen is the part with the keys, always.
			if self.zoomed.get() {
				self.rebuild();
			}
			self.heads();
			self.tell_focus();
		}
		if grab {
			part.focus_content();
		}
	}

	fn tell_focus(&self) {
		let listener = self.window.borrow().as_ref().map(|window| window.focused.clone());
		if let Some(listener) = listener {
			listener(self.focused().key());
		}
	}

	fn part_of(&self, entry: &Entry) -> Option<Rc<Part>> {
		self.parts().into_iter().find(|part| part.key().as_deref() == Some(entry.key().as_str()))
	}

	pub fn shows(&self, entry: &Entry) -> bool {
		self.part_of(entry).is_some()
	}

	/// Shows the entry in the focused part, or focuses the part that shows it already.
	pub fn open(self: &Rc<Self>, entry: &Entry) {
		if let Some(part) = self.part_of(entry) {
			self.focus(&part, true);
			return;
		}
		let part = self.focused();
		part.show(entry, false, Arrival::default(), self);
		self.heads();
		self.tell_focus();
		part.focus_content();
	}

	/// Shows the entry in this part, which may not be the one with the keys, unless another one shows it already.
	pub fn open_in(self: &Rc<Self>, part: &Rc<Part>, entry: &Entry) {
		if self.shows(entry) {
			return self.open(entry);
		}
		part.show(entry, false, Arrival::default(), self);
		self.heads();
		if Rc::ptr_eq(part, &self.focused()) {
			self.tell_focus();
			part.focus_content();
		}
	}

	/// The part waits for a terminal that is starting on `computer`: it has the keys meanwhile.
	pub fn starting(&self, part: &Rc<Part>, computer: &Rc<Computer>) -> Rc<Starting> {
		let starting = part.show_starting(computer, self.toast.clone());
		self.heads();
		if Rc::ptr_eq(part, &self.focused()) {
			self.tell_focus();
			part.focus_content();
		}
		starting
	}

	/// The terminal that started for a waiting part opens there with what was done in it, unless the part shows
	/// something else by now: what was typed goes to its only pane.
	pub fn started(self: &Rc<Self>, part: &Rc<Part>, starting: &Rc<Starting>, computer: &Rc<Computer>, id: &str) {
		if !part.waits_for(starting) {
			return;
		}
		let early = starting.early.take();
		if !self.open_terminal(part, computer, id, Arrival { awaiting: None, early }) {
			part.show_empty();
			self.heads();
		}
	}

	/// The terminal could not start: the part that waited for it shows nothing, and says what was not sent.
	pub fn started_not(&self, part: &Rc<Part>, starting: &Rc<Starting>) {
		if part.waits_for(starting) {
			part.show_empty();
			self.heads();
		}
	}

	/// Shows a terminal of a computer in a part, as it arrives. False, and said, when the list does not have it.
	pub fn open_terminal(self: &Rc<Self>, part: &Rc<Part>, computer: &Rc<Computer>, id: &str, arrival: Arrival) -> bool {
		let Some(entry) = entry_of(computer, |row| row.terminal.as_ref().is_some_and(|terminal| terminal.id == id) && row.session.is_none())
			.or_else(|| entry_of(computer, |row| row.terminal.as_ref().is_some_and(|terminal| terminal.id == id)))
		else {
			let lost = if arrival.early.is_empty() { "" } else { " What you typed while it started was not sent." };
			(self.toast)(format!("That terminal is gone.{lost}"));
			return false;
		};
		part.show(&entry, true, arrival, self);
		self.heads();
		if Rc::ptr_eq(part, &self.focused()) {
			self.tell_focus();
			part.focus_content();
		}
		true
	}

	/// A file a part names opens beside it: at once where it is named for sure, else once the computer says it is
	/// there, a folder as one. Relative to the folder of what the part shows.
	pub fn open_named(self: &Rc<Self>, from: &Rc<Part>, written: &str, lines: Option<omoi_core::files::Lines>, sure: bool) {
		let Some(computer) = from.computer() else { return };
		if !computer.has("files") {
			(self.toast)(format!("Update omp on {} to open its files here.", computer.name()));
			return;
		}
		let home = computer.home();
		let Some(path) = omoi_core::files::whole_path(written, from.base_folder().as_deref(), home.as_deref()) else {
			(self.toast)(format!("Where {written} is, is not known."));
			return;
		};
		if sure {
			return self.open_files(from, &computer, Place::File { path, lines });
		}
		let (weak, from, asked) = (self.me.clone(), Rc::downgrade(from), computer.stat(vec![path]));
		let toast = self.toast.clone();
		let written = written.to_owned();
		glib::spawn_future_local(async move {
			let found = asked.await.ok().and_then(|mut found| found.pop().flatten());
			let (Some(deck), Some(from)) = (weak.upgrade(), from.upgrade()) else { return };
			match found {
				Some(found) if found.kind == omoi_core::files::EntryKind::Folder => deck.open_files(&from, &computer, Place::Folder(found.path)),
				Some(found) if found.kind == omoi_core::files::EntryKind::File => deck.open_files(&from, &computer, Place::File { path: found.path, lines }),
				_ => toast(format!("No file {written} is there on {}.", computer.name())),
			}
		});
	}

	/// Shows a file or folder beside `from`: in the part that shows this computer's files already, or in a new one.
	pub fn open_files(self: &Rc<Self>, from: &Rc<Part>, computer: &Rc<Computer>, place: Place) {
		let shows_files = |part: &Rc<Part>| part.files().is_some_and(|view| Rc::ptr_eq(&view.computer, computer));
		let target = if shows_files(from) {
			from.clone()
		} else if let Some(part) = self.parts().into_iter().find(shows_files) {
			part
		} else {
			self.split_at(from, gtk::Orientation::Horizontal, false)
		};
		match target.files() {
			Some(view) => view.go(place, true),
			None => target.show_files(computer, place, self),
		}
		self.heads();
		self.focus(&target, false);
		self.tell_focus();
		// After the click that opened it is done with: a link keeps the keys until then.
		let part = Rc::downgrade(&target);
		glib::idle_add_local_once(move || {
			if let Some(part) = part.upgrade() {
				part.focus_content();
			}
		});
	}

	/// The folder of what a part shows: a session's, a terminal's, or the one a file is in.
	pub fn open_folder_of(self: &Rc<Self>, from: &Rc<Part>) {
		let Some(computer) = from.computer() else {
			(self.toast)("Open a session first: its folder opens beside it.".into());
			return;
		};
		if !computer.has("files") {
			(self.toast)(format!("Update omp on {} to open its files here.", computer.name()));
			return;
		}
		let folder = from.base_folder().or_else(|| computer.home()).unwrap_or_else(|| "/".into());
		self.open_files(from, &computer, Place::Folder(folder));
	}

	/// A session shows its conversation or its terminal, the other way round.
	pub fn switch(self: &Rc<Self>) {
		let part = self.focused();
		let Some(entry) = part.entry() else { return };
		if entry.row.session.is_none() {
			// A terminal whose pane runs a session opens as that session's conversation.
			let pane = part.terminal().map(|view| view.focused_pane());
			let found = entry_of(&entry.computer, |row| row.session.is_some() && row.pane.as_ref().map(|pane| &pane.id) == pane.as_ref());
			match found {
				Some(session) => {
					part.show(&session, false, Arrival::default(), self);
					self.heads();
					self.tell_focus();
					part.focus_content();
				}
				None => (self.toast)("No session runs in this terminal.".into()),
			}
			return;
		}
		if entry.row.terminal.is_none() {
			(self.toast)(if entry.computer.terminals_need_update() { format!("Update omp on {} to use its terminals here.", entry.computer.name()) } else { "This session does not run in a terminal.".into() });
			return;
		}
		let as_terminal = !part.is_terminal();
		part.show(&entry, as_terminal, Arrival::default(), self);
		self.heads();
		part.focus_content();
	}

	/// A new part beside the focused one.
	pub fn split(self: &Rc<Self>, orientation: gtk::Orientation) -> Rc<Part> {
		self.split_at(&self.focused(), orientation, false)
	}

	/// What is dropped on a part: at an edge it opens beside it there, in the middle in its place. A part that showed it
	/// already gives it up.
	fn drop(self: &Rc<Self>, at: &Rc<Part>, side: Side, key: &str) {
		let parts = self.parts();
		let from = parts.iter().find(|part| part.key().as_deref() == Some(key)).cloned();
		// On itself nothing moves; and the part it was dropped on may be gone by now.
		if from.as_ref().is_some_and(|from| Rc::ptr_eq(from, at)) || !parts.iter().any(|part| Rc::ptr_eq(part, at)) {
			return;
		}
		let find = self.window.borrow().as_ref().map(|window| window.entry.clone());
		let Some(entry) = find.and_then(|find| find(key)) else { return };
		let as_terminal = from.as_ref().is_some_and(|from| from.is_terminal());
		let target = match side.split() {
			Some((orientation, before)) => self.split_at(at, orientation, before),
			None => at.clone(),
		};
		if let Some(from) = from {
			self.focus(&from, false);
			self.close_focused();
		}
		self.focus(&target, false);
		target.show(&entry, as_terminal, Arrival::default(), self);
		self.heads();
		self.tell_focus();
		target.focus_content();
	}

	fn split_at(self: &Rc<Self>, at: &Rc<Part>, orientation: gtk::Orientation, before: bool) -> Rc<Part> {
		if self.zoomed.replace(false) {
			self.rebuild();
		}
		let new = Part::new(self);
		if let Some(tree) = self.tree.borrow_mut().as_mut() {
			tree.split(at, &new, orientation, before);
		}
		*self.focused.borrow_mut() = Some(new.clone());
		self.rebuild();
		self.tell_focus();
		new.focus_content();
		new
	}

	/// Closes the focused part; the last one shows nothing instead.
	pub fn close_focused(&self) {
		let part = self.focused();
		let parts = self.parts();
		if parts.len() == 1 {
			part.show_empty();
			self.heads();
			self.tell_focus();
			return;
		}
		let index = parts.iter().position(|other| Rc::ptr_eq(other, &part)).unwrap_or(0);
		part.release();
		let tree = self.tree.borrow_mut().take().expect("a deck always has parts");
		*self.tree.borrow_mut() = tree.remove(&part);
		let rest = self.parts();
		let next = rest[index.min(rest.len() - 1)].clone();
		*self.focused.borrow_mut() = Some(next.clone());
		self.zoomed.set(false);
		self.rebuild();
		self.tell_focus();
		next.focus_content();
	}

	/// Only this part, and back.
	pub fn toggle_zoom(&self) {
		if self.parts().len() < 2 && !self.zoomed.get() {
			return;
		}
		self.zoomed.set(!self.zoomed.get());
		self.rebuild();
		self.focused().focus_content();
	}

	/// Goes to the part beside the focused one, in that direction.
	pub fn focus_toward(&self, dx: i32, dy: i32) {
		let current = self.focused();
		let Some(from) = current.root.compute_bounds(&self.root) else { return };
		let (cx, cy) = (from.x() + from.width() / 2.0, from.y() + from.height() / 2.0);
		let mut best: Option<(f32, Rc<Part>)> = None;
		for part in self.parts() {
			if Rc::ptr_eq(&part, &current) {
				continue;
			}
			let Some(to) = part.root.compute_bounds(&self.root) else { continue };
			let (x, y) = (to.x() + to.width() / 2.0, to.y() + to.height() / 2.0);
			let ahead = match (dx, dy) {
				(1, _) => to.x() >= from.x() + from.width() - 2.0,
				(-1, _) => to.x() + to.width() <= from.x() + 2.0,
				(_, 1) => to.y() >= from.y() + from.height() - 2.0,
				_ => to.y() + to.height() <= from.y() + 2.0,
			};
			if !ahead {
				continue;
			}
			let distance = (x - cx).abs() + (y - cy).abs();
			if best.as_ref().is_none_or(|(known, _)| distance < *known) {
				best = Some((distance, part));
			}
		}
		if let Some((_, part)) = best {
			self.focus(&part, true);
		}
	}

	pub fn set_detail(&self, detail: Detail) {
		self.detail.set(detail);
		for part in self.parts() {
			if let Some(view) = part.conversation() {
				view.set_detail(detail);
			}
		}
	}

	pub fn redraw(&self) {
		for part in self.parts() {
			if let Some(view) = part.conversation() {
				view.redraw();
			}
			if let Some(view) = part.terminal() {
				view.redraw();
			}
		}
	}

	fn update_heads(&self, computer: &Rc<Computer>) {
		for part in self.parts() {
			let Some(entry) = part.entry().filter(|entry| Rc::ptr_eq(&entry.computer, computer)) else { continue };
			// A conversation that went on in another process has another key now; a terminal keeps its window.
			let pid = part.conversation().map(|view| view.chat.pid());
			let terminal = part.terminal().map(|view| view.terminal_id());
			let found = entry_of(computer, |row| row.key == entry.row.key)
				.or_else(|| pid.and_then(|pid| entry_of(computer, |row| row.session.as_ref().is_some_and(|session| session.pid == pid))))
				.or_else(|| terminal.and_then(|id| entry_of(computer, |row| row.terminal.as_ref().is_some_and(|terminal: &Terminal| terminal.id == id))));
			if let Some(found) = found {
				part.update_head(&found.row);
				*part.entry.borrow_mut() = Some(found);
			}
		}
		self.tell_focus();
	}
}

/// The entry of a computer's list that `test` picks.
fn entry_of(computer: &Rc<Computer>, test: impl Fn(&ListRow) -> bool) -> Option<Entry> {
	rows(&computer.sessions(), &computer.terminals(), computer.home().as_deref(), Some(&computer.seen()))
		.into_iter()
		.find(|row| test(row))
		.map(|row| Entry { computer: computer.clone(), row })
}
