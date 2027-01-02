//! The files of a computer, as every app shows them: which words of a conversation name one and where in it, how such
//! a path is read, what kind a file is and so how it is shown, how a folder's entries are ordered and found, and how
//! a file that comes in pieces is put together. The computer reads the files (`files.ts` of the service); this only
//! decides, alike for every app.

use std::cmp::Ordering;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Serialize};

// MARK: What a conversation names

/// A file a conversation names, as it is written there, and the lines it points at, counted from 1.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Target {
	/// Absolute, `~/…`, or relative to the folder of the conversation.
	pub path: String,
	pub lines: Option<Lines>,
}

/// Lines `first` to `last`, both counted.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Lines {
	pub first: u32,
	pub last: u32,
}

impl Lines {
	/// Lines `first` to `last`, or `first` alone where `last` is none or before it; none for line 0.
	pub fn new(first: u32, last: Option<u32>) -> Option<Lines> {
		(first > 0).then(|| Lines { first, last: last.filter(|last| *last >= first).unwrap_or(first) })
	}
}

impl Target {
	/// As a person writes it: `src/main.rs:12-20`.
	pub fn label(&self) -> String {
		match self.lines {
			Some(Lines { first, last }) if last > first => format!("{}:{first}-{last}", self.path),
			Some(Lines { first, .. }) => format!("{}:{first}", self.path),
			None => self.path.clone(),
		}
	}
}

/// The file a link's address names: `file:///a/b.md#L10-L20`, `/a/b.md`, `~/b.md`, `b.md`, `src/b.rs:12`. Web and
/// mail addresses, anchors within the text and other schemes name none.
pub fn link_target(address: &str) -> Option<Target> {
	let address = address.trim();
	let address = address.strip_prefix('<').and_then(|inner| inner.strip_suffix('>')).unwrap_or(address);
	if address.is_empty() || address.starts_with('#') {
		return None;
	}
	if let Some(rest) = address.strip_prefix("file://") {
		// `file:///a`, or `file://localhost/a`: the path begins at the slash after the host.
		let path = &rest[rest.find('/')?..];
		let (path, fragment) = path.split_once('#').map_or((path, None), |(path, fragment)| (path, Some(fragment)));
		let path = path.split_once('?').map_or(path, |(path, _)| path);
		return Some(Target { path: decoded(path), lines: fragment.and_then(fragment_lines) });
	}
	if has_scheme(address) {
		return None;
	}
	let (path, fragment) = address.split_once('#').map_or((address, None), |(path, fragment)| (path, Some(fragment)));
	let (path, lines) = match fragment.and_then(fragment_lines) {
		Some(lines) => (path, Some(lines)),
		None => line_suffix(path),
	};
	let path = decoded(path);
	(!path.is_empty()).then_some(Target { path, lines })
}

/// The file a piece of code names, as a model writes one in backticks: `src/main.rs`, `notes.md:12`, `~/work/`. Stricter
/// than a link: only what has a folder in it, or ends as a file of a known kind, and no word of a program.
pub fn code_target(code: &str) -> Option<Target> {
	let code = code.trim();
	if code.is_empty() || code.len() > 1024 || code.contains("://") || code.contains("::") || code.starts_with(['-', '@']) {
		return None;
	}
	if code.chars().any(|c| c.is_whitespace() || c.is_control() || "()[]{}<>=,;\"'`|*?!$&^%\\".contains(c)) {
		return None;
	}
	let (path, lines) = line_suffix(code);
	let name = path.trim_end_matches('/').rsplit('/').next().unwrap_or_default();
	if name.is_empty() || name.chars().all(|c| c == '.' || c == '~') && path != "~" && !path.starts_with("~/") {
		return None;
	}
	let has_folder = path.contains('/') && path.trim_matches('/').chars().any(char::is_alphanumeric);
	let known = extension(name).is_some_and(|extension| kind_of_extension(&extension).is_some());
	(has_folder || path.starts_with('~') || known).then(|| Target { path: path.to_owned(), lines })
}

/// `https:`, `mailto:`, `vscode:`: a scheme, not a file. `notes.md:12` and `C:` are not schemes.
fn has_scheme(address: &str) -> bool {
	let Some((scheme, rest)) = address.split_once(':') else { return false };
	let is_scheme = scheme.len() > 1
		&& scheme.starts_with(|c: char| c.is_ascii_alphabetic())
		&& scheme.chars().all(|c| c.is_ascii_alphanumeric() || "+-".contains(c));
	is_scheme && !rest.starts_with(|c: char| c.is_ascii_digit())
}

/// `L10`, `L10-L20`, `L10-20`, `L10C3-L20C8`: the lines a fragment points at.
fn fragment_lines(fragment: &str) -> Option<Lines> {
	let rest = fragment.strip_prefix('L')?;
	let (first, rest) = number(rest)?;
	let rest = rest.strip_prefix('C').and_then(|rest| number(rest).map(|(_, rest)| rest)).unwrap_or(rest);
	let last = rest.strip_prefix('-').map(|rest| rest.strip_prefix('L').unwrap_or(rest)).and_then(number).map(|(last, _)| last);
	Lines::new(first, last)
}

/// `a.rs:12`, `a.rs:12:5`, `a.rs:12-20`: the path, and the lines its end points at.
fn line_suffix(text: &str) -> (&str, Option<Lines>) {
	let Some(colon) = text.find(':').filter(|colon| *colon > 0) else { return (text, None) };
	let spec = &text[colon + 1..];
	let Some((first, rest)) = number(spec) else { return (text, None) };
	let (last, rest) = match rest.strip_prefix('-').and_then(number) {
		Some((last, rest)) => (Some(last), rest),
		None => (None, rest),
	};
	// A column, as compilers write it, after the line.
	let rest = rest.strip_prefix(':').and_then(|rest| number(rest).map(|(_, rest)| rest)).unwrap_or(rest);
	if !rest.is_empty() {
		return (text, None);
	}
	match Lines::new(first, last) {
		Some(lines) => (&text[..colon], Some(lines)),
		None => (text, None),
	}
}

/// The path of a read of an agent, and the lines its selector names: `a.rs:12-30`, `a.rs:L5+10`, `a.rs:40-`,
/// `a.rs:1-9,40-50` (the first range), `a.rs:-20` and `a.rs:raw` (none).
pub fn read_selector(path: &str) -> (&str, Option<Lines>) {
	let Some((file, selector)) = path.rsplit_once(':').filter(|(file, _)| !file.is_empty()) else { return (path, None) };
	if ["raw", "conflicts", "img"].contains(&selector.to_lowercase().as_str()) {
		return (file, None);
	}
	let chunk = selector.split(',').next().unwrap_or_default();
	if chunk.strip_prefix('-').is_some_and(|count| number(count).is_some_and(|(_, rest)| rest.is_empty())) {
		return (file, None);
	}
	let Some((first, rest)) = number(chunk.strip_prefix('L').unwrap_or(chunk)) else { return (path, None) };
	let (separator, end) = if let Some(end) = rest.strip_prefix("..") { ("..", end) } else if rest.is_empty() { ("", rest) } else { rest.split_at(1) };
	let end = end.strip_prefix('L').unwrap_or(end);
	let last = match (separator, number(end)) {
		("", _) => Some(first),
		("+", Some((count, ""))) => Some(first + count.max(1) - 1),
		("-" | "..", Some((last, ""))) => Some(last),
		("-" | "..", None) if end.is_empty() => None,
		_ => return (path, None),
	};
	(file, Lines::new(first, last))
}

fn number(text: &str) -> Option<(u32, &str)> {
	let digits = text.chars().take_while(char::is_ascii_digit).count();
	if digits == 0 || digits > 9 {
		return None;
	}
	Some((text[..digits].parse().ok()?, &text[digits..]))
}

/// `%20` and its like as the characters they stand for; a `%` of anything else stays.
fn decoded(text: &str) -> String {
	let bytes = text.as_bytes();
	let mut out = Vec::with_capacity(bytes.len());
	let mut at = 0;
	while at < bytes.len() {
		let hex = |byte: u8| char::from(byte).to_digit(16);
		if bytes[at] == b'%'
			&& let (Some(high), Some(low)) = (bytes.get(at + 1).copied().and_then(hex), bytes.get(at + 2).copied().and_then(hex))
		{
			out.push((high * 16 + low) as u8);
			at += 3;
			continue;
		}
		out.push(bytes[at]);
		at += 1;
	}
	String::from_utf8(out).unwrap_or_else(|_| text.to_owned())
}

// MARK: Paths

/// Where `path` is on the computer: `~` in `home`, a relative path in `folder`, `.` and `..` taken away. None for a
/// relative path without a folder, or `~` without a home.
pub fn whole_path(path: &str, folder: Option<&str>, home: Option<&str>) -> Option<String> {
	let home = home.filter(|home| home.starts_with('/'));
	let joined = if path == "~" || path.starts_with("~/") {
		format!("{}{}", home?.trim_end_matches('/'), &path[1..])
	} else if path.starts_with('/') {
		path.to_owned()
	} else {
		let folder = whole_path(folder?, None, home).filter(|folder| folder.starts_with('/'))?;
		format!("{}/{path}", folder.trim_end_matches('/'))
	};
	let mut parts: Vec<&str> = Vec::new();
	for part in joined.split('/') {
		match part {
			"" | "." => {}
			".." => {
				parts.pop();
			}
			part => parts.push(part),
		}
	}
	Some(format!("/{}", parts.join("/")))
}

/// The folder a path is in; none for `/`.
pub fn parent(path: &str) -> Option<String> {
	let trimmed = path.trim_end_matches('/');
	let (folder, name) = trimmed.rsplit_once('/')?;
	if name.is_empty() {
		return None;
	}
	Some(if folder.is_empty() { "/".to_owned() } else { folder.to_owned() })
}

/// The last part of a path: its name.
pub fn name_of(path: &str) -> &str {
	let trimmed = path.trim_end_matches('/');
	match trimmed.rsplit_once('/') {
		Some((_, name)) if !name.is_empty() => name,
		_ if trimmed.is_empty() => "/",
		_ => trimmed,
	}
}

/// The folders a path goes through, as a bar shows them to go back to one: `~`, `work`, `src` with where each is.
pub fn crumbs(path: &str, home: Option<&str>) -> Vec<(String, String)> {
	let home = home.map(|home| home.trim_end_matches('/')).filter(|home| !home.is_empty());
	let mut crumbs = Vec::new();
	let mut at = String::new();
	let rest = match home.and_then(|home| path.strip_prefix(home).filter(|rest| rest.is_empty() || rest.starts_with('/'))) {
		Some(rest) => {
			at = home.unwrap_or_default().to_owned();
			crumbs.push(("~".to_owned(), at.clone()));
			rest
		}
		None => {
			crumbs.push(("/".to_owned(), "/".to_owned()));
			path
		}
	};
	for part in rest.split('/').filter(|part| !part.is_empty()) {
		at = format!("{at}/{part}");
		crumbs.push((part.to_owned(), at.clone()));
	}
	crumbs
}

// MARK: Kinds

/// How a file is shown.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Kind {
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
	/// Office files and their like, which the system's preview of a Mac or an iPhone shows.
	Document,
	/// What nothing of the app shows: it can be saved, or opened with another program.
	Unknown,
}

impl Kind {
	/// Whether it is text the app reads and draws itself, in the core's colors where it is code.
	pub fn is_text(self) -> bool {
		matches!(self, Kind::Markdown | Kind::Html | Kind::Table | Kind::Code | Kind::Text)
	}
}

fn extension(name: &str) -> Option<String> {
	let (stem, extension) = name.rsplit_once('.')?;
	(!stem.is_empty() && !extension.is_empty()).then(|| extension.to_lowercase())
}

fn kind_of_extension(extension: &str) -> Option<Kind> {
	Some(match extension {
		"pdf" => Kind::Pdf,
		"png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "tif" | "tiff" | "heic" | "heif" | "avif" | "ico" | "svg" => Kind::Image,
		"md" | "markdown" | "mdx" | "mdown" => Kind::Markdown,
		"html" | "htm" | "xhtml" => Kind::Html,
		"csv" | "tsv" => Kind::Table,
		"txt" | "text" | "log" | "out" | "err" => Kind::Text,
		"mp4" | "mov" | "m4v" | "webm" | "mkv" | "avi" | "mp3" | "m4a" | "wav" | "flac" | "ogg" | "oga" | "opus" | "aac" | "aif" | "aiff" => Kind::Media,
		"doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx" | "key" | "pages" | "numbers" | "rtf" | "odt" | "ods" | "odp" | "epub" | "usdz" => Kind::Document,
		"zip" | "tar" | "gz" | "tgz" | "bz2" | "xz" | "zst" | "7z" | "rar" | "dmg" | "iso" | "exe" | "bin" | "so" | "dylib" | "o" | "a" | "wasm" | "class" | "jar" | "pyc"
		| "sqlite" | "db" | "ttf" | "otf" | "woff" | "woff2" => Kind::Unknown,
		"rs" | "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "py" | "pyi" | "rb" | "go" | "java" | "kt" | "kts" | "swift" | "c" | "h" | "cc" | "cpp" | "hpp" | "cu" | "cs"
		| "zig" | "m" | "mm" | "sh" | "bash" | "zsh" | "fish" | "sql" | "css" | "scss" | "less" | "vue" | "svelte" | "lua" | "php" | "pl" | "r" | "ex" | "exs" | "erl"
		| "hs" | "ml" | "scala" | "dart" | "nix" | "json" | "jsonl" | "json5" | "yaml" | "yml" | "toml" | "ini" | "conf" | "cfg" | "env" | "xml" | "plist" | "lock"
		| "patch" | "diff" | "proto" | "graphql" | "gql" | "tf" | "hcl" | "gradle" | "cmake" | "mk" | "ipynb" | "kdl" | "service" | "metal" | "dockerfile" | "gitignore" => {
			Kind::Code
		}
		_ => return None,
	})
}

/// What kind a file is, by its name, and where the name does not tell, by its first bytes if they are at hand.
pub fn kind_of(name: &str, head: Option<&[u8]>) -> Kind {
	if let Some(kind) = extension(name).and_then(|extension| kind_of_extension(&extension)) {
		return kind;
	}
	if ["Makefile", "Dockerfile", "Containerfile", "Justfile", "Gemfile", "Rakefile", "Procfile"].contains(&name) {
		return Kind::Code;
	}
	let Some(head) = head else { return Kind::Unknown };
	if head.starts_with(b"%PDF-") {
		Kind::Pdf
	} else if head.starts_with(b"\x89PNG") || head.starts_with(b"\xff\xd8\xff") || head.starts_with(b"GIF8") || (head.starts_with(b"RIFF") && head.get(8..12) == Some(b"WEBP")) {
		Kind::Image
	} else if is_text(head) {
		Kind::Text
	} else {
		Kind::Unknown
	}
}

/// Text: UTF-8 without a zero byte, where a character cut at the end of what is at hand still counts.
pub fn is_text(head: &[u8]) -> bool {
	if head.contains(&0) {
		return false;
	}
	match std::str::from_utf8(head) {
		Ok(_) => true,
		Err(error) => error.error_len().is_none() && head.len() - error.valid_up_to() < 4,
	}
}

// MARK: Folders

/// What an entry of a folder is, as the computer tells it: a link is told as where it leads.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EntryKind {
	File,
	Folder,
	/// A device, a socket, a link that leads nowhere.
	Other,
}

/// An entry of a folder.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Entry {
	pub name: String,
	pub kind: EntryKind,
	#[serde(default)]
	pub size: u64,
	/// Epoch milliseconds of its last change.
	#[serde(default)]
	pub mtime: f64,
	#[serde(default, skip_serializing_if = "std::ops::Not::not")]
	pub link: bool,
}

impl Entry {
	/// Hidden, as a dot at the start of its name makes it.
	pub fn is_hidden(&self) -> bool {
		self.name.starts_with('.')
	}
}

/// How a folder's entries are ordered; folders always come first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Order {
	#[default]
	Name,
	Size,
	Time,
}

impl Order {
	/// The way it goes when chosen: names from A, sizes from the largest, times from the newest.
	pub fn starts_descending(self) -> bool {
		self != Order::Name
	}
}

/// The entries to show: without hidden ones unless asked for, those whose name holds what was typed, in the order.
pub fn arranged(entries: &[Entry], order: Order, descending: bool, hidden: bool, typed: &str) -> Vec<Entry> {
	let typed = typed.trim().to_lowercase();
	let mut shown: Vec<Entry> =
		entries.iter().filter(|entry| (hidden || !entry.is_hidden()) && (typed.is_empty() || entry.name.to_lowercase().contains(&typed))).cloned().collect();
	shown.sort_by(|a, b| {
		let folders_first = (b.kind == EntryKind::Folder).cmp(&(a.kind == EntryKind::Folder));
		let by_name = natural(&a.name, &b.name);
		let chosen = match order {
			Order::Name => by_name,
			// A folder's size says nothing of what it holds: folders stand by name.
			Order::Size if a.kind == EntryKind::Folder => by_name,
			Order::Size => a.size.cmp(&b.size).then(by_name),
			Order::Time => a.mtime.partial_cmp(&b.mtime).unwrap_or(Ordering::Equal).then(by_name),
		};
		folders_first.then(if descending && !(order == Order::Size && a.kind == EntryKind::Folder) { chosen.reverse() } else { chosen })
	});
	shown
}

/// Names as a person orders them: `file2` before `file10`, capitals beside small letters.
pub fn natural(a: &str, b: &str) -> Ordering {
	let (mut a_chars, mut b_chars) = (a.chars().peekable(), b.chars().peekable());
	loop {
		match (a_chars.peek().copied(), b_chars.peek().copied()) {
			(None, None) => return a.cmp(b),
			(None, Some(_)) => return Ordering::Less,
			(Some(_), None) => return Ordering::Greater,
			(Some(x), Some(y)) if x.is_ascii_digit() && y.is_ascii_digit() => {
				let digits = |chars: &mut std::iter::Peekable<std::str::Chars>| {
					let mut run = String::new();
					while let Some(c) = chars.next_if(char::is_ascii_digit) {
						run.push(c);
					}
					run
				};
				let (x, y) = (digits(&mut a_chars), digits(&mut b_chars));
				let (x_value, y_value) = (x.trim_start_matches('0'), y.trim_start_matches('0'));
				let by_value = x_value.len().cmp(&y_value.len()).then_with(|| x_value.cmp(y_value));
				if by_value != Ordering::Equal {
					return by_value;
				}
			}
			(Some(x), Some(y)) => {
				let by_letter = x.to_lowercase().cmp(y.to_lowercase());
				if by_letter != Ordering::Equal {
					return by_letter;
				}
				a_chars.next();
				b_chars.next();
			}
		}
	}
}

/// A size as a person reads it, in units of a thousand as the systems' own file managers count: `812 bytes`, `1.2 MB`.
pub fn size_text(bytes: u64) -> String {
	const UNITS: [&str; 5] = ["KB", "MB", "GB", "TB", "PB"];
	if bytes < 1000 {
		return if bytes == 1 { "1 byte".to_owned() } else { format!("{bytes} bytes") };
	}
	let mut value = bytes as f64 / 1000.0;
	let mut unit = 0;
	while value >= 999.95 && unit + 1 < UNITS.len() {
		value /= 1000.0;
		unit += 1;
	}
	if value < 10.0 { format!("{value:.1} {}", UNITS[unit]) } else { format!("{value:.0} {}", UNITS[unit]) }
}

// MARK: Tables

/// The rows of values separated by commas, or tabs for a `.tsv` or where the first line has tabs and no commas; quoted
/// values may hold either, and lines.
pub fn table(text: &str, name: &str) -> Vec<Vec<String>> {
	let first = text.lines().next().unwrap_or_default();
	let separator = if extension(name).as_deref() == Some("tsv") || (first.contains('\t') && !first.contains(',')) {
		'\t'
	} else if first.matches(';').count() > first.matches(',').count() {
		';'
	} else {
		','
	};
	let mut rows = Vec::new();
	let mut row = Vec::new();
	let mut value = String::new();
	let mut quoted = false;
	let mut chars = text.trim_start_matches('\u{feff}').chars().peekable();
	while let Some(c) = chars.next() {
		match c {
			'"' if quoted && chars.peek() == Some(&'"') => {
				value.push('"');
				chars.next();
			}
			'"' if quoted => quoted = false,
			'"' if value.is_empty() => quoted = true,
			c if c == separator && !quoted => row.push(std::mem::take(&mut value)),
			'\r' if !quoted => {}
			'\n' if !quoted => {
				row.push(std::mem::take(&mut value));
				rows.push(std::mem::take(&mut row));
			}
			c => value.push(c),
		}
	}
	if !value.is_empty() || !row.is_empty() {
		row.push(value);
		rows.push(row);
	}
	rows
}

// MARK: What comes over the wire

/// The facts of a file, as the computer tells them: what a client keeps with its bytes, to ask again only once they
/// changed.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Facts {
	pub size: u64,
	pub mtime: f64,
}

/// A path that is there, as the computer resolved it: the answer of `stat` for each path, and of `watch`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Found {
	pub path: String,
	pub kind: EntryKind,
	#[serde(default)]
	pub size: u64,
	#[serde(default)]
	pub mtime: f64,
}

/// What `stat` answers: for each path asked, what is there.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Stats {
	pub files: Vec<Option<Found>>,
}

/// One frame of a read: its head, a piece of its bytes, or why it failed. The bytes are decoded where the frame is read,
/// off the window's thread.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ReadFrame {
	pub id: String,
	#[serde(default)]
	pub path: Option<String>,
	#[serde(default)]
	pub kind: Option<EntryKind>,
	#[serde(default)]
	pub size: Option<u64>,
	#[serde(default)]
	pub mtime: Option<f64>,
	/// Which file it is: another once it is another or was written to.
	#[serde(default)]
	pub mark: Option<String>,
	#[serde(default)]
	pub same: bool,
	#[serde(default)]
	pub at: Option<u64>,
	#[serde(default, deserialize_with = "base64_bytes")]
	pub data: Option<Vec<u8>>,
	#[serde(default)]
	pub end: bool,
	#[serde(default)]
	pub error: Option<String>,
	/// The file changed or shrank while it was read: read it again.
	#[serde(default)]
	pub changed: bool,
}

/// Base64, as the computer sends bytes.
fn base64_bytes<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<Vec<u8>>, D::Error> {
	let text = Option::<String>::deserialize(deserializer)?;
	text.map(|text| STANDARD.decode(text).map_err(serde::de::Error::custom)).transpose()
}

/// One frame of a folder's entries.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ListFrame {
	pub id: String,
	#[serde(default)]
	pub path: Option<String>,
	#[serde(default)]
	pub entries: Vec<Entry>,
	#[serde(default)]
	pub more: bool,
	#[serde(default)]
	pub error: Option<String>,
}

/// A file or folder a client watches changed, with its facts now; none once it is gone.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Changed {
	pub path: String,
	#[serde(default)]
	pub kind: Option<EntryKind>,
	#[serde(default)]
	pub size: Option<u64>,
	#[serde(default)]
	pub mtime: Option<f64>,
}

/// Where a read stands after a frame.
#[derive(Debug, Clone, PartialEq)]
pub enum Fetched {
	/// Bytes to put after those before them, `have` of `size` with them; the head of the file brings none. `whole` once
	/// they were the last and all the head told came: the file as the computer had it at that path, with those facts.
	Bytes { bytes: Vec<u8>, have: u64, size: u64, whole: Option<(String, Facts)> },
	/// What the client keeps still holds, as far as the computer can tell: the client checks its copy is whole.
	Same { path: String, facts: Facts },
	/// A folder: it opens as one.
	Folder { path: String },
	/// The file changed or shrank while it was read: read it again.
	Changed,
	Failed(String),
}

/// A file as it comes, piece by piece. It holds none of its bytes: the client writes each piece where it keeps them.
#[derive(Debug, Default)]
pub struct Fetch {
	head: Option<(String, Facts)>,
	/// Which file it is, as the computer marks it.
	mark: Option<String>,
	have: u64,
}

/// The first bytes of a file, `at` of them, of a read that broke off: what the next one goes on from, while the computer
/// still marks the file so.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Part {
	pub mark: String,
	pub at: u64,
}

impl Fetch {
	/// What came so far, for a read that goes on from it: asked with it, the next frame this takes is the head of that one.
	pub fn part(&self) -> Option<Part> {
		let mark = self.mark.clone().filter(|_| self.have > 0)?;
		Some(Part { mark, at: self.have })
	}

	/// Takes the next frame of the read; what it now stands at, or nothing for a frame that tells nothing.
	pub fn take(&mut self, frame: ReadFrame) -> Option<Fetched> {
		if frame.changed {
			return Some(Fetched::Changed);
		}
		if let Some(error) = frame.error {
			return Some(Fetched::Failed(error));
		}
		let bytes = match frame.path {
			Some(path) => {
				if frame.kind == Some(EntryKind::Folder) {
					return Some(Fetched::Folder { path });
				}
				let facts = Facts { size: frame.size?, mtime: frame.mtime? };
				if frame.same {
					return Some(Fetched::Same { path, facts });
				}
				// Where the bytes go on: at the first, unless the file is still the one a read before broke off in.
				(self.head, self.mark, self.have) = (Some((path, facts)), frame.mark, frame.at.unwrap_or(0));
				Vec::new()
			}
			None => {
				let bytes = frame.data?;
				if frame.at? != self.have {
					return Some(Fetched::Failed("A piece of the file was lost on the way.".into()));
				}
				bytes
			}
		};
		let (path, facts) = self.head.as_ref()?;
		self.have += bytes.len() as u64;
		if self.have > facts.size || frame.end && self.have < facts.size {
			return Some(Fetched::Failed(format!("The file changed while it was read: {} of the {} it told came.", size_text(self.have), size_text(facts.size))));
		}
		Some(Fetched::Bytes { bytes, have: self.have, size: facts.size, whole: frame.end.then(|| (path.clone(), *facts)) })
	}
}

/// What the computer told of a file or folder that shows, against what shows: whether to read it again. The watch's
/// answer tells what it is now, whenever it is watched, on every connection; a change, what it became. One told while it
/// is read is looked at once the read ends. Every app decides so.
#[derive(Debug, Default)]
pub struct Told {
	/// The newest facts told; none until the watch answered, or once nothing is there.
	now: Option<Facts>,
	/// Those when the read that runs began, and those of what shows.
	at_start: Option<Facts>,
	shown: Option<Facts>,
	is_reading: bool,
	/// A change was told while it was read.
	changed_meanwhile: bool,
}

impl Told {
	pub fn begin(&mut self) {
		(self.is_reading, self.at_start, self.changed_meanwhile) = (true, self.now, false);
	}

	/// A file's read ended, and what shows is as of `facts`: true when what was told meanwhile is newer. A read that
	/// showed nothing new passes the facts of what showed before (`shown`).
	pub fn end(&mut self, facts: Option<Facts>) -> bool {
		self.is_reading = false;
		self.shown = facts;
		self.now.is_some() && self.now != self.at_start && self.now != facts
	}

	/// A folder's list ended: it shows the folder as it was when the list began. True when a change was told meanwhile:
	/// one of an entry may leave the folder's own facts as they were.
	pub fn end_list(&mut self) -> bool {
		self.is_reading = false;
		self.shown = self.at_start;
		self.changed_meanwhile || self.now != self.at_start
	}

	/// It was told: true when what shows is to be read again now. The answer of a watch that comes while it is read is no
	/// newer than the read.
	pub fn hear(&mut self, facts: Option<Facts>, is_answer: bool) -> bool {
		self.now = facts;
		if self.is_reading {
			if is_answer {
				self.at_start = facts;
			} else {
				self.changed_meanwhile = true;
			}
			return false;
		}
		facts.is_some() && facts != self.shown
	}

	/// The facts of what shows.
	pub fn shown(&self) -> Option<Facts> {
		self.shown
	}
}

/// A folder's entries as they come.
#[derive(Debug, Default)]
pub struct Listing {
	path: Option<String>,
	entries: Vec<Entry>,
}

/// Where a folder's list stands.
#[derive(Debug, Clone, PartialEq)]
pub enum Listed {
	Coming { count: usize },
	Whole { path: String, entries: Vec<Entry> },
	Failed(String),
}

impl Listing {
	pub fn take(&mut self, frame: ListFrame) -> Listed {
		if let Some(error) = frame.error {
			return Listed::Failed(error);
		}
		if frame.path.is_some() {
			self.path = frame.path;
		}
		self.entries.extend(frame.entries);
		if frame.more {
			return Listed::Coming { count: self.entries.len() };
		}
		Listed::Whole { path: self.path.take().unwrap_or_default(), entries: std::mem::take(&mut self.entries) }
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn target(path: &str, lines: Option<(u32, u32)>) -> Option<Target> {
		Some(Target { path: path.into(), lines: lines.map(|(first, last)| Lines { first, last }) })
	}

	#[test]
	fn reads_the_files_a_link_names() {
		assert_eq!(link_target("file:///home/a/My%20Notes.md#L10-L20"), target("/home/a/My Notes.md", Some((10, 20))));
		assert_eq!(link_target("file://localhost/etc/hosts"), target("/etc/hosts", None));
		assert_eq!(link_target("src/main.rs:12"), target("src/main.rs", Some((12, 12))));
		assert_eq!(link_target("src/main.rs:12:5"), target("src/main.rs", Some((12, 12))));
		assert_eq!(link_target("./a.ts#L3-9"), target("./a.ts", Some((3, 9))));
		assert_eq!(link_target("~/report.pdf"), target("~/report.pdf", None));
		assert_eq!(link_target("notes.md:7-4"), target("notes.md", Some((7, 7))));
		assert_eq!(link_target("<docs/a b.md>"), target("docs/a b.md", None));
		// Not files: the web, mail, anchors, other programs' schemes.
		for address in ["https://x.org/a.md", "mailto:a@b.c", "#usage", "vscode:extension/x", ""] {
			assert_eq!(link_target(address), None, "{address}");
		}
	}

	#[test]
	fn reads_the_lines_an_agent_read() {
		let lines = |first, last| Some(Lines { first, last });
		assert_eq!(read_selector("src/a.rs:12-30"), ("src/a.rs", lines(12, 30)));
		assert_eq!(read_selector("src/a.rs:L5+10"), ("src/a.rs", lines(5, 14)));
		assert_eq!(read_selector("src/a.rs:40-"), ("src/a.rs", lines(40, 40)));
		assert_eq!(read_selector("src/a.rs:1..9,40-50"), ("src/a.rs", lines(1, 9)));
		assert_eq!(read_selector("src/a.rs:-20"), ("src/a.rs", None));
		assert_eq!(read_selector("src/a.rs:raw"), ("src/a.rs", None));
		assert_eq!(read_selector("src/a.rs"), ("src/a.rs", None));
		assert_eq!(read_selector("C:notes"), ("C:notes", None));
	}

	#[test]
	fn reads_as_files_only_the_code_that_is_written_as_one() {
		assert_eq!(code_target("src/hub.ts:40-52"), target("src/hub.ts", Some((40, 52))));
		assert_eq!(code_target("README.md"), target("README.md", None));
		assert_eq!(code_target("~/work/"), target("~/work/", None));
		assert_eq!(code_target("Makefile"), None);
		for code in ["std::fs::read", "a.map(x)", "foo.bar", "1.2.3", "--force", "@scope/pkg", "https://x.org/a.md", "ls -la", "*.ts", "/", "..", "x = 1"] {
			assert_eq!(code_target(code), None, "{code}");
		}
	}

	#[test]
	fn finds_where_a_path_is() {
		let home = Some("/home/u");
		assert_eq!(whole_path("src/../lib/a.rs", Some("~/work/shop"), home).as_deref(), Some("/home/u/work/shop/lib/a.rs"));
		assert_eq!(whole_path("~", None, home).as_deref(), Some("/home/u"));
		assert_eq!(whole_path("/etc//./hosts", None, None).as_deref(), Some("/etc/hosts"));
		assert_eq!(whole_path("../../../../x", Some("/a"), None).as_deref(), Some("/x"));
		assert_eq!(whole_path("a.md", None, home), None);
		assert_eq!(whole_path("~/a.md", Some("/w"), None), None);
		assert_eq!((parent("/a/b/"), parent("/a"), parent("/")), (Some("/a".into()), Some("/".into()), None));
		assert_eq!((name_of("/a/b.md"), name_of("/a/src/"), name_of("/")), ("b.md", "src", "/"));
		let names = |path, home| crumbs(path, home).into_iter().map(|(name, at)| format!("{name}={at}")).collect::<Vec<_>>();
		assert_eq!(names("/home/u/work/src", home), ["~=/home/u", "work=/home/u/work", "src=/home/u/work/src"]);
		assert_eq!(names("/home/user2/x", home), ["/=/", "home=/home", "user2=/home/user2", "x=/home/user2/x"]);
	}

	#[test]
	fn tells_how_a_file_is_shown() {
		assert_eq!(kind_of("Report.PDF", None), Kind::Pdf);
		assert_eq!(kind_of("notes.md", None), Kind::Markdown);
		assert_eq!(kind_of("data.tsv", None), Kind::Table);
		assert_eq!(kind_of("film.mov", None), Kind::Media);
		assert_eq!(kind_of("plan.docx", None), Kind::Document);
		assert_eq!(kind_of("Dockerfile", None), Kind::Code);
		// Where the name does not tell, the first bytes do; a character cut at their end is still text.
		assert_eq!(kind_of("scan", Some(b"%PDF-1.7\n")), Kind::Pdf);
		assert_eq!(kind_of("photo", Some(b"\x89PNG\r\n\x1a\n")), Kind::Image);
		assert_eq!(kind_of("LICENSE", Some("caf\u{e9}".as_bytes())), Kind::Text);
		assert_eq!(kind_of("LICENSE", Some(&"caf\u{e9}".as_bytes()[..4])), Kind::Text);
		assert_eq!(kind_of("core", Some(b"\x7fELF\x02\x01\x00")), Kind::Unknown);
		assert_eq!(kind_of("core", None), Kind::Unknown);
		assert_eq!(kind_of("archive.tar.gz", Some(b"plain")), Kind::Unknown);
	}

	fn entry(name: &str, kind: EntryKind, size: u64, mtime: f64) -> Entry {
		Entry { name: name.into(), kind, size, mtime, link: false }
	}

	#[test]
	fn orders_and_finds_the_entries_of_a_folder() {
		use EntryKind::*;
		let entries = vec![
			entry("file10.txt", File, 30, 3.0),
			entry("File2.txt", File, 10, 1.0),
			entry(".env", File, 5, 9.0),
			entry("src", Folder, 4096, 2.0),
			entry("big.bin", File, 900, 0.5),
			entry("apps", Folder, 4096, 8.0),
		];
		let names = |shown: Vec<Entry>| shown.into_iter().map(|entry| entry.name).collect::<Vec<_>>();
		assert_eq!(names(arranged(&entries, Order::Name, false, false, "")), ["apps", "src", "big.bin", "File2.txt", "file10.txt"]);
		assert_eq!(names(arranged(&entries, Order::Name, true, true, "")), ["src", "apps", "file10.txt", "File2.txt", "big.bin", ".env"]);
		// Folders stand by name whichever way sizes go.
		assert_eq!(names(arranged(&entries, Order::Size, true, false, "")), ["apps", "src", "big.bin", "file10.txt", "File2.txt"]);
		assert_eq!(names(arranged(&entries, Order::Time, true, true, "")), ["apps", "src", ".env", "file10.txt", "File2.txt", "big.bin"]);
		assert_eq!(names(arranged(&entries, Order::Name, false, false, "FILE")), ["File2.txt", "file10.txt"]);
		assert_eq!((size_text(1), size_text(812), size_text(1234), size_text(999_960), size_text(12_345_678)), (
			"1 byte".into(),
			"812 bytes".into(),
			"1.2 KB".into(),
			"1.0 MB".into(),
			"12 MB".into()
		));
	}

	#[test]
	fn reads_tables() {
		let rows = table("\u{feff}name,note\r\nA,\"one, two\"\nB,\"say \"\"hi\"\"\nthere\"\n", "a.csv");
		assert_eq!(rows, vec![vec!["name", "note"], vec!["A", "one, two"], vec!["B", "say \"hi\"\nthere"]]);
		assert_eq!(table("a\tb\n1\t2", "x.txt"), vec![vec!["a", "b"], vec!["1", "2"]]);
		assert_eq!(table("a;b\n1,5;2", "x.csv"), vec![vec!["a", "b"], vec!["1,5", "2"]]);
	}

	fn frame(value: serde_json::Value) -> ReadFrame {
		serde_json::from_value(value).expect("a frame of a read")
	}

	/// A file that shows is read again for what the computer told: once a read ended, a change told meanwhile that is
	/// not what it read; while it shows, one that is not what shows; a watch's answer, as on every new connection, only
	/// where it differs. A folder is listed again for any change told while it was listed.
	#[test]
	fn reads_again_for_what_was_told() {
		let (one, two) = (Some(Facts { size: 1, mtime: 1.0 }), Some(Facts { size: 2, mtime: 2.0 }));
		let mut told = Told::default();
		told.begin();
		assert!(!told.hear(one, true));
		assert!(!told.end(one), "the watch answered while it was read: the read is as new");
		assert!(!told.hear(one, true), "watched again with nothing new");
		assert!(told.hear(two, true), "watched again after a change while away");
		told.begin();
		assert!(!told.hear(one, false));
		assert!(told.end(two), "changed while it was read");
		told.begin();
		assert!(!told.end(one));
		assert!(!told.hear(None, false), "gone: nothing to read");
		let mut folder = Told::default();
		folder.begin();
		assert!(!folder.hear(one, true));
		assert!(!folder.end_list());
		folder.begin();
		assert!(!folder.hear(one, false));
		assert!(folder.end_list(), "an entry changed while it was listed");
	}

	/// A file comes piece by piece, each after the one before, as large as its head told; a read the file changed under
	/// says so, and one that came short or long is never whole.
	#[test]
	fn puts_a_file_together_from_its_pieces() {
		let head = |size: u64| frame(serde_json::json!({"id": "r", "path": "/a/b.md", "kind": "file", "size": size, "mtime": 1.5}));
		let whole = Some(("/a/b.md".to_owned(), Facts { size: 6, mtime: 1.5 }));
		let mut fetch = Fetch::default();
		assert_eq!(fetch.take(head(6)), Some(Fetched::Bytes { bytes: vec![], have: 0, size: 6, whole: None }));
		assert_eq!(fetch.take(frame(serde_json::json!({"id": "r", "at": 0, "data": "YWJj"}))), Some(Fetched::Bytes { bytes: b"abc".to_vec(), have: 3, size: 6, whole: None }));
		assert_eq!(fetch.take(frame(serde_json::json!({"id": "r", "at": 3, "data": "ZGVm", "end": true}))), Some(Fetched::Bytes { bytes: b"def".to_vec(), have: 6, size: 6, whole }));
		// Its head tells 3 GB: nothing is kept for them.
		let mut large = Fetch::default();
		assert_eq!(large.take(head(3_000_000_000)), Some(Fetched::Bytes { bytes: vec![], have: 0, size: 3_000_000_000, whole: None }));
		// A piece out of its place, a read that ends short or goes on past its size.
		let mut lost = Fetch::default();
		lost.take(head(6));
		assert!(matches!(lost.take(frame(serde_json::json!({"id": "r", "at": 3, "data": "ZGVm"}))), Some(Fetched::Failed(_))));
		let mut short = Fetch::default();
		short.take(head(6));
		assert!(matches!(short.take(frame(serde_json::json!({"id": "r", "at": 0, "data": "YWJj", "end": true}))), Some(Fetched::Failed(_))));
		let mut long = Fetch::default();
		long.take(head(2));
		assert!(matches!(long.take(frame(serde_json::json!({"id": "r", "at": 0, "data": "YWJj"}))), Some(Fetched::Failed(_))));
		let mut changed = Fetch::default();
		changed.take(head(6));
		assert_eq!(changed.take(frame(serde_json::json!({"id": "r", "error": "It changed while it was read.", "changed": true}))), Some(Fetched::Changed));
		// Broken off, it is asked for from there on, and whole with what came before; another since, from the first on. A
		// computer that marks no file is asked for all of it.
		let marked = |mark: &str, at: u64| frame(serde_json::json!({"id": "s", "path": "/a/b.md", "kind": "file", "size": 6, "mtime": 1.5, "mark": mark, "at": at}));
		let mut broken = Fetch::default();
		assert_eq!(broken.part(), None);
		broken.take(marked("one", 0));
		assert_eq!(broken.part(), None);
		broken.take(frame(serde_json::json!({"id": "r", "at": 0, "data": "YWJj"})));
		assert_eq!(broken.part(), Some(Part { mark: "one".into(), at: 3 }));
		assert_eq!(broken.take(marked("one", 3)), Some(Fetched::Bytes { bytes: vec![], have: 3, size: 6, whole: None }));
		assert!(matches!(broken.take(frame(serde_json::json!({"id": "s", "at": 3, "data": "ZGVm", "end": true}))), Some(Fetched::Bytes { have: 6, whole: Some(_), .. })));
		broken.take(marked("another", 0));
		assert_eq!(broken.part(), None);
		let mut unmarked = Fetch::default();
		unmarked.take(head(6));
		unmarked.take(frame(serde_json::json!({"id": "r", "at": 0, "data": "YWJj"})));
		assert_eq!(unmarked.part(), None);
		let same = frame(serde_json::json!({"id": "r", "path": "/a", "kind": "file", "size": 6, "mtime": 1.0, "same": true, "end": true}));
		assert_eq!(Fetch::default().take(same), Some(Fetched::Same { path: "/a".into(), facts: Facts { size: 6, mtime: 1.0 } }));
		let folder = frame(serde_json::json!({"id": "r", "path": "/a", "kind": "folder", "end": true}));
		assert_eq!(Fetch::default().take(folder), Some(Fetched::Folder { path: "/a".into() }));
		let empty = frame(serde_json::json!({"id": "r", "path": "/e", "kind": "file", "size": 0, "mtime": 2.0, "end": true}));
		assert_eq!(Fetch::default().take(empty), Some(Fetched::Bytes { bytes: vec![], have: 0, size: 0, whole: Some(("/e".into(), Facts { size: 0, mtime: 2.0 })) }));
	}
}
