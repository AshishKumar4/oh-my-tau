//! The files of a computer in a part of the window: a folder as a list to go through, and a file drawn as the app
//! draws it best. Markdown as a reply is drawn, with its source on demand; code and text colored, with their lines
//! numbered, at the lines a link names; a picture; a PDF page by page; a page of HTML; a table; a film or a sound.
//! What none of these shows says so, and is saved or opened with another program. A file that changes on the computer
//! shows its new state by itself, where the reader was, also a change told while it was read or while the computer was
//! away. What was read is kept on disk as it comes (`kept`), and read again only once its size or time changed; a text
//! shows its first bytes alone, and says so.

use std::cell::{Cell, RefCell};
use std::path::PathBuf;
use std::rc::{Rc, Weak};
use std::time::Instant;

use adw::prelude::*;
use gtk::glib::{self, BoxedAnyObject};
use gtk::{gdk, gio};
use omoi_core::files::{self, Changed, Entry, EntryKind, Facts, Fetched, Kind, Lines, Listed, Order, Told, arranged, kind_of, size_text};
use omoi_core::highlight::Language;
use omoi_core::list::shortened;
use omoi_core::theme::Tint;

use crate::computer::{Computer, Watching};
use crate::kept::{self, Download, Kept, Whole};
use crate::look::{color, rgb, rgba};
use crate::markdown::{self, line_label};
use crate::desktop::{Gutter, Pdf, web_view};

/// Where a files part is: a folder, or a file at the lines a link named.
#[derive(Debug, Clone, PartialEq)]
pub enum Place {
	Folder(String),
	File { path: String, lines: Option<Lines> },
}

impl Place {
	pub fn path(&self) -> &str {
		match self {
			Place::Folder(path) | Place::File { path, .. } => path,
		}
	}

	/// The folder a link in what is shown is read from.
	pub fn folder(&self) -> String {
		match self {
			Place::Folder(path) => path.clone(),
			Place::File { path, .. } => files::parent(path).unwrap_or_else(|| "/".into()),
		}
	}
}

/// A file as it is shown.
struct Shown {
	/// Where the computer has it, links followed.
	path: String,
	/// The copy the app keeps, whole: what is drawn from disk is drawn from it, and another program gets a copy of it.
	file: PathBuf,
	/// Its first bytes, at most `kept::PREVIEW`: what a text shows.
	head: glib::Bytes,
	size: u64,
	kind: Kind,
}

/// A folder as it is shown.
struct Folder {
	path: String,
	entries: Vec<Entry>,
	order: Order,
	descending: bool,
	hidden: bool,
}

pub struct FilesView {
	pub root: gtk::Box,
	pub computer: Rc<Computer>,
	back: gtk::Button,
	up: gtk::Button,
	title: gtk::Label,
	subtitle: gtk::Label,
	source: gtk::ToggleButton,
	filter: gtk::SearchEntry,
	stage: adw::Bin,
	progress: gtk::Box,
	bar: gtk::ProgressBar,
	progress_text: gtk::Label,
	gone: gtk::Label,
	actions: gio::SimpleActionGroup,
	place: RefCell<Place>,
	history: RefCell<Vec<Place>>,
	/// The read or list on its way, by its id.
	reading: RefCell<Option<String>>,
	watching: RefCell<Option<Watching>>,
	shown: RefCell<Option<Shown>>,
	folder: RefCell<Folder>,
	/// The rows of the folder, as the list shows them.
	store: gio::ListStore,
	list: gtk::ListView,
	/// The heads that order a folder, and its entries.
	folder_page: gtk::Box,
	/// Where the reader was, to stay there when the file changes.
	scrolled: RefCell<Option<gtk::ScrolledWindow>>,
	/// The place of a file was scrolled to its lines once.
	at_lines: Cell<bool>,
	/// The view itself turns the source on: that draws once, not twice.
	turning: Cell<bool>,
	/// What the computer told of what shows: the core says when to read it again.
	told: RefCell<Told>,
	/// Each read's number: what a read that was left still says is not heard.
	reads: Cell<u64>,
	toast: Rc<dyn Fn(String)>,
	/// The part hears when what it shows changed its name.
	pub named: RefCell<Option<Box<dyn Fn()>>>,
	me: Weak<FilesView>,
}

impl FilesView {
	pub fn new(computer: &Rc<Computer>, place: Place, toast: Rc<dyn Fn(String)>) -> Rc<FilesView> {
		let root = gtk::Box::builder().orientation(gtk::Orientation::Vertical).css_classes(["files"]).hexpand(true).vexpand(true).focusable(true).build();
		let head = gtk::Box::builder().orientation(gtk::Orientation::Horizontal).spacing(6).css_classes(["files-head"]).build();
		// The keys stay with what is shown: each of these has its own key.
		let back = gtk::Button::builder().icon_name("go-previous-symbolic").tooltip_text("Back (Alt+Left)").css_classes(["flat"]).action_name("files.back").focusable(false).build();
		let up = gtk::Button::builder().icon_name("go-up-symbolic").tooltip_text("Enclosing folder (Alt+Up)").css_classes(["flat"]).action_name("files.up").focusable(false).build();
		// One line: where it is, quiet, and its name.
		let names = gtk::Box::builder().orientation(gtk::Orientation::Horizontal).hexpand(true).valign(gtk::Align::Center).build();
		let subtitle = line_label("", &["files-where", "quiet"]);
		subtitle.set_ellipsize(gtk::pango::EllipsizeMode::Start);
		subtitle.set_hexpand(false);
		// What a part asks of the room beside it: not the length of a path.
		subtitle.set_max_width_chars(24);
		let title = line_label("", &["files-title"]);
		title.set_ellipsize(gtk::pango::EllipsizeMode::Middle);
		title.set_max_width_chars(24);
		names.append(&subtitle);
		names.append(&title);
		let filter = gtk::SearchEntry::builder().placeholder_text("Filter").width_chars(14).visible(false).build();
		let source = gtk::ToggleButton::builder().label("Source").tooltip_text("Show the source").css_classes(["flat", "small"]).visible(false).focusable(false).build();
		let menu = gtk::MenuButton::builder().icon_name("view-more-symbolic").tooltip_text("File").css_classes(["flat"]).focusable(false).build();
		for widget in [back.upcast_ref::<gtk::Widget>(), up.upcast_ref(), names.upcast_ref(), filter.upcast_ref(), source.upcast_ref(), menu.upcast_ref()] {
			head.append(widget);
		}
		root.append(&head);
		let gone = line_label("", &["files-gone"]);
		gone.set_visible(false);
		root.append(&gone);
		let stage = adw::Bin::builder().hexpand(true).vexpand(true).build();
		root.append(&stage);
		let progress = gtk::Box::builder().orientation(gtk::Orientation::Horizontal).spacing(10).css_classes(["files-progress"]).visible(false).build();
		let bar = gtk::ProgressBar::builder().hexpand(true).valign(gtk::Align::Center).build();
		let progress_text = line_label("", &["quiet", "small"]);
		let give_up = gtk::Button::builder().label("Give Up").css_classes(["flat", "small"]).action_name("files.give-up").build();
		progress.append(&bar);
		progress.append(&progress_text);
		progress.append(&give_up);
		root.append(&progress);

		let store = gio::ListStore::new::<BoxedAnyObject>();
		let selection = gtk::SingleSelection::new(Some(store.clone()));
		let factory = gtk::SignalListItemFactory::new();
		let list = gtk::ListView::builder().model(&selection).factory(&factory).css_classes(["files-list"]).build();
		let folder_page = folder_page(&list);
		let view = Rc::new_cyclic(|me| FilesView {
			root,
			computer: computer.clone(),
			back,
			up,
			title,
			subtitle,
			source,
			filter,
			stage,
			progress,
			bar,
			progress_text,
			gone,
			actions: gio::SimpleActionGroup::new(),
			place: RefCell::new(place.clone()),
			history: RefCell::new(Vec::new()),
			reading: RefCell::new(None),
			watching: RefCell::new(None),
			shown: RefCell::new(None),
			folder: RefCell::new(Folder { path: String::new(), entries: Vec::new(), order: Order::Name, descending: false, hidden: false }),
			store,
			list,
			folder_page,
			scrolled: RefCell::new(None),
			at_lines: Cell::new(false),
			turning: Cell::new(false),
			told: RefCell::default(),
			reads: Cell::new(0),
			toast,
			named: RefCell::new(None),
			me: me.clone(),
		});
		view.connect_list(&factory);
		view.install_actions(&menu);
		view.connect_keys();
		let weak = view.me.clone();
		view.filter.connect_search_changed(move |_| {
			if let Some(view) = weak.upgrade() {
				view.arrange();
				// The first that has the name is where Enter goes.
				if let Some(selection) = view.list.model().and_downcast::<gtk::SingleSelection>() {
					selection.set_selected(0);
				}
			}
		});
		let weak = view.me.clone();
		view.filter.connect_activate(move |_| {
			let Some(view) = weak.upgrade() else { return };
			let Some(selection) = view.list.model().and_downcast::<gtk::SingleSelection>() else { return };
			if selection.selected() != gtk::INVALID_LIST_POSITION {
				let _ = view.list.activate_action("list.activate-item", Some(&selection.selected().to_variant()));
			}
		});
		let weak = view.me.clone();
		view.source.connect_toggled(move |_| {
			if let Some(view) = weak.upgrade().filter(|view| !view.turning.get()) {
				view.draw_file(None);
			}
		});
		view.go(place, false);
		view
	}

	pub fn place(&self) -> Place {
		self.place.borrow().clone()
	}

	/// What the part's line says: the name, and where it is.
	pub fn names(&self) -> (String, String) {
		let place = self.place();
		let home = self.computer.home();
		let folder = shortened(&files::parent(place.path()).unwrap_or_default(), home.as_deref());
		(files::name_of(place.path()).to_owned(), folder)
	}

	pub fn focus(&self) {
		if !(self.filter.is_visible() && self.list.grab_focus()) {
			self.root.grab_focus();
		}
	}

	/// Lets go: nothing more is read or watched for it.
	pub fn close(&self) {
		self.stop();
		self.watching.borrow_mut().take();
	}

	/// Goes to a folder or a file; `remember` keeps where it was for Back.
	pub fn go(&self, place: Place, remember: bool) {
		if remember {
			let old = self.place.replace(place.clone());
			if old != place {
				self.history.borrow_mut().push(old);
			}
		} else {
			*self.place.borrow_mut() = place;
		}
		self.stop();
		self.watching.borrow_mut().take();
		self.shown.borrow_mut().take();
		self.scrolled.borrow_mut().take();
		self.at_lines.set(false);
		self.gone.set_visible(false);
		self.source.set_active(false);
		self.filter.set_text("");
		*self.told.borrow_mut() = Told::default();
		self.watch_place();
		self.load();
		self.update_head();
	}

	/// Watched from the start, by the path asked: what the computer answers, on every connection, and each change.
	fn watch_place(&self) {
		let weak = self.me.clone();
		let watching = self.computer.watch(self.place().path(), move |changed, is_answer| {
			if let Some(view) = weak.upgrade() {
				view.heard(changed, is_answer);
			}
		});
		*self.watching.borrow_mut() = Some(watching);
	}

	fn heard(&self, changed: &Changed, is_answer: bool) {
		let facts = changed.kind.map(|_| Facts { size: changed.size.unwrap_or(0), mtime: changed.mtime.unwrap_or(0.0) });
		let (is_folder, is_idle) = (matches!(self.place(), Place::Folder(_)), self.reading.borrow().is_none());
		if is_folder {
			if changed.kind.is_none() && is_idle {
				self.show_problem("This folder is gone from the computer.");
			}
		} else {
			self.gone.set_label("This file is gone from the computer. What shows is what it was.");
			self.gone.set_visible(changed.kind.is_none() && self.shown.borrow().is_some());
		}
		// A folder's watch tells only a real change, also one of an entry that leaves the folder's own facts.
		let again = self.told.borrow_mut().hear(facts, is_answer) || is_folder && !is_answer && changed.kind.is_some() && is_idle;
		if again {
			self.load();
		}
	}

	fn update_head(&self) {
		let place = self.place();
		let home = self.computer.home();
		let is_folder = matches!(place, Place::Folder(_));
		self.title.set_label(&match &place {
			Place::Folder(path) => shortened(path, home.as_deref()).rsplit('/').next().unwrap_or_default().to_owned(),
			Place::File { path, lines } => match lines {
				Some(Lines { first, last }) if last > first => format!("{}  {first}–{last}", files::name_of(path)),
				Some(Lines { first, .. }) => format!("{}  {first}", files::name_of(path)),
				None => files::name_of(path).to_owned(),
			},
		});
		let folder = if is_folder { files::parent(place.path()) } else { Some(place.folder()) };
		self.subtitle.set_label(&folder.map(|folder| format!("{}/", shortened(&folder, home.as_deref()).trim_end_matches('/'))).unwrap_or_default());
		self.subtitle.set_tooltip_text(Some(&format!("{} on {}", shortened(place.path(), home.as_deref()), self.computer.name())));
		self.filter.set_visible(is_folder);
		self.source.set_visible(!is_folder && self.shown.borrow().as_ref().is_some_and(|shown| matches!(shown.kind, Kind::Markdown | Kind::Html)));
		self.back.set_sensitive(!self.history.borrow().is_empty());
		self.up.set_sensitive(files::parent(place.path()).is_some());
		for (name, enabled) in [("open-with", !is_folder), ("save", !is_folder), ("show-in-folder", !is_folder), ("hidden", is_folder), ("order", is_folder)] {
			if let Some(action) = self.actions.lookup_action(name).and_downcast::<gio::SimpleAction>() {
				action.set_enabled(enabled && (is_folder || self.shown.borrow().is_some() || !matches!(name, "open-with" | "save")));
			}
		}
		if let Some(named) = self.named.borrow().as_ref() {
			named();
		}
	}

	fn stop(&self) {
		if let Some(id) = self.reading.borrow_mut().take() {
			self.computer.stop_reading(&id);
		}
		self.progress.set_visible(false);
	}

	fn load(&self) {
		self.stop();
		self.told.borrow_mut().begin();
		match self.place() {
			Place::Folder(path) => self.list_folder(&path),
			Place::File { path, .. } => self.read(&path),
		}
	}

	// MARK: Folders

	fn list_folder(&self, path: &str) {
		if self.shown.borrow().is_none() && self.folder.borrow().path != path {
			self.show_waiting("Reading the folder");
		}
		let weak = self.me.clone();
		let id = self.computer.list_folder(path, move |listed| {
			let Some(view) = weak.upgrade() else { return };
			match listed {
				Listed::Coming { count } => view.show_progress(None, &format!("{count} entries so far")),
				Listed::Whole { path, entries } => {
					view.reading.borrow_mut().take();
					view.progress.set_visible(false);
					view.show_folder(path, entries);
					if view.told.borrow_mut().end_list() {
						view.load();
					}
				}
				Listed::Failed(error) => {
					view.reading.borrow_mut().take();
					view.progress.set_visible(false);
					view.show_problem(&error);
					let _ = view.told.borrow_mut().end_list();
				}
			}
		});
		*self.reading.borrow_mut() = id;
	}

	/// The entries of a folder: those it had stay selected and where they were when it is read again.
	fn show_folder(&self, path: String, entries: Vec<Entry>) {
		let again = self.folder.borrow().path == path;
		let selected = self.selected_entry().map(|entry| entry.name);
		{
			let mut folder = self.folder.borrow_mut();
			folder.path = path.clone();
			folder.entries = entries;
		}
		// The place is where the computer says it is: a link followed, `..` resolved.
		if let Place::Folder(place) = &mut *self.place.borrow_mut() {
			*place = path.clone();
		}
		if !again || self.stage.child().as_ref() != Some(self.folder_page.upcast_ref()) {
			self.stage.set_child(Some(&self.folder_page));
		}
		self.arrange();
		if let Some(name) = selected {
			self.select(&name);
		}
		self.update_head();
	}

	fn connect_list(&self, factory: &gtk::SignalListItemFactory) {
		factory.connect_setup(|_, item| {
			let item = item.downcast_ref::<gtk::ListItem>().expect("a list item");
			let row = gtk::Box::builder().orientation(gtk::Orientation::Horizontal).spacing(8).css_classes(["files-row"]).build();
			row.append(&gtk::Image::new());
			let name = line_label("", &["files-name"]);
			name.set_hexpand(true);
			name.set_ellipsize(gtk::pango::EllipsizeMode::Middle);
			name.set_max_width_chars(20);
			row.append(&name);
			let size = line_label("", &["quiet", "small", "numeric"]);
			size.set_width_chars(10);
			size.set_xalign(1.0);
			row.append(&size);
			let time = line_label("", &["quiet", "small", "numeric"]);
			time.set_width_chars(14);
			time.set_xalign(1.0);
			row.append(&time);
			item.set_child(Some(&row));
		});
		factory.connect_bind(|_, item| {
			let item = item.downcast_ref::<gtk::ListItem>().expect("a list item");
			let (Some(row), Some(object)) = (item.child().and_downcast::<gtk::Box>(), item.item().and_downcast::<BoxedAnyObject>()) else { return };
			let entry = object.borrow::<Entry>();
			let mut child = row.first_child();
			let mut next = || {
				let widget = child.clone();
				child = widget.as_ref().and_then(|widget| widget.next_sibling());
				widget
			};
			if let Some(icon) = next().and_downcast::<gtk::Image>() {
				icon.set_icon_name(Some(icon_of(&entry)));
			}
			if let Some(name) = next().and_downcast::<gtk::Label>() {
				name.set_label(&entry.name);
				name.set_opacity(if entry.is_hidden() { 0.6 } else { 1.0 });
			}
			if let Some(size) = next().and_downcast::<gtk::Label>() {
				size.set_label(&if entry.kind == EntryKind::Folder { String::new() } else { size_text(entry.size) });
			}
			if let Some(time) = next().and_downcast::<gtk::Label>() {
				time.set_label(&time_text(entry.mtime));
			}
		});
		let weak = self.me.clone();
		self.list.connect_activate(move |_, position| {
			let Some(view) = weak.upgrade() else { return };
			let Some(entry) = view.store.item(position).and_downcast::<BoxedAnyObject>().map(|object| object.borrow::<Entry>().clone()) else { return };
			let path = format!("{}/{}", view.folder.borrow().path.trim_end_matches('/'), entry.name);
			match entry.kind {
				EntryKind::Folder => view.go(Place::Folder(path), true),
				EntryKind::File => view.go(Place::File { path, lines: None }, true),
				EntryKind::Other => (view.toast)(format!("{} is not a file this app can show.", entry.name)),
			}
		});
	}

	/// The entries as the order, the filter and the hidden ones ask.
	fn arrange(&self) {
		let folder = self.folder.borrow();
		let shown = arranged(&folder.entries, folder.order, folder.descending, folder.hidden, &self.filter.text());
		let objects: Vec<BoxedAnyObject> = shown.into_iter().map(BoxedAnyObject::new).collect();
		self.store.splice(0, self.store.n_items(), &objects);
		if objects.is_empty() {
			self.list.set_tooltip_text(Some(if folder.entries.is_empty() { "The folder is empty" } else { "Nothing here has that name" }));
		} else {
			self.list.set_tooltip_text(None);
		}
	}

	fn selected_entry(&self) -> Option<Entry> {
		let selection = self.list.model().and_downcast::<gtk::SingleSelection>()?;
		selection.selected_item().and_downcast::<BoxedAnyObject>().map(|object| object.borrow::<Entry>().clone())
	}

	fn select(&self, name: &str) {
		let Some(selection) = self.list.model().and_downcast::<gtk::SingleSelection>() else { return };
		let found = (0..self.store.n_items()).find(|at| self.store.item(*at).and_downcast::<BoxedAnyObject>().is_some_and(|object| object.borrow::<Entry>().name == name));
		if let Some(at) = found {
			selection.set_selected(at);
			self.list.scroll_to(at, gtk::ListScrollFlags::NONE, None);
		}
	}

	// MARK: Files

	fn read(&self, path: &str) {
		let kept = self.computer.kept();
		self.read_kept(path, kept.facts(path), kept, false);
	}

	/// Reads it into `kept`, asking with `have`, the facts of the copy there; `again` once it was read again for a change
	/// the computer ended a read with. Its bytes go to disk on a thread of their own as they come.
	fn read_kept(&self, path: &str, have: Option<Facts>, kept: Kept, again: bool) {
		if self.shown.borrow().is_none() {
			self.show_waiting("Reading the file");
		}
		let number = self.reads.get() + 1;
		self.reads.set(number);
		let (weak, asked, started) = (self.me.clone(), path.to_owned(), Instant::now());
		let mut download: Option<Download> = None;
		let id = self.computer.read_file(path, have, move |fetched| {
			let Some(view) = weak.upgrade().filter(|view| view.reads.get() == number) else { return };
			match fetched {
				Fetched::Bytes { bytes, have, size, whole } => {
					let writing = download.get_or_insert_with(|| Download::start(kept.clone(), asked.clone()));
					if !bytes.is_empty() {
						writing.piece(bytes);
					}
					match whole {
						// A file that comes at once needs no bar: it would only flicker.
						None if started.elapsed().as_millis() > 300 || size > 4 << 20 => {
							let share = if size == 0 { 1.0 } else { have as f64 / size as f64 };
							view.show_progress(Some(share), &format!("{} of {}", size_text(have), size_text(size)));
						}
						None => {}
						Some((path, facts)) => {
							view.reading.borrow_mut().take();
							let Some(writing) = download.take() else { return };
							let whole = writing.finish(facts);
							let weak = view.me.clone();
							glib::spawn_future_local(async move {
								let whole = whole.await;
								let Some(view) = weak.upgrade().filter(|view| view.reads.get() == number) else { return };
								match whole {
									Ok(whole) => view.show_file(path, whole, facts),
									Err(error) => view.failed(&format!("The file could not be kept here: {error}")),
								}
							});
						}
					}
				}
				Fetched::Same { path, facts } => {
					view.reading.borrow_mut().take();
					let (same, weak, asked, kept) = (kept.same(&asked, facts), view.me.clone(), asked.clone(), kept.clone());
					glib::spawn_future_local(async move {
						let same = same.await;
						let Some(view) = weak.upgrade().filter(|view| view.reads.get() == number) else { return };
						match same {
							Some(whole) => view.show_file(path, whole, facts),
							// The copy here is not whole, whatever the computer saw: it is read whole.
							None => view.read_kept(&asked, None, kept, again),
						}
					});
				}
				Fetched::Changed if !again => {
					view.reading.borrow_mut().take();
					view.read_kept(&asked, kept.facts(&asked), kept.clone(), true);
				}
				Fetched::Changed => {
					view.reading.borrow_mut().take();
					view.failed("The file changes while it is read. It is read again once it is still.");
				}
				Fetched::Folder { path } => {
					view.reading.borrow_mut().take();
					view.progress.set_visible(false);
					*view.place.borrow_mut() = Place::Folder(path.clone());
					view.told.borrow_mut().begin();
					view.list_folder(&path);
					view.update_head();
				}
				Fetched::Failed(error) => {
					view.reading.borrow_mut().take();
					view.failed(&error);
				}
			}
		});
		*self.reading.borrow_mut() = id;
	}

	/// A read that did not come: what showed stays, with a word of why.
	fn failed(&self, why: &str) {
		self.progress.set_visible(false);
		if self.shown.borrow().is_some() {
			(self.toast)(why.to_owned());
		} else {
			self.show_problem(why);
		}
		let shown = self.told.borrow().shown();
		if self.told.borrow_mut().end(shown) {
			self.load();
		}
	}

	fn show_file(&self, path: String, whole: Whole, facts: Facts) {
		self.reading.borrow_mut().take();
		self.progress.set_visible(false);
		let head = &whole.head[..whole.head.len().min(4096)];
		let kind = kind_of(files::name_of(&path), Some(head));
		// A text kind whose bytes are no text is shown as what it is.
		let kind = if kind.is_text() && !files::is_text(head) { Kind::Unknown } else { kind };
		let again = self.shown.borrow().as_ref().is_some_and(|shown| shown.path == path);
		let at = again.then(|| self.scrolled.borrow().as_ref().map(|scrolled| scrolled.vadjustment().value())).flatten();
		*self.shown.borrow_mut() = Some(Shown { path: path.clone(), file: whole.file, head: glib::Bytes::from_owned(whole.head), size: whole.size, kind });
		self.gone.set_visible(false);
		let lines = match &mut *self.place.borrow_mut() {
			Place::File { path: place, lines } => {
				*place = path.clone();
				*lines
			}
			Place::Folder(_) => None,
		};
		// Lines of a page are read in its source, where they are numbered.
		if !again && lines.is_some() && matches!(kind, Kind::Markdown | Kind::Html) {
			self.turning.set(true);
			self.source.set_active(true);
			self.turning.set(false);
		}
		self.draw_file(at);
		self.update_head();
		if self.told.borrow_mut().end(Some(facts)) {
			self.load();
		}
	}

	/// Draws the file that is shown; `at` is where the reader was, kept when it changed.
	fn draw_file(&self, at: Option<f64>) {
		let guard = self.shown.borrow();
		let Some(shown) = guard.as_ref() else { return };
		let source = self.source.is_active();
		let lines = match self.place() {
			Place::File { lines, .. } if !self.at_lines.get() => lines,
			_ => None,
		};
		let name = files::name_of(&shown.path).to_owned();
		let cut = (shown.head.len() as u64) < shown.size;
		let text = || {
			let text = String::from_utf8_lossy(&shown.head);
			// A letter cut at the end of the first bytes is left out.
			if cut { text.trim_end_matches('\u{FFFD}').to_owned() } else { text.into_owned() }
		};
		// What is drawn of the first bytes alone: it says so above them.
		let mut of_head = true;
		let (page, scrolled): (gtk::Widget, Option<gtk::ScrolledWindow>) = match shown.kind {
			Kind::Markdown if !source => {
				let column = markdown::view(&text(), &["reading"]);
				column.add_css_class("files-reading");
				let scrolled = scroll(&column);
				(scrolled.clone().upcast(), Some(scrolled))
			}
			Kind::Html if !source => match web_view(&gio::File::for_path(&shown.file).uri()) {
				Some(page) => {
					of_head = false;
					(page, None)
				}
				None => {
					let (page, scrolled) = code_view(&text(), Language::Markup, lines);
					(page, Some(scrolled))
				}
			},
			Kind::Markdown | Kind::Html | Kind::Code | Kind::Text => {
				let language = if shown.kind == Kind::Text { Language::Prose } else { Language::of(&name) };
				let (page, scrolled) = code_view(&text(), language, lines);
				(page, Some(scrolled))
			}
			Kind::Table => {
				let scrolled = table_view(&files::table(&text(), &name));
				(scrolled.clone().upcast(), Some(scrolled))
			}
			Kind::Image if shown.size > PICTURE => (cannot_show(&name, &format!("This picture is too large to draw here: {}. Open it with another program.", size_text(shown.size))), None),
			Kind::Image => (self.picture(shown.file.clone(), &name), None),
			Kind::Pdf => match Pdf::open(&shown.file) {
				Some(pdf) => {
					let scrolled = pdf.view();
					(scrolled.clone().upcast(), Some(scrolled))
				}
				None => (cannot_show(&name, "This PDF cannot be drawn here."), None),
			},
			Kind::Media => {
				let video = gtk::Video::builder().file(&gio::File::for_path(&shown.file)).autoplay(false).hexpand(true).vexpand(true).build();
				(video.upcast(), None)
			}
			Kind::Document | Kind::Unknown => (cannot_show(&name, "This app cannot show this kind of file."), None),
		};
		let page = match shown.kind {
			Kind::Markdown | Kind::Html | Kind::Code | Kind::Text | Kind::Table if cut && of_head => {
				let column = gtk::Box::new(gtk::Orientation::Vertical, 0);
				let said = format!("Shows the first {} of {}. Save a copy or open it with another program for all of it.", size_text(shown.head.len() as u64), size_text(shown.size));
				column.append(&line_label(&said, &["files-cut", "quiet", "small"]));
				column.append(&page);
				column.upcast()
			}
			_ => page,
		};
		drop(guard);
		if lines.is_some() {
			self.at_lines.set(true);
		}
		self.stage.set_child(Some(&page));
		if let (Some(at), Some(scrolled)) = (at, &scrolled) {
			let adjustment = scrolled.vadjustment();
			// Once the new state is laid out: until then its height is not known.
			glib::idle_add_local_once(move || adjustment.set_value(at));
		}
		*self.scrolled.borrow_mut() = scrolled;
	}

	// MARK: States

	fn show_waiting(&self, what: &str) {
		let page = gtk::Box::builder().orientation(gtk::Orientation::Vertical).spacing(12).halign(gtk::Align::Center).valign(gtk::Align::Center).hexpand(true).vexpand(true).build();
		page.append(&adw::Spinner::builder().width_request(24).height_request(24).build());
		page.append(&line_label(what, &["quiet"]));
		self.stage.set_child(Some(&page));
	}

	fn show_progress(&self, share: Option<f64>, text: &str) {
		self.progress.set_visible(true);
		match share {
			Some(share) => self.bar.set_fraction(share),
			None => self.bar.pulse(),
		}
		self.progress_text.set_label(text);
	}

	fn show_problem(&self, why: &str) {
		let page = adw::StatusPage::builder().icon_name("dialog-warning-symbolic").title(why).vexpand(true).build();
		let again = gtk::Button::builder().label("Try Again").halign(gtk::Align::Center).css_classes(["pill"]).action_name("files.reload").build();
		page.set_child(Some(&again));
		self.stage.set_child(Some(&page));
	}

	// MARK: Actions

	fn install_actions(&self, menu: &gtk::MenuButton) {
		type Act = fn(&FilesView);
		let simple: [(&str, Act); 8] = [
			("back", FilesView::back),
			("up", FilesView::go_up),
			("reload", |view| view.load()),
			("give-up", |view| {
				view.stop();
				if view.shown.borrow().is_none() {
					view.show_problem("Given up. It was not read.");
				}
			}),
			("copy-path", |view| {
				let path = view.shown.borrow().as_ref().map(|shown| shown.path.clone()).unwrap_or_else(|| view.place().path().to_owned());
				view.root.clipboard().set_text(&path);
				(view.toast)("The path is copied.".into());
			}),
			("show-in-folder", |view| {
				let folder = view.place().folder();
				view.go(Place::Folder(folder), true);
			}),
			("open-with", FilesView::open_with),
			("save", FilesView::save),
		];
		for (name, run) in simple {
			let action = gio::SimpleAction::new(name, None);
			let weak = self.me.clone();
			action.connect_activate(move |_, _| {
				if let Some(view) = weak.upgrade() {
					run(&view);
				}
			});
			self.actions.add_action(&action);
		}
		let hidden = gio::SimpleAction::new_stateful("hidden", None, &false.to_variant());
		let weak = self.me.clone();
		hidden.connect_activate(move |action, _| {
			let Some(view) = weak.upgrade() else { return };
			let shows = !action.state().and_then(|state| state.get::<bool>()).unwrap_or(false);
			action.set_state(&shows.to_variant());
			view.folder.borrow_mut().hidden = shows;
			view.arrange();
		});
		self.actions.add_action(&hidden);
		let order = gio::SimpleAction::new_stateful("order", Some(glib::VariantTy::STRING), &"name".to_variant());
		let weak = self.me.clone();
		order.connect_activate(move |action, parameter| {
			let (Some(view), Some(name)) = (weak.upgrade(), parameter.and_then(|parameter| parameter.get::<String>())) else { return };
			let chosen = match name.as_str() {
				"size" => Order::Size,
				"time" => Order::Time,
				_ => Order::Name,
			};
			{
				let mut folder = view.folder.borrow_mut();
				// The same head again turns the order round.
				folder.descending = if folder.order == chosen { !folder.descending } else { chosen.starts_descending() };
				folder.order = chosen;
			}
			action.set_state(&name.to_variant());
			view.arrange();
		});
		self.actions.add_action(&order);
		self.root.insert_action_group("files", Some(&self.actions));
		let model = gio::Menu::new();
		let file = gio::Menu::new();
		file.append(Some("Open With Another Program…"), Some("files.open-with"));
		file.append(Some("Save As…"), Some("files.save"));
		file.append(Some("Copy Path"), Some("files.copy-path"));
		file.append(Some("Show in Folder"), Some("files.show-in-folder"));
		model.append_section(None, &file);
		let folder = gio::Menu::new();
		folder.append(Some("Show Hidden Files"), Some("files.hidden"));
		for (label, target) in [("Sort by Name", "name"), ("Sort by Size", "size"), ("Sort by Modified", "time")] {
			let item = gio::MenuItem::new(Some(label), None);
			item.set_action_and_target_value(Some("files.order"), Some(&target.to_variant()));
			folder.append_item(&item);
		}
		model.append_section(None, &folder);
		let last = gio::Menu::new();
		last.append(Some("Reload"), Some("files.reload"));
		model.append_section(None, &last);
		menu.set_menu_model(Some(&model));
	}

	fn connect_keys(&self) {
		let keys = gtk::EventControllerKey::new();
		let weak = self.me.clone();
		keys.connect_key_pressed(move |_, key, _, modifiers| {
			let Some(view) = weak.upgrade() else { return glib::Propagation::Proceed };
			let modifiers = modifiers & gtk::accelerator_get_default_mod_mask();
			let is_folder = matches!(view.place(), Place::Folder(_));
			let action = match (key, modifiers) {
				(gdk::Key::Left, gdk::ModifierType::ALT_MASK) => "back",
				(gdk::Key::Up, gdk::ModifierType::ALT_MASK) => "up",
				(gdk::Key::BackSpace, gdk::ModifierType::NO_MODIFIER_MASK) if is_folder && view.filter.text().is_empty() => "up",
				(gdk::Key::h, gdk::ModifierType::CONTROL_MASK) if is_folder => "hidden",
				(gdk::Key::r, gdk::ModifierType::CONTROL_MASK) | (gdk::Key::F5, _) => "reload",
				// What the filter found, or the entry chosen, opens.
				(gdk::Key::Return | gdk::Key::KP_Enter, gdk::ModifierType::NO_MODIFIER_MASK) if is_folder => {
					let selected = view.list.model().and_downcast::<gtk::SingleSelection>().map(|selection| selection.selected());
					if let Some(at) = selected.filter(|at| *at != gtk::INVALID_LIST_POSITION) {
						let _ = view.list.activate_action("list.activate-item", Some(&at.to_variant()));
					}
					return glib::Propagation::Stop;
				}
				(gdk::Key::Escape, _) if is_folder && !view.filter.text().is_empty() => {
					view.filter.set_text("");
					view.list.grab_focus();
					return glib::Propagation::Stop;
				}
				_ => return glib::Propagation::Proceed,
			};
			view.actions.activate_action(action, None);
			glib::Propagation::Stop
		});
		self.root.add_controller(keys);
		// In a folder, what is typed filters it.
		self.filter.set_key_capture_widget(Some(&self.root));
		let weak = self.me.clone();
		self.filter.connect_stop_search(move |filter| {
			filter.set_text("");
			if let Some(view) = weak.upgrade() {
				view.list.grab_focus();
			}
		});
	}

	fn back(&self) {
		let last = self.history.borrow_mut().pop();
		if let Some(place) = last {
			let from = self.place();
			self.go(place, false);
			// Back in a folder, the entry it came from is where the keys are.
			if let (Place::Folder(_), Place::File { path, .. } | Place::Folder(path)) = (self.place(), from) {
				self.select_later(files::name_of(&path).to_owned());
			}
		}
	}

	fn go_up(&self) {
		let place = self.place();
		if let Some(parent) = files::parent(place.path()) {
			self.go(Place::Folder(parent), true);
			self.select_later(files::name_of(place.path()).to_owned());
		}
	}

	/// Selects an entry once the folder is read.
	fn select_later(&self, name: String) {
		let weak = self.me.clone();
		let tries = Rc::new(Cell::new(0));
		glib::timeout_add_local(std::time::Duration::from_millis(50), move || {
			let Some(view) = weak.upgrade() else { return glib::ControlFlow::Break };
			tries.set(tries.get() + 1);
			if view.reading.borrow().is_none() || tries.get() > 200 {
				view.select(&name);
				return glib::ControlFlow::Break;
			}
			glib::ControlFlow::Continue
		});
	}

	/// A copy of its own opens in another program: what that program changes is never shown as the computer's.
	fn open_with(&self) {
		let Some((file, name)) = self.shown.borrow().as_ref().map(|shown| (shown.file.clone(), files::name_of(&shown.path).to_owned())) else {
			(self.toast)("Read the file first.".into());
			return;
		};
		let (window, toast) = (self.root.root().and_downcast::<gtk::Window>(), self.toast.clone());
		glib::spawn_future_local(async move {
			let copy = match kept::export(file, name).await {
				Ok(copy) => copy,
				Err(error) => return toast(format!("It could not be opened: {error}")),
			};
			let launcher = gtk::FileLauncher::new(Some(&gio::File::for_path(copy)));
			launcher.set_always_ask(true);
			launcher.launch(window.as_ref(), None::<&gio::Cancellable>, move |result| {
				if let Err(error) = result
					&& !error.matches(gtk::DialogError::Dismissed) {
						toast(format!("It could not be opened: {error}"));
					}
			});
		});
	}

	fn save(&self) {
		let Some((name, file)) = self.shown.borrow().as_ref().map(|shown| (files::name_of(&shown.path).to_owned(), shown.file.clone())) else { return };
		let dialog = gtk::FileDialog::builder().title("Save a Copy").initial_name(&name).modal(true).build();
		let window = self.root.root().and_downcast::<gtk::Window>();
		let toast = self.toast.clone();
		dialog.save(window.as_ref(), None::<&gio::Cancellable>, move |chosen| {
			let Some(to) = chosen.ok().and_then(|chosen| chosen.path()) else { return };
			let (toast, saved) = (toast.clone(), to.file_name().map(|name| name.display().to_string()).unwrap_or_default());
			glib::spawn_future_local(async move {
				match kept::save(file, to).await {
					Ok(()) => toast(format!("Saved {saved}.")),
					Err(error) => toast(format!("It could not be saved: {error}")),
				}
			});
		});
	}

	/// A picture, drawn off the window's thread, in its place once it is.
	fn picture(&self, file: PathBuf, name: &str) -> gtk::Widget {
		let stage = adw::Bin::builder().hexpand(true).vexpand(true).build();
		stage.set_child(Some(&adw::Spinner::builder().width_request(24).height_request(24).halign(gtk::Align::Center).valign(gtk::Align::Center).build()));
		let (weak, name, number) = (stage.downgrade(), name.to_owned(), self.reads.get());
		let me = self.me.clone();
		glib::spawn_future_local(async move {
			let drawn = gio::spawn_blocking(move || gdk::Texture::from_filename(&file)).await;
			let (Some(stage), Some(view)) = (weak.upgrade(), me.upgrade()) else { return };
			if view.reads.get() != number {
				return;
			}
			match drawn {
				Ok(Ok(texture)) => {
					let picture = gtk::Picture::builder().paintable(&texture).content_fit(gtk::ContentFit::ScaleDown).can_shrink(true).css_classes(["files-picture"]).build();
					stage.set_child(Some(&picture));
				}
				_ => stage.set_child(Some(&cannot_show(&name, "This picture cannot be drawn here."))),
			}
		});
		stage.upcast()
	}
}

/// The most of a picture that is drawn here: a larger one opens with another program.
const PICTURE: u64 = 64 << 20;

/// The page of a folder: the heads that order it, and its entries.
fn folder_page(list: &gtk::ListView) -> gtk::Box {
	let page = gtk::Box::builder().orientation(gtk::Orientation::Vertical).css_classes(["files-folder"]).build();
	let heads = gtk::Box::builder().orientation(gtk::Orientation::Horizontal).spacing(8).css_classes(["files-columns"]).build();
	for (target, label, width) in [("name", "Name", 0), ("size", "Size", 10), ("time", "Modified", 14)] {
		let text = line_label(label, &["quiet", "small"]);
		let button = gtk::Button::builder().child(&text).css_classes(["flat", "files-column"]).action_name("files.order").action_target(&target.to_variant()).focusable(false).build();
		if width > 0 {
			text.set_width_chars(width);
			text.set_xalign(1.0);
		} else {
			button.set_hexpand(true);
		}
		heads.append(&button);
	}
	page.append(&heads);
	page.append(&gtk::ScrolledWindow::builder().child(list).vexpand(true).hscrollbar_policy(gtk::PolicyType::Never).build());
	page
}

fn scroll(child: &impl IsA<gtk::Widget>) -> gtk::ScrolledWindow {
	gtk::ScrolledWindow::builder().child(child).hexpand(true).vexpand(true).hscrollbar_policy(gtk::PolicyType::Never).build()
}

fn cannot_show(name: &str, why: &str) -> gtk::Widget {
	let page = adw::StatusPage::builder().icon_name("text-x-generic-symbolic").title(name).description(why).vexpand(true).build();
	let buttons = gtk::Box::builder().orientation(gtk::Orientation::Horizontal).spacing(12).halign(gtk::Align::Center).build();
	buttons.append(&gtk::Button::builder().label("Open With…").css_classes(["pill", "suggested-action"]).action_name("files.open-with").build());
	buttons.append(&gtk::Button::builder().label("Save As…").css_classes(["pill"]).action_name("files.save").build());
	page.set_child(Some(&buttons));
	page.upcast()
}

/// The sign of an entry, of those the desktop's own theme has: a name it lacks draws as a red sign that says nothing.
fn icon_of(entry: &Entry) -> &'static str {
	match entry.kind {
		EntryKind::Folder => "folder-symbolic",
		EntryKind::Other => "insert-link-symbolic",
		EntryKind::File => match kind_of(&entry.name, None) {
			Kind::Pdf | Kind::Document => "x-office-document-symbolic",
			Kind::Image => "image-x-generic-symbolic",
			Kind::Table => "x-office-spreadsheet-symbolic",
			Kind::Media => "video-x-generic-symbolic",
			Kind::Html => "web-browser-symbolic",
			Kind::Unknown => "package-x-generic-symbolic",
			Kind::Code | Kind::Markdown | Kind::Text => "text-x-generic-symbolic",
		},
	}
}

/// When a file changed, or anything else happened, as the desktop says it: the time today, the day this year, else the
/// day and year.
pub(crate) fn time_text(mtime: f64) -> String {
	let (Ok(time), Ok(now)) = (glib::DateTime::from_unix_local((mtime / 1000.0) as i64), glib::DateTime::now_local()) else { return String::new() };
	let format = if time.ymd() == now.ymd() {
		"%H:%M"
	} else if time.year() == now.year() {
		"%e %b"
	} else {
		"%e %b %Y"
	};
	time.format(format).map(|text| text.trim().to_owned()).unwrap_or_default()
}

/// Code or text, colored where it is code, with its lines numbered; `lines` are marked, and scrolled to once laid out.
fn code_view(text: &str, language: Language, lines: Option<Lines>) -> (gtk::Widget, gtk::ScrolledWindow) {
	let buffer = gtk::TextBuffer::new(None);
	buffer.set_text(text);
	let table = buffer.tag_table();
	for span in omoi_core::highlight::spans(text, language) {
		let (Ok(start), Ok(end)) = (i32::try_from(text[..span.range.start].chars().count()), i32::try_from(text[..span.range.end].chars().count())) else { continue };
		let name = format!("{:?}", span.ink);
		let tag = table.lookup(&name).unwrap_or_else(|| {
			let tag = gtk::TextTag::builder().name(&name).foreground(color(crate::markdown::ink_tint(span.ink))).build();
			table.add(&tag);
			tag
		});
		buffer.apply_tag(&tag, &buffer.iter_at_offset(start), &buffer.iter_at_offset(end));
	}
	let view = gtk::TextView::builder().buffer(&buffer).editable(false).cursor_visible(false).monospace(true).wrap_mode(gtk::WrapMode::None).css_classes(["files-code"]).left_margin(10).top_margin(8).bottom_margin(8).build();
	if let Some(Lines { first, last }) = lines {
		let tag = gtk::TextTag::builder().name("linked").paragraph_background_rgba(&rgba(rgb(Tint::Accent), 0.16)).build();
		table.add(&tag);
		let start = buffer.iter_at_line(first as i32 - 1).unwrap_or_else(|| buffer.end_iter());
		let mut end = buffer.iter_at_line(last as i32 - 1).unwrap_or_else(|| buffer.end_iter());
		end.forward_to_line_end();
		buffer.apply_tag(&tag, &start, &end);
		buffer.place_cursor(&start);
	}
	let gutter = Gutter::numbers(&view);
	view.set_gutter(gtk::TextWindowType::Left, Some(&gutter));
	let scrolled = gtk::ScrolledWindow::builder().child(&view).hexpand(true).vexpand(true).build();
	if let Some(Lines { first, .. }) = lines {
		let (weak, tries) = (view.downgrade(), Rc::new(Cell::new(0)));
		// Once the lines above it are laid out, which the view does after it is shown.
		glib::timeout_add_local(std::time::Duration::from_millis(60), move || {
			let Some(view) = weak.upgrade() else { return glib::ControlFlow::Break };
			tries.set(tries.get() + 1);
			if view.height() == 0 && tries.get() < 100 {
				return glib::ControlFlow::Continue;
			}
			if let Some(mut at) = view.buffer().iter_at_line(first as i32 - 1) {
				view.scroll_to_iter(&mut at, 0.0, true, 0.0, 0.25);
			}
			glib::ControlFlow::Break
		});
	}
	(scrolled.clone().upcast(), scrolled)
}

/// A table of values, its first row as the head; only the rows on screen are drawn.
fn table_view(rows: &[Vec<String>]) -> gtk::ScrolledWindow {
	let rows: Rc<Vec<Vec<String>>> = Rc::new(rows.to_vec());
	let store = gio::ListStore::new::<BoxedAnyObject>();
	let body: Vec<BoxedAnyObject> = (1..rows.len()).map(BoxedAnyObject::new).collect();
	store.splice(0, 0, &body);
	let view = gtk::ColumnView::builder().model(&gtk::NoSelection::new(Some(store))).show_row_separators(true).show_column_separators(true).reorderable(false).css_classes(["files-table"]).build();
	let columns = rows.iter().map(Vec::len).max().unwrap_or(0);
	for column in 0..columns {
		let factory = gtk::SignalListItemFactory::new();
		factory.connect_setup(|_, item| {
			let item = item.downcast_ref::<gtk::ListItem>().expect("a list item");
			let label = gtk::Label::builder().xalign(0.0).ellipsize(gtk::pango::EllipsizeMode::End).max_width_chars(48).selectable(true).build();
			item.set_child(Some(&label));
		});
		let cells = rows.clone();
		factory.connect_bind(move |_, item| {
			let item = item.downcast_ref::<gtk::ListItem>().expect("a list item");
			let (Some(label), Some(object)) = (item.child().and_downcast::<gtk::Label>(), item.item().and_downcast::<BoxedAnyObject>()) else { return };
			let row = *object.borrow::<usize>();
			let text = cells.get(row).and_then(|row| row.get(column)).cloned().unwrap_or_default();
			label.set_tooltip_text((text.chars().count() > 48).then_some(text.as_str()));
			label.set_label(&text.replace('\n', " "));
		});
		let title = rows.first().and_then(|head| head.get(column)).cloned().unwrap_or_default();
		view.append_column(&gtk::ColumnViewColumn::builder().title(&title).factory(&factory).resizable(true).build());
	}
	gtk::ScrolledWindow::builder().child(&view).hexpand(true).vexpand(true).build()
}
