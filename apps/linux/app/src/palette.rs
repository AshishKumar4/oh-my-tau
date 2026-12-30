//! Find and go to anything: every session and terminal of every computer, by name, topic or folder.

use std::cell::RefCell;
use std::rc::Rc;

use adw::prelude::*;
use gtk::{gdk, glib};

use crate::look::hue_class;
use crate::markdown::line_label;
use crate::sidebar::Entry;

pub fn present(parent: &impl IsA<gtk::Widget>, entries: Vec<Entry>, actions: Vec<(String, Rc<dyn Fn()>)>, open: Rc<dyn Fn(&Entry)>) {
	let search = gtk::SearchEntry::builder().placeholder_text("Find a session, a terminal or an action").hexpand(true).build();
	let list = gtk::ListBox::builder().css_classes(["entries", "navigation-sidebar"]).selection_mode(gtk::SelectionMode::Browse).activate_on_single_click(true).build();
	let scroller = gtk::ScrolledWindow::builder().hscrollbar_policy(gtk::PolicyType::Never).vexpand(true).child(&list).build();
	let column = gtk::Box::builder().orientation(gtk::Orientation::Vertical).spacing(8).margin_top(12).margin_bottom(12).margin_start(12).margin_end(12).build();
	column.append(&search);
	column.append(&scroller);
	let dialog = adw::Dialog::builder().title("Go to").content_width(560).content_height(460).child(&column).build();
	// The search field takes Escape for itself; here it closes Find, as in any dialog.
	let closing = dialog.downgrade();
	search.connect_stop_search(move |_| {
		if let Some(dialog) = closing.upgrade() {
			dialog.close();
		}
	});
	enum Target {
		Entry(Entry),
		Action(Rc<dyn Fn()>),
	}
	let targets: Rc<RefCell<Vec<Target>>> = Rc::default();
	let fill = {
		let list = list.clone();
		let targets = targets.clone();
		Rc::new(move |query: &str| {
			while let Some(child) = list.first_child() {
				list.remove(&child);
			}
			let words: Vec<String> = query.to_lowercase().split_whitespace().map(str::to_owned).collect();
			let matches = |text: &str| {
				let text = text.to_lowercase();
				words.iter().all(|word| text.contains(word))
			};
			let mut shown = targets.borrow_mut();
			shown.clear();
			for entry in &entries {
				let session = entry.row.session.as_ref();
				let haystack = format!(
					"{} {} {} {} {} {}",
					entry.row.name,
					entry.row.topic,
					entry.row.place,
					session.map(|session| session.project.as_str()).unwrap_or(""),
					entry.row.terminal.as_ref().map(|terminal| terminal.cwd.as_str()).unwrap_or(""),
					entry.computer.name()
				);
				if !matches(&haystack) {
					continue;
				}
				let row = gtk::Box::new(gtk::Orientation::Horizontal, 10);
				let tile = gtk::Label::builder()
					.label(entry.row.name.chars().find(|c| c.is_alphanumeric()).map(|c| c.to_uppercase().collect::<String>()).unwrap_or_default())
					.css_classes(["tile"])
					.build();
				tile.add_css_class(&if session.is_some() { hue_class(&entry.row.name) } else { "hue-quiet".to_owned() });
				row.append(&tile);
				row.append(&line_label(&entry.row.name, &["entry-name"]));
				// What it says, or else its folder, cut before a folder so that the last folder stays.
				let said = entry.row.quiet_line();
				let topic: gtk::Widget = if said.is_empty() {
					let place = crate::place::Place::new(&["entry-line"]);
					place.set_path(&entry.row.place);
					place.upcast()
				} else {
					line_label(&said, &["entry-line"]).upcast()
				};
				topic.set_hexpand(true);
				row.append(&topic);
				row.append(&line_label(entry.row.section.title(), &["faint", "small"]));
				let item = gtk::ListBoxRow::builder().child(&row).build();
				item.add_css_class(&hue_class(&entry.row.name));
				list.append(&item);
				shown.push(Target::Entry(entry.clone()));
			}
			for (title, action) in &actions {
				if !matches(title) {
					continue;
				}
				let row = gtk::Box::new(gtk::Orientation::Horizontal, 10);
				row.append(&gtk::Image::from_icon_name("list-add-symbolic"));
				row.append(&line_label(title, &["entry-name"]));
				list.append(&gtk::ListBoxRow::builder().child(&row).build());
				shown.push(Target::Action(action.clone()));
			}
			drop(shown);
			if let Some(first) = list.row_at_index(0) {
				list.select_row(Some(&first));
			}
		})
	};
	fill("");
	let go = {
		let targets = targets.clone();
		let dialog = dialog.downgrade();
		Rc::new(move |index: usize| {
			let target = match targets.borrow().get(index) {
				Some(Target::Entry(entry)) => Some(Target::Entry(entry.clone())),
				Some(Target::Action(action)) => Some(Target::Action(action.clone())),
				None => None,
			};
			if let Some(dialog) = dialog.upgrade() {
				dialog.close();
			}
			match target {
				Some(Target::Entry(entry)) => open(&entry),
				Some(Target::Action(action)) => action(),
				None => {}
			}
		})
	};
	{
		let fill = fill.clone();
		search.connect_search_changed(move |search| fill(&search.text()));
	}
	{
		let go = go.clone();
		list.connect_row_activated(move |_, row| go(row.index() as usize));
	}
	{
		let go = go.clone();
		let list = list.clone();
		search.connect_activate(move |_| {
			if let Some(row) = list.selected_row() {
				go(row.index() as usize);
			}
		});
	}
	let keys = gtk::EventControllerKey::new();
	let rows = list.clone();
	keys.connect_key_pressed(move |_, key, _, _| {
		let step = match key {
			gdk::Key::Down => 1,
			gdk::Key::Up => -1,
			_ => return glib::Propagation::Proceed,
		};
		let at = rows.selected_row().map_or(-1, |row| row.index());
		if let Some(row) = rows.row_at_index((at + step).max(0)) {
			rows.select_row(Some(&row));
		}
		glib::Propagation::Stop
	});
	column.add_controller(keys);
	dialog.present(Some(parent));
}
