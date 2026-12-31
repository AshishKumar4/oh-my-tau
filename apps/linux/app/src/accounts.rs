//! What is left of every account of a computer, and which one sessions use: a click uses another, the rest is behind a
//! menu. Adding one goes through its provider's own steps right here.

use std::cell::{Cell, RefCell};
use std::rc::{Rc, Weak};

use adw::prelude::*;
use gtk::glib::ControlFlow;
use gtk::{gio, glib};
use omoi_core::accounts::{Account, Adding, Limit, Provider, Section, SignInStep, StepKind, Usage, provider_name};
use omoi_core::hub::{Request, Way};
use serde_json::Value;

use crate::computer::{Change, Computer};
use crate::markdown::{escape, line_label};

/// When a limit is full again: in a span within a day, else the day.
pub fn resets(at: f64) -> String {
	let seconds = at / 1000.0 - now();
	if seconds < 86_400.0 {
		return omoi_core::text::span(seconds.max(0.0) as i64);
	}
	glib::DateTime::from_unix_local(at as i64 / 1000).and_then(|time| time.format("%a")).map(|day| day.to_string()).unwrap_or_default()
}

fn now() -> f64 {
	glib::real_time() as f64 / 1_000_000.0
}

/// A time of day, with its day when that is not today.
fn clock(at: f64) -> String {
	let (Ok(time), Ok(today)) = (glib::DateTime::from_unix_local(at as i64 / 1000), glib::DateTime::now_local()) else { return String::new() };
	let form = if time.ymd() == today.ymd() { "%H:%M" } else { "%a %H:%M" };
	time.format(form).map(|text| text.to_string()).unwrap_or_default()
}

/// How full a limit still is.
pub fn bar(left: f64) -> gtk::LevelBar {
	let bar = gtk::LevelBar::builder().min_value(0.0).max_value(100.0).value(left).hexpand(true).valign(gtk::Align::Center).build();
	for mark in [gtk::LEVEL_BAR_OFFSET_LOW, gtk::LEVEL_BAR_OFFSET_HIGH, gtk::LEVEL_BAR_OFFSET_FULL] {
		bar.remove_offset_value(Some(mark));
	}
	if left < 20.0 {
		bar.add_css_class("low");
	}
	bar
}

struct Sheet {
	computer: Rc<Computer>,
	navigation: adw::NavigationView,
	page: adw::PreferencesPage,
	groups: RefCell<Vec<adw::PreferencesGroup>>,
	toasts: adw::ToastOverlay,
	usage: RefCell<Option<Usage>>,
	providers: RefCell<Vec<Provider>>,
	/// Tells the window that something changed, for the foot of its sidebar.
	changed: Rc<dyn Fn(&Usage)>,
}

/// Shows the accounts of `computer`; `changed` gets what is left whenever it was asked for here.
pub fn present(parent: &impl IsA<gtk::Widget>, computer: &Rc<Computer>, changed: Rc<dyn Fn(&Usage)>) {
	let page = adw::PreferencesPage::new();
	let view = adw::ToolbarView::builder().content(&page).build();
	view.add_top_bar(&adw::HeaderBar::new());
	let navigation = adw::NavigationView::new();
	navigation.add(&adw::NavigationPage::new(&view, &format!("Usage on {}", computer.name())));
	let toasts = adw::ToastOverlay::new();
	toasts.set_child(Some(&navigation));
	let dialog = adw::Dialog::builder().title("Usage").content_width(560).content_height(720).child(&toasts).build();
	let sheet = Rc::new(Sheet { computer: computer.clone(), navigation, page, groups: RefCell::default(), toasts, usage: RefCell::default(), providers: RefCell::default(), changed });
	sheet.render();
	sheet.load();
	// The dialog keeps its sheet; what the sheet's widgets call holds it weakly.
	let kept = RefCell::new(Some(sheet));
	dialog.connect_closed(move |_| drop(kept.take()));
	dialog.present(Some(parent));
}

impl Sheet {
	fn say(&self, text: &str) {
		self.toasts.add_toast(adw::Toast::builder().title(escape(text)).timeout(6).build());
	}

	fn load(self: &Rc<Self>) {
		let usage = self.computer.ask::<Usage>(&Request::Usage);
		let providers = self.computer.has("accounts").then(|| self.computer.ask::<Vec<Provider>>(&Request::Providers));
		let weak = Rc::downgrade(self);
		glib::spawn_future_local(async move {
			let usage = usage.await;
			let providers = match providers {
				Some(call) => call.await,
				None => Ok(Vec::new()),
			};
			let Some(sheet) = weak.upgrade() else { return };
			match providers {
				Ok(providers) => *sheet.providers.borrow_mut() = providers,
				Err(failure) => sheet.say(&failure.to_string()),
			}
			match usage {
				Ok(usage) => {
					(sheet.changed)(&usage);
					*sheet.usage.borrow_mut() = Some(usage);
				}
				Err(failure) => sheet.say(&failure.to_string()),
			}
			sheet.render();
		});
	}

	fn act(self: &Rc<Self>, request: Request) {
		let call = self.computer.ask::<Value>(&request);
		let weak = Rc::downgrade(self);
		glib::spawn_future_local(async move {
			let answer = call.await;
			let Some(sheet) = weak.upgrade() else { return };
			match answer {
				Ok(_) => sheet.load(),
				Err(failure) => sheet.say(&failure.to_string()),
			}
		});
	}

	fn group(&self, title: &str) -> adw::PreferencesGroup {
		let group = adw::PreferencesGroup::builder().title(escape(title)).build();
		self.page.add(&group);
		self.groups.borrow_mut().push(group.clone());
		group
	}

	fn render(self: &Rc<Self>) {
		for group in self.groups.borrow_mut().drain(..) {
			self.page.remove(&group);
		}
		let usage = self.usage.borrow();
		let Some(usage) = usage.as_ref() else {
			let group = self.group("");
			group.add(&adw::Spinner::builder().width_request(28).height_request(28).margin_top(60).build());
			return;
		};
		let providers = self.providers.borrow();
		let sections = usage.sections();
		for section in &sections {
			let group = self.group(&provider_name(section.provider));
			let known = providers.iter().find(|provider| provider.id == section.provider);
			if let Some(provider) = known {
				group.set_header_suffix(Some(&self.add_button("Add account", provider, false)));
			}
			for account in &section.accounts {
				group.add(&self.account(section, account, known));
			}
		}
		let others: Vec<&Provider> = providers.iter().filter(|provider| !sections.iter().any(|section| section.provider == provider.id)).collect();
		if !others.is_empty() {
			let group = self.group("Other providers");
			let more = adw::ExpanderRow::builder().title("Add an account of another provider").build();
			for provider in others {
				let row = adw::ActionRow::builder().title(escape(&provider.name)).activatable(true).build();
				row.add_suffix(&gtk::Image::from_icon_name("go-next-symbolic"));
				let (weak, provider) = (Rc::downgrade(self), provider.clone());
				row.connect_activated(move |_| {
					if let Some(sheet) = weak.upgrade() {
						AddPage::open(&sheet, &provider, false);
					}
				});
				more.add_row(&row);
			}
			group.add(&more);
		} else if !self.computer.has("accounts") {
			self.group("").set_description(Some(&format!("Update omoi on {} to add accounts from here.", escape(&self.computer.name()))));
		}
	}

	fn add_button(self: &Rc<Self>, label: &str, provider: &Provider, own: bool) -> gtk::Button {
		let button = gtk::Button::builder().label(label).css_classes(["flat", "accent"]).valign(gtk::Align::Center).build();
		let (weak, provider) = (Rc::downgrade(self), provider.clone());
		button.connect_clicked(move |_| {
			if let Some(sheet) = weak.upgrade() {
				AddPage::open(&sheet, &provider, own);
			}
		});
		button
	}

	/// One account: a click uses it; what is left of it stands below its name.
	fn account(self: &Rc<Self>, section: &Section, account: &Account, provider: Option<&Provider>) -> gtk::Widget {
		let is_used = section.is_used(account);
		let name = section.name(account);
		let column = gtk::Box::builder().orientation(gtk::Orientation::Vertical).css_classes(["account"]).build();
		let line = gtk::Box::new(gtk::Orientation::Horizontal, 10);
		let sign = gtk::Image::from_icon_name(if is_used { "object-select-symbolic" } else if account.hold.is_some() { "media-playback-pause-symbolic" } else { "radio-symbolic" });
		sign.add_css_class(if is_used { "accent" } else { "quiet" });
		line.append(&sign);
		let words = gtk::Box::builder().orientation(gtk::Orientation::Vertical).hexpand(true).build();
		words.append(&line_label(&name, &[if account.hold.is_some() { "quiet" } else { "entry-name" }]));
		let standing = standing(account, is_used);
		if !standing.is_empty() {
			let label = gtk::Label::builder().label(&standing).xalign(0.0).wrap(true).css_classes(["entry-line"]).build();
			if account.problem.is_some() {
				label.add_css_class("failed");
			}
			words.append(&label);
		}
		line.append(&words);
		let button = gtk::Button::builder().child(&line).hexpand(true).css_classes(["flat"]).sensitive(account.credential_id.is_some()).build();
		if !is_used {
			button.set_tooltip_text(Some(&format!("Use {name}: the others of {} rest", provider_name(section.provider))));
		}
		let top = gtk::Box::new(gtk::Orientation::Horizontal, 4);
		top.append(&button);
		column.append(&top);
		if let Some(credential_id) = account.credential_id {
			let provider_id = account.provider.clone();
			let weak = Rc::downgrade(self);
			button.connect_clicked(move |_| {
				if let (Some(sheet), false) = (weak.upgrade(), is_used) {
					sheet.act(Request::Use { provider: provider_id.clone(), credential_id });
				}
			});
			top.append(&self.menu(account, credential_id, &name));
		}
		if let Some(provider) = provider.filter(|provider| account.problem.is_some() && !account.is_key && provider.sign_in) {
			let again = self.add_button("Sign in again", provider, account.provider == "antigravity-cli");
			again.set_halign(gtk::Align::Start);
			column.append(&again);
		}
		let limits = gtk::Grid::builder().column_spacing(10).row_spacing(4).css_classes(["limits"]).build();
		let own = provider_name(section.provider);
		for (at, limit) in account.limits.iter().enumerate() {
			limit_line(&limits, at as i32, limit, &own);
		}
		if account.hold.is_some() {
			limits.set_opacity(0.45);
		}
		column.append(&limits);
		adw::PreferencesRow::builder().child(&column).activatable(false).focusable(false).build().upcast()
	}

	fn menu(self: &Rc<Self>, account: &Account, credential_id: i64, name: &str) -> gtk::MenuButton {
		let menu = gio::Menu::new();
		let actions = gio::SimpleActionGroup::new();
		let add = |section: &gio::Menu, id: &str, label: &str, run: Box<dyn Fn(&Rc<Sheet>)>| {
			let action = gio::SimpleAction::new(id, None);
			let weak = Rc::downgrade(self);
			action.connect_activate(move |_, _| {
				if let Some(sheet) = weak.upgrade() {
					run(&sheet);
				}
			});
			actions.add_action(&action);
			section.append(Some(label), Some(&format!("account.{id}")));
		};
		let hold = |held: bool, until: Option<f64>, family: Option<String>| {
			let provider = account.provider.clone();
			Box::new(move |sheet: &Rc<Sheet>| sheet.act(Request::Hold { provider: provider.clone(), credential_id, held, until, family: family.clone() })) as Box<dyn Fn(&Rc<Sheet>)>
		};
		let first = gio::Menu::new();
		if account.hold.is_some() {
			add(&first, "release", "Release", hold(false, None, None));
		} else {
			add(&first, "hold", "Hold", hold(true, None, None));
			let at = |hours: f64| Some(((now() + hours * 3600.0) * 1000.0).round());
			add(&first, "hold-1", "Hold for 1 hour", hold(true, at(1.0), None));
			add(&first, "hold-5", "Hold for 5 hours", hold(true, at(5.0), None));
			if let Some(next) = account.limits.iter().filter_map(|limit| limit.resets_at).max_by(f64::total_cmp).filter(|next| *next > now() * 1000.0) {
				add(&first, "hold-reset", &format!("Hold until its limits reset, {}", clock(next)), hold(true, Some(next), None));
			}
		}
		for (at, held) in account.family_holds.iter().enumerate() {
			add(&first, &format!("family-{at}"), &format!("Use for {} again", held.family), hold(false, None, Some(held.family.clone())));
		}
		if account.blocks.iter().any(|block| block.until > now() * 1000.0) {
			let provider = account.provider.clone();
			add(&first, "unblock", "Try it again now", Box::new(move |sheet| sheet.act(Request::Unblock { provider: provider.clone(), credential_id })));
		}
		menu.append_section(None, &first);
		if self.computer.has("accounts") || account.provider == "antigravity-cli" {
			let last = gio::Menu::new();
			let (provider, name) = (account.provider.clone(), name.to_owned());
			add(&last, "sign-out", "Sign out…", Box::new(move |sheet| sheet.ask_sign_out(&provider, credential_id, &name)));
			menu.append_section(None, &last);
		}
		let button = gtk::MenuButton::builder().icon_name("view-more-symbolic").menu_model(&menu).css_classes(["flat"]).valign(gtk::Align::Center).tooltip_text(format!("More for {name}")).build();
		button.insert_action_group("account", Some(&actions));
		button
	}

	fn ask_sign_out(self: &Rc<Self>, provider: &str, credential_id: i64, name: &str) {
		let question = adw::AlertDialog::new(Some(&format!("Sign out of {name}?")), Some("Sessions working on it stop at their next step."));
		question.add_responses(&[("cancel", "Cancel"), ("sign-out", "Sign out")]);
		question.set_response_appearance("sign-out", adw::ResponseAppearance::Destructive);
		let (weak, provider) = (Rc::downgrade(self), provider.to_owned());
		question.connect_response(Some("sign-out"), move |_, _| {
			if let Some(sheet) = weak.upgrade() {
				sheet.act(Request::SignOut { provider: provider.clone(), credential_id });
			}
		});
		question.present(Some(&self.navigation));
	}
}

/// How it stands, in a few words.
fn standing(account: &Account, is_used: bool) -> String {
	if let Some(problem) = &account.problem {
		return problem.clone();
	}
	if let Some(hold) = &account.hold {
		return hold.until.map_or_else(|| "Resting".into(), |until| format!("Resting until {}", clock(until)));
	}
	let blocked = account.blocks.iter().filter(|block| block.scope.is_empty() && block.until > now() * 1000.0).map(|block| block.until).max_by(f64::total_cmp);
	if let Some(until) = blocked {
		return format!("Ran out; back {}", clock(until));
	}
	match (account.left(), is_used) {
		(Some(left), true) => format!("{left:.0}% left · in use"),
		(Some(left), false) => format!("{left:.0}% left"),
		(None, true) => "In use".into(),
		(None, false) => String::new(),
	}
}

fn limit_line(grid: &gtk::Grid, at: i32, limit: &Limit, provider: &str) {
	let label = limit.label.strip_prefix(provider).map_or(limit.label.as_str(), str::trim_start);
	let label = line_label(label, &["label"]);
	label.set_width_chars(18);
	label.set_max_width_chars(18);
	grid.attach(&label, 0, at, 1, 1);
	let Some(left) = limit.left else { return };
	grid.attach(&bar(left), 1, at, 1, 1);
	let words = |text: String, width: i32| {
		let label = line_label(&text, &["left"]);
		label.set_xalign(1.0);
		label.set_width_chars(width);
		label
	};
	grid.attach(&words(format!("{left:.0}%"), 4), 2, at, 1, 1);
	grid.attach(&words(limit.resets_at.map(resets).unwrap_or_default(), 6), 3, at, 1, 1);
}

/// Adds an account of one provider: its sign-in page, then the code or address to bring back; or a key.
struct AddPage {
	sheet: Weak<Sheet>,
	computer: Rc<Computer>,
	provider: Provider,
	/// agy itself, signed in again.
	own: bool,
	by_key: Cell<bool>,
	column: gtk::Box,
	page: adw::NavigationPage,
	sign_in: RefCell<Option<String>>,
}

impl AddPage {
	fn open(sheet: &Rc<Sheet>, provider: &Provider, own: bool) {
		let column = gtk::Box::builder().orientation(gtk::Orientation::Vertical).spacing(14).margin_top(18).margin_bottom(24).margin_start(24).margin_end(24).build();
		let view = adw::ToolbarView::builder().content(&gtk::ScrolledWindow::builder().hscrollbar_policy(gtk::PolicyType::Never).child(&column).build()).build();
		view.add_top_bar(&adw::HeaderBar::new());
		let title = if own { format!("Sign {} in again", provider.name) } else { format!("Add a {} account", provider.name) };
		let page = adw::NavigationPage::new(&view, &title);
		let add = Rc::new(AddPage { sheet: Rc::downgrade(sheet), computer: sheet.computer.clone(), provider: provider.clone(), own, by_key: Cell::new(!provider.sign_in), column, page: page.clone(), sign_in: RefCell::default() });
		add.show_start(None);
		let weak = Rc::downgrade(&add);
		sheet.computer.listen(move |change| {
			let Some(add) = weak.upgrade() else { return ControlFlow::Break };
			if *change == Change::SignIn {
				add.show_steps();
			}
			ControlFlow::Continue
		});
		// The page keeps it; going back before it is over calls the sign-in off.
		let kept = RefCell::new(Some(add));
		page.connect_hidden(move |_| {
			if let Some(add) = kept.take() {
				add.leave();
			}
		});
		sheet.navigation.push(&page);
	}

	fn leave(&self) {
		let Some(sign_in) = self.sign_in.take() else { return };
		let is_over = self.computer.sign_in(&sign_in).last().is_some_and(|step| matches!(step.kind, StepKind::Done | StepKind::Failed));
		if !is_over {
			self.computer.ask_in_order::<Value>(&Request::SignInCancel { sign_in: sign_in.clone() }, |_| {});
		}
		self.computer.forget_sign_in(&sign_in);
	}

	fn clear(&self) {
		while let Some(child) = self.column.first_child() {
			self.column.remove(&child);
		}
	}

	fn text(&self, text: &str, classes: &[&str]) {
		self.column.append(&gtk::Label::builder().label(text).xalign(0.0).wrap(true).selectable(true).css_classes(classes.iter().map(|class| (*class).to_owned()).collect::<Vec<_>>()).build());
	}

	fn button(self: &Rc<Self>, label: &str, run: impl Fn(&Rc<Self>, &gtk::Button) + 'static) -> gtk::Button {
		let button = gtk::Button::builder().label(label).css_classes(["suggested-action", "pill"]).halign(gtk::Align::Start).build();
		let weak = Rc::downgrade(self);
		button.connect_clicked(move |button| {
			if let Some(add) = weak.upgrade() {
				run(&add, button);
			}
		});
		self.column.append(&button);
		button
	}

	/// A field and the button that sends what is in it: a key or a code goes out once, and stays nowhere here, also when
	/// the page is left before.
	fn take_text(self: &Rc<Self>, field: &gtk::Editable, label: &str, allow_empty: bool, send: impl Fn(&Rc<Self>, String, &gtk::Button) + 'static) {
		self.column.append(field);
		let typed = field.downgrade();
		let button = self.button(label, move |add, button| {
			let Some(field) = typed.upgrade() else { return };
			let text = field.text().trim().to_owned();
			field.set_text("");
			button.set_sensitive(false);
			send(add, text, button);
		});
		button.set_sensitive(allow_empty);
		let sends = button.downgrade();
		field.connect_changed(move |field| {
			if let Some(button) = sends.upgrade() {
				button.set_sensitive(allow_empty || !field.text().trim().is_empty());
			}
		});
		let sends = button.downgrade();
		field.connect_local("activate", false, move |_| {
			if let Some(button) = sends.upgrade().filter(|button| button.is_sensitive()) {
				button.emit_clicked();
			}
			None
		});
		field.connect_unmap(|field| field.set_text(""));
		field.grab_focus();
	}

	/// How it is added, and what it puts at risk.
	fn show_start(self: &Rc<Self>, problem: Option<&str>) {
		self.clear();
		if let Some(problem) = problem {
			self.text(problem, &["failed"]);
		}
		if self.provider.key && self.provider.sign_in && !self.own {
			let ways = adw::ToggleGroup::builder().halign(gtk::Align::Start).build();
			ways.add(adw::Toggle::builder().name("sign-in").label("Sign in").build());
			ways.add(adw::Toggle::builder().name("key").label("API key").build());
			ways.set_active_name(Some(if self.by_key.get() { "key" } else { "sign-in" }));
			let weak = Rc::downgrade(self);
			ways.connect_active_name_notify(move |ways| {
				let Some(add) = weak.upgrade() else { return };
				let by_key = ways.active_name().is_some_and(|name| name == "key");
				if add.by_key.replace(by_key) != by_key {
					// Once the toggle is done with its own click.
					glib::idle_add_local_once(move || add.show_start(None));
				}
			});
			self.column.append(&ways);
		}
		if self.by_key.get() {
			let field = gtk::PasswordEntry::builder().placeholder_text("Paste the key").show_peek_icon(true).build().upcast();
			self.take_text(&field, "Add the key", false, |add, key, button| add.begin(Some(key), button));
		} else if let Some(warning) = &self.provider.warning {
			self.text("At your own risk", &["warning", "heading"]);
			self.text(warning, &[]);
			self.button("Accept and sign in", |add, button| add.begin(None, button));
		} else {
			self.button("Sign in", |add, button| add.begin(None, button));
		}
	}

	fn begin(self: &Rc<Self>, key: Option<String>, button: &gtk::Button) {
		button.set_sensitive(false);
		let way = if key.is_some() { Way::Key } else { Way::SignIn };
		let weak = Rc::downgrade(self);
		// In order: its steps come right behind the answer.
		self.computer.ask_in_order::<Adding>(&Request::Add { provider: self.provider.id.clone(), how: way, accepted: self.provider.warning.is_some(), own: self.own, key }, move |answer| {
			let Some(add) = weak.upgrade() else { return };
			match answer {
				Ok(adding) => {
					*add.sign_in.borrow_mut() = Some(adding.sign_in);
					add.show_steps();
				}
				Err(failure) => add.show_start(Some(&failure.to_string())),
			}
		});
	}

	/// The sign-in's steps so far: the page to open stays, the step that waits for the user is at the end.
	fn show_steps(self: &Rc<Self>) {
		let Some(sign_in) = self.sign_in.borrow().clone() else { return };
		let steps = self.computer.sign_in(&sign_in);
		self.clear();
		let Some(last) = steps.last() else {
			self.column.append(&adw::Spinner::builder().width_request(28).height_request(28).build());
			return;
		};
		let page = steps.iter().rev().find(|step| step.kind == StepKind::Open);
		if let (Some(page), false) = (page, matches!(last.kind, StepKind::Done | StepKind::Failed)) {
			if let Some(instructions) = &page.instructions {
				self.text(instructions, &["quiet"]);
			}
			if let Some(url) = page.url.clone() {
				self.button("Open the sign-in page", move |add, _| {
					let window = add.column.root().and_downcast::<gtk::Window>();
					gtk::UriLauncher::new(&url).launch(window.as_ref(), None::<&gio::Cancellable>, |_| {});
				});
			}
		}
		match last.kind {
			StepKind::Open => {}
			StepKind::Progress => self.text(last.message.as_deref().unwrap_or("Waiting…"), &[]),
			StepKind::Paste | StepKind::Ask => self.show_question(&sign_in, steps.len(), last),
			StepKind::Done => {
				let label = last.account.as_ref().map_or(self.provider.name.as_str(), |account| account.label.as_str());
				self.text(&format!("Added {label}"), &["success", "heading"]);
				let weak = Rc::downgrade(self);
				glib::timeout_add_local_once(std::time::Duration::from_millis(1500), move || {
					let Some(add) = weak.upgrade() else { return };
					if let Some(sheet) = add.sheet.upgrade() {
						if sheet.navigation.visible_page().as_ref() == Some(&add.page) {
							sheet.navigation.pop();
						}
						sheet.load();
					}
				});
			}
			StepKind::Failed => {
				self.text(last.reason.as_deref().unwrap_or("It did not work."), &["failed"]);
				self.button("Try again", |add, _| {
					add.leave();
					add.show_start(None);
				});
			}
		}
	}

	/// What the step asks for: one of its choices, or a field.
	fn show_question(self: &Rc<Self>, sign_in: &str, n: usize, step: &SignInStep) {
		self.text(step.message.as_deref().unwrap_or("Paste the code here."), &[]);
		let reply = {
			let (weak, sign_in) = (Rc::downgrade(self), sign_in.to_owned());
			Rc::new(move |text: String| {
				let Some(add) = weak.upgrade() else { return };
				let weak = Rc::downgrade(&add);
				add.computer.ask_in_order::<Value>(&Request::SignInReply { sign_in: sign_in.clone(), n, text }, move |answer| {
					if let (Some(add), Err(failure)) = (weak.upgrade(), answer) {
						add.text(&failure.to_string(), &["failed"]);
					}
				});
			})
		};
		if let Some(choices) = &step.choices {
			for choice in choices {
				let (reply, choice) = (reply.clone(), choice.clone());
				self.button(&choice.clone(), move |_, _| reply(choice.clone()));
			}
			return;
		}
		let placeholder = step.placeholder.as_deref().unwrap_or("Code or address");
		// A code signs in as the user while it is fresh: hidden as a key is.
		let field: gtk::Editable = if step.secret || step.kind == StepKind::Paste {
			gtk::PasswordEntry::builder().placeholder_text(placeholder).show_peek_icon(true).build().upcast()
		} else {
			gtk::Entry::builder().placeholder_text(placeholder).build().upcast()
		};
		self.take_text(&field, "Go on", step.allow_empty, move |_, text, _| reply(text));
	}
}
