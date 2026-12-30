//! Starting a session: in a recent folder or one typed as a path, or resuming a saved conversation.

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

use adw::prelude::*;
use gtk::glib;
use omoi_core::hub::{RecentWork, Request, Started};
use omoi_core::recent::Recent;
use omoi_core::list::shortened;

use crate::computer::Computer;
use crate::markdown::escape;

/// Asks where, then starts it there; `started` gets the computer and the pid once the computer has it.
pub fn present(parent: &impl IsA<gtk::Widget>, computers: &[Rc<Computer>], first: usize, started: Rc<dyn Fn(Rc<Computer>, i64)>, toast: Rc<dyn Fn(String)>) {
	let page = adw::PreferencesPage::new();
	let chooser = adw::ComboRow::builder().title("Computer").build();
	let names = gtk::StringList::new(&computers.iter().map(|computer| computer.name()).collect::<Vec<_>>().iter().map(String::as_str).collect::<Vec<_>>());
	chooser.set_model(Some(&names));
	chooser.set_selected(first as u32);
	let place = adw::PreferencesGroup::new();
	if computers.len() > 1 {
		place.add(&chooser);
	}
	let path = adw::EntryRow::builder().title("Folder").show_apply_button(true).build();
	place.add(&path);
	page.add(&place);
	let recent = adw::PreferencesGroup::builder().title("Recent folders").build();
	let saved = adw::PreferencesGroup::builder().title("Resume").description("Conversations that ended").build();
	page.add(&recent);
	page.add(&saved);
	let view = adw::ToolbarView::new();
	view.add_top_bar(&adw::HeaderBar::new());
	view.set_content(Some(&page));
	let dialog = adw::Dialog::builder().title("New session").content_width(520).content_height(600).child(&view).build();

	let computers: Rc<Vec<Rc<Computer>>> = Rc::new(computers.to_vec());
	// Closures held by the dialog's own widgets hold them weakly, so the dialog goes when it closes.
	let start = {
		let dialog = dialog.downgrade();
		Rc::new(move |computer: Rc<Computer>, cwd: String, session_id: Option<String>| {
			let cwd = match computer.home() {
				Some(home) if cwd == "~" || cwd.starts_with("~/") => format!("{home}{}", &cwd[1..]),
				_ => cwd,
			};
			let call = computer.ask::<Started>(&Request::Start { cwd, session_id });
			let started = started.clone();
			let toast = toast.clone();
			let dialog = dialog.clone();
			glib::spawn_future_local(async move {
				match call.await {
					Ok(Started { pid }) => {
						if let Some(dialog) = dialog.upgrade() {
							dialog.close();
						}
						started(computer, pid);
					}
					Err(failure) => toast(failure.to_string()),
				}
			});
		})
	};
	{
		let start = start.clone();
		let computers = computers.clone();
		// The chooser is in the dialog only when there are several computers; the field holds it either way.
		let chooser = chooser.clone();
		path.connect_apply(move |row| {
			let text = row.text().trim().to_owned();
			let computer = computers.get(chooser.selected() as usize).cloned();
			if let (false, Some(computer)) = (text.is_empty(), computer) {
				start(computer, text, None);
			}
		});
	}
	// Each row starts on the computer it came from; an answer for a computer no longer chosen is dropped.
	let shown: Rc<RefCell<Vec<(adw::PreferencesGroup, adw::ActionRow)>>> = Rc::default();
	let asked: Rc<RefCell<Recent>> = Rc::default();
	let fill = {
		let (recent, saved, path) = (recent.downgrade(), saved.downgrade(), path.downgrade());
		let computers = computers.clone();
		Rc::new(move |chosen: usize| {
			let (Some(recent), Some(saved), Some(computer)) = (recent.upgrade(), saved.upgrade(), computers.get(chosen).cloned()) else { return };
			for (group, row) in shown.borrow_mut().drain(..) {
				group.remove(&row);
			}
			recent.set_visible(false);
			saved.set_visible(false);
			let this = asked.borrow_mut().ask();
			let call = computer.ask::<RecentWork>(&Request::Recent);
			let (shown, asked, start, path, computers) = (shown.clone(), asked.clone(), start.clone(), path.clone(), computers.clone());
			let (recent, saved) = (recent.downgrade(), saved.downgrade());
			glib::spawn_future_local(async move {
				let answer = call.await;
				let (Some(recent), Some(saved)) = (recent.upgrade(), saved.upgrade()) else { return };
				let work = match answer {
					Ok(work) => work,
					Err(failure) => {
						if asked.borrow().is_latest(this) {
							let row = adw::ActionRow::builder().title(escape(&failure.to_string())).build();
							recent.add(&row);
							recent.set_visible(true);
							shown.borrow_mut().push((recent.clone(), row));
						}
						return;
					}
				};
				let Some((folders, conversations)) = asked.borrow().answer(this, chosen, &work, 12) else { return };
				let home = computer.home();
				if let (Some(path), Some(first)) = (path.upgrade().filter(|path| path.text().is_empty()), folders.first()) {
					path.set_text(&shortened(&first.cwd, home.as_deref()));
				}
				for (group, places) in [(&recent, &folders), (&saved, &conversations)] {
					for place in places {
						let row = adw::ActionRow::builder().activatable(true).build();
						match &place.title {
							Some(title) => {
								row.set_title(&escape(title));
								row.set_subtitle(&escape(&shortened(&place.cwd, home.as_deref())));
								row.add_prefix(&gtk::Image::from_icon_name("document-open-recent-symbolic"));
							}
							None => {
								row.set_title(&escape(&shortened(&place.cwd, home.as_deref())));
								row.add_prefix(&gtk::Image::from_icon_name("folder-symbolic"));
							}
						}
						let (start, place, computers) = (start.clone(), place.clone(), computers.clone());
						row.connect_activated(move |_| {
							if let Some(computer) = computers.get(place.computer).cloned() {
								start(computer, place.cwd.clone(), place.session_id.clone());
							}
						});
						group.add(&row);
						shown.borrow_mut().push((group.clone(), row));
					}
				}
				recent.set_visible(!folders.is_empty());
				saved.set_visible(!conversations.is_empty());
			});
		})
	};
	fill(first);
	// What is typed into the folder field belongs to the computer it was typed for: another computer shows its own,
	// so that a path of one never starts a session on another.
	let typed: RefCell<(usize, HashMap<usize, String>)> = RefCell::new((first, HashMap::new()));
	let field = path.downgrade();
	chooser.connect_selected_notify(move |chooser| {
		let chosen = chooser.selected() as usize;
		if let Some(field) = field.upgrade() {
			let mut typed = typed.borrow_mut();
			let (was, by) = &mut *typed;
			by.insert(*was, field.text().to_string());
			*was = chosen;
			field.set_text(by.get(&chosen).map_or("", String::as_str));
		}
		fill(chosen);
	});
	dialog.present(Some(parent));
	path.grab_focus();
}
