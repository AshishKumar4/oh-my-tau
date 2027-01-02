//! The sidebar, always there: the computers when there is more than one, then the sections of the list.
//! A row is a tile with the letter in its color, the name, a sign, the age, and one quiet line below. The slim form
//! shows the tiles only.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use adw::prelude::*;
use gtk::glib::{self, ControlFlow};
use gtk::{gdk, gio};
use omoi_core::accounts::{Usage, provider_name};
use omoi_core::hub::{HubSession, Status};
use omoi_core::list::{ListRow, Section, Sign, agent_mark, merged, rows};
use omoi_core::text::age;

use crate::accounts::{bar, resets};
use crate::computer::{Change, Computer, State};
use crate::look::hue_class;
use crate::place::Place;
use crate::markdown::{escape, line_label, text_label};
use crate::rows::now;

/// What the user does with a row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Act {
	Open,
	/// In a new part at the right of the one with the keys, or below it.
	Beside,
	Below,
	/// The terminal a session runs in.
	Terminal,
	/// Goes on in a copy of its conversation.
	Fork,
	/// Stops what a session works on.
	Stop,
	/// Ends a session, or closes a terminal, with Undo.
	Close,
}

/// What the user does with a row, and what they named one anew.
pub type OnAct = Rc<dyn Fn(&Entry, Act)>;
pub type OnName = Rc<dyn Fn(&Entry, String)>;

/// What a row opens.
#[derive(Clone)]
pub struct Entry {
	pub computer: Rc<Computer>,
	pub row: ListRow,
}

impl Entry {
	/// Unique across computers.
	pub fn key(&self) -> String {
		format!("{}/{}", self.computer.config.id, self.row.key)
	}

	pub fn needs_you(&self) -> bool {
		self.row.section == Section::Asks
	}
}

/// The name a session has in the list, for its color everywhere.
pub fn row_name(computer: &Rc<Computer>, session: &HubSession) -> String {
	rows([session], &computer.terminals(), None, None).first().map(|row| row.name.clone()).unwrap_or_else(|| session.folder().to_owned())
}

/// The mark and the name in the colors of the logo.
pub fn brand_markup() -> String {
	let letters = [("◉ ", "#ffc06a"), ("o", "#ff9564"), ("m", "#ff6a5e"), ("o", "#c763ab"), ("i", "#8f5cf7")];
	letters.iter().map(|(text, color)| format!("<span foreground=\"{color}\">{text}</span>")).collect()
}

/// Everything the app can do that is not in sight, with its keys.
fn main_menu() -> gtk::MenuButton {
	let menu = gio::Menu::new();
	for items in [
		&[("New Session…", "win.new-session"), ("New Terminal", "win.new-terminal"), ("Find…", "win.find"), ("Next That Needs You", "win.next-attention")][..],
		&[("Split Right", "win.split-right"), ("Split Down", "win.split-down"), ("Only This Part", "win.only"), ("Conversation or Terminal", "win.switch"), ("Close Part", "win.close-part")],
		&[("Usage and Accounts", "win.usage"), ("Preferences", "app.preferences"), ("Keyboard Shortcuts", "app.shortcuts"), ("Quit", "app.quit")],
	] {
		let section = gio::Menu::new();
		for (label, action) in items {
			section.append(Some(label), Some(action));
		}
		menu.append_section(None, &section);
	}
	gtk::MenuButton::builder().icon_name("open-menu-symbolic").menu_model(&menu).primary(true).tooltip_text("Menu").css_classes(["flat"]).build()
}

struct RowWidgets {
	row: gtk::ListBoxRow,
	tile: gtk::Label,
	name: gtk::Label,
	/// Its name, or the field it is named anew in, and the row as it was when that began.
	names: gtk::Stack,
	naming: gtk::Entry,
	named: RefCell<Option<Entry>>,
	sign: gtk::Stack,
	age: gtk::Label,
	/// The computer, on rows of every computer but the first.
	tag: gtk::Label,
	line: gtk::Label,
	/// The folder, cut before a folder so that its last folder stays.
	place: Place,
	entry: RefCell<Entry>,
}

/// The width of a terminal's name, so that what follows it starts at one edge: room for the usual names, as `zsh`,
/// `nvim` or `cargo`; a longer one is cut.
const TERMINAL_NAME: i32 = 9;

pub struct Sidebar {
	pub root: gtk::Box,
	usage: gtk::Grid,
	pub slim: gtk::Box,
	slim_tiles: gtk::Box,
	list: gtk::ListBox,
	/// The computers and how each is reached, when there are several.
	computers_box: gtk::Box,
	/// Computers whose omp is too old for this app to show their terminals, said under the list.
	updates: gtk::Box,
	computer_name: gtk::Label,
	edge: gtk::Button,
	computers: RefCell<Vec<Rc<Computer>>>,
	widgets: RefCell<HashMap<String, Rc<RowWidgets>>>,
	entries: RefCell<Vec<Entry>>,
	/// The entry shown in the part that has the focus.
	open: RefCell<Option<String>>,
	on_act: OnAct,
	/// A row named anew, with the name typed.
	on_name: OnName,
	selecting: Cell<bool>,
	/// Closed, and not ended yet: left out while they can be undone.
	hidden: RefCell<HashSet<String>>,
}

impl Sidebar {
	pub fn new(on_act: OnAct, on_name: OnName, on_new: Rc<dyn Fn()>, on_usage: Rc<dyn Fn()>, show_full: Rc<dyn Fn()>) -> Rc<Sidebar> {
		let root = gtk::Box::builder().orientation(gtk::Orientation::Vertical).css_classes(["sidebar-pane"]).width_request(260).build();
		let header = adw::HeaderBar::builder().show_title(false).build();
		let brand = gtk::Label::builder().use_markup(true).css_classes(["brand"]).build();
		brand.set_markup(&brand_markup());
		header.pack_start(&brand);
		header.pack_end(&main_menu());
		let computer_name = line_label("", &["computer-name"]);
		header.pack_end(&computer_name);
		root.append(&header);

		let new_row = gtk::Box::new(gtk::Orientation::Horizontal, 8);
		new_row.append(&gtk::Label::builder().label("+").css_classes(["plus"]).build());
		let title = line_label("New", &[]);
		title.set_hexpand(true);
		new_row.append(&title);
		new_row.append(&line_label("Ctrl+Shift+N", &["keyhint"]));
		let new_button = gtk::Button::builder().child(&new_row).css_classes(["flat", "new-session"]).build();
		new_button.connect_clicked(move |_| on_new());
		root.append(&new_button);

		let list = gtk::ListBox::builder().css_classes(["entries", "navigation-sidebar"]).activate_on_single_click(true).selection_mode(gtk::SelectionMode::Single).build();
		let computers_box = gtk::Box::builder().orientation(gtk::Orientation::Vertical).spacing(2).css_classes(["computers"]).visible(false).build();
		let content = gtk::Box::new(gtk::Orientation::Vertical, 0);
		content.append(&computers_box);
		content.append(&list);
		let updates = gtk::Box::builder().orientation(gtk::Orientation::Vertical).spacing(4).css_classes(["updates"]).visible(false).build();
		content.append(&updates);
		let scroller = gtk::ScrolledWindow::builder().hscrollbar_policy(gtk::PolicyType::Never).vexpand(true).child(&content).build();
		let overlay = gtk::Overlay::builder().child(&scroller).vexpand(true).build();
		let edge = gtk::Button::builder().css_classes(["edge-note", "flat"]).halign(gtk::Align::Center).valign(gtk::Align::Start).visible(false).build();
		overlay.add_overlay(&edge);
		root.append(&overlay);
		let usage = gtk::Grid::builder().column_spacing(8).row_spacing(5).build();
		let usage_button = gtk::Button::builder().child(&usage).css_classes(["flat", "usage"]).tooltip_text("Usage and accounts").visible(false).build();
		usage_button.connect_clicked(move |_| on_usage());
		root.append(&usage_button);

		let slim_tiles = gtk::Box::new(gtk::Orientation::Vertical, 2);
		let slim = gtk::Box::builder().orientation(gtk::Orientation::Vertical).css_classes(["slim"]).width_request(56).build();
		let mark = gtk::Button::builder().css_classes(["flat", "tile-button"]).tooltip_text("Show the sidebar").build();
		let mark_label = gtk::Label::builder().use_markup(true).build();
		mark_label.set_markup("<span foreground=\"#ff9564\" weight=\"bold\">◉</span>");
		mark.set_child(Some(&mark_label));
		mark.connect_clicked(move |_| show_full());
		let handle = gtk::WindowHandle::builder().child(&mark).build();
		slim.append(&handle);
		slim.append(&gtk::ScrolledWindow::builder().hscrollbar_policy(gtk::PolicyType::Never).vexpand(true).child(&slim_tiles).build());

		let sidebar = Rc::new(Sidebar {
			root,
			usage,
			slim,
			slim_tiles,
			list,
			computers_box,
			updates,
			computer_name,
			edge,
			computers: RefCell::new(Vec::new()),
			widgets: RefCell::new(HashMap::new()),
			entries: RefCell::new(Vec::new()),
			open: RefCell::new(None),
			on_act,
			on_name,
			selecting: Cell::new(false),
			hidden: RefCell::default(),
		});
		sidebar.connect_list(&scroller);
		sidebar.tick();
		sidebar
	}

	/// The computers it lists, in order; it follows each one given to `watch`.
	pub fn set_computers(self: &Rc<Self>, computers: &[Rc<Computer>]) {
		*self.computers.borrow_mut() = computers.to_vec();
		self.refresh();
	}

	/// Follows what a computer tells, for as long as it is listed.
	pub fn watch(self: &Rc<Self>, computer: &Rc<Computer>) {
		let weak = Rc::downgrade(self);
		let me = Rc::downgrade(computer);
		computer.listen(move |change| {
			let (Some(sidebar), Some(computer)) = (weak.upgrade(), me.upgrade()) else { return ControlFlow::Break };
			if !sidebar.computers.borrow().iter().any(|listed| Rc::ptr_eq(listed, &computer)) {
				return ControlFlow::Break;
			}
			if matches!(change, Change::Sessions | Change::Terminals | Change::State) {
				sidebar.refresh();
			}
			ControlFlow::Continue
		});
	}

	fn connect_list(self: &Rc<Self>, scroller: &gtk::ScrolledWindow) {
		self.list.set_sort_func(|a, b| {
			let order = |row: &gtk::ListBoxRow| row.widget_name().parse::<usize>().unwrap_or(usize::MAX);
			order(a).cmp(&order(b)).into()
		});
		let weak = Rc::downgrade(self);
		self.list.set_header_func(move |row, before| {
			let Some(sidebar) = weak.upgrade() else { return };
			let entry = |row: &gtk::ListBoxRow| row.widget_name().parse::<usize>().ok().and_then(|order| sidebar.entries.borrow().get(order).cloned());
			let Some(this) = entry(row) else { return };
			if before.and_then(entry).is_some_and(|previous| previous.row.section == this.row.section) {
				row.set_header(None::<&gtk::Widget>);
				return;
			}
			let header = gtk::Box::new(gtk::Orientation::Vertical, 0);
			let count = sidebar.entries.borrow().iter().filter(|other| other.row.section == this.row.section).count();
			let title = gtk::Label::builder().use_markup(true).xalign(0.0).css_classes(["section-title"]).build();
			title.set_markup(&format!("{} <span size=\"small\" alpha=\"60%\">{count}</span>", escape(this.row.section.title())));
			header.append(&title);
			row.set_header(Some(&header));
		});
		let weak = Rc::downgrade(self);
		self.list.connect_row_activated(move |_, row| {
			let Some(sidebar) = weak.upgrade() else { return };
			let entry = sidebar.widgets.borrow().values().find(|widgets| &widgets.row == row).map(|widgets| widgets.entry.borrow().clone());
			if let Some(entry) = entry {
				(sidebar.on_act)(&entry, Act::Open);
			}
		});
		// Delete closes the row with the keys, once a press: held, it does not close one after another.
		let keys = gtk::EventControllerKey::new();
		let weak = Rc::downgrade(self);
		let held = Rc::new(Cell::new(false));
		let released = held.clone();
		keys.connect_key_released(move |_, _, _, _| released.set(false));
		keys.connect_key_pressed(move |_, key, _, modifiers| {
			let Some(sidebar) = weak.upgrade() else { return glib::Propagation::Proceed };
			// F2 names the row with the keys anew, in place.
			if key == gdk::Key::F2 && modifiers.is_empty() {
				let focused = sidebar.widgets.borrow().values().find(|widgets| widgets.row.has_focus()).cloned();
				return match focused {
					Some(widgets) => {
						widgets.begin_naming();
						glib::Propagation::Stop
					}
					None => glib::Propagation::Proceed,
				};
			}
			if !matches!(key, gdk::Key::Delete | gdk::Key::KP_Delete | gdk::Key::BackSpace) || !modifiers.is_empty() {
				return glib::Propagation::Proceed;
			}
			let entry = sidebar.widgets.borrow().values().find(|widgets| widgets.row.has_focus()).map(|widgets| widgets.entry.borrow().clone());
			if let (Some(entry), false) = (entry, held.replace(true)) {
				(sidebar.on_act)(&entry, Act::Close);
			}
			glib::Propagation::Stop
		});
		self.list.add_controller(keys);
		// What needs the user is never hidden: out of view, the edge of the list says so.
		let weak = Rc::downgrade(self);
		scroller.vadjustment().connect_value_changed(move |_| {
			if let Some(sidebar) = weak.upgrade() {
				sidebar.update_edge();
			}
		});
		let weak = Rc::downgrade(self);
		let target = scroller.clone();
		self.edge.connect_clicked(move |_| {
			let Some(sidebar) = weak.upgrade() else { return };
			target.vadjustment().set_value(0.0);
			sidebar.update_edge();
		});
	}

	/// The ages, once a minute while the window shows them.
	fn tick(self: &Rc<Self>) {
		let weak = Rc::downgrade(self);
		glib::timeout_add_seconds_local(30, move || {
			let Some(sidebar) = weak.upgrade() else { return ControlFlow::Break };
			if sidebar.root.is_mapped() || sidebar.slim.is_mapped() {
				for widgets in sidebar.widgets.borrow().values() {
					widgets.age.set_label(&age(now() - widgets.entry.borrow().row.since / 1000.0));
				}
			}
			ControlFlow::Continue
		});
	}

	/// Leaves an entry out of the list, or takes it in again.
	pub fn hide(&self, key: &str, is_hidden: bool) {
		if is_hidden {
			self.hidden.borrow_mut().insert(key.to_owned());
		} else {
			self.hidden.borrow_mut().remove(key);
		}
		self.refresh();
	}

	/// Each provider in use, at the foot of the list: what is left for the sessions, and when it is full again.
	pub fn show_usage(&self, usage: &Usage) {
		while let Some(child) = self.usage.first_child() {
			self.usage.remove(&child);
		}
		let lines = usage.in_use();
		if let Some(button) = self.usage.parent() {
			button.set_visible(!lines.is_empty());
		}
		for (at, (provider, limit, accounts)) in lines.into_iter().enumerate() {
			let left = limit.left.unwrap_or(0.0);
			let name = provider_name(provider);
			let label = line_label(&name, &["label"]);
			label.set_width_chars(7);
			self.usage.attach(&label, 0, at as i32, 1, 1);
			self.usage.attach(&bar(left), 1, at as i32, 1, 1);
			let percent = line_label(&format!("{left:.0}%"), &["left"]);
			percent.set_xalign(1.0);
			self.usage.attach(&percent, 2, at as i32, 1, 1);
			let until = line_label(&limit.resets_at.map(resets).unwrap_or_default(), &["left"]);
			until.set_xalign(1.0);
			self.usage.attach(&until, 3, at as i32, 1, 1);
			let best = if accounts > 1 { format!(", the best of {accounts} accounts") } else { String::new() };
			label.set_tooltip_text(Some(&format!("{name}: {left:.0}% left of {}{best}", limit.label)));
		}
	}

	/// The keys go to the list, at the entry that is open.
	pub fn focus(&self) {
		match self.list.selected_row() {
			Some(row) => row.grab_focus(),
			None => self.list.grab_focus(),
		};
	}

	/// All entries, in the order of the list.
	pub fn entries(&self) -> Vec<Entry> {
		self.entries.borrow().clone()
	}

	/// Marks the entry the focused part shows.
	pub fn set_open(&self, key: Option<String>) {
		*self.open.borrow_mut() = key.clone();
		self.selecting.set(true);
		let widgets = key.and_then(|key| self.widgets.borrow().get(&key).cloned());
		match widgets {
			Some(widgets) => self.list.select_row(Some(&widgets.row)),
			None => self.list.unselect_all(),
		}
		self.selecting.set(false);
		self.update_slim();
	}

	pub fn refresh(&self) {
		let computers = self.computers.borrow().clone();
		let per_computer = computers.iter().map(|computer| rows(&computer.sessions(), &computer.terminals(), computer.home().as_deref(), Some(&computer.seen()))).collect();
		let entries: Vec<Entry> = merged(per_computer)
			.into_iter()
			.map(|(at, row)| Entry { computer: computers[at].clone(), row })
			.filter(|entry| !self.hidden.borrow().contains(&entry.key()))
			.collect();
		self.update_computers(&computers);
		self.update_updates(&computers);
		let name = match computers.as_slice() {
			[computer] => match computer.state() {
				State::Live | State::Connecting => computer.name(),
				State::Reconnecting => format!("{} · reconnecting", computer.name()),
				State::Away(_) | State::Refused(_) => format!("{} · away", computer.name()),
			},
			_ => String::new(),
		};
		self.computer_name.set_label(&name);
		// The list asks for headers while rows are added, and reads the entries then.
		*self.entries.borrow_mut() = entries.clone();
		let keys: Vec<String> = entries.iter().map(Entry::key).collect();
		let gone: Vec<Rc<RowWidgets>> = {
			let mut widgets = self.widgets.borrow_mut();
			let gone = widgets.iter().filter(|(key, _)| !keys.contains(key)).map(|(_, row)| row.clone()).collect();
			widgets.retain(|key, _| keys.contains(key));
			gone
		};
		for row in gone {
			self.list.remove(&row.row);
		}
		for (order, entry) in entries.iter().enumerate() {
			let key = entry.key();
			let known = self.widgets.borrow().get(&key).cloned();
			let row = match known {
				Some(row) => row,
				None => {
					let row = row_widgets(entry, &self.on_act, &self.on_name);
					row.row.set_widget_name(&order.to_string());
					self.widgets.borrow_mut().insert(key.clone(), row.clone());
					self.list.append(&row.row);
					row
				}
			};
			row.row.set_widget_name(&order.to_string());
			let first = computers.first().is_some_and(|first| Rc::ptr_eq(first, &entry.computer));
			let tag = (!first).then(|| entry.computer.name());
			update_row(&row, entry, tag.as_deref());
		}
		self.list.invalidate_sort();
		self.list.invalidate_headers();
		let open = self.open.borrow().clone();
		self.set_open(open);
		self.update_edge();
	}

	/// The computers, at the top, only when there is more than one.
	fn update_computers(&self, computers: &[Rc<Computer>]) {
		while let Some(child) = self.computers_box.first_child() {
			self.computers_box.remove(&child);
		}
		self.computers_box.set_visible(computers.len() > 1);
		if computers.len() < 2 {
			return;
		}
		self.computers_box.append(&gtk::Label::builder().label("Computers").xalign(0.0).css_classes(["section-title"]).build());
		for computer in computers {
			self.computers_box.append(&computer_row(computer));
		}
	}

	fn update_updates(&self, computers: &[Rc<Computer>]) {
		while let Some(child) = self.updates.first_child() {
			self.updates.remove(&child);
		}
		let old: Vec<&Rc<Computer>> = computers.iter().filter(|computer| computer.terminals_need_update()).collect();
		for computer in &old {
			self.updates.append(&text_label(&format!("Update omp on {} to see its terminals here.", escape(&computer.name())), &["quiet", "small"]));
		}
		self.updates.set_visible(!old.is_empty());
	}

	fn update_edge(&self) {
		let asks = self.entries.borrow().iter().filter(|entry| entry.needs_you()).count();
		let Some(first) = self.entries.borrow().iter().find(|entry| entry.needs_you()).and_then(|entry| self.widgets.borrow().get(&entry.key()).cloned()) else {
			self.edge.set_visible(false);
			return;
		};
		let hidden = first.row.compute_bounds(&self.list).is_some_and(|bounds| {
			let Some(scroller) = self.list.ancestor(gtk::ScrolledWindow::static_type()).and_downcast::<gtk::ScrolledWindow>() else { return false };
			let top = scroller.vadjustment().value() as f32;
			bounds.y() + bounds.height() < top + 4.0
		});
		self.edge.set_label(&if asks == 1 { "↑ 1 needs you".to_owned() } else { format!("↑ {asks} need you") });
		self.edge.set_visible(hidden);
	}

	fn update_slim(&self) {
		while let Some(child) = self.slim_tiles.first_child() {
			self.slim_tiles.remove(&child);
		}
		let open = self.open.borrow().clone();
		for entry in self.entries.borrow().iter() {
			let tile = tile_label(entry);
			let row = gtk::Box::new(gtk::Orientation::Horizontal, 2);
			row.append(&signed(&tile, entry));
			let sign = match entry.row.sign(&entry.computer.seen()) {
				Sign::Asks => Some(("?", "sign-asks")),
				Sign::Failed => Some(("!", "sign-failed")),
				Sign::New => Some(("●", "sign-new")),
				_ => None,
			};
			let mark = gtk::Label::builder().label(sign.map_or(" ", |(text, _)| text)).width_chars(1).build();
			if let Some((_, class)) = sign {
				mark.add_css_class(class);
			}
			row.append(&mark);
			let button = gtk::Button::builder().child(&row).css_classes(["tile-button"]).tooltip_text(format!("{} — {}", entry.row.name, entry.row.quiet_line())).build();
			button.add_css_class(&hue_class(&entry.row.name));
			if open.as_deref() == Some(entry.key().as_str()) {
				button.add_css_class("open");
			}
			let on_act = self.on_act.clone();
			let entry = entry.clone();
			button.connect_clicked(move |_| on_act(&entry, Act::Open));
			self.slim_tiles.append(&button);
		}
	}
}

/// A computer as the sidebar lists it when there are several: how it is reached, and why not when it is away, with a
/// way to try again at once.
fn computer_row(computer: &Rc<Computer>) -> gtk::Widget {
	let row = gtk::Box::builder().orientation(gtk::Orientation::Horizontal).spacing(8).css_classes(["computer-row"]).build();
	let icon = if computer.config.ssh.is_some() { "network-server-symbolic" } else { "computer-symbolic" };
	row.append(&gtk::Image::builder().icon_name(icon).css_classes(["quiet"]).valign(gtk::Align::Start).build());
	let column = gtk::Box::new(gtk::Orientation::Vertical, 1);
	column.set_hexpand(true);
	column.append(&line_label(&computer.name(), &["entry-name"]));
	let state = computer.state();
	if let State::Away(why) | State::Refused(why) = &state {
		let reason = gtk::Label::builder().label(why.lines().last().unwrap_or(why)).xalign(0.0).wrap(true).css_classes(["entry-line"]).build();
		column.append(&reason);
		let again = gtk::Button::builder().label("Try again").css_classes(["flat", "accent", "try-again"]).halign(gtk::Align::Start).build();
		let target = Rc::downgrade(computer);
		again.connect_clicked(move |_| {
			if let Some(computer) = target.upgrade() {
				computer.retry_now();
			}
		});
		column.append(&again);
	}
	row.append(&column);
	let dot = gtk::Label::builder().label("●").valign(gtk::Align::Start).css_classes(["condition"]).build();
	dot.add_css_class(match state {
		State::Live => "live",
		State::Connecting | State::Reconnecting => "coming",
		State::Away(_) | State::Refused(_) => "away",
	});
	row.append(&dot);
	row.upcast()
}

/// The sign of an agent that is not Omoi Agent, in its color.
pub fn agent_sign(agent: &str) -> gtk::Label {
	let (sign, tint) = agent_mark(agent);
	gtk::Label::builder().label(sign).css_classes(["agent-sign", &format!("hue-{}", tint.name())]).valign(gtk::Align::Center).build()
}

/// The tile of a session, with the sign of its agent in the corner where that is not Omoi Agent.
fn signed(tile: &gtk::Label, entry: &Entry) -> gtk::Widget {
	let Some(agent) = entry.row.session.as_ref().and_then(|session| session.agent.as_deref()) else { return tile.clone().upcast() };
	let sign = agent_sign(agent);
	sign.set_halign(gtk::Align::End);
	sign.set_valign(gtk::Align::End);
	sign.add_css_class("corner");
	let over = gtk::Overlay::builder().child(tile).valign(gtk::Align::Center).build();
	over.add_overlay(&sign);
	over.upcast()
}

fn tile_label(entry: &Entry) -> gtk::Label {
	let letter: String = entry.row.name.chars().find(|c| c.is_alphanumeric()).map(|c| c.to_uppercase().collect()).unwrap_or_else(|| "·".into());
	let tile = gtk::Label::builder().label(letter).css_classes(["tile"]).valign(gtk::Align::Center).build();
	if entry.row.session.is_some() {
		tile.add_css_class(&hue_class(&entry.row.name));
	} else {
		tile.add_css_class("hue-quiet");
	}
	tile
}

impl RowWidgets {
	/// Its name in a field, all of it chosen: Enter names it, an empty name gives it back its own, Esc leaves it.
	fn begin_naming(&self) {
		self.named.replace(Some(self.entry.borrow().clone()));
		self.naming.set_text(&self.entry.borrow().row.name);
		self.names.set_visible_child_name("naming");
		self.naming.grab_focus();
		self.naming.select_region(0, -1);
	}

	/// The row as it was when naming began, once: hiding the field takes the keys away, which ends it again.
	fn end_naming(&self) -> Option<Entry> {
		let named = self.named.take();
		self.names.set_visible_child_name("name");
		named
	}
}

fn row_widgets(entry: &Entry, on_act: &OnAct, on_name: &OnName) -> Rc<RowWidgets> {
	let row = gtk::ListBoxRow::new();
	let grid = gtk::Grid::builder().column_spacing(9).row_spacing(1).build();
	let tile = tile_label(entry);
	let name = line_label("", &["entry-name"]);
	let naming = gtk::Entry::builder().css_classes(["entry-name"]).placeholder_text("Its own name").tooltip_text("Enter names it; an empty name gives it back its own. Esc leaves it.").build();
	let names = gtk::Stack::builder().hhomogeneous(false).vhomogeneous(false).build();
	names.add_named(&name, Some("name"));
	names.add_named(&naming, Some("naming"));
	let sign = gtk::Stack::new();
	sign.add_named(&gtk::Label::new(None), Some("nothing"));
	sign.add_named(&gtk::Label::builder().label("?").css_classes(["sign-asks"]).build(), Some("asks"));
	sign.add_named(&gtk::Label::builder().label("!").css_classes(["sign-failed"]).build(), Some("failed"));
	sign.add_named(&gtk::Label::builder().label("●").css_classes(["sign-new"]).build(), Some("new"));
	sign.add_named(&adw::Spinner::builder().width_request(11).height_request(11).css_classes(["spinner-hue"]).build(), Some("works"));
	let age_label = line_label("", &["age"]);
	age_label.set_xalign(1.0);
	let tag = line_label("", &["computer-tag"]);
	tag.set_visible(false);
	let line = line_label("", &["entry-line"]);
	let place = Place::new(&["entry-line", "place"]);
	place.set_hexpand(true);
	// The age gives way to the × while the pointer is on the row.
	let close = gtk::Button::builder().icon_name("window-close-symbolic").css_classes(["flat", "circular", "close-entry"]).valign(gtk::Align::Center).build();
	close.set_tooltip_text(Some(if entry.row.session.is_some() { "End this session (Delete); it can be resumed. Undo for a few seconds." } else { "Close this terminal (Delete). Undo for a few seconds." }));
	let end = gtk::Stack::builder().hhomogeneous(false).halign(gtk::Align::End).build();
	end.add_named(&age_label, Some("age"));
	end.add_named(&close, Some("close"));
	let top = gtk::Box::new(gtk::Orientation::Horizontal, 6);
	top.append(&names);
	top.append(&sign);
	if entry.row.session.is_some() {
		let spacer = gtk::Box::builder().hexpand(true).build();
		top.append(&spacer);
		top.append(&end);
		let bottom = gtk::Box::new(gtk::Orientation::Horizontal, 6);
		bottom.append(&tag);
		bottom.append(&line);
		bottom.append(&place);
		line.set_hexpand(true);
		grid.attach(&signed(&tile, entry), 0, 0, 1, 1);
		grid.attach(&top, 1, 0, 1, 1);
		grid.attach(&bottom, 1, 1, 1, 1);
	} else {
		let mark = gtk::Label::builder().label("›").css_classes(["terminal-mark"]).width_chars(2).build();
		name.set_width_chars(TERMINAL_NAME);
		name.set_max_width_chars(TERMINAL_NAME);
		sign.set_visible(false);
		for part in [tag.upcast_ref::<gtk::Widget>(), line.upcast_ref(), place.upcast_ref(), end.upcast_ref()] {
			top.append(part);
		}
		grid.attach(&mark, 0, 0, 1, 1);
		grid.attach(&top, 1, 0, 1, 1);
	}
	row.set_child(Some(&grid));
	let widgets = Rc::new(RowWidgets { row, tile, name, names, naming, named: RefCell::default(), sign, age: age_label, tag, line, place, entry: RefCell::new(entry.clone()) });
	let (weak, on_name) = (Rc::downgrade(&widgets), on_name.clone());
	widgets.naming.connect_activate(move |naming| {
		let Some(widgets) = weak.upgrade() else { return };
		let typed = naming.text().to_string();
		// The row as it was asked about: what it shows meanwhile is not what is named.
		if let Some(entry) = widgets.end_naming()
			&& typed != entry.row.name
		{
			on_name(&entry, typed);
		}
	});
	// Esc, or the keys gone elsewhere, leave it as it was.
	let keys = gtk::EventControllerKey::new();
	let weak = Rc::downgrade(&widgets);
	keys.connect_key_pressed(move |_, key, _, _| match (key, weak.upgrade()) {
		(gdk::Key::Escape, Some(widgets)) => {
			widgets.end_naming();
			widgets.row.grab_focus();
			glib::Propagation::Stop
		}
		_ => glib::Propagation::Proceed,
	});
	widgets.naming.add_controller(keys);
	let left = gtk::EventControllerFocus::new();
	let weak = Rc::downgrade(&widgets);
	left.connect_leave(move |_| {
		if let Some(widgets) = weak.upgrade() {
			widgets.end_naming();
		}
	});
	widgets.naming.add_controller(left);
	let act = |act: Act| {
		let (weak, on_act) = (Rc::downgrade(&widgets), on_act.clone());
		move || {
			if let Some(widgets) = weak.upgrade() {
				let entry = widgets.entry.borrow().clone();
				on_act(&entry, act);
			}
		}
	};
	let run = act(Act::Close);
	close.connect_clicked(move |_| run());
	let pointer = gtk::EventControllerMotion::new();
	let (enters, leaves) = (end.clone(), end);
	pointer.connect_enter(move |_, _, _| enters.set_visible_child_name("close"));
	pointer.connect_leave(move |_| leaves.set_visible_child_name("age"));
	widgets.row.add_controller(pointer);
	// What else can be done with it, under the right button.
	let actions = gio::SimpleActionGroup::new();
	for (name, what) in [("open", Act::Open), ("beside", Act::Beside), ("below", Act::Below), ("terminal", Act::Terminal), ("fork", Act::Fork), ("stop", Act::Stop), ("close", Act::Close)] {
		let action = gio::SimpleAction::new(name, None);
		let run = act(what);
		action.connect_activate(move |_, _| run());
		actions.add_action(&action);
	}
	let rename = gio::SimpleAction::new("rename", None);
	let weak = Rc::downgrade(&widgets);
	rename.connect_activate(move |_, _| {
		if let Some(widgets) = weak.upgrade() {
			widgets.begin_naming();
		}
	});
	actions.add_action(&rename);
	widgets.row.insert_action_group("entry", Some(&actions));
	let click = gtk::GestureClick::builder().button(gdk::BUTTON_SECONDARY).build();
	let weak = Rc::downgrade(&widgets);
	click.connect_pressed(move |_, _, x, y| {
		let Some(widgets) = weak.upgrade() else { return };
		let popover = gtk::PopoverMenu::from_model(Some(&menu(&widgets.entry.borrow())));
		popover.set_parent(&widgets.row);
		popover.set_has_arrow(false);
		popover.set_halign(gtk::Align::Start);
		popover.set_pointing_to(Some(&gdk::Rectangle::new(x as i32, y as i32, 1, 1)));
		// It goes with the row's parent only once its choice ran.
		popover.connect_closed(|popover| {
			let popover = popover.clone();
			glib::idle_add_local_once(move || popover.unparent());
		});
		popover.popup();
	});
	widgets.row.add_controller(click);
	// Dropped on a part's edge, it opens beside it there; in its middle, in its place.
	let drag = gtk::DragSource::builder().actions(gdk::DragAction::COPY).build();
	let weak = Rc::downgrade(&widgets);
	drag.connect_prepare(move |drag, x, y| {
		let widgets = weak.upgrade()?;
		drag.set_icon(Some(&gtk::WidgetPaintable::new(Some(&widgets.row))), x as i32, y as i32);
		Some(gdk::ContentProvider::for_value(&crate::deck::Dragged(widgets.entry.borrow().key()).to_value()))
	});
	widgets.row.add_controller(drag);
	widgets
}

fn menu(entry: &Entry) -> gio::Menu {
	let menu = gio::Menu::new();
	let opens = gio::Menu::new();
	opens.append(Some("Open"), Some("entry.open"));
	opens.append(Some("Open Beside"), Some("entry.beside"));
	opens.append(Some("Open Below"), Some("entry.below"));
	let session = entry.row.session.as_ref();
	if session.is_some() && entry.row.terminal.is_some() {
		opens.append(Some("Show Its Terminal"), Some("entry.terminal"));
	}
	menu.append_section(None, &opens);
	let names = gio::Menu::new();
	names.append(Some("Rename…"), Some("entry.rename"));
	if session.is_some_and(|session| entry.computer.can_fork(session)) {
		names.append(Some("Fork"), Some("entry.fork"));
	}
	menu.append_section(None, &names);
	let ends = gio::Menu::new();
	if session.is_some_and(|session| session.status == Status::Working && session.controllable) {
		ends.append(Some("Stop"), Some("entry.stop"));
	}
	ends.append(Some(if session.is_some() { "End Session" } else { "Close Terminal" }), Some("entry.close"));
	menu.append_section(None, &ends);
	menu
}

/// `tag` names the computer on rows of every computer but the first.
fn update_row(widgets: &RowWidgets, entry: &Entry, tag: Option<&str>) {
	*widgets.entry.borrow_mut() = entry.clone();
	let row = &entry.row;
	for class in widgets.row.css_classes() {
		if class.starts_with("hue-") || class == "asks" || class == "replied" {
			widgets.row.remove_css_class(&class);
		}
	}
	widgets.row.add_css_class(&hue_class(&row.name));
	if row.section == Section::Asks {
		widgets.row.add_css_class("asks");
	}
	if row.section == Section::Replied {
		widgets.row.add_css_class("replied");
	}
	let letter: String = row.name.chars().find(|c| c.is_alphanumeric()).map(|c| c.to_uppercase().collect()).unwrap_or_else(|| "·".into());
	widgets.tile.set_label(&letter);
	for class in widgets.tile.css_classes() {
		if class.starts_with("hue-") {
			widgets.tile.remove_css_class(&class);
		}
	}
	widgets.tile.add_css_class(&if row.session.is_some() { hue_class(&row.name) } else { "hue-quiet".into() });
	widgets.name.set_label(&row.name);
	widgets.name.set_tooltip_text(Some(&row.name));
	widgets.age.set_label(&age(now() - row.since / 1000.0));
	widgets.tag.set_label(tag.unwrap_or_default());
	widgets.tag.set_visible(tag.is_some());
	// A session says what it does, or else where it is; a terminal says what runs, and where.
	let line = if row.session.is_some() { row.quiet_line() } else { row.topic.clone() };
	widgets.line.set_label(&line);
	widgets.line.set_tooltip_text(Some(&line));
	widgets.line.set_visible(!line.is_empty());
	widgets.place.set_path(&row.place);
	widgets.place.set_visible(row.session.is_none() || line.is_empty());
	widgets.line.remove_css_class("asks");
	widgets.line.remove_css_class("failed");
	let sign = row.sign(&entry.computer.seen());
	match sign {
		Sign::Asks => widgets.line.add_css_class("asks"),
		Sign::Failed => widgets.line.add_css_class("failed"),
		_ => {}
	}
	widgets.sign.set_visible_child_name(match sign {
		Sign::Asks => "asks",
		Sign::Failed => "failed",
		Sign::New => "new",
		Sign::Works => "works",
		Sign::Nothing => "nothing",
	});
	let dim = !matches!(entry.computer.state(), State::Live | State::Connecting);
	widgets.row.set_opacity(if dim { 0.6 } else { 1.0 });
}
