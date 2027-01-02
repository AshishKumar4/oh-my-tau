//! The window: the sidebar at the left, always there, full or as tiles, and the parts beside it. Below a width a
//! phone would have, the full sidebar covers the parts while it is open.

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

use adw::prelude::*;
use gtk::glib::{self, ControlFlow};
use gtk::{gdk, gio};
use omoi_core::list::Section;

use crate::computer::{Change, Computer};
use crate::deck::{Deck, Part};
use crate::look;
use crate::settings::Settings;
use crate::closing::Closing;
use crate::new::Kind;
use crate::sidebar::{Act, Entry, OnAct, OnName, Sidebar};
use crate::{accounts, new, palette, prefs};

pub struct Window {
	pub window: adw::ApplicationWindow,
	split: adw::OverlaySplitView,
	sidebar: Rc<Sidebar>,
	deck: Rc<Deck>,
	closing: Rc<Closing>,
	toasts: adw::ToastOverlay,
	/// The computers, in the order the owner gave them; the owner can change them while the app runs.
	computers: RefCell<Vec<Rc<Computer>>>,
	settings: Rc<RefCell<Settings>>,
	/// When the usage was last asked for.
	usage_at: std::cell::Cell<Option<std::time::Instant>>,
	/// The owner chose to quit although something they wrote is not kept.
	leaving: std::cell::Cell<bool>,
	/// Sessions started from here; only the newest is waited for.
	starts: std::cell::Cell<u64>,
	/// The desktop's notifications that stand, by entry, with the time of the answer each is of.
	standing: RefCell<HashMap<String, f64>>,
}

/// The keys of the app, as in the contract's table for Linux.
pub const KEYS: &[(&str, &[&str])] = &[
	("win.new-session", &["<Control><Shift>n"]),
	("win.new-terminal", &["<Control><Shift>t"]),
	("win.switch", &["<Control><Shift>j"]),
	("win.find", &["<Control><Shift>k"]),
	("win.next-entry", &["<Control>Page_Down"]),
	("win.previous-entry", &["<Control>Page_Up"]),
	("win.next-attention", &["<Control><Shift>u"]),
	("win.split-right", &["<Control><Shift>d"]),
	("win.split-down", &["<Control><Shift>e"]),
	("win.focus-left", &["<Control><Alt>Left"]),
	("win.focus-right", &["<Control><Alt>Right"]),
	("win.focus-up", &["<Control><Alt>Up"]),
	("win.focus-down", &["<Control><Alt>Down"]),
	("win.only", &["<Control><Shift>Return"]),
	("win.close-part", &["<Control><Shift>w"]),
	("win.files", &["<Control><Shift>o"]),
	("app.preferences", &["<Control>comma"]),
	("app.shortcuts", &["<Control>question"]),
	("app.quit", &["<Control>q"]),
];

impl Window {
	pub fn new(app: &adw::Application, computers: Vec<Rc<Computer>>, settings: Rc<RefCell<Settings>>) -> Rc<Window> {
		let toasts = adw::ToastOverlay::new();
		let toaster: Rc<dyn Fn(String)> = {
			let toasts = toasts.clone();
			Rc::new(move |text: String| toasts.add_toast(adw::Toast::builder().title(glib::markup_escape_text(&text)).timeout(6).build()))
		};
		let deck = Deck::new(settings.borrow().detail, toaster.clone());
		let split = adw::OverlaySplitView::builder().min_sidebar_width(270.0).max_sidebar_width(340.0).sidebar_width_fraction(0.24).build();
		let window = adw::ApplicationWindow::builder().application(app).title("Omoi").default_width(1320).default_height(860).build();
		window.add_css_class("omoi");
		let window_holder: Rc<RefCell<Option<std::rc::Weak<Window>>>> = Rc::default();
		let on_act: OnAct = {
			let holder = window_holder.clone();
			Rc::new(move |entry: &Entry, act: Act| {
				if let Some(window) = holder.borrow().as_ref().and_then(std::rc::Weak::upgrade) {
					window.act(entry, act);
				}
			})
		};
		let on_usage: Rc<dyn Fn()> = {
			let holder = window_holder.clone();
			Rc::new(move || {
				if let Some(window) = holder.borrow().as_ref().and_then(std::rc::Weak::upgrade) {
					window.show_usage();
				}
			})
		};
		let on_new: Rc<dyn Fn()> = {
			let holder = window_holder.clone();
			Rc::new(move || {
				if let Some(window) = holder.borrow().as_ref().and_then(std::rc::Weak::upgrade) {
					window.show_new(Kind::Session);
				}
			})
		};
		let show_full: Rc<dyn Fn()> = {
			let split = split.clone();
			Rc::new(move || split.set_show_sidebar(true))
		};
		let on_name: OnName = {
			let holder = window_holder.clone();
			Rc::new(move |entry, name| {
				if let Some(window) = holder.borrow().as_ref().and_then(std::rc::Weak::upgrade) {
					window.name(entry, name);
				}
			})
		};
		let sidebar = Sidebar::new(on_act, on_name, on_new, on_usage, show_full);
		let closing = Closing::new(&toasts, &sidebar);
		let content = gtk::Box::new(gtk::Orientation::Horizontal, 0);
		content.append(&sidebar.slim);
		content.append(&deck.root);
		split.set_sidebar(Some(&sidebar.root));
		split.set_content(Some(&content));
		toasts.set_child(Some(&split));
		window.set_content(Some(&toasts));
		window.set_size_request(360, 300);
		let narrow = adw::Breakpoint::new(adw::BreakpointCondition::parse("max-width: 760sp").expect("a breakpoint"));
		narrow.add_setter(&split, "collapsed", Some(&true.to_value()));
		window.add_breakpoint(narrow);

		let this = Rc::new(Window { window, split, sidebar, deck, closing, toasts, computers: RefCell::new(computers.clone()), settings, usage_at: std::cell::Cell::new(None), leaving: std::cell::Cell::new(false), starts: std::cell::Cell::new(0), standing: RefCell::default() });
		*window_holder.borrow_mut() = Some(Rc::downgrade(&this));
		this.sidebar.set_computers(&computers);
		for computer in &computers {
			this.watch(computer);
		}
		let sidebar = Rc::downgrade(&this.sidebar);
		let shows = Rc::downgrade(&this);
		let listed = Rc::downgrade(&this.sidebar);
		let opens = Rc::downgrade(&this);
		this.deck.set_window(crate::deck::Window {
			focused: Rc::new(move |key| {
				if let Some(sidebar) = sidebar.upgrade() {
					sidebar.set_open(key);
				}
				if let Some(window) = opens.upgrade() {
					window.read_and_tell();
				}
			}),
			show_sidebar: Rc::new(move || {
				if let Some(window) = shows.upgrade() {
					window.split.set_show_sidebar(true);
					window.sidebar.focus();
				}
			}),
			entry: Rc::new(move |key| listed.upgrade()?.entries().into_iter().find(|entry| entry.key() == key)),
		});
		this.split.set_show_sidebar(!this.settings.borrow().slim);
		this.connect_slim();
		this.install_actions();
		this.connect_keys();
		this.connect_usage();
		this.connect_closing();
		this
	}

	/// The app ends once everything written is on disk; when something cannot be kept, the owner hears it and chooses.
	fn connect_closing(self: &Rc<Self>) {
		let weak = Rc::downgrade(self);
		self.window.connect_close_request(move |window| {
			let Some(this) = weak.upgrade() else { return glib::Propagation::Proceed };
			if this.leaving.get() {
				return glib::Propagation::Proceed;
			}
			this.closing.undo_all();
			// The window waits, without holding up the app, until everything written is on disk. It takes nothing new
			// meanwhile, so that what it waits for is all there is; staying gives the keys back where they were.
			let focused = gtk::prelude::GtkWindowExt::focus(window);
			this.split.set_sensitive(false);
			let kept: Vec<_> = this.computers().iter().map(|computer| computer.keep_all()).collect();
			let (weak, window) = (Rc::downgrade(&this), window.clone());
			glib::spawn_future_local(async move {
				let mut lost = Vec::new();
				for kept in kept {
					lost.extend(kept.await);
				}
				let Some(this) = weak.upgrade() else { return };
				if lost.is_empty() {
					this.leaving.set(true);
					window.close();
				} else {
					this.ask_to_leave(&window, &lost, focused);
				}
			});
			glib::Propagation::Stop
		});
	}

	/// Something written would be lost: the owner hears what, and chooses.
	fn ask_to_leave(self: &Rc<Self>, window: &adw::ApplicationWindow, lost: &[crate::computer::Loss], focused: Option<gtk::Widget>) {
		use crate::computer::Loss;
		let unsent: Vec<String> = lost.iter().filter_map(|loss| if let Loss::Unsent(name) = loss { Some(format!("<i>{}</i>", glib::markup_escape_text(name))) } else { None }).collect();
		let mut said = Vec::new();
		match unsent.as_slice() {
			[] => {}
			[one] => said.push(format!("Your message to {one} has not been sent, and it cannot be saved on this computer.")),
			[rest @ .., last] => said.push(format!("Your messages to {} and {last} have not been sent, and they cannot be saved on this computer.", rest.join(", "))),
		}
		for loss in lost {
			if let Loss::Unsaved(why) = loss {
				said.push(format!("What you wrote could not be saved on this computer: {}", glib::markup_escape_text(why)));
			}
		}
		let alert = adw::AlertDialog::builder()
			.heading(if unsent.len() > 1 { "Quit and lose messages?" } else { "Quit and lose a message?" })
			.body(said.join("\n\n"))
			.body_use_markup(true)
			.default_response("stay")
			.close_response("stay")
			.build();
		alert.add_responses(&[("stay", "Stay"), ("quit", "Quit anyway")]);
		alert.set_response_appearance("quit", adw::ResponseAppearance::Destructive);
		let leaving = Rc::downgrade(self);
		let target = window.clone();
		alert.connect_response(None, move |_, response| {
			let Some(this) = leaving.upgrade() else { return };
			if response == "quit" {
				this.leaving.set(true);
				target.close();
			} else {
				this.split.set_sensitive(true);
				if let Some(focused) = &focused {
					focused.grab_focus();
				}
			}
		});
		alert.present(Some(window));
	}

	/// The usage of the first computer is asked for when it comes, and when the owner comes back after a while; never
	/// by a timer.
	fn connect_usage(self: &Rc<Self>) {
		let weak = Rc::downgrade(self);
		self.window.connect_is_active_notify(move |window| {
			let Some(this) = weak.upgrade() else { return };
			let stale = this.usage_at.get().is_none_or(|at| at.elapsed() > std::time::Duration::from_secs(300));
			if window.is_active() && stale {
				this.ask_usage();
			}
		});
	}

	pub fn computers(&self) -> Vec<Rc<Computer>> {
		self.computers.borrow().clone()
	}

	fn is_first(&self, computer: &Rc<Computer>) -> bool {
		self.computers.borrow().first().is_some_and(|first| Rc::ptr_eq(first, computer))
	}

	/// The computers the owner chose now: those that stay go on as they are, new ones connect, and the ones taken away
	/// let go of their parts and their connection.
	pub fn set_computers(self: &Rc<Self>, configs: &[crate::settings::ComputerConfig]) {
		let old = self.computers();
		let next: Vec<Rc<Computer>> = configs
			.iter()
			.map(|config| {
				old.iter().find(|known| known.config == *config).cloned().unwrap_or_else(|| {
					let computer = Computer::new(config.clone());
					self.watch(&computer);
					computer.start();
					computer
				})
			})
			.collect();
		for gone in old.iter().filter(|known| !next.iter().any(|kept| Rc::ptr_eq(kept, known))) {
			self.deck.forget(gone);
			// Taken away, not only changed: what was kept of its files goes too.
			if !configs.iter().any(|config| config.id == gone.config.id) {
				crate::kept::Kept::remove(&gone.config.id);
			}
		}
		*self.computers.borrow_mut() = next.clone();
		self.sidebar.set_computers(&next);
		self.apply_look();
	}

	/// What the window follows of a computer: its lists, its theme and usage when it is the first, and why it cannot be
	/// reached, said once.
	fn watch(self: &Rc<Self>, computer: &Rc<Computer>) {
		self.sidebar.watch(computer);
		self.deck.watch(computer);
		let weak = Rc::downgrade(self);
		let me = Rc::downgrade(computer);
		let told: RefCell<Option<String>> = RefCell::default();
		let was = RefCell::new(computer.state());
		computer.listen(move |change| {
			let (Some(window), Some(computer)) = (weak.upgrade(), me.upgrade()) else { return ControlFlow::Break };
			match change {
				Change::Theme if window.is_first(&computer) => window.apply_look(),
				Change::Sessions => window.read_and_tell(),
				Change::State => {
					let now = computer.state();
					// A lost connection is told at once, also one that comes back soon.
					if *was.borrow() == crate::computer::State::Live && now == crate::computer::State::Reconnecting {
						window.toast(&format!("Connection to {} lost. Reconnecting.", computer.name()));
					}
					*was.borrow_mut() = now;
					if computer.state() == crate::computer::State::Live && window.is_first(&computer) {
						window.ask_usage();
					}
					// Each reason once, not again at every try that ends the same way; once live, anew.
					match computer.state() {
						crate::computer::State::Live => *told.borrow_mut() = None,
						crate::computer::State::Away(why) | crate::computer::State::Refused(why) if told.borrow().as_ref() != Some(&why) => {
							window.toast(&format!("{}: {}", computer.name(), why.lines().last().unwrap_or(&why)));
							*told.borrow_mut() = Some(why);
						}
						_ => {}
					}
				}
				_ => {}
			}
			ControlFlow::Continue
		});
	}

	/// What shows while the owner looks at this window is read, on every device. What else answered them is told once: here,
	/// or, while they look at something else, by the desktop, whose notification goes away once the answer is read.
	pub fn read_and_tell(self: &Rc<Self>) {
		let is_in_front = self.window.is_active();
		if is_in_front {
			let shown: Vec<String> = self.deck.shown().iter().filter_map(|part| part.key()).collect();
			for entry in self.sidebar.entries().iter().filter(|entry| shown.contains(&entry.key())) {
				if let Some(session) = &entry.row.session {
					entry.computer.look_at(session.pid);
				}
			}
		}
		let replied: Vec<Entry> = self.sidebar.entries().into_iter().filter(|entry| entry.row.section == Section::Replied).collect();
		let app = self.window.application();
		self.standing.borrow_mut().retain(|key, since| {
			let is_unread = replied.iter().any(|entry| entry.key() == *key && entry.row.since == *since);
			if let (false, Some(app)) = (is_unread, &app) {
				app.withdraw_notification(key);
			}
			is_unread
		});
		for entry in &replied {
			let Some(session_id) = entry.row.session.as_ref().and_then(|session| session.session_id.as_deref()) else { continue };
			if !entry.computer.tells(session_id, entry.row.since) {
				continue;
			}
			if is_in_front {
				self.tell_here(entry);
			} else if let Some(app) = &app {
				let notification = gio::Notification::new(&format!("{} replied", entry.row.name));
				notification.set_body(Some(&entry.row.quiet_line()));
				notification.set_default_action_and_target_value("app.open-entry", Some(&entry.key().to_variant()));
				app.send_notification(Some(&entry.key()), &notification);
				self.standing.borrow_mut().insert(entry.key(), entry.row.since);
			}
		}
	}

	fn tell_here(self: &Rc<Self>, entry: &Entry) {
		let title = format!("<b>{}</b> replied: {}", glib::markup_escape_text(&entry.row.name), glib::markup_escape_text(&entry.row.quiet_line()));
		let toast = adw::Toast::builder().title(title).button_label("Open").timeout(8).build();
		let (weak, key) = (Rc::downgrade(self), entry.key());
		toast.connect_button_clicked(move |_| {
			if let Some(window) = weak.upgrade() {
				window.open_entry(&key);
			}
		});
		self.toasts.add_toast(toast);
	}

	/// Opens what stands in the list under that key, if it still does.
	pub fn open_entry(&self, key: &str) {
		if let Some(entry) = self.sidebar.entries().iter().find(|entry| entry.key() == key) {
			self.open(entry);
		}
	}

	/// The usage of the first computer: an answer of one that is not first any more by then is dropped.
	fn ask_usage(self: &Rc<Self>) {
		self.usage_at.set(Some(std::time::Instant::now()));
		let Some(first) = self.computers.borrow().first().cloned() else { return };
		let call = first.ask::<omoi_core::accounts::Usage>(&omoi_core::hub::Request::Usage);
		let weak = Rc::downgrade(self);
		glib::spawn_future_local(async move {
			let (Ok(usage), Some(window)) = (call.await, weak.upgrade()) else { return };
			if window.is_first(&first) {
				window.sidebar.show_usage(&usage);
			}
		});
	}

	pub fn present(&self) {
		self.window.present();
	}

	fn toast(&self, text: &str) {
		self.toasts.add_toast(adw::Toast::builder().title(glib::markup_escape_text(text)).timeout(6).build());
	}

	/// The tiles stand in for the sidebar whenever it is not beside the parts.
	fn connect_slim(self: &Rc<Self>) {
		let update = {
			let weak = Rc::downgrade(self);
			move || {
				if let Some(window) = weak.upgrade() {
					let beside = window.split.shows_sidebar() && !window.split.is_collapsed();
					window.sidebar.slim.set_visible(!beside);
					window.deck.set_sidebar_beside(beside);
				}
			}
		};
		update();
		let again = update.clone();
		self.split.connect_show_sidebar_notify(move |_| again());
		self.split.connect_collapsed_notify(move |_| update());
	}

	pub fn open(&self, entry: &Entry) {
		self.deck.open(entry);
		if self.split.is_collapsed() {
			self.split.set_show_sidebar(false);
		}
	}

	fn act(self: &Rc<Self>, entry: &Entry, act: Act) {
		match act {
			Act::Open => self.open(entry),
			// One view of a conversation: two would write over each other's drafts.
			Act::Beside | Act::Below if self.deck.shows(entry) => self.open(entry),
			Act::Beside | Act::Below => {
				let part = self.deck.split(if act == Act::Beside { gtk::Orientation::Horizontal } else { gtk::Orientation::Vertical });
				self.deck.open_in(&part, entry);
			}
			Act::Terminal => {
				self.open(entry);
				if !self.deck.focused().is_terminal() {
					self.deck.switch();
				}
			}
			Act::Fork => {
				let Some(session) = entry.row.session.clone() else { return };
				let (weak, computer) = (Rc::downgrade(self), entry.computer.clone());
				let (part, showed) = (Rc::downgrade(&self.deck.focused()), self.deck.focused().key());
				glib::spawn_future_local(async move {
					let forked = computer.fork(&session).await;
					let (Some(window), Some(part)) = (weak.upgrade(), part.upgrade()) else { return };
					match forked {
						Ok(Some(started)) => window.open_started(computer, started.pid, &part, showed),
						// It goes on with the copy where it is.
						Ok(None) => {}
						Err(failure) => window.toast(&failure.to_string()),
					}
				});
			}
			Act::Stop => {
				let Some(session) = &entry.row.session else { return };
				let (weak, computer, pid) = (Rc::downgrade(self), entry.computer.clone(), session.pid);
				glib::spawn_future_local(async move {
					if let (Err(failure), Some(window)) = (computer.interrupt(pid).await, weak.upgrade()) {
						window.toast(&failure.to_string());
					}
				});
			}
			Act::Close => self.closing.close(entry),
		}
	}

	/// A row named anew: its window, and the session itself where it can take it.
	fn name(self: &Rc<Self>, entry: &Entry, name: String) {
		let (weak, entry) = (Rc::downgrade(self), entry.clone());
		glib::spawn_future_local(async move {
			if let (Err(failure), Some(window)) = (entry.computer.name_row(&entry.row, &name).await, weak.upgrade()) {
				window.toast(&format!("{} was not renamed: {failure}", entry.row.name));
			}
		});
	}

	/// What is left of every account of the computer with the keys, and the ways to change which one sessions use.
	fn show_usage(self: &Rc<Self>) {
		let Some(computer) = self.computers.borrow().get(self.focused_computer()).cloned() else { return };
		let (weak, shown) = (Rc::downgrade(self), computer.clone());
		accounts::present(&self.window, &computer, Rc::new(move |usage| {
			if let Some(window) = weak.upgrade().filter(|window| window.is_first(&shown)) {
				window.sidebar.show_usage(usage);
			}
		}));
	}

	fn toggle_sidebar(&self) {
		let show = !self.split.shows_sidebar();
		self.split.set_show_sidebar(show);
		if !self.split.is_collapsed() {
			self.settings.borrow_mut().slim = !show;
			self.settings.borrow().save();
		}
	}

	fn focused_computer(&self) -> usize {
		let focused = self.deck.focused().computer();
		focused.and_then(|computer| self.computers.borrow().iter().position(|other| Rc::ptr_eq(other, &computer))).unwrap_or(0)
	}

	/// The panel of what is new; it opens in the part that had the keys when it was asked for.
	fn show_new(self: &Rc<Self>, kind: Kind) {
		if self.computers.borrow().is_empty() {
			self.toast("Add a computer in the preferences first.");
			return self.show_preferences();
		}
		let part = self.deck.focused();
		let showed = part.key();
		let first = self.focused_computer();
		let folder = self.focused_folder().map(|(_, cwd)| cwd);
		let (weak, part) = (Rc::downgrade(self), Rc::downgrade(&part));
		new::present(&self.window, new::Asked { computers: self.computers(), first, kind, folder }, move |start| {
			let (Some(window), Some(part)) = (weak.upgrade(), part.upgrade()) else { return };
			match start.kind {
				Kind::Terminal => window.start_terminal(&part, start.computer, start.cwd),
				Kind::Session => window.start_session(&part, showed.clone(), start),
			}
		});
	}

	fn start_session(self: &Rc<Self>, part: &Rc<Part>, showed: Option<String>, start: new::Start) {
		let new::Start { computer, cwd, session_id, agent, .. } = start;
		let call = computer.ask::<omoi_core::hub::Started>(&omoi_core::hub::Request::Start { cwd, session_id, agent, fork: None });
		let (weak, part) = (Rc::downgrade(self), Rc::downgrade(part));
		glib::spawn_future_local(async move {
			let started = call.await;
			let (Some(window), Some(part)) = (weak.upgrade(), part.upgrade()) else { return };
			match started {
				Ok(started) => window.open_started(computer, started.pid, &part, showed),
				Err(failure) => window.toast(&failure.to_string()),
			}
		});
	}

	/// The folder of what the focused part shows, where a new terminal or session starts.
	fn focused_folder(&self) -> Option<(Rc<Computer>, String)> {
		let part = self.deck.focused();
		let entry = part.entry()?;
		let cwd = match (&entry.row.session, &entry.row.terminal) {
			(Some(session), _) => session.cwd.clone().unwrap_or_else(|| session.project.clone()),
			(None, Some(terminal)) => terminal.cwd.clone(),
			_ => return None,
		};
		Some((entry.computer, cwd))
	}

	/// A shell in the folder of what is open, or at home, in a tmux session of its own, in the focused part.
	pub fn new_terminal(self: &Rc<Self>) {
		let (computer, cwd) = match self.focused_folder() {
			Some(found) => found,
			None => {
				let Some(computer) = self.computers.borrow().get(self.focused_computer()).cloned() else { return };
				let Some(home) = computer.home() else {
					self.toast("Open a session or terminal first: a new terminal starts in its folder.");
					return;
				};
				(computer, home)
			}
		};
		if !computer.has_terminals() {
			self.toast(&format!("Update omp on {} to use its terminals here.", computer.name()));
			return;
		}
		self.start_terminal(&self.deck.focused(), computer, cwd);
	}

	/// Starts a terminal for a part, which keeps what is typed until it is there.
	fn start_terminal(self: &Rc<Self>, part: &Rc<Part>, computer: Rc<Computer>, cwd: String) {
		let starting = self.deck.starting(part, &computer);
		let call = computer.ask::<omoi_core::hub::StartedTerminal>(&omoi_core::hub::Request::Terminal(omoi_core::hub::TerminalAct::Start { cwd }));
		let weak = Rc::downgrade(self);
		let part = Rc::downgrade(part);
		glib::spawn_future_local(async move {
			let started = call.await;
			let Some(window) = weak.upgrade() else { return };
			let Some(part) = part.upgrade() else { return };
			match started {
				Ok(started) => {
					computer.read_terminals().await;
					window.deck.started(&part, &starting, &computer, &started.terminal.id);
				}
				Err(failure) => {
					window.toast(&failure.to_string());
					window.deck.started_not(&part, &starting);
				}
			}
		});
	}

	/// A new part beside the focused one, with a new terminal in the same folder where the computer has them.
	fn split(self: &Rc<Self>, orientation: gtk::Orientation) {
		let folder = self.focused_folder().filter(|(computer, _)| computer.has_terminals());
		let part = self.deck.split(orientation);
		if let Some((computer, cwd)) = folder {
			self.start_terminal(&part, computer, cwd);
		}
	}

	/// Opens a session that was just started, once the list has it.
	/// A session that was just started opens in the part that asked for it, once the list has it, while that part
	/// still shows what it showed then. A newer start, a lost connection, another view in that part, or a minute
	/// without the session ends the wait.
	fn open_started(self: &Rc<Self>, computer: Rc<Computer>, pid: i64, part: &Rc<Part>, showed: Option<String>) {
		let key = format!("{}/s{pid}", computer.config.id);
		self.starts.set(self.starts.get() + 1);
		let this = self.starts.get();
		let until = std::time::Instant::now() + std::time::Duration::from_secs(60);
		let part = Rc::downgrade(part);
		let opens = move |window: &Rc<Window>| -> ControlFlow {
			let Some(part) = part.upgrade() else { return ControlFlow::Break };
			if window.starts.get() != this || part.key() != showed || std::time::Instant::now() > until {
				return ControlFlow::Break;
			}
			// Listed a moment before it takes messages: opened then, the keys would go elsewhere.
			let started = window.sidebar.entries().into_iter().find(|entry| entry.key() == key);
			match started.filter(|entry| entry.row.session.as_ref().is_some_and(|session| session.controllable)) {
				Some(entry) => {
					window.deck.open_in(&part, &entry);
					ControlFlow::Break
				}
				None => ControlFlow::Continue,
			}
		};
		if opens(self) == ControlFlow::Break {
			return;
		}
		let weak = Rc::downgrade(self);
		let me = Rc::downgrade(&computer);
		let listening = computer.listen(move |change| {
			let (Some(window), Some(computer)) = (weak.upgrade(), me.upgrade()) else { return ControlFlow::Break };
			match change {
				Change::State if computer.state() != crate::computer::State::Live => ControlFlow::Break,
				Change::Sessions => opens(&window),
				_ => ControlFlow::Continue,
			}
		});
		// At the deadline it ends, also when nothing happens on the computer that would tell it to.
		let me = Rc::downgrade(&computer);
		glib::timeout_add_local_once(until.saturating_duration_since(std::time::Instant::now()), move || {
			if let Some(computer) = me.upgrade() {
				computer.stop_listening(&listening);
			}
		});
	}

	fn find(self: &Rc<Self>) {
		let weak = Rc::downgrade(self);
		let open: Rc<dyn Fn(&Entry)> = Rc::new(move |entry| {
			if let Some(window) = weak.upgrade() {
				window.open(entry);
			}
		});
		let weak = Rc::downgrade(self);
		let new: Rc<dyn Fn()> = Rc::new(move || {
			if let Some(window) = weak.upgrade() {
				window.show_new(Kind::Session);
			}
		});
		palette::present(&self.window, self.sidebar.entries(), vec![("New session or terminal".to_owned(), new)], open);
	}

	/// The entry `by` places after the one open, or the first.
	fn step_entry(&self, by: isize) {
		let entries = self.sidebar.entries();
		if entries.is_empty() {
			return;
		}
		let open = self.deck.focused().key();
		let at = open.and_then(|key| entries.iter().position(|entry| entry.key() == key));
		let next = match at {
			Some(at) => (at as isize + by).rem_euclid(entries.len() as isize) as usize,
			None => 0,
		};
		self.open(&entries[next]);
	}

	fn next_attention(&self) {
		let entries = self.sidebar.entries();
		let open = self.deck.focused().key();
		let at = open.and_then(|key| entries.iter().position(|entry| entry.key() == key)).map_or(0, |at| at + 1);
		let found = entries.iter().skip(at).chain(entries.iter().take(at)).find(|entry| entry.needs_you()).cloned();
		match found {
			Some(entry) => self.open(&entry),
			None => self.toast("Nothing needs you now."),
		}
	}

	fn install_actions(self: &Rc<Self>) {
		let actions: Vec<(&str, Box<dyn Fn(&Rc<Window>)>)> = vec![
			("new-session", Box::new(|window: &Rc<Window>| window.show_new(Kind::Session))),
			("usage", Box::new(|window: &Rc<Window>| window.show_usage())),
			("find", Box::new(|window: &Rc<Window>| window.find())),
			("new-terminal", Box::new(|window: &Rc<Window>| window.new_terminal())),
			("switch", Box::new(|window: &Rc<Window>| window.deck.switch())),
			("next-entry", Box::new(|window: &Rc<Window>| window.step_entry(1))),
			("previous-entry", Box::new(|window: &Rc<Window>| window.step_entry(-1))),
			("next-attention", Box::new(|window: &Rc<Window>| window.next_attention())),
			("split-right", Box::new(|window: &Rc<Window>| window.split(gtk::Orientation::Horizontal))),
			("split-down", Box::new(|window: &Rc<Window>| window.split(gtk::Orientation::Vertical))),
			("focus-left", Box::new(|window: &Rc<Window>| window.deck.focus_toward(-1, 0))),
			("focus-right", Box::new(|window: &Rc<Window>| window.deck.focus_toward(1, 0))),
			("focus-up", Box::new(|window: &Rc<Window>| window.deck.focus_toward(0, -1))),
			("focus-down", Box::new(|window: &Rc<Window>| window.deck.focus_toward(0, 1))),
			("only", Box::new(|window: &Rc<Window>| window.deck.toggle_zoom())),
			("close-part", Box::new(|window: &Rc<Window>| window.deck.close_focused())),
			("sidebar", Box::new(|window: &Rc<Window>| window.toggle_sidebar())),
			("files", Box::new(|window: &Rc<Window>| window.deck.open_folder_of(&window.deck.focused()))),
		];
		for (name, run) in actions {
			let action = gio::SimpleAction::new(name, None);
			let weak = Rc::downgrade(self);
			action.connect_activate(move |_, _| {
				if let Some(window) = weak.upgrade() {
					run(&window);
				}
			});
			self.window.add_action(&action);
		}
	}

	/// Keys that a terminal keeps for its program, and so are the app's only outside one: Ctrl+B and Ctrl+K.
	fn connect_keys(self: &Rc<Self>) {
		let keys = gtk::EventControllerKey::new();
		keys.set_propagation_phase(gtk::PropagationPhase::Capture);
		let weak = Rc::downgrade(self);
		keys.connect_key_pressed(move |_, key, _, modifiers| {
			let Some(window) = weak.upgrade() else { return glib::Propagation::Proceed };
			let modifiers = modifiers & gtk::accelerator_get_default_mod_mask();
			// A terminal, also one on its way, takes Ctrl and a letter itself, as the tmux prefix.
			let in_terminal = gtk::prelude::GtkWindowExt::focus(&window.window).is_some_and(|focus| focus.is::<crate::pane::PaneWidget>() || focus.has_css_class(crate::deck::STARTING));
			if modifiers == gdk::ModifierType::CONTROL_MASK && !in_terminal {
				match key.to_lower() {
					gdk::Key::b => {
						window.toggle_sidebar();
						return glib::Propagation::Stop;
					}
					gdk::Key::k => {
						window.find();
						return glib::Propagation::Stop;
					}
					_ => {}
				}
			}
			if modifiers == gdk::ModifierType::ALT_MASK
				&& let Some(digit) = key.to_unicode().and_then(|c| c.to_digit(10)).filter(|digit| (1..=9).contains(digit)) {
					if let Some(entry) = window.sidebar.entries().get(digit as usize - 1) {
						window.open(entry);
					}
					return glib::Propagation::Stop;
				}
			glib::Propagation::Proceed
		});
		self.window.add_controller(keys);
	}

	pub fn show_preferences(self: &Rc<Self>) {
		let weak = Rc::downgrade(self);
		let changed: Rc<dyn Fn(Box<dyn Fn(&mut Settings)>)> = Rc::new(move |change| {
			let Some(window) = weak.upgrade() else { return };
			let (detail_before, computers_before) = (window.settings.borrow().detail, window.settings.borrow().computers.clone());
			change(&mut window.settings.borrow_mut());
			window.settings.borrow().save();
			window.apply_look();
			let (detail, computers) = (window.settings.borrow().detail, window.settings.borrow().computers.clone());
			if detail != detail_before {
				window.deck.set_detail(detail);
			}
			if computers != computers_before {
				window.set_computers(&computers);
			}
		});
		prefs::present(&self.window, &self.settings, changed);
	}

	/// The look the settings and the first computer's theme ask for.
	pub fn apply_look(&self) {
		let theme = self.computers.borrow().first().map(|computer| computer.theme()).unwrap_or_default();
		look::apply(&self.settings.borrow(), (theme.dark, theme.light));
		self.deck.redraw();
	}
}

pub fn shortcuts_dialog() -> adw::ShortcutsDialog {
	let dialog = adw::ShortcutsDialog::new();
	let sections: [(&str, &[(&str, &str)]); 4] = [
		(
			"Sessions and terminals",
			&[
				("New session or terminal", "<Control><Shift>n"),
				("New terminal in this folder", "<Control><Shift>t"),
				("Close the entry", "Delete"),
				("Find and go to anything", "<Control>k"),
				("Entry 1 to 9", "<Alt>1...<Alt>9"),
				("Next entry", "<Control>Page_Down"),
				("Previous entry", "<Control>Page_Up"),
				("Next one that needs you", "<Control><Shift>u"),
			],
		),
		(
			"Parts",
			&[
				("Split right", "<Control><Shift>d"),
				("Split down", "<Control><Shift>e"),
				("Go to a part", "<Control><Alt>Left <Control><Alt>Right <Control><Alt>Up <Control><Alt>Down"),
				("Only this part, and back", "<Control><Shift>Return"),
				("Close the part", "<Control><Shift>w"),
				("Sidebar or tiles", "<Control>b"),
				("Conversation or terminal", "<Control><Shift>j"),
				("Files of the session's folder", "<Control><Shift>o"),
			],
		),
		(
			"In a terminal",
			&[
				("Find and go to anything", "<Control><Shift>k"),
				("Copy", "<Control><Shift>c"),
				("Paste", "<Control><Shift>v"),
				("History up, down", "<Shift>Page_Up <Shift>Page_Down"),
			],
		),
		(
			"The app",
			&[("Preferences", "<Control>comma"), ("Keyboard shortcuts", "<Control>question"), ("Quit", "<Control>q")],
		),
	];
	for (title, items) in sections {
		let section = adw::ShortcutsSection::new(Some(title));
		for (name, accelerator) in items {
			section.add(adw::ShortcutsItem::new(name, accelerator));
		}
		dialog.add(section);
	}
	dialog
}
