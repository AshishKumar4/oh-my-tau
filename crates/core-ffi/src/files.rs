//! Files: which words of a conversation name one, where a path is, how a file is shown, and how a folder's entries
//! are ordered, as the core decides it for every app (`omoi_core::files`).

use omoi_core::files::{self, Entry, EntryKind, Kind, Order, Target};

/// A file a conversation names, as written there, and the lines it points at, counted from 1.
#[derive(Debug, Clone, PartialEq, Eq, Hash, uniffi::Record)]
pub struct FileTarget {
	/// Absolute, `~/…`, or relative to the folder of the conversation.
	pub path: String,
	pub first_line: Option<u32>,
	pub last_line: Option<u32>,
	/// As a person writes it: `src/main.rs:12-20`.
	pub label: String,
}

impl From<Target> for FileTarget {
	fn from(target: Target) -> Self {
		Self {
			label: target.label(),
			first_line: target.lines.map(|lines| lines.first),
			last_line: target.lines.map(|lines| lines.last),
			path: target.path,
		}
	}
}

/// The file a link's address names; none for the web, mail, anchors and other schemes.
#[uniffi::export]
pub fn file_link_target(address: String) -> Option<FileTarget> {
	files::link_target(&address).map(FileTarget::from)
}

/// The file a piece of code names, where it is written as one: `src/main.rs:12`, not `x.map`.
#[uniffi::export]
pub fn file_code_target(code: String) -> Option<FileTarget> {
	files::code_target(&code).map(FileTarget::from)
}

/// Where a path is on the computer: `~` in `home`, a relative one in `folder`; none for a relative one without it.
#[uniffi::export]
pub fn file_whole_path(path: String, folder: Option<String>, home: Option<String>) -> Option<String> {
	files::whole_path(&path, folder.as_deref(), home.as_deref())
}

/// The folder a path is in; none for `/`.
#[uniffi::export]
pub fn file_parent(path: String) -> Option<String> {
	files::parent(&path)
}

/// The last part of a path.
#[uniffi::export]
pub fn file_name_of(path: String) -> String {
	files::name_of(&path).to_owned()
}

/// A folder a path goes through, as a bar shows it to go back to.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FileCrumb {
	pub name: String,
	pub path: String,
}

/// The folders a path goes through, from `~` or `/`.
#[uniffi::export]
pub fn file_crumbs(path: String, home: Option<String>) -> Vec<FileCrumb> {
	files::crumbs(&path, home.as_deref()).into_iter().map(|(name, path)| FileCrumb { name, path }).collect()
}

/// How a file is shown.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, uniffi::Enum)]
pub enum FileKind {
	Pdf,
	Image,
	/// Drawn as the app draws a reply, with its source on demand.
	Markdown,
	Html,
	/// Values separated by commas or tabs, as a table.
	Table,
	/// Colored, with its lines numbered.
	Code,
	Text,
	/// Sound and film.
	Media,
	/// Office files and their like, which the system's preview shows.
	Document,
	/// What the app cannot show: it can be saved, shared, or opened with another program.
	Unknown,
}

impl From<Kind> for FileKind {
	fn from(kind: Kind) -> Self {
		match kind {
			Kind::Pdf => Self::Pdf,
			Kind::Image => Self::Image,
			Kind::Markdown => Self::Markdown,
			Kind::Html => Self::Html,
			Kind::Table => Self::Table,
			Kind::Code => Self::Code,
			Kind::Text => Self::Text,
			Kind::Media => Self::Media,
			Kind::Document => Self::Document,
			Kind::Unknown => Self::Unknown,
		}
	}
}

/// What kind a file is, by its name, and where that does not tell, by its first bytes if they are at hand.
#[uniffi::export]
pub fn file_kind(name: String, head: Option<Vec<u8>>) -> FileKind {
	files::kind_of(&name, head.as_deref()).into()
}

/// What an entry of a folder is; a link is told as where it leads.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, uniffi::Enum)]
pub enum FileEntryKind {
	File,
	Folder,
	/// A device, a socket, a link that leads nowhere.
	Other,
}

/// An entry of a folder, as the computer tells it.
#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct FileEntry {
	pub name: String,
	pub kind: FileEntryKind,
	pub size: u64,
	/// Epoch milliseconds of its last change.
	pub mtime: f64,
	pub link: bool,
}

impl From<FileEntry> for Entry {
	fn from(entry: FileEntry) -> Self {
		let kind = match entry.kind {
			FileEntryKind::File => EntryKind::File,
			FileEntryKind::Folder => EntryKind::Folder,
			FileEntryKind::Other => EntryKind::Other,
		};
		Self { name: entry.name, kind, size: entry.size, mtime: entry.mtime, link: entry.link }
	}
}

impl From<Entry> for FileEntry {
	fn from(entry: Entry) -> Self {
		let kind = match entry.kind {
			EntryKind::File => FileEntryKind::File,
			EntryKind::Folder => FileEntryKind::Folder,
			EntryKind::Other => FileEntryKind::Other,
		};
		Self { name: entry.name, kind, size: entry.size, mtime: entry.mtime, link: entry.link }
	}
}

/// How a folder's entries are ordered; folders always come first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, uniffi::Enum)]
pub enum FileOrder {
	Name,
	Size,
	Time,
}

impl From<FileOrder> for Order {
	fn from(order: FileOrder) -> Self {
		match order {
			FileOrder::Name => Self::Name,
			FileOrder::Size => Self::Size,
			FileOrder::Time => Self::Time,
		}
	}
}

/// The way an order goes when it is chosen: names from A, sizes from the largest, times from the newest.
#[uniffi::export]
pub fn file_order_starts_descending(order: FileOrder) -> bool {
	Order::from(order).starts_descending()
}

/// The entries to show: without hidden ones unless asked for, those whose name holds what was typed, in the order.
#[uniffi::export]
pub fn file_entries_arranged(entries: Vec<FileEntry>, order: FileOrder, descending: bool, hidden: bool, typed: String) -> Vec<FileEntry> {
	let entries: Vec<Entry> = entries.into_iter().map(Entry::from).collect();
	files::arranged(&entries, order.into(), descending, hidden, &typed).into_iter().map(FileEntry::from).collect()
}

/// A size as a person reads it: `812 bytes`, `1.2 MB`.
#[uniffi::export]
pub fn file_size_text(bytes: u64) -> String {
	files::size_text(bytes)
}

/// The rows of a table of values separated by commas or tabs.
#[uniffi::export]
pub fn file_table(text: String, name: String) -> Vec<Vec<String>> {
	files::table(&text, &name)
}
