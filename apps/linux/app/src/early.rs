//! What the user did in a terminal before it could take it: while the terminal is on its way and has no pane yet, or
//! before the keys of its tmux server are read and the prefix is not known. It goes into the stream in the order it was
//! done, through the same path as typing, once both are there. Nothing here decides where a key goes.

use std::cell::RefCell;
use std::rc::{Rc, Weak};

use omoi_core::wire::Input;

use crate::view::View;

/// What it was done in: a view of the terminal, or none for the terminal's own pane while it was on its way.
pub type In = Option<Weak<View>>;

pub enum Early {
	/// A key by its tmux name, or one character, which the prefix table may give a meaning.
	Key { view: In, name: String },
	/// Text or the mouse.
	Input { view: In, input: Vec<Input> },
	/// A paste, whose text may still be read.
	Paste { view: In, text: Rc<RefCell<Pasted>> },
	/// The user chose a pane: what was typed after it goes there, behind no command.
	Moved,
}

pub enum Pasted {
	Reading,
	Read(Option<String>),
	/// It is in the stream now; the clipboard's answer goes there.
	InStream(Box<dyn FnOnce(Option<String>)>),
}

impl Pasted {
	/// The paste is in the stream now, with `done` taking its text: what the clipboard gave goes there, now or later.
	pub fn send(slot: &RefCell<Pasted>, done: Box<dyn FnOnce(Option<String>)>) {
		match slot.replace(Pasted::Reading) {
			Pasted::Read(text) => done(text),
			Pasted::Reading | Pasted::InStream(_) => *slot.borrow_mut() = Pasted::InStream(done),
		}
	}

	/// The clipboard answered: the text waits, or goes into the stream where the paste stands.
	pub fn fill(slot: &RefCell<Pasted>, text: Option<String>) {
		match slot.replace(Pasted::Reading) {
			Pasted::InStream(done) => done(text),
			Pasted::Reading | Pasted::Read(_) => *slot.borrow_mut() = Pasted::Read(text),
		}
	}
}
