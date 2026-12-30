//! A terminal as a part shows it: the whole tmux window, every pane where tmux's layout puts it, the one with the focus
//! edged in the terminal's color. The user's tmux prefix works here as in Home: what tmux can do by itself runs in
//! tmux, what needs a window the app does.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::{Rc, Weak};
use std::time::{Duration, Instant};

use adw::prelude::*;
use gtk::glib::{self, ControlFlow};
use gtk::subclass::prelude::*;
use gtk::graphene;
use omoi_core::hub::{PaneRef, Request, Terminal, TerminalAct};
use omoi_core::keys::{Action, PaneStep, WindowStep, action, panel, plain_key};
use omoi_core::layout::{PaneBox, pane_number, panes};
use omoi_core::theme::Tint;
use omoi_core::wire::{Input, Keys};
use serde_json::Value;

use crate::computer::{Change, Computer};
use crate::early::{self, Early, Pasted};
use crate::look::{rgb, rgba};
use crate::markdown::line_label;
use crate::pane::{Metrics, Owner, PaneWidget};
use crate::view::View;

/// How long a person needs to notice what appeared on the screen and act on it. What is typed sooner after a refused
/// command is said was typed ahead for where the command would have put the keys: it goes nowhere, as the computer
/// drops it, rather than into the old program. What is typed later goes to the pane the user is in.
const NOTICED: Duration = Duration::from_millis(300);

/// What the terminal asks of the window around it.
pub struct Around {
	/// Show this terminal, of the same computer, in place of the one that asks; with the keys in the pane a command of
	/// the user's put them, by its number.
	pub open: Box<dyn Fn(&TerminalView, String, Option<(u64, PaneRef)>)>,
	/// The sidebar, to choose something else.
	pub sidebar: Box<dyn Fn()>,
	pub say: Rc<dyn Fn(String)>,
}

/// The panes of a window, placed by the layout in cells.
mod area {
	use super::*;

	#[derive(Default)]
	pub struct Area {
		/// Each pane and its place, in pixels.
		pub places: RefCell<Vec<(PaneWidget, graphene::Rect)>>,
		pub natural: Cell<(i32, i32)>,
		pub allocated: RefCell<Option<Box<dyn Fn(i32, i32)>>>,
		pub edges: RefCell<Vec<graphene::Rect>>,
		pub focused: RefCell<Option<graphene::Rect>>,
	}

	#[glib::object_subclass]
	impl ObjectSubclass for Area {
		const NAME: &'static str = "OmoiTerminalArea";
		type Type = super::Area;
		type ParentType = gtk::Widget;
	}

	impl ObjectImpl for Area {
		fn dispose(&self) {
			for (pane, _) in self.places.borrow_mut().drain(..) {
				pane.unparent();
			}
		}
	}

	impl WidgetImpl for Area {
		fn measure(&self, orientation: gtk::Orientation, _: i32) -> (i32, i32, i32, i32) {
			let (width, height) = self.natural.get();
			(0, if orientation == gtk::Orientation::Horizontal { width } else { height }, -1, -1)
		}

		fn size_allocate(&self, width: i32, height: i32, _: i32) {
			if let Some(allocated) = self.allocated.borrow().as_ref() {
				allocated(width, height);
			}
			for (pane, place) in self.places.borrow().iter() {
				pane.size_allocate(&gtk::Allocation::new(place.x() as i32, place.y() as i32, place.width().ceil() as i32, place.height().ceil() as i32), -1);
			}
		}

		fn snapshot(&self, snapshot: &gtk::Snapshot) {
			let widget = self.obj();
			snapshot.append_color(&rgba(rgb(Tint::Page), 1.0), &graphene::Rect::new(0.0, 0.0, widget.width() as f32, widget.height() as f32));
			for (pane, _) in self.places.borrow().iter() {
				widget.snapshot_child(pane, snapshot);
			}
			for edge in self.edges.borrow().iter() {
				snapshot.append_color(&rgba(rgb(Tint::Line), 1.0), edge);
			}
			if let Some(focused) = self.focused.borrow().as_ref() {
				snapshot.append_color(&rgba(rgb(Tint::Accent), 0.75), &graphene::Rect::new(focused.x(), focused.y(), 2.0, focused.height()));
			}
		}
	}
}

glib::wrapper! {
	pub struct Area(ObjectSubclass<area::Area>) @extends gtk::Widget, @implements gtk::Accessible, gtk::Buildable, gtk::ConstraintTarget;
}

/// What a closing key asks to end.
enum Closing {
	Pane,
	Others,
	Window,
	/// The pane's program, started again by this command.
	Respawn(String),
	/// What the command names itself, run as it is written.
	AsWritten(String),
}

/// A pane of the window as it is shown: its view says which pane it shows, also after tmux gave it another.
struct Part {
	view: Rc<View>,
	widget: PaneWidget,
}

impl Part {
	fn pane(&self) -> PaneRef {
		self.view.pane()
	}
}

pub struct TerminalView {
	pub root: gtk::Overlay,
	area: Area,
	pub computer: Rc<Computer>,
	id: RefCell<String>,
	/// The window as the list had it last: its server and tmux session, for the windows beside it.
	last: RefCell<Terminal>,
	parts: RefCell<Vec<Part>>,
	metrics: RefCell<Metrics>,
	/// The pane drawn with the keys, whose view what is typed goes into.
	focused: RefCell<String>,
	/// tmux's active pane, as the list said last.
	active: RefCell<String>,
	/// The pane whose view gives the window the room of the part.
	sizing: RefCell<String>,
	/// A pane the user went into, until tmux's list shows it active too: the list does not take the keys back meanwhile.
	selecting: RefCell<Option<String>>,
	/// A command whose outcome the keys go to, and the pane the computer named for it, until that pane is shown here.
	awaiting: RefCell<Option<(u64, PaneRef)>>,
	/// The key of each command on its way, by number, to say which one did not run.
	keys_of: RefCell<HashMap<u64, String>>,
	/// What was done before the prefix table was known, until it is.
	early: RefCell<Option<Vec<Early>>>,
	/// The prefix was typed then; what comes next is a key of its table.
	prefix: Cell<Option<Instant>>,
	/// A key bound with `-r` can be typed again without the prefix until then.
	repeat_until: Cell<Option<Instant>>,
	panel: gtk::Box,
	ended: gtk::Label,
	around: Around,
	/// The window ended in tmux: it shows how it was, and takes nothing.
	window_closed: Cell<bool>,
	closed: Cell<bool>,
}

impl TerminalView {
	/// Opens the window's panes with the keys in `focus`, or tmux's active pane. `awaiting` is a command whose outcome
	/// is this window, `early` what was done in it before it was there.
	pub fn new(computer: &Rc<Computer>, terminal: &Terminal, focus: Option<&str>, awaiting: Option<(u64, PaneRef)>, early: Vec<Early>, around: Around) -> Rc<TerminalView> {
		let area: Area = glib::Object::new();
		area.set_hexpand(true);
		area.set_vexpand(true);
		area.set_overflow(gtk::Overflow::Hidden);
		area.set_margin_start(10);
		area.set_margin_end(10);
		area.set_margin_top(6);
		area.set_margin_bottom(6);
		let root = gtk::Overlay::builder().child(&area).css_classes(["terminal-part"]).build();
		let panel = gtk::Box::builder().orientation(gtk::Orientation::Vertical).spacing(10).css_classes(["keys-panel"]).halign(gtk::Align::Center).valign(gtk::Align::End).margin_bottom(40).visible(false).build();
		root.add_overlay(&panel);
		let ended = line_label("", &["ended"]);
		ended.set_halign(gtk::Align::Center);
		ended.set_valign(gtk::Align::Center);
		ended.set_visible(false);
		root.add_overlay(&ended);
		let metrics = Metrics::of(&area);
		let active = terminal.panes.iter().find(|pane| pane.active).map(|pane| pane.id.clone()).unwrap_or_default();
		let focused = awaiting.as_ref().map(|(_, pane)| pane.id.as_str()).or(focus).map_or_else(|| active.clone(), str::to_owned);
		let awaiting_none = awaiting.is_none();
		let keys_known = computer.bindings(&terminal.server).is_some();
		let view = Rc::new(TerminalView {
			root,
			area,
			computer: computer.clone(),
			id: RefCell::new(terminal.id.clone()),
			last: RefCell::new(terminal.clone()),
			parts: RefCell::new(Vec::new()),
			metrics: RefCell::new(metrics),
			focused: RefCell::new(focused.clone()),
			active: RefCell::new(active.clone()),
			sizing: RefCell::new(focused.clone()),
			selecting: RefCell::new(None),
			awaiting: RefCell::new(awaiting),
			keys_of: RefCell::new(HashMap::new()),
			early: RefCell::new(Some(early)),
			prefix: Cell::new(None),
			repeat_until: Cell::new(None),
			panel,
			ended,
			around,
			window_closed: Cell::new(false),
			closed: Cell::new(false),
		});
		let weak = Rc::downgrade(&view);
		*view.area.imp().allocated.borrow_mut() = Some(Box::new(move |width, height| {
			if let Some(view) = weak.upgrade() {
				view.allocated(width, height);
			}
		}));
		view.update(terminal);
		// It opens on a pane that is not tmux's active one, as a session's own: tmux follows, as a click makes it.
		if focused != active && awaiting_none {
			view.select(&focused);
		}
		if keys_known {
			view.keys_known();
		} else {
			let read = computer.read_bindings(terminal);
			let weak = Rc::downgrade(&view);
			glib::spawn_future_local(async move {
				let read = read.await;
				let Some(view) = weak.upgrade() else { return };
				if let Err(failure) = read {
					// What waited for the keys goes nowhere, never to the program in another meaning; what comes now goes
					// straight to it.
					let waited = view.early.borrow_mut().take().is_some_and(|early| !early.is_empty());
					let lost = if waited { " What you typed meanwhile was not sent." } else { "" };
					(view.around.say)(format!("Your tmux keys could not be read, so keys go straight to the program: {failure}.{lost}"));
				}
				view.keys_known();
			});
		}
		let weak = Rc::downgrade(&view);
		computer.listen(move |change| {
			let Some(view) = weak.upgrade() else { return ControlFlow::Break };
			if view.closed.get() {
				return ControlFlow::Break;
			}
			if *change == Change::Terminals {
				let id = view.id.borrow().clone();
				match view.computer.terminals().into_iter().find(|terminal| terminal.id == id) {
					Some(terminal) => view.update(&terminal),
					None if view.computer.state() == crate::computer::State::Live => view.window_ended(),
					None => {}
				}
			}
			ControlFlow::Continue
		});
		view
	}

	pub fn terminal_id(&self) -> String {
		self.id.borrow().clone()
	}

	/// The pane with the keys, as the list knows it.
	pub fn focused_pane(&self) -> String {
		self.focused.borrow().clone()
	}

	pub fn focus(&self) {
		let focused = self.focused.borrow().clone();
		let parts = self.parts.borrow();
		if let Some(part) = parts.iter().find(|part| part.pane().id == focused).or(parts.first()) {
			part.widget.grab_focus();
		}
	}

	/// The look changed: every pane is drawn again in it.
	pub fn redraw(&self) {
		let metrics = Metrics::of(&self.area);
		*self.metrics.borrow_mut() = metrics.clone();
		for part in self.parts.borrow().iter() {
			part.widget.restyle(metrics.clone());
		}
		self.area.queue_allocate();
	}

	pub fn close(&self) {
		if self.closed.replace(true) {
			return;
		}
		if self.early.borrow().as_ref().is_some_and(|early| !early.is_empty()) {
			(self.around.say)("What you typed before your tmux keys were read was not sent.".into());
		}
		for part in self.parts.borrow_mut().drain(..) {
			part.view.close();
		}
	}

	/// The window ended in tmux: it shows how it was, and says so. No other window takes its place: what was typed for it
	/// went nowhere, and the user chooses what comes next.
	fn window_ended(&self) {
		if self.window_closed.replace(true) {
			return;
		}
		self.ended.set_label("This terminal is closed.");
		self.ended.set_visible(true);
		self.area.set_opacity(0.35);
	}

	/// The panes of the window as the list has them now: new ones get a view, gone ones give theirs back.
	fn update(self: &Rc<Self>, terminal: &Terminal) {
		if self.window_closed.get() {
			return;
		}
		*self.last.borrow_mut() = terminal.clone();
		let ((window_columns, window_rows), boxes) = panes(&terminal.layout).unwrap_or(((80, 24), Vec::new()));
		// The keys stay in the window while a pane goes, or comes back with another program.
		let had_keys = self.area.focus_child().is_some();
		let mut parts = self.parts.borrow_mut();
		parts.retain(|part| {
			let keep = terminal.panes.iter().any(|pane| pane.named() == part.pane());
			if !keep {
				part.view.close();
				part.widget.unparent();
			}
			keep
		});
		let active = terminal.panes.iter().find(|pane| pane.active).map(|pane| pane.id.clone()).unwrap_or_default();
		if self.selecting.borrow().as_deref() == Some(active.as_str()) {
			self.selecting.borrow_mut().take();
		}
		// The app shows the keys where tmux has them, as it changes there. Not while the user's own choice or command is
		// on its way: the list may not show it yet, and the computer says where those go.
		let focused_view = parts.iter().find(|part| part.pane().id == *self.focused.borrow()).map(|part| part.view.name());
		let following = focused_view.is_some_and(|view| self.computer.follows(&view)) || self.awaiting.borrow().is_some();
		let moved_in_tmux = *self.active.borrow() != active && self.selecting.borrow().is_none() && !following;
		if moved_in_tmux || !terminal.panes.iter().any(|pane| *pane.id == *self.focused.borrow()) {
			*self.focused.borrow_mut() = active.clone();
		}
		*self.active.borrow_mut() = active;
		// One view sizes the window; the others only look, and still take keys.
		let sizing = self.sizing.borrow().clone();
		let sizing_gone = !parts.iter().any(|part| part.pane().id == sizing);
		if sizing_gone {
			*self.sizing.borrow_mut() = self.focused.borrow().clone();
		}
		for pane in &terminal.panes {
			if parts.iter().any(|part| part.pane().id == pane.id) {
				continue;
			}
			let size = boxes.iter().find(|place| Some(place.pane) == pane_number(&pane.id)).map_or((window_columns, window_rows), |place| (place.columns, place.rows));
			let sizes = pane.id == *self.sizing.borrow();
			let view = View::open(&self.computer, pane.named(), if sizes { (window_columns, window_rows) } else { size }, sizes);
			let widget = PaneWidget::new(view.clone(), self.metrics.borrow().clone(), self.owner(&view));
			widget.set_parent(&self.area);
			self.hear_ran(&view);
			parts.push(Part { view, widget });
		}
		if sizing_gone {
			let sizing = self.sizing.borrow().clone();
			if let Some(part) = parts.iter().find(|part| part.pane().id == sizing) {
				part.view.take_size();
			}
		}
		drop(parts);
		// A command's pane, once it is here, has the keys: the user sees where they went.
		let arrived = self.awaiting.borrow().clone().filter(|(_, pane)| self.shown(&pane.id).is_some());
		if let Some((n, pane)) = &arrived {
			self.awaiting.borrow_mut().take();
			*self.focused.borrow_mut() = pane.id.clone();
			self.computer.shown(*n);
		}
		self.place(&boxes, (window_columns, window_rows));
		if had_keys || arrived.is_some() {
			self.focus();
		}
	}

	/// Where each pane stands, in pixels, and the lines between them.
	fn place(&self, boxes: &[PaneBox], window: (usize, usize)) {
		let metrics = self.metrics.borrow().clone();
		let parts = self.parts.borrow();
		let mut places = Vec::new();
		let mut edges = Vec::new();
		let rect = |place: &PaneBox| graphene::Rect::new(place.x as f32 * metrics.width, place.y as f32 * metrics.height, place.columns as f32 * metrics.width, place.rows as f32 * metrics.height);
		for part in parts.iter() {
			let place = boxes.iter().find(|place| Some(place.pane) == pane_number(&part.pane().id)).copied().unwrap_or(PaneBox { pane: 0, x: 0, y: 0, columns: window.0, rows: window.1 });
			places.push((part.widget.clone(), rect(&place)));
			// tmux leaves a cell between panes: a line in its middle.
			if place.x > 0 {
				edges.push(graphene::Rect::new((place.x as f32 - 0.5) * metrics.width, place.y as f32 * metrics.height, 1.0, place.rows as f32 * metrics.height));
			}
			if place.y > 0 {
				edges.push(graphene::Rect::new(place.x as f32 * metrics.width, (place.y as f32 - 0.5) * metrics.height, place.columns as f32 * metrics.width, 1.0));
			}
		}
		let focused = self.focused.borrow().clone();
		*self.area.imp().focused.borrow_mut() = (parts.len() > 1).then(|| places.iter().zip(parts.iter()).find(|(_, part)| part.pane().id == focused).map(|((_, rect), _)| *rect)).flatten();
		*self.area.imp().places.borrow_mut() = places;
		*self.area.imp().edges.borrow_mut() = edges;
		self.area.imp().natural.set(((window.0 as f32 * metrics.width).ceil() as i32, (window.1 as f32 * metrics.height).ceil() as i32));
		self.area.queue_resize();
		self.area.queue_draw();
	}

	fn place_again(&self) {
		let last = self.last.borrow().clone();
		let (window, boxes) = panes(&last.layout).unwrap_or(((80, 24), Vec::new()));
		self.place(&boxes, window);
	}

	/// The room of the part, in cells, is the window's size while this view sizes it.
	fn allocated(&self, width: i32, height: i32) {
		let (columns, rows) = self.metrics.borrow().cells(width, height);
		let sizing = self.sizing.borrow().clone();
		if let Some(part) = self.parts.borrow().iter().find(|part| part.pane().id == sizing) {
			part.view.resize(columns, rows);
		}
	}

	/// What a pane asks of the window: what is done in it goes into the computer's stream through its view.
	fn owner(self: &Rc<Self>, view: &Rc<View>) -> Owner {
		let pair = |terminal: &Weak<TerminalView>, view: &Weak<View>| terminal.upgrade().zip(view.upgrade());
		let (terminal, view) = (Rc::downgrade(self), Rc::downgrade(view));
		let say = self.around.say.clone();
		Owner {
			key: Box::new({
				let (terminal, view) = (terminal.clone(), view.clone());
				move |name| {
					if let Some((terminal, view)) = pair(&terminal, &view) {
						terminal.key_in(&view, name);
					}
				}
			}),
			input: Box::new({
				let (terminal, view) = (terminal.clone(), view.clone());
				move |input| {
					if let Some((terminal, view)) = pair(&terminal, &view) {
						terminal.input_in(&view, input.to_vec());
					}
				}
			}),
			paste: Box::new({
				let (terminal, view) = (terminal.clone(), view.clone());
				move || match pair(&terminal, &view) {
					Some((terminal, view)) => terminal.paste_in(&view),
					None => Box::new(|_| {}),
				}
			}),
			entered: Box::new({
				let (terminal, view) = (terminal.clone(), view.clone());
				move || {
					if let Some((terminal, view)) = pair(&terminal, &view) {
						terminal.entered(&view);
					}
				}
			}),
			chose: Box::new({
				let (terminal, view) = (terminal.clone(), view.clone());
				move || {
					if let Some((terminal, view)) = pair(&terminal, &view) {
						terminal.choose(&view.pane().id);
					}
				}
			}),
			moved: Box::new({
				let (terminal, view) = (terminal.clone(), view.clone());
				move || {
					if let Some((terminal, view)) = pair(&terminal, &view) {
						terminal.view_moved(&view);
					}
				}
			}),
			ended: Box::new(move |reason| {
				if let Some((terminal, _)) = pair(&terminal, &view) {
					terminal.view_ended(reason);
				}
			}),
			say: Box::new(move |text| say(text)),
		}
	}

	/// How each command sent through `view` went.
	fn hear_ran(self: &Rc<Self>, view: &Rc<View>) {
		let (weak, from) = (Rc::downgrade(self), Rc::downgrade(view));
		view.on_ran(Box::new(move |n, outcome| {
			if let (Some(terminal), Some(view)) = (weak.upgrade(), from.upgrade()) {
				terminal.ran(&view, n, outcome);
			}
		}));
	}

	/// The keys went into a pane, by the user or by the app: it is drawn with them.
	fn entered(&self, view: &Rc<View>) {
		let pane = view.pane().id;
		if self.focused.replace(pane.clone()) != pane {
			self.place_again();
		}
	}

	/// The user chose a pane: the keys go there from now, also if a command they typed before moves them elsewhere,
	/// and it becomes tmux's active pane, as a click does in tmux.
	fn choose(self: &Rc<Self>, pane: &str) {
		match self.early.borrow_mut().as_mut() {
			Some(early) => early.push(Early::Moved),
			None => self.computer.moved(),
		}
		*self.focused.borrow_mut() = pane.to_owned();
		self.awaiting.borrow_mut().take();
		if *self.active.borrow() != pane {
			*self.selecting.borrow_mut() = Some(pane.to_owned());
			self.select(pane);
		}
		self.place_again();
	}

	/// A key typed in `view`: read through the prefix table, or for the program.
	fn key_in(self: &Rc<Self>, view: &Rc<View>, name: &str) {
		if let Some(early) = self.early.borrow_mut().as_mut() {
			return early.push(Early::Key { view: Some(Rc::downgrade(view)), name: name.to_owned() });
		}
		if !self.key(view, name) {
			// A single character came as text; anything else by its name.
			let input = if name.chars().count() == 1 { Input::Text(name.to_owned()) } else { Input::Key(name.to_owned()) };
			view.input(&[input]);
		}
	}

	/// Text or the mouse in `view`.
	fn input_in(self: &Rc<Self>, view: &Rc<View>, input: Vec<Input>) {
		if let Some(early) = self.early.borrow_mut().as_mut() {
			return early.push(Early::Input { view: Some(Rc::downgrade(view)), input });
		}
		view.input(&input);
	}

	/// A paste in `view` takes its place at once; what to call with its text once the clipboard answered.
	fn paste_in(self: &Rc<Self>, view: &Rc<View>) -> Box<dyn FnOnce(Option<String>)> {
		if let Some(early) = self.early.borrow_mut().as_mut() {
			let text = Rc::new(RefCell::new(Pasted::Reading));
			early.push(Early::Paste { view: Some(Rc::downgrade(view)), text: text.clone() });
			return Box::new(move |read| Pasted::fill(&text, read));
		}
		view.paste()
	}

	/// The prefix table is known, or cannot be read: what was done before goes now, in order, by the same path as typing.
	fn keys_known(self: &Rc<Self>) {
		let Some(early) = self.early.borrow_mut().take() else { return };
		let told = Cell::new(false);
		// What was done in the terminal while it was on its way goes to its pane with the keys.
		let view_of = |view: early::In| {
			let found = match view {
				Some(view) => view.upgrade().filter(|view| self.parts.borrow().iter().any(|part| Rc::ptr_eq(&part.view, view))),
				None => self.focused_view(),
			};
			if found.is_none() && !told.replace(true) {
				(self.around.say)("That pane closed, so what you typed for it was not sent.".into());
			}
			found
		};
		for done in early {
			match done {
				Early::Key { view, name } => {
					if let Some(view) = view_of(view) {
						self.key_in(&view, &name);
					}
				}
				Early::Input { view, input } => {
					if let Some(view) = view_of(view) {
						view.input(&input);
					}
				}
				Early::Paste { view, text } => {
					if let Some(view) = view_of(view) {
						Pasted::send(&text, view.paste());
					}
				}
				Early::Moved => self.computer.moved(),
			}
		}
		// The user went to another part meanwhile: nothing typed there follows a command typed here.
		if self.area.focus_child().is_none() {
			self.computer.moved();
		}
	}

	fn focused_view(&self) -> Option<Rc<View>> {
		let focused = self.focused.borrow().clone();
		self.parts.borrow().iter().find(|part| part.pane().id == focused).map(|part| part.view.clone())
	}

	/// How command `n`, sent through `view`, went. One tmux did not run is said, with its key; what came behind it went
	/// nowhere, as the computer tells. One that ran moves the keys where tmux has them, unless the user chose a pane
	/// since, or typed a newer command that decides where they go.
	fn ran(self: &Rc<Self>, view: &Rc<View>, n: u64, outcome: Result<Keys, String>) {
		let key = self.keys_of.borrow_mut().remove(&n);
		let keys = match outcome {
			Err(why) => {
				(self.around.say)(key.map_or_else(|| why.clone(), |key| format!("{key}: {why}")));
				let computer = Rc::downgrade(&self.computer);
				glib::timeout_add_local_once(NOTICED, move || {
					if let Some(computer) = computer.upgrade() {
						computer.shown(n);
					}
				});
				return;
			}
			Ok(keys) if self.computer.is_newest(n) && self.computer.follows(&view.name()) => keys,
			Ok(_) => return,
		};
		if keys.terminal != *self.id.borrow() {
			// Another window has the keys now, as one the command opened: it opens here once the list has it.
			let read = self.computer.read_terminals();
			let weak = Rc::downgrade(self);
			glib::spawn_future_local(async move {
				read.await;
				if let Some(terminal) = weak.upgrade().filter(|terminal| !terminal.closed.get() && terminal.computer.is_newest(n)) {
					(terminal.around.open)(&terminal, keys.terminal, Some((n, keys.pane)));
				}
			});
			return;
		}
		*self.awaiting.borrow_mut() = Some((n, keys.pane));
		let last = self.last.borrow().clone();
		self.update(&last);
		if self.awaiting.borrow().is_some() {
			// The pane is new: the list names it once it is read anew.
			glib::spawn_future_local(self.computer.read_terminals());
		}
	}

	/// The view's pane ended, and it shows the pane tmux made active now. A part that showed that pane already keeps
	/// it; the keys go with the pane either way.
	fn view_moved(self: &Rc<Self>, view: &Rc<View>) {
		let pane = view.pane();
		let had_keys = self.area.focus_child().is_some();
		{
			let mut parts = self.parts.borrow_mut();
			let twin = parts.iter().any(|part| !Rc::ptr_eq(&part.view, view) && part.pane() == pane);
			if twin && let Some(at) = parts.iter().position(|part| Rc::ptr_eq(&part.view, view)) {
				let part = parts.remove(at);
				part.view.close();
				part.widget.unparent();
			}
		}
		let shows = |id: &str| self.parts.borrow().iter().any(|part| part.pane().id == id);
		if !shows(&self.focused.borrow()) {
			*self.focused.borrow_mut() = pane.id.clone();
		}
		if !shows(&self.sizing.borrow()) {
			*self.sizing.borrow_mut() = pane.id.clone();
			if let Some(part) = self.parts.borrow().iter().find(|part| part.pane() == pane) {
				part.view.take_size();
			}
		}
		self.place_again();
		if had_keys {
			self.focus();
		}
	}

	/// A view ended: with its window, or before it showed, as its pane ran another program by then.
	fn view_ended(self: &Rc<Self>, reason: &str) {
		if reason == "closed" {
			self.window_ended();
		} else {
			glib::spawn_future_local(self.computer.read_terminals());
		}
	}

	/// A pane as it is shown: its id and the process it runs.
	fn shown(&self, pane: &str) -> Option<PaneRef> {
		self.parts.borrow().iter().find(|part| part.pane().id == pane).map(Part::pane)
	}

	/// Going into a pane makes it tmux's active pane, as a click does in tmux; the keys go there already.
	fn select(self: &Rc<Self>, pane: &str) {
		let Some(pane) = self.shown(pane) else { return };
		let call = self.computer.ask::<Value>(&Request::Terminal(TerminalAct::Command { pane, command: "select-pane".into() }));
		let weak = Rc::downgrade(self);
		glib::spawn_future_local(async move {
			let answer = call.await;
			let Some(view) = weak.upgrade() else { return };
			if let Err(failure) = answer {
				view.selecting.borrow_mut().take();
				(view.around.say)(failure.to_string());
			}
		});
	}

	fn part_widget(&self, pane: &str) -> Option<PaneWidget> {
		self.parts.borrow().iter().find(|part| part.pane().id == pane).map(|part| part.widget.clone())
	}

	/// A key typed in `view`, read through the prefix table: true when the table gave it a meaning.
	fn key(self: &Rc<Self>, view: &Rc<View>, name: &str) -> bool {
		let Some(bindings) = self.computer.bindings(&self.last.borrow().server) else { return false };
		// A key puts away the panel of all keys; Escape does only that.
		if self.prefix.get().is_none() && self.panel.is_visible() {
			self.panel.set_visible(false);
			if name == "Escape" {
				return true;
			}
		}
		let now = Instant::now();
		let repeating = self.repeat_until.get().is_some_and(|until| now < until);
		if self.prefix.take().is_some() || repeating {
			self.repeat_until.set(None);
			self.panel.set_visible(false);
			let Some(binding) = bindings.find(name) else {
				if repeating {
					return false;
				}
				// The prefix twice, where the table does not say otherwise, sends it on.
				if bindings.is_prefix(name) {
					view.input(&[Input::Key(name.to_owned())]);
				}
				return true;
			};
			if repeating && !binding.repeat {
				return false;
			}
			if binding.repeat {
				self.repeat_until.set(Some(now + Duration::from_millis(bindings.repeat_time.max(1))));
			}
			self.run(view, &binding.command, name, &bindings.prefix);
			return true;
		}
		if bindings.is_prefix(name) {
			self.prefix.set(Some(now));
			// The keys show after a moment, so that a fast hand never sees them.
			let weak = Rc::downgrade(self);
			glib::timeout_add_local_once(Duration::from_millis(500), move || {
				if let Some(view) = weak.upgrade().filter(|view| view.prefix.get() == Some(now)) {
					view.show_keys(false);
				}
			});
			return true;
		}
		false
	}

	/// What a key of the table does, typed in `view`.
	fn run(self: &Rc<Self>, view: &Rc<View>, command: &str, key: &str, prefix: &str) {
		let pane = view.pane();
		match action(command) {
			// tmux runs it in the stream: what is typed after it goes where tmux has the keys then.
			Action::Tmux(command) | Action::NewWindow(command) => {
				if let Some(n) = view.command(&command) {
					self.keys_of.borrow_mut().insert(n, key.to_owned());
				}
			}
			Action::Window(step) => self.window(step),
			Action::Pane(step @ (PaneStep::Next | PaneStep::Previous)) => {
				let panes: Vec<String> = self.last.borrow().panes.iter().map(|pane| pane.id.clone()).collect();
				let count = panes.len();
				let at = panes.iter().position(|other| *other == pane.id).unwrap_or(0);
				let target = &panes[if step == PaneStep::Next { (at + 1) % count } else { (at + count - 1) % count }];
				self.choose(target);
				if let Some(widget) = self.part_widget(target) {
					widget.grab_focus();
				}
			}
			// tmux goes there, and what is typed after it goes where tmux has the keys then; and tmux zooms.
			Action::Pane(PaneStep::Side(_) | PaneStep::Last) | Action::Zoom => {
				if let Some(n) = view.command(command) {
					self.keys_of.borrow_mut().insert(n, key.to_owned());
				}
			}
			Action::Sidebar | Action::Find => (self.around.sidebar)(),
			Action::Rename => self.rename(),
			Action::ClosePane => self.end(&pane, Closing::Pane, key),
			Action::CloseOthers => self.end(&pane, Closing::Others, key),
			Action::CloseWindow => self.end(&pane, Closing::Window, key),
			Action::Respawn(command) => self.end(&pane, Closing::Respawn(command), key),
			Action::Ending(command) => self.end(&pane, Closing::AsWritten(command), key),
			Action::NeedsTmux(needs) => (self.around.say)(format!("{key}: only tmux itself can do this. {}", needs.reason())),
			Action::CopyMode => {
				if let Some(widget) = self.part_widget(&pane.id) {
					widget.copy_mode();
				}
			}
			Action::SendPrefix => view.input(&[Input::Key(prefix.to_owned())]),
			Action::Keys => self.show_keys(true),
		}
	}

	/// Next, previous and numbered windows go by the numbers of this tmux session, as the hand knows them. The user
	/// chose it: what is typed now goes to its pane with the keys.
	fn window(self: &Rc<Self>, step: WindowStep) {
		let last = self.last.borrow().clone();
		let mut windows: Vec<Terminal> = self.computer.terminals().into_iter().filter(|terminal| terminal.is_beside(&last)).collect();
		windows.sort_by_key(|terminal| terminal.index);
		let id = self.id.borrow().clone();
		let at = windows.iter().position(|terminal| terminal.id == id).unwrap_or(0);
		let target = match step {
			WindowStep::Next => windows.get((at + 1) % windows.len().max(1)),
			WindowStep::Previous => windows.get((at + windows.len().max(1) - 1) % windows.len().max(1)),
			WindowStep::Last => {
				let mut others: Vec<&Terminal> = windows.iter().filter(|terminal| terminal.id != id).collect();
				others.sort_by(|a, b| b.active_at.total_cmp(&a.active_at));
				others.first().copied()
			}
			WindowStep::Number(number) => windows.iter().find(|terminal| terminal.index == number),
		};
		match target {
			Some(terminal) if terminal.id != id => {
				self.computer.moved();
				(self.around.open)(self, terminal.id.clone(), None);
			}
			Some(_) => {}
			None => (self.around.say)("No window has that number.".into()),
		}
	}

	fn rename(&self) {
		let id = self.id.borrow().clone();
		let terminal = self.computer.terminals().into_iter().find(|terminal| terminal.id == id);
		let entry = gtk::Entry::builder().text(terminal.as_ref().and_then(|terminal| terminal.name.clone()).unwrap_or_default()).activates_default(true).build();
		let alert = adw::AlertDialog::builder().heading("Rename the terminal").extra_child(&entry).default_response("rename").close_response("cancel").build();
		alert.add_responses(&[("cancel", "Cancel"), ("rename", "Rename")]);
		alert.set_response_appearance("rename", adw::ResponseAppearance::Suggested);
		let computer = self.computer.clone();
		let say = self.around.say.clone();
		let written = entry.clone();
		alert.connect_response(None, move |_, response| {
			let name = written.text().trim().to_owned();
			if response != "rename" || name.is_empty() {
				return;
			}
			let call = computer.ask::<Value>(&Request::Terminal(TerminalAct::Rename { terminal: id.clone(), name }));
			let say = say.clone();
			glib::spawn_future_local(async move {
				if let Err(failure) = call.await {
					say(failure.to_string());
				}
			});
		});
		alert.present(Some(&self.root));
		entry.grab_focus();
	}

	/// Ends what the user asked about, once they said so: exactly the panes they saw, each with the program it ran
	/// then. The computer compares both in the same tmux command that ends them.
	fn end(&self, pane: &PaneRef, closing: Closing, key: &str) {
		let shown: Vec<PaneRef> = self.parts.borrow().iter().map(|part| part.pane()).collect();
		let pane = pane.clone();
		let others: Vec<PaneRef> = shown.iter().filter(|other| **other != pane).cloned().collect();
		let id = self.id.borrow().clone();
		let (heading, body, requests): (&str, &str, Vec<Request>) = match closing {
			Closing::Window => ("Close this terminal?", "What runs in it ends.", vec![Request::Terminal(TerminalAct::Close { terminal: id, panes: shown })]),
			Closing::Pane if others.is_empty() => ("Close this terminal?", "What runs in it ends.", vec![Request::Terminal(TerminalAct::Close { terminal: id, panes: shown })]),
			Closing::Pane => ("Close this pane?", "What runs in the pane ends.", vec![Request::Terminal(TerminalAct::Command { pane, command: "kill-pane".into() })]),
			Closing::Others if others.is_empty() => {
				(self.around.say)(format!("{key}: This pane is the only one."));
				return;
			}
			// One command on the pane that stays: the computer runs it only while that pane runs what was shown, so the
			// others are never closed for a pane that is gone.
			Closing::Others => ("Close the other panes?", "What runs in them ends. This pane stays.", vec![Request::Terminal(TerminalAct::Command { pane, command: "kill-pane -a".into() })]),
			Closing::Respawn(command) => ("Start this pane again?", "What runs in it now ends.", vec![Request::Terminal(TerminalAct::Command { pane, command })]),
			Closing::AsWritten(command) => {
				let heading = format!("Run “{command}”?");
				return self.confirm(&heading, "It may end what runs in other panes or windows.", "Run", vec![Request::Terminal(TerminalAct::Command { pane, command })]);
			}
		};
		self.confirm(heading, body, if heading.starts_with("Start") { "Start again" } else { "Close" }, requests);
	}

	/// Asks, and then does exactly what was asked about.
	fn confirm(&self, heading: &str, body: &str, yes: &str, requests: Vec<Request>) {
		let alert = adw::AlertDialog::builder().heading(heading).body(body).default_response("cancel").close_response("cancel").build();
		alert.add_responses(&[("cancel", "Cancel"), ("yes", yes)]);
		alert.set_response_appearance("yes", adw::ResponseAppearance::Destructive);
		let computer = self.computer.clone();
		let say = self.around.say.clone();
		alert.connect_response(None, move |_, response| {
			if response != "yes" {
				return;
			}
			for request in &requests {
				let call = computer.ask::<Value>(request);
				let say = say.clone();
				glib::spawn_future_local(async move {
					if let Err(failure) = call.await {
						say(failure.to_string());
					}
				});
			}
		});
		alert.present(Some(&self.root));
	}

	/// The user's keys after the prefix, in the words and order of Home; `all` lists every key of the table.
	fn show_keys(&self, all: bool) {
		while let Some(child) = self.panel.first_child() {
			self.panel.remove(&child);
		}
		let Some(bindings) = self.computer.bindings(&self.last.borrow().server) else { return };
		let head = gtk::Box::new(gtk::Orientation::Horizontal, 12);
		head.append(&line_label(&bindings.prefix, &["prefix"]));
		let title = line_label("your tmux keys", &["quiet"]);
		title.set_hexpand(true);
		head.append(&title);
		if let Some(key) = bindings.all_keys().filter(|_| !all) {
			head.append(&line_label(&format!("{key}  all of them"), &["quiet"]));
		}
		self.panel.append(&head);
		let grid = gtk::Grid::builder().column_spacing(14).row_spacing(3).build();
		if all {
			// Every key of the table, with its command as tmux has it.
			for (row, binding) in bindings.keys.iter().enumerate() {
				let key = line_label(plain_key(&binding.key), &["key"]);
				key.set_xalign(1.0);
				grid.attach(&key, 0, row as i32, 1, 1);
				let command = gtk::Label::builder().label(&binding.command).xalign(0.0).wrap(true).wrap_mode(gtk::pango::WrapMode::WordChar).max_width_chars(64).build();
				grid.attach(&command, 1, row as i32, 1, 1);
			}
			let scroller = gtk::ScrolledWindow::builder().child(&grid).hscrollbar_policy(gtk::PolicyType::Never).min_content_height(420).propagate_natural_width(true).build();
			self.panel.append(&scroller);
		} else {
			let lines: Vec<(String, String)> = panel(&bindings, false).into_iter().map(|(keys, words)| (keys.join(" "), words)).collect();
			let height = lines.len().div_ceil(2).max(1) as i32;
			for (index, (keys, words)) in lines.iter().enumerate() {
				let (column, row) = (index as i32 / height * 2, index as i32 % height);
				let key = line_label(keys, &["key"]);
				key.set_xalign(1.0);
				grid.attach(&key, column, row, 1, 1);
				let words = line_label(words, &[]);
				words.set_margin_end(18);
				grid.attach(&words, column + 1, row, 1, 1);
			}
			self.panel.append(&grid);
		}
		self.panel.append(&line_label(&format!("Without {}", bindings.prefix), &["prefix"]));
		let without = gtk::Grid::builder().column_spacing(14).row_spacing(3).build();
		for (row, (keys, words)) in [("Ctrl+Shift+K", "find anything"), ("Ctrl+Alt+←↑↓→", "go to a part"), ("Ctrl+Shift+J", "the conversation of this session")].into_iter().enumerate() {
			let key = line_label(keys, &["key"]);
			key.set_xalign(1.0);
			without.attach(&key, 0, row as i32, 1, 1);
			without.attach(&line_label(words, &[]), 1, row as i32, 1, 1);
		}
		self.panel.append(&without);
		self.panel.set_visible(true);
	}
}

impl PaneWidget {
	/// tmux's copy mode, as the app has it: the history is scrolled with the keys, and selected with the mouse.
	pub fn copy_mode(&self) {
		let rows = self.state().view.screen.borrow().rows as i64;
		self.scroll_by(-(rows / 2));
	}
}
