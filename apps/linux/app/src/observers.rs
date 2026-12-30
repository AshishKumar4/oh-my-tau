//! Who wants to hear of a change. Each listener says whether it still wants to: one whose widget is gone stops.

use std::cell::RefCell;
use std::rc::{Rc, Weak};

use gtk::glib::ControlFlow;

type Listener<T> = Rc<dyn Fn(&T) -> ControlFlow>;

/// A listener, for whoever ends it from outside, as at a deadline.
pub struct Listening<T>(Weak<dyn Fn(&T) -> ControlFlow>);

pub struct Observers<T> {
	listeners: RefCell<Vec<Listener<T>>>,
}

impl<T> Default for Observers<T> {
	fn default() -> Self {
		Observers { listeners: RefCell::new(Vec::new()) }
	}
}

impl<T> Observers<T> {
	pub fn listen(&self, listener: impl Fn(&T) -> ControlFlow + 'static) -> Listening<T> {
		let listener: Listener<T> = Rc::new(listener);
		let listening = Listening(Rc::downgrade(&listener));
		self.listeners.borrow_mut().push(listener);
		listening
	}

	pub fn stop(&self, listening: &Listening<T>) {
		self.listeners.borrow_mut().retain(|listener| !Weak::ptr_eq(&Rc::downgrade(listener), &listening.0));
	}

	pub fn emit(&self, change: &T) {
		// A listener may add another, or change what it listens to, while it is told.
		let listeners = self.listeners.borrow().clone();
		let gone: Vec<Listener<T>> = listeners.into_iter().filter(|listener| listener(change) == ControlFlow::Break).collect();
		if !gone.is_empty() {
			self.listeners.borrow_mut().retain(|listener| !gone.iter().any(|gone| Rc::ptr_eq(gone, listener)));
		}
	}
}
