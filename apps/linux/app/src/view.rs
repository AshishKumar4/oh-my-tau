//! One pane's screen, kept from the steps the computer sends, each acknowledged once it is applied. A view is opened
//! again under a new name after a lost connection, and its history is asked for as it is scrolled to. What the user
//! does in it goes into the computer's one stream; the computer says where it went.

use std::cell::{Cell, RefCell};
use std::ops::Range;
use std::rc::{Rc, Weak};

use gtk::glib::{self, ControlFlow};
use omoi_core::hub::{PaneRef, Request};
use omoi_core::screen::{History, News, Screen, Step};
use omoi_core::wire::{self, Input, Keys};

use crate::computer::Computer;
use crate::observers::Observers;

pub struct View {
	computer: Weak<Computer>,
	/// The name of the view on the wire; new after each lost connection.
	name: RefCell<String>,
	/// The pane it shows: the one it opened on, or the one tmux made active after that one ended.
	pane: RefCell<PaneRef>,
	pub screen: RefCell<Screen>,
	/// The size it asks for, and whether it gives the window that size.
	size: Cell<(usize, usize)>,
	sizes: Cell<bool>,
	ended: RefCell<Option<String>>,
	/// History lines asked for and not answered yet.
	asking: RefCell<Option<Range<i64>>>,
	/// It is open on the connection there is now.
	opened: Cell<bool>,
	/// The connection was lost, or was not there yet: it takes no keys until its screen is back.
	stalled: Cell<bool>,
	/// The user heard that what they typed did not go.
	told: Cell<bool>,
	say: RefCell<Option<Box<dyn Fn(String)>>>,
	/// Who hears how a command sent through it went.
	ran: RefCell<Option<Box<dyn Fn(u64, Result<Keys, String>)>>>,
	changed: Observers<News>,
}

impl View {
	pub fn open(computer: &Rc<Computer>, pane: PaneRef, size: (usize, usize), sizes: bool) -> Rc<View> {
		let view = Rc::new(View {
			computer: Rc::downgrade(computer),
			name: RefCell::new(String::new()),
			pane: RefCell::new(pane),
			screen: RefCell::new(Screen::new()),
			size: Cell::new(size),
			sizes: Cell::new(sizes),
			ended: RefCell::new(None),
			asking: RefCell::new(None),
			opened: Cell::new(false),
			stalled: Cell::new(false),
			told: Cell::new(false),
			say: RefCell::new(None),
			ran: RefCell::new(None),
			changed: Observers::default(),
		});
		view.start();
		view
	}

	/// Opens it on the wire, under a name of its own.
	pub(crate) fn start(self: &Rc<Self>) {
		let Some(computer) = self.computer.upgrade() else { return };
		*self.screen.borrow_mut() = Screen::new();
		*self.ended.borrow_mut() = None;
		self.told.set(false);
		let name = computer.view_name(self);
		let (columns, rows) = self.size.get();
		let pane = self.pane();
		self.opened.set(computer.send(wire::view_open(&name, &pane.id, pane.pid, columns, rows, self.sizes.get())));
		*self.name.borrow_mut() = name;
		if !self.opened.get() {
			self.stall();
		}
	}

	/// It takes no keys, and says so, until its screen is back.
	fn stall(&self) {
		if !self.stalled.replace(true) {
			self.changed.emit(&News::default());
		}
	}

	pub fn pane(&self) -> PaneRef {
		self.pane.borrow().clone()
	}

	pub fn computer_name(&self) -> String {
		self.computer.upgrade().map(|computer| computer.name()).unwrap_or_default()
	}

	/// The screen is not the one of the program now, and no key goes to it: the connection is lost or comes back.
	pub fn is_stalled(&self) -> bool {
		self.stalled.get()
	}

	/// Where it tells the user what became of what they typed.
	pub fn on_problem(&self, say: Box<dyn Fn(String)>) {
		*self.say.borrow_mut() = Some(say);
	}

	fn say(&self, text: String) {
		if let Some(say) = self.say.borrow().as_ref() {
			say(text);
		}
	}

	/// Where it tells how a command sent through it went.
	pub fn on_ran(&self, ran: Box<dyn Fn(u64, Result<Keys, String>)>) {
		*self.ran.borrow_mut() = Some(ran);
	}

	pub(crate) fn ran(&self, n: u64, outcome: Result<Keys, String>) {
		if let Some(ran) = self.ran.borrow().as_ref() {
			ran(n, outcome);
		}
	}

	/// The connection is lost; it is opened again on the next.
	pub(crate) fn disconnected(&self) {
		self.opened.set(false);
		self.stall();
	}

	pub fn name(&self) -> String {
		self.name.borrow().clone()
	}

	pub fn listen(&self, listener: impl Fn(&News) -> ControlFlow + 'static) {
		self.changed.listen(listener);
	}

	pub fn ended(&self) -> Option<String> {
		self.ended.borrow().clone()
	}

	/// One step: applied, acknowledged, and told to who draws it.
	pub(crate) fn step(self: &Rc<Self>, step: Step) {
		self.stalled.set(false);
		let n = step.n;
		let news = self.screen.borrow_mut().apply(step);
		// The computer heard nothing back from it for long, as from an app that slept, and ended it: it opens again, and
		// takes no keys until its screen is back. What was typed into the old one is not sent again.
		if news.end.as_deref() == Some("stalled") {
			if let Some(computer) = self.computer.upgrade() {
				computer.forget_view(&self.name());
			}
			self.start();
			self.stall();
			return;
		}
		if let Some(computer) = self.computer.upgrade()
			&& news.end.is_none() {
				computer.send(wire::view_ack(&self.name(), n));
			}
		if let Some(reason) = &news.end {
			*self.ended.borrow_mut() = Some(reason.clone());
		}
		if let Some(pane) = &news.pane {
			*self.pane.borrow_mut() = pane.clone();
		}
		if news.lost {
			self.say("Some keys you typed went nowhere and were not sent.".into());
		}
		self.changed.emit(&news);
	}

	/// What the user typed, in order. A screen that is not back after a lost connection takes nothing: keys that reach
	/// a program late can do harm. One that ended says so.
	pub fn input(&self, input: &[Input]) {
		if input.is_empty() || self.stalled.get() {
			return;
		}
		let ended = self.ended.borrow().clone();
		if let Some(reason) = ended {
			if !self.told.replace(true) {
				let why = match reason.as_str() {
					"closed" => "This pane is closed".to_owned(),
					"changed" => "Another program runs in this pane now".to_owned(),
					sentence => sentence.trim_end_matches('.').to_owned(),
				};
				self.say(format!("{why}, so what you typed was not sent."));
			}
			return;
		}
		let Some(computer) = self.computer.upgrade() else { return };
		if self.opened.get() {
			computer.type_in(&self.name(), &self.pane(), input);
		}
	}

	/// Whether it takes what the user does: its screen is there, and it did not end.
	pub fn takes_keys(&self) -> bool {
		self.opened.get() && !self.stalled.get() && self.ended.borrow().is_none()
	}

	/// A command of the user's key table, run on the pane of this view: its number, which `ran` tells of.
	pub fn command(&self, command: &str) -> Option<u64> {
		let computer = self.computer.upgrade()?;
		self.takes_keys().then(|| computer.command(&self.name(), &self.pane(), command))
	}

	/// A paste begins: its place in the stream, and what to call with its text. A view that takes no keys pastes nothing.
	pub fn paste(&self) -> Box<dyn FnOnce(Option<String>)> {
		let Some(computer) = self.computer.upgrade().filter(|_| self.takes_keys()) else { return Box::new(|_| {}) };
		let id = computer.paste(&self.name(), &self.pane());
		let computer = Rc::downgrade(&computer);
		Box::new(move |text| {
			if let Some(computer) = computer.upgrade() {
				computer.pasted(id, text);
			}
		})
	}

	/// The room changed; a view that sizes the window gives it the new size.
	pub fn resize(&self, columns: usize, rows: usize) {
		if self.size.get() == (columns, rows) {
			return;
		}
		self.size.set((columns, rows));
		if let Some(computer) = self.computer.upgrade()
			&& self.sizes.get() && !self.screen.borrow().only_looks {
				computer.send(wire::view_size(&self.name(), columns, rows));
			}
	}

	/// Takes the window's size back, as when the user goes into it.
	pub fn take_size(&self) {
		self.sizes.set(true);
		if let Some(computer) = self.computer.upgrade() {
			let (columns, rows) = self.size.get();
			computer.send(wire::view_size(&self.name(), columns, rows));
			computer.send(wire::view_sizes(&self.name()));
		}
	}

	/// Asks for the history lines between these numbers that are not known yet.
	pub fn want_lines(self: &Rc<Self>, numbers: Range<i64>) {
		let Some(missing) = self.screen.borrow().missing(numbers) else { return };
		if self.asking.borrow().is_some() {
			return;
		}
		let Some(computer) = self.computer.upgrade() else { return };
		*self.asking.borrow_mut() = Some(missing.clone());
		let call = computer.ask::<History>(&Request::Lines { v: self.name(), from: missing.start, to: missing.end });
		let view = Rc::downgrade(self);
		glib::spawn_future_local(async move {
			let answer = call.await;
			let Some(view) = view.upgrade() else { return };
			view.asking.borrow_mut().take();
			if let Ok(history) = answer {
				view.screen.borrow_mut().add_history(history);
				view.changed.emit(&News { history: true, ..News::default() });
			}
		});
	}

	/// It closes once what was sent to it went out: a paste still read before it goes first.
	pub fn close(&self) {
		if let Some(computer) = self.computer.upgrade() {
			computer.close_view(&self.name());
			computer.forget_view(&self.name());
		}
	}
}
