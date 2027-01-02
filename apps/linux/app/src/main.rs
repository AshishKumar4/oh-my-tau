//! Omoi for Linux: every session and terminal of your computers in one window.

mod accounts;
mod chat;
mod closing;
mod computer;
mod conversation;
mod copy;
mod deck;
mod desktop;
mod early;
mod files;
mod formula;
mod kept;
mod link;
mod look;
mod markdown;
mod new;
mod observers;
mod palette;
mod pane;
mod pictures;
mod place;
mod prefs;
mod question;
mod rows;
mod settings;
mod sidebar;
mod terminal;
mod view;
mod window;

use std::cell::RefCell;
use std::rc::Rc;

use adw::prelude::*;
use gtk::glib;
use gtk::gio;

use crate::computer::Computer;
use crate::settings::Settings;
use crate::window::{KEYS, Window};

const APP_ID: &str = "dev.omp_remote.Omoi";

fn main() -> glib::ExitCode {
	let app = adw::Application::builder().application_id(APP_ID).build();
	let state: Rc<RefCell<Option<Rc<Window>>>> = Rc::default();
	{
		let state = state.clone();
		app.connect_activate(move |app| {
			if let Some(window) = state.borrow().as_ref() {
				window.present();
				return;
			}
			let window = start(app);
			*state.borrow_mut() = Some(window);
		});
	}
	app.run()
}

fn start(app: &adw::Application) -> Rc<Window> {
	for (action, accels) in KEYS {
		app.set_accels_for_action(action, accels);
	}
	let settings = Rc::new(RefCell::new(Settings::load()));
	let computers: Vec<Rc<Computer>> = settings.borrow().computers.iter().cloned().map(Computer::new).collect();
	let window = Window::new(app, computers.clone(), settings.clone());
	window.apply_look();
	let weak = Rc::downgrade(&window);
	adw::StyleManager::default().connect_dark_notify(move |_| {
		if let Some(window) = weak.upgrade() {
			window.apply_look();
		}
	});
	let preferences = gio::SimpleAction::new("preferences", None);
	let weak = Rc::downgrade(&window);
	preferences.connect_activate(move |_, _| {
		if let Some(window) = weak.upgrade() {
			window.show_preferences();
		}
	});
	app.add_action(&preferences);
	// What a notification of an answer opens.
	let open = gio::SimpleAction::new("open-entry", Some(glib::VariantTy::STRING));
	let weak = Rc::downgrade(&window);
	open.connect_activate(move |_, key| {
		if let (Some(window), Some(key)) = (weak.upgrade(), key.and_then(|key| key.str())) {
			window.open_entry(key);
			window.present();
		}
	});
	app.add_action(&open);
	let shortcuts = gio::SimpleAction::new("shortcuts", None);
	let weak = Rc::downgrade(&window);
	shortcuts.connect_activate(move |_, _| {
		if let Some(window) = weak.upgrade() {
			window::shortcuts_dialog().present(Some(&window.window));
		}
	});
	app.add_action(&shortcuts);
	let quit = gio::SimpleAction::new("quit", None);
	let weak = Rc::downgrade(&window);
	// Through the window's closing, which waits until everything written is kept.
	quit.connect_activate(move |_, _| {
		if let Some(window) = weak.upgrade() {
			window.window.close();
		}
	});
	app.add_action(&quit);
	for computer in &computers {
		computer.start();
	}
	// A computer that was away is tried again at once when the network changes or the owner comes back.
	let retry = {
		let window = Rc::downgrade(&window);
		move || {
			let computers = window.upgrade().map(|window| window.computers()).unwrap_or_default();
			for computer in &computers {
				computer.retry();
				// The owner may have changed their tmux keys meanwhile.
				computer.read_all_bindings();
			}
		}
	};
	let again = retry.clone();
	gio::NetworkMonitor::default().connect_network_changed(move |_, available| {
		if available {
			again();
		}
	});
	let weak = Rc::downgrade(&window);
	window.window.connect_is_active_notify(move |window| {
		if window.is_active() {
			retry();
			if let Some(window) = weak.upgrade() {
				window.read_and_tell();
			}
		}
	});
	window.present();
	window
}
