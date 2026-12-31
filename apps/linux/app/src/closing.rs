//! Closing a session or a terminal is one act, with Undo in place of a question: the end goes to the computer once the
//! time to undo is over. Quitting the app within that time cancels it; never the other way round.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use gtk::glib;
use omoi_core::hub::{HubSession, PaneRef, Request, Status, Terminal, TerminalAct};
use serde_json::Value;

use crate::computer::State;
use crate::markdown::escape;
use crate::sidebar::{Entry, Sidebar};

/// The time to undo, in seconds: longer for what was at work.
const QUIET: u32 = 6;
const BUSY: u32 = 10;

pub struct Closing {
	toasts: adw::ToastOverlay,
	sidebar: Rc<Sidebar>,
	pending: RefCell<Vec<Pending>>,
}

/// What is closed and may still be undone, or is on its way to the computer.
struct Pending {
	key: String,
	is_undone: Rc<Cell<bool>>,
	toast: adw::Toast,
}

/// Exactly what the row showed when it was closed: only that ends.
enum What {
	Session { pid: i64, session_id: String },
	Terminal { id: String, panes: Vec<PaneRef> },
}

impl What {
	fn of(entry: &Entry) -> Result<What, String> {
		match (&entry.row.session, &entry.row.terminal) {
			(Some(HubSession { pid, session_id: Some(session_id), .. }), _) => Ok(What::Session { pid: *pid, session_id: session_id.clone() }),
			// Without its conversation the computer could only be told a process, which can run another by then.
			(Some(_), _) => Err(format!("{} cannot be ended from here yet: it has no conversation. End it in its terminal.", entry.row.name)),
			(None, Some(terminal)) => Ok(What::Terminal { id: terminal.id.clone(), panes: panes(terminal) }),
			(None, None) => Err("There is nothing to close.".into()),
		}
	}

	/// Whether the computer still lists exactly that. A session that began in the shell of a terminal meanwhile leaves its
	/// panes and their processes as they were: the window is that session's now.
	fn lives_on(&self, entry: &Entry) -> bool {
		match self {
			What::Session { pid, session_id } => entry.computer.sessions().iter().any(|session| session.pid == *pid && session.session_id.as_ref() == Some(session_id)),
			What::Terminal { id, panes: closed } => {
				let sessions = entry.computer.sessions();
				let is_a_session = |terminal: &Terminal| terminal.panes.iter().any(|pane| sessions.iter().any(|session| session.tty.as_ref() == Some(&pane.tty)));
				entry.computer.terminals().iter().any(|terminal| terminal.id == *id && panes(terminal) == *closed && !is_a_session(terminal))
			}
		}
	}
}

fn panes(terminal: &Terminal) -> Vec<PaneRef> {
	let mut panes: Vec<PaneRef> = terminal.panes.iter().map(|pane| pane.named()).collect();
	panes.sort_by(|a, b| a.id.cmp(&b.id));
	panes
}

impl Closing {
	pub fn new(toasts: &adw::ToastOverlay, sidebar: &Rc<Sidebar>) -> Rc<Closing> {
		Rc::new(Closing { toasts: toasts.clone(), sidebar: sidebar.clone(), pending: RefCell::default() })
	}

	fn say(&self, text: &str) {
		self.toasts.add_toast(adw::Toast::builder().title(escape(text)).timeout(6).build());
	}

	/// The app ends: nothing that could still be undone goes out.
	pub fn undo_all(&self) {
		let toasts: Vec<adw::Toast> = self.pending.borrow().iter().map(|pending| (pending.is_undone.set(true), pending.toast.clone()).1).collect();
		for toast in toasts {
			toast.dismiss();
		}
	}

	/// Takes it off the sidebar now, and ends it on its computer once the time to undo is over.
	pub fn close(self: &Rc<Self>, entry: &Entry) {
		let what = match What::of(entry) {
			Ok(what) => what,
			Err(why) => return self.say(&why),
		};
		let key = entry.key();
		if entry.computer.state() != State::Live {
			return self.say(&format!("Nothing was closed: {} is not reached now.", entry.computer.name()));
		}
		// Once is enough: a second close of the same would end it twice, and Undo one of them only.
		if self.pending.borrow().iter().any(|pending| pending.key == key) {
			return;
		}
		self.sidebar.hide(&key, true);
		let name = escape(&entry.row.name);
		let (said, seconds) = match &entry.row {
			row if row.session.as_ref().is_some_and(|session| session.status == Status::Working) => (format!("Ended {name}, it was working."), BUSY),
			row if row.session.is_some() => (format!("Ended {name}."), QUIET),
			row if row.terminal.as_ref().is_some_and(|terminal| terminal.command.is_some()) => (format!("Closed {name}, a program ran in it."), BUSY),
			_ => (format!("Closed {name}."), QUIET),
		};
		let toast = adw::Toast::builder().title(said).button_label("Undo").timeout(seconds).priority(adw::ToastPriority::High).build();
		let is_undone = Rc::new(Cell::new(false));
		let undone = is_undone.clone();
		toast.connect_button_clicked(move |_| undone.set(true));
		self.pending.borrow_mut().push(Pending { key: key.clone(), is_undone: is_undone.clone(), toast: toast.clone() });
		let (closing, entry, what) = (self.clone(), entry.clone(), RefCell::new(Some(what)));
		toast.connect_dismissed(move |_| {
			let Some(what) = what.take() else { return };
			if is_undone.get() {
				closing.forget(&key);
			} else {
				closing.end(entry.clone(), what);
			}
		});
		self.toasts.add_toast(toast);
	}

	/// It is in the list again, if it still lives.
	fn forget(&self, key: &str) {
		self.pending.borrow_mut().retain(|pending| pending.key != key);
		self.sidebar.hide(key, false);
	}

	fn end(self: &Rc<Self>, entry: Entry, what: What) {
		let name = entry.row.name.clone();
		if entry.computer.state() != State::Live || !what.lives_on(&entry) {
			self.forget(&entry.key());
			return self.say(&format!("{name} has changed meanwhile and was left running."));
		}
		// The computer checks it too: that process while it shows that conversation, that window with those panes.
		let request = match what {
			What::Session { pid, session_id } => Request::End { pid, session_id: Some(session_id) },
			What::Terminal { id, panes } => Request::Terminal(TerminalAct::Close { terminal: id, panes }),
		};
		let call = entry.computer.ask::<Value>(&request);
		let closing = self.clone();
		glib::spawn_future_local(async move {
			let answer = call.await;
			closing.forget(&entry.key());
			if let Err(failure) = answer {
				closing.say(&format!("{name} was not closed: {failure}"));
			}
		});
	}
}
