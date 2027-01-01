//! All that is new, in one small panel: a session of an agent or a terminal of its own, in any folder of a computer. The
//! folders used most stand first, as their sessions are named: a click or Ctrl+1 to Ctrl+9 starts a session there, with
//! Alt it goes on with the last conversation there. The folder begins with that of what is open; under it stand the
//! recent folders, or the computer's own as one types. Enter starts.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use adw::prelude::*;
use gtk::{gdk, glib};
use omoi_core::hub::{AgentOffer, Folders, RecentWork, Request};
use omoi_core::list::shortened;
use omoi_core::recent::{self, Recent};

use crate::computer::Computer;
use crate::markdown::escape;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
	Session,
	Terminal,
}

impl Kind {
	fn name(self) -> &'static str {
		match self {
			Kind::Session => "session",
			Kind::Terminal => "terminal",
		}
	}
}

/// What starts, and where: a folder, or a saved conversation to go on with in it.
pub struct Start {
	pub computer: Rc<Computer>,
	pub kind: Kind,
	pub cwd: String,
	pub session_id: Option<String>,
	/// The agent of a new session; none for Omoi Agent.
	pub agent: Option<String>,
}

pub struct Asked {
	pub computers: Vec<Rc<Computer>>,
	/// The computer it begins with, by its place among them.
	pub first: usize,
	pub kind: Kind,
	/// The folder of what is open there.
	pub folder: Option<String>,
}

/// How many rows a list shows.
const MOST: usize = 8;
/// The folders used most: one for each of Ctrl+1 to Ctrl+9.
const STARTS: usize = 9;
/// Typing is asked about once it pauses this long.
const TYPED: std::time::Duration = std::time::Duration::from_millis(60);

struct Panel {
	dialog: glib::WeakRef<adw::Dialog>,
	computers: Vec<Rc<Computer>>,
	chosen: Cell<usize>,
	kind: Cell<Kind>,
	path: adw::EntryRow,
	/// The folders used most, three to a line, two where it is narrow.
	quick: adw::PreferencesGroup,
	tiles: gtk::FlowBox,
	starts: RefCell<Vec<recent::Start>>,
	/// Omoi Agent and those the computer offers beside it, and the one chosen.
	agents: adw::PreferencesGroup,
	agent_chips: gtk::FlowBox,
	offers: RefCell<Vec<AgentOffer>>,
	agent: RefCell<Option<AgentOffer>>,
	/// The user changed the folder: the computer's folders for it show, not the recent ones.
	is_typed: Cell<bool>,
	folders: adw::PreferencesGroup,
	saved: adw::PreferencesGroup,
	rows: RefCell<Vec<(adw::PreferencesGroup, adw::ActionRow)>>,
	recent: RefCell<Option<RecentWork>>,
	asked: RefCell<Recent>,
	found: Cell<u64>,
	start: Box<dyn Fn(Start)>,
}

/// Shows the panel; `start` gets what the user chose, once, and the panel closes.
pub fn present(parent: &impl IsA<gtk::Widget>, asked: Asked, start: impl Fn(Start) + 'static) {
	let Asked { computers, first, kind, folder } = asked;
	let page = adw::PreferencesPage::new();
	let quick = adw::PreferencesGroup::builder().title("Start in").description("Ctrl+1 to Ctrl+9 start a session; with Alt, or a right click, it goes on with the last conversation there").visible(false).build();
	let tiles = gtk::FlowBox::builder().min_children_per_line(2).max_children_per_line(3).homogeneous(true).selection_mode(gtk::SelectionMode::None).column_spacing(8).row_spacing(8).build();
	quick.add(&tiles);
	page.add(&quick);
	let agents = adw::PreferencesGroup::builder().visible(false).build();
	let agent_chips = gtk::FlowBox::builder().min_children_per_line(3).max_children_per_line(6).selection_mode(gtk::SelectionMode::None).column_spacing(6).row_spacing(6).build();
	agents.add(&agent_chips);
	page.add(&agents);
	let place = adw::PreferencesGroup::new();
	let chooser = adw::ComboRow::builder().title("Computer").build();
	let names: Vec<String> = computers.iter().map(|computer| computer.name()).collect();
	chooser.set_model(Some(&gtk::StringList::new(&names.iter().map(String::as_str).collect::<Vec<_>>())));
	chooser.set_selected(first as u32);
	if computers.len() > 1 {
		place.add(&chooser);
	}
	let path = adw::EntryRow::builder().title("Folder").build();
	place.add(&path);
	page.add(&place);
	let folders = adw::PreferencesGroup::new();
	let saved = adw::PreferencesGroup::builder().title("Or go on with").visible(false).build();
	page.add(&folders);
	page.add(&saved);

	let kinds = adw::ToggleGroup::new();
	kinds.add(adw::Toggle::builder().name(Kind::Session.name()).label("Session").icon_name("starred-symbolic").tooltip("An agent works in the folder").build());
	kinds.add(adw::Toggle::builder().name(Kind::Terminal.name()).label("Terminal").icon_name("utilities-terminal-symbolic").tooltip("A shell in tmux, in the folder").build());
	kinds.set_active_name(Some(kind.name()));
	let go = gtk::Button::builder().label("Start").css_classes(["suggested-action"]).build();
	let cancel = gtk::Button::builder().label("Cancel").build();
	let header = adw::HeaderBar::builder().show_end_title_buttons(false).show_start_title_buttons(false).title_widget(&kinds).build();
	header.pack_start(&cancel);
	header.pack_end(&go);
	let view = adw::ToolbarView::builder().content(&page).build();
	view.add_top_bar(&header);
	let dialog = adw::Dialog::builder().title("New").content_width(560).content_height(620).child(&view).focus_widget(&path).build();

	let panel = Rc::new(Panel {
		dialog: dialog.downgrade(),
		computers,
		chosen: Cell::new(first),
		kind: Cell::new(kind),
		path: path.clone(),
		quick,
		tiles,
		starts: RefCell::default(),
		agents,
		agent_chips,
		offers: RefCell::default(),
		agent: RefCell::default(),
		is_typed: Cell::new(false),
		folders,
		saved,
		rows: RefCell::default(),
		recent: RefCell::default(),
		asked: RefCell::default(),
		found: Cell::new(0),
		start: Box::new(start),
	});
	panel.show_folder(folder.as_deref());
	panel.ask_recent();
	panel.ask_agents();

	let weak = Rc::downgrade(&panel);
	kinds.connect_active_name_notify(move |kinds| {
		let Some(panel) = weak.upgrade() else { return };
		panel.kind.set(if kinds.active_name().is_some_and(|name| name == Kind::Terminal.name()) { Kind::Terminal } else { Kind::Session });
		panel.show_quick();
		panel.show_agents();
		panel.show_saved();
		panel.path.grab_focus();
	});
	let weak = Rc::downgrade(&panel);
	chooser.connect_selected_notify(move |chooser| {
		let Some(panel) = weak.upgrade() else { return };
		panel.chosen.set(chooser.selected() as usize);
		// Nothing of the computer chosen before stays to start on this one, also when this one does not answer.
		panel.recent.take();
		panel.starts.take();
		panel.offers.take();
		panel.agent.take();
		panel.show_agents();
		panel.show_folder(None);
		panel.show_quick();
		panel.show_recent();
		panel.show_saved();
		panel.ask_recent();
		panel.ask_agents();
	});
	let weak = Rc::downgrade(&panel);
	path.connect_changed(move |_| {
		if let Some(panel) = weak.upgrade() {
			panel.typed();
		}
	});
	let weak = Rc::downgrade(&panel);
	path.connect_entry_activated(move |_| {
		if let Some(panel) = weak.upgrade() {
			panel.go();
		}
	});
	let weak = Rc::downgrade(&panel);
	go.connect_clicked(move |_| {
		if let Some(panel) = weak.upgrade() {
			panel.go();
		}
	});
	// Tab goes into the first folder found, as in a shell.
	let keys = gtk::EventControllerKey::new();
	keys.set_propagation_phase(gtk::PropagationPhase::Capture);
	let weak = Rc::downgrade(&panel);
	keys.connect_key_pressed(move |_, key, _, modifiers| {
		let Some(panel) = weak.upgrade() else { return glib::Propagation::Proceed };
		let first = panel.rows.borrow().iter().find(|(group, _)| group == &panel.folders).map(|(_, row)| row.widget_name().to_string());
		match first {
			Some(first) if key == gdk::Key::Tab && modifiers.is_empty() && panel.is_typed.get() => {
				panel.go_in(&first);
				glib::Propagation::Stop
			}
			_ => glib::Propagation::Proceed,
		}
	});
	path.add_controller(keys);
	// Ctrl+1 to Ctrl+9 start in the folders used most; with Alt, they go on with the last conversation there.
	let numbers = gtk::EventControllerKey::new();
	numbers.set_propagation_phase(gtk::PropagationPhase::Capture);
	let weak = Rc::downgrade(&panel);
	numbers.connect_key_pressed(move |_, key, _, modifiers| {
		let Some(panel) = weak.upgrade() else { return glib::Propagation::Proceed };
		let number = key.to_unicode().and_then(|c| c.to_digit(10)).filter(|number| (1..=9).contains(number));
		let continues = modifiers.contains(gdk::ModifierType::ALT_MASK);
		match number {
			Some(number) if modifiers.contains(gdk::ModifierType::CONTROL_MASK) && panel.quick.is_visible() => {
				let start = panel.starts.borrow().get(number as usize - 1).cloned();
				if let Some(start) = start {
					panel.go_quick(start, continues);
				}
				glib::Propagation::Stop
			}
			_ => glib::Propagation::Proceed,
		}
	});
	view.add_controller(numbers);
	cancel.connect_clicked(glib::clone!(
		#[weak]
		dialog,
		move |_| {
			dialog.close();
		}
	));
	// The dialog keeps its panel; what its widgets call holds it weakly.
	let kept = RefCell::new(Some(panel));
	dialog.connect_closed(move |_| drop(kept.take()));
	dialog.present(Some(parent));
}

impl Panel {
	fn computer(&self) -> Rc<Computer> {
		self.computers[self.chosen.get().min(self.computers.len() - 1)].clone()
	}

	/// A path as the user reads it, with `~` for the home folder.
	fn short(&self, path: &str) -> String {
		shortened(path, self.computer().home().as_deref())
	}

	/// A typed path as the computer has it: `~` is its home.
	fn whole(&self, typed: &str) -> String {
		let typed = typed.trim();
		let typed = if typed.len() > 1 { typed.trim_end_matches('/') } else { typed };
		match self.computer().home() {
			Some(home) if typed == "~" || typed.starts_with("~/") => format!("{home}{}", &typed[1..]),
			_ => typed.to_owned(),
		}
	}

	/// The folder it begins with: what is open, or the home folder until the recent ones come.
	fn show_folder(self: &Rc<Self>, folder: Option<&str>) {
		self.path.set_text(&folder.map(|folder| self.short(folder)).unwrap_or_else(|| "~".into()));
		self.path.set_position(-1);
		self.is_typed.set(false);
	}

	fn ask_recent(self: &Rc<Self>) {
		let this = self.asked.borrow_mut().ask();
		let call = self.computer().ask::<RecentWork>(&Request::Recent);
		let weak = Rc::downgrade(self);
		glib::spawn_future_local(async move {
			let answer = call.await;
			let Some(panel) = weak.upgrade().filter(|panel| panel.asked.borrow().is_latest(this)) else { return };
			match answer {
				Ok(work) => {
					*panel.starts.borrow_mut() = recent::starts(&work, STARTS);
					*panel.recent.borrow_mut() = Some(work);
				}
				Err(failure) => panel.folders.set_description(Some(&escape(&failure.to_string()))),
			}
			panel.show_quick();
			panel.show_recent();
			panel.show_saved();
		});
	}

	fn ask_agents(self: &Rc<Self>) {
		let computer = self.computer();
		if !computer.has("agents") {
			return;
		}
		let call = computer.ask::<Vec<AgentOffer>>(&Request::Agents);
		let weak = Rc::downgrade(self);
		glib::spawn_future_local(async move {
			let answer = call.await;
			let Some(panel) = weak.upgrade().filter(|panel| Rc::ptr_eq(&panel.computer(), &computer)) else { return };
			match answer {
				Ok(offers) => *panel.offers.borrow_mut() = offers,
				Err(failure) => panel.agents.set_description(Some(&escape(&failure.to_string()))),
			}
			panel.show_agents();
		});
	}

	/// Which agent a new session runs. One that cannot start says why, where it is chosen.
	fn show_agents(self: &Rc<Self>) {
		self.agent_chips.remove_all();
		let offers = self.offers.borrow();
		self.agents.set_visible(self.kind.get() == Kind::Session && !offers.is_empty());
		let omoi = gtk::ToggleButton::builder().label("Omoi Agent").active(self.agent.borrow().is_none()).css_classes(["agent-chip"]).build();
		self.agent_chips.append(&omoi);
		self.on_agent(&omoi, None);
		for offer in offers.iter() {
			let inside = gtk::Box::builder().spacing(6).halign(gtk::Align::Center).build();
			inside.append(&crate::sidebar::agent_sign(&offer.id));
			inside.append(&gtk::Label::new(Some(&offer.name)));
			let chip = gtk::ToggleButton::builder().child(&inside).group(&omoi).active(self.agent.borrow().as_ref() == Some(offer)).css_classes(["agent-chip"]).build();
			if offer.problem.is_some() {
				chip.add_css_class("dim-label");
			}
			self.agent_chips.append(&chip);
			self.on_agent(&chip, Some(offer.clone()));
		}
	}

	fn on_agent(self: &Rc<Self>, chip: &gtk::ToggleButton, offer: Option<AgentOffer>) {
		let weak = Rc::downgrade(self);
		chip.connect_toggled(move |chip| {
			let Some(panel) = weak.upgrade().filter(|_| chip.is_active()) else { return };
			panel.agents.set_description(offer.as_ref().and_then(|offer| offer.problem.as_deref()).map(escape).as_deref());
			panel.agent.replace(offer.clone());
			panel.path.grab_focus();
		});
	}

	fn clear(&self, group: &adw::PreferencesGroup) {
		self.rows.borrow_mut().retain(|(shown, row)| {
			if shown == group {
				group.remove(row);
			}
			shown != group
		});
	}

	fn show_recent(self: &Rc<Self>) {
		if self.is_typed.get() {
			return;
		}
		let recent: Vec<String> = self.recent.borrow().iter().flat_map(|work| work.projects.iter().map(|project| project.cwd.clone())).collect();
		let here = self.whole(&self.path.text());
		self.show_folders("Recent folders", recent.into_iter().filter(|cwd| *cwd != here).take(MOST));
	}

	fn show_folders(self: &Rc<Self>, title: &str, folders: impl Iterator<Item = String>) {
		self.clear(&self.folders);
		self.folders.set_title(title);
		let mut any = false;
		for folder in folders {
			any = true;
			let name = folder.rsplit('/').find(|part| !part.is_empty()).unwrap_or(&folder).to_owned();
			let row = adw::ActionRow::builder().title(escape(&name)).subtitle(escape(&self.short(&folder))).activatable(true).build();
			row.set_widget_name(&folder);
			row.add_prefix(&gtk::Image::from_icon_name("folder-symbolic"));
			let inside = gtk::Button::builder().icon_name("go-next-symbolic").tooltip_text("Look inside (Tab)").css_classes(["flat"]).valign(gtk::Align::Center).build();
			let (weak, target) = (Rc::downgrade(self), folder.clone());
			inside.connect_clicked(move |_| {
				if let Some(panel) = weak.upgrade() {
					panel.go_in(&target);
				}
			});
			row.add_suffix(&inside);
			let weak = Rc::downgrade(self);
			row.connect_activated(move |_| {
				if let Some(panel) = weak.upgrade() {
					panel.start(folder.clone(), None);
				}
			});
			self.folders.add(&row);
			self.rows.borrow_mut().push((self.folders.clone(), row));
		}
		self.folders.set_visible(any);
	}

	/// The folders used most, as their sessions are named; a session starts there, or goes on with its last
	/// conversation. A terminal has none.
	fn show_quick(self: &Rc<Self>) {
		self.tiles.remove_all();
		let starts = if self.kind.get() == Kind::Session { self.starts.borrow().clone() } else { Vec::new() };
		self.quick.set_visible(!starts.is_empty());
		for (index, start) in starts.into_iter().enumerate() {
			let sign = gtk::Label::builder().label(start.icon.clone().unwrap_or_else(|| start.name.chars().find(|c| c.is_alphanumeric()).map(|c| c.to_uppercase().collect()).unwrap_or_default())).css_classes(["tile", &crate::look::hue_class(&start.name)]).build();
			let name = gtk::Label::builder().label(&start.name).ellipsize(gtk::pango::EllipsizeMode::End).hexpand(true).xalign(0.0).build();
			let key = gtk::Label::builder().label(format!("Ctrl+{}", index + 1)).css_classes(["dim-label", "caption"]).build();
			let inside = gtk::Box::builder().spacing(8).build();
			inside.append(&sign);
			inside.append(&name);
			inside.append(&key);
			let goes_on = start.title.as_ref().filter(|_| start.session_id.is_some()).map(|title| format!("; with Alt, or a right click, it goes on with {title}")).unwrap_or_default();
			let tile = gtk::Button::builder().child(&inside).css_classes(["card"]).tooltip_text(format!("A session in {}{goes_on}", self.short(&start.cwd))).build();
			// Alt goes on with the last conversation there, as a right click does.
			let (weak, chosen) = (Rc::downgrade(self), start.clone());
			tile.connect_clicked(move |tile| {
				let continues = tile.display().default_seat().and_then(|seat| seat.keyboard()).is_some_and(|keyboard| keyboard.modifier_state().contains(gdk::ModifierType::ALT_MASK));
				if let Some(panel) = weak.upgrade() {
					panel.go_quick(chosen.clone(), continues);
				}
			});
			let right = gtk::GestureClick::builder().button(gdk::BUTTON_SECONDARY).build();
			let weak = Rc::downgrade(self);
			right.connect_pressed(move |_, _, _, _| {
				if let Some(panel) = weak.upgrade() {
					panel.go_quick(start.clone(), true);
				}
			});
			tile.add_controller(right);
			self.tiles.append(&tile);
		}
	}

	/// A session in a folder used most, or its last conversation there.
	fn go_quick(&self, start: recent::Start, continues: bool) {
		match (continues, start.session_id) {
			(true, None) => self.quick.set_description(Some(&escape(&format!("{} has no conversation to go on with here", start.name)))),
			(true, session_id) => self.start(start.cwd, session_id),
			(false, _) => self.start(start.cwd, None),
		}
	}

	/// Conversations a session can go on with; a terminal has none.
	fn show_saved(self: &Rc<Self>) {
		self.clear(&self.saved);
		let saved = match (self.kind.get(), &*self.recent.borrow()) {
			(Kind::Session, Some(work)) => work.sessions.iter().take(MOST).cloned().collect(),
			_ => Vec::new(),
		};
		self.saved.set_visible(!saved.is_empty());
		for conversation in saved {
			let row = adw::ActionRow::builder().title(escape(&conversation.title)).subtitle(escape(&self.short(&conversation.cwd))).activatable(true).build();
			match &conversation.agent {
				Some(agent) => row.add_prefix(&crate::sidebar::agent_sign(agent)),
				None => row.add_prefix(&gtk::Image::from_icon_name("document-open-recent-symbolic")),
			}
			let weak = Rc::downgrade(self);
			row.connect_activated(move |_| {
				if let Some(panel) = weak.upgrade() {
					panel.start(conversation.cwd.clone(), Some(conversation.session_id.clone()));
				}
			});
			self.saved.add(&row);
			self.rows.borrow_mut().push((self.saved.clone(), row));
		}
	}

	/// Into a folder: the field takes it, and the computer lists what is in it.
	fn go_in(self: &Rc<Self>, folder: &str) {
		self.path.set_text(&format!("{}/", self.short(folder).trim_end_matches('/')));
		self.path.grab_focus();
		self.path.set_position(-1);
	}

	/// The list follows what is typed.
	fn typed(self: &Rc<Self>) {
		self.is_typed.set(true);
		self.found.set(self.found.get() + 1);
		let this = self.found.get();
		if !self.computer().has("folders") {
			return;
		}
		let weak = Rc::downgrade(self);
		glib::spawn_future_local(async move {
			glib::timeout_future(TYPED).await;
			let Some(call) = weak.upgrade().filter(|panel| panel.found.get() == this).map(|panel| panel.computer().ask::<Folders>(&Request::Folders { path: panel.path.text().to_string() })) else { return };
			let answer = call.await;
			let Some(panel) = weak.upgrade().filter(|panel| panel.found.get() == this) else { return };
			// A path of no folder yet has none.
			panel.show_folders("Folders", answer.unwrap_or_default().folders.into_iter().take(MOST));
		});
	}

	fn go(self: &Rc<Self>) {
		let cwd = self.whole(&self.path.text());
		if !cwd.is_empty() {
			self.start(cwd, None);
		}
	}

	/// A new session or terminal, or a conversation to go on with, whose agent the computer knows.
	fn start(&self, cwd: String, session_id: Option<String>) {
		let kind = if session_id.is_some() { Kind::Session } else { self.kind.get() };
		let chosen = self.agent.borrow().clone().filter(|_| kind == Kind::Session && session_id.is_none());
		if chosen.as_ref().is_some_and(|offer| offer.problem.is_some()) {
			return;
		}
		if let Some(dialog) = self.dialog.upgrade() {
			dialog.close();
		}
		(self.start)(Start { computer: self.computer(), kind, cwd, session_id, agent: chosen.map(|offer| offer.id) });
	}
}
