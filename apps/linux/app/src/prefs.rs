//! Preferences: how the app looks, and how much of the work a conversation shows.

use std::cell::RefCell;
use std::rc::Rc;

use adw::prelude::*;
use omoi_core::theme::Theme;

use crate::markdown::escape;
use crate::settings::{ComputerConfig, Detail, Mode, Settings, ssh_hosts};

/// Shows the preferences; `changed` gets every change as it is made.
pub fn present(parent: &impl IsA<gtk::Widget>, shared: &Rc<RefCell<Settings>>, changed: Rc<dyn Fn(Box<dyn Fn(&mut Settings)>)>) {
	let settings = &shared.borrow().clone();
	let page = adw::PreferencesPage::builder().title("Look").icon_name("preferences-desktop-appearance-symbolic").build();
	let look = adw::PreferencesGroup::builder().title("Look").description("The colors of your omp theme, unless you choose others.").build();

	let style = adw::ComboRow::builder().title("Style").model(&gtk::StringList::new(&["As the system", "Dark", "Light"])).build();
	style.set_selected(match settings.mode {
		Mode::System => 0,
		Mode::Dark => 1,
		Mode::Light => 2,
	});
	{
		let changed = changed.clone();
		style.connect_selected_notify(move |row| {
			let mode = match row.selected() {
				1 => Mode::Dark,
				2 => Mode::Light,
				_ => Mode::System,
			};
			changed(Box::new(move |settings| settings.mode = mode));
		});
	}
	look.add(&style);

	for dark in [true, false] {
		let themes: Vec<&Theme> = Theme::all().iter().filter(|theme| theme.is_dark == dark).collect();
		let mut names = vec!["As on the computer".to_owned()];
		names.extend(themes.iter().map(|theme| theme.title()));
		let row = adw::ComboRow::builder()
			.title(if dark { "Dark theme" } else { "Light theme" })
			.model(&gtk::StringList::new(&names.iter().map(String::as_str).collect::<Vec<_>>()))
			.enable_search(true)
			.build();
		let current = if dark { &settings.dark_theme } else { &settings.light_theme };
		row.set_selected(current.as_ref().and_then(|name| themes.iter().position(|theme| &theme.name == name)).map_or(0, |index| index as u32 + 1));
		let names: Vec<String> = themes.iter().map(|theme| theme.name.clone()).collect();
		let changed = changed.clone();
		row.connect_selected_notify(move |row| {
			let chosen = (row.selected() as usize).checked_sub(1).and_then(|index| names.get(index).cloned());
			changed(Box::new(move |settings| {
				if dark {
					settings.dark_theme = chosen.clone();
				} else {
					settings.light_theme = chosen.clone();
				}
			}));
		});
		look.add(&row);
	}

	let accent = adw::SwitchRow::builder().title("System accent color").subtitle("The accent color of GNOME in place of the theme's").active(settings.system_accent).build();
	{
		let changed = changed.clone();
		accent.connect_active_notify(move |row| {
			let active = row.is_active();
			changed(Box::new(move |settings| settings.system_accent = active));
		});
	}
	look.add(&accent);
	page.add(&look);

	let reading = adw::PreferencesGroup::builder().title("Conversations").build();
	let detail = adw::ComboRow::builder()
		.title("Show")
		.subtitle("How much of a session's work its conversation shows")
		.model(&gtk::StringList::new(&["Everything", "Steps", "Answers only"]))
		.build();
	detail.set_selected(match settings.detail {
		Detail::Everything => 0,
		Detail::Steps => 1,
		Detail::Answers => 2,
	});
	let keep = changed.clone();
	detail.connect_selected_notify(move |row| {
		let detail = match row.selected() {
			0 => Detail::Everything,
			2 => Detail::Answers,
			_ => Detail::Steps,
		};
		keep(Box::new(move |settings| settings.detail = detail));
	});
	reading.add(&detail);
	page.add(&reading);

	let dialog = adw::PreferencesDialog::new();
	dialog.add(&page);
	dialog.add(&computers_page(&dialog, shared, changed));
	dialog.present(Some(parent));
}

/// The computers the app reaches, in order, and those it could: this one, and the hosts of the ssh configuration.
fn computers_page(dialog: &adw::PreferencesDialog, shared: &Rc<RefCell<Settings>>, changed: Rc<dyn Fn(Box<dyn Fn(&mut Settings)>)>) -> adw::PreferencesPage {
	let page = adw::PreferencesPage::builder().title("Computers").icon_name("network-server-symbolic").build();
	let yours = adw::PreferencesGroup::builder()
		.title("Your computers")
		.description("This computer, and others through ssh. Each needs omp installed.")
		.build();
	let more = adw::PreferencesGroup::builder().title("Add a computer").description("Hosts from your ssh settings, or any other.").build();
	page.add(&yours);
	page.add(&more);
	let other = adw::EntryRow::builder().title("Another host, as user@host").show_apply_button(true).build();
	more.add(&other);
	let rows: Rc<RefCell<Vec<(adw::PreferencesGroup, gtk::Widget)>>> = Rc::default();
	let render: Rc<RefCell<Option<Rc<dyn Fn()>>>> = Rc::default();
	// The rows are drawn again after each change; the drawing holds this, so this holds the drawing weakly.
	let change = {
		let render = Rc::downgrade(&render);
		Rc::new(move |apply: Box<dyn Fn(&mut Settings)>| {
			changed(apply);
			let again = render.upgrade().and_then(|render| render.borrow().clone());
			if let Some(again) = again {
				again();
			}
		})
	};
	// A host is in the list once: twice it would be one computer with its data kept twice over.
	let add_host = {
		let change = change.clone();
		let (dialog, known) = (dialog.downgrade(), Rc::downgrade(shared));
		Rc::new(move |host: String| {
			let config = ComputerConfig::over_ssh(&host);
			if known.upgrade().is_some_and(|known| known.borrow().computers.iter().any(|other| other.id == config.id)) {
				if let Some(dialog) = dialog.upgrade() {
					dialog.add_toast(adw::Toast::new(&format!("{} is in your list already.", escape(&host))));
				}
				return;
			}
			change(Box::new(move |settings: &mut Settings| settings.computers.push(config.clone())));
		})
	};
	{
		let add_host = add_host.clone();
		other.connect_apply(move |row| {
			let host = row.text().trim().to_owned();
			if !host.is_empty() {
				row.set_text("");
				add_host(host);
			}
		});
	}
	let shown = Rc::downgrade(shared);
	let (yours_weak, more_weak) = (yours.downgrade(), more.downgrade());
	*render.borrow_mut() = Some(Rc::new(move || {
		let (Some(shared), Some(yours), Some(more)) = (shown.upgrade(), yours_weak.upgrade(), more_weak.upgrade()) else { return };
		for (group, row) in rows.borrow_mut().drain(..) {
			group.remove(&row);
		}
		let computers = shared.borrow().computers.clone();
		for config in &computers {
			let how = match (&config.ssh, &config.command) {
				(_, Some(command)) => command.join(" "),
				(Some(host), None) => format!("ssh {host}"),
				(None, None) => "This computer".to_owned(),
			};
			let row = adw::ActionRow::builder().title(escape(&config.fallback_name())).subtitle(escape(&how)).build();
			let remove = gtk::Button::builder().icon_name("user-trash-symbolic").tooltip_text("Take it away").valign(gtk::Align::Center).css_classes(["flat"]).build();
			let id = config.id.clone();
			let change = change.clone();
			remove.connect_clicked(move |_| {
				let id = id.clone();
				change(Box::new(move |settings: &mut Settings| settings.computers.retain(|known| known.id != id)));
			});
			row.add_suffix(&remove);
			yours.add(&row);
			rows.borrow_mut().push((yours.clone(), row.upcast()));
		}
		let mut offered: Vec<(String, Option<String>)> = Vec::new();
		let this = ComputerConfig::this();
		if !computers.iter().any(|config| config.id == this.id) {
			offered.push(("This computer".into(), None));
		}
		for host in ssh_hosts() {
			if !computers.iter().any(|config| config.ssh.as_deref() == Some(host.as_str())) {
				offered.push((host.clone(), Some(host)));
			}
		}
		for (title, host) in offered {
			let row = adw::ActionRow::builder().title(escape(&title)).build();
			let add = gtk::Button::builder().icon_name("list-add-symbolic").tooltip_text("Add it").valign(gtk::Align::Center).css_classes(["flat"]).build();
			let (change, add_host) = (change.clone(), add_host.clone());
			add.connect_clicked(move |_| match host.clone() {
				Some(host) => add_host(host),
				None => change(Box::new(|settings: &mut Settings| settings.computers.insert(0, ComputerConfig::this()))),
			});
			row.add_suffix(&add);
			more.add(&row);
			rows.borrow_mut().push((more.clone(), row.upcast()));
		}
	}));
	let first = render.borrow().clone();
	if let Some(first) = first {
		first();
	}
	// The page keeps the drawing for as long as it is shown.
	let kept = render.clone();
	page.connect_destroy(move |_| {
		kept.borrow_mut().take();
	});
	page
}
