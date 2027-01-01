//! What the app keeps of the files it read of a computer, and how a read goes to disk: on a thread of its own, piece by
//! piece, so that a file of any size neither holds up the window nor comes into memory. A copy is kept by the machine
//! the computer says it is, beside the computer's facts of it and its own size and time as written here: a copy changed
//! here, or of another machine reached by the same name, is never shown as the computer's.

use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc;

use futures_channel::oneshot;
use gtk::{gio, glib};
use omoi_core::files::{self, Facts};
use serde::{Deserialize, Serialize};

/// The most of a file's first bytes a view holds: a text shows these, and says it shows only these.
pub const PREVIEW: usize = 1 << 20;

/// Where the files read of one computer are kept.
#[derive(Debug, Clone, PartialEq)]
pub struct Kept {
	folder: PathBuf,
}

/// Copies of one connection alone, and those of one machine: the first go when the app starts again.
const ONCE: &str = "connection-";
const MACHINE: &str = "machine-";

/// The computer's facts of a copy, and the copy's own time as written here, in seconds.
#[derive(Serialize, Deserialize)]
struct Meta {
	size: u64,
	mtime: f64,
	written: f64,
}

impl Kept {
	/// What is kept of the computer the app knows as `id`, by the machine it says it is; where it says none, of this
	/// connection alone.
	pub fn of(id: &str, machine: Option<&str>) -> Kept {
		let name = match machine {
			Some(machine) => format!("{MACHINE}{}", hash(machine)),
			None => format!("{ONCE}{}", glib::uuid_string_random()),
		};
		Kept { folder: root(id).join(name) }
	}

	/// All that is kept of the computer the app knows as `id`: it was taken away. On a thread of its own.
	pub fn remove(id: &str) {
		let root = root(id);
		std::thread::spawn(move || std::fs::remove_dir_all(root));
	}

	/// What was kept of single connections before, and copies kept by no machine, as the app starts: a file shown of
	/// one may be open until then.
	pub fn remove_once(id: &str) {
		let root = root(id);
		std::thread::spawn(move || {
			for entry in std::fs::read_dir(root).into_iter().flatten().flatten() {
				if !entry.file_name().to_string_lossy().starts_with(MACHINE) {
					let path = entry.path();
					let _ = if path.is_dir() { std::fs::remove_dir_all(path) } else { std::fs::remove_file(path) };
				}
			}
		});
	}

	/// The copy of a path: named by it, with its own name at the end, so a program that opens it knows its kind.
	pub fn file(&self, path: &str) -> PathBuf {
		let name = files::name_of(path);
		self.folder.join(format!("{}-{}", hash(path), if name.is_empty() { "file" } else { name }))
	}

	fn meta(file: &Path) -> PathBuf {
		let mut meta = file.as_os_str().to_owned();
		meta.push(".json");
		meta.into()
	}

	/// The facts of the copy of `path`, while it is whole and as it was written here: one changed, cut or removed here has
	/// none, and is read again whole.
	pub fn facts(&self, path: &str) -> Option<Facts> {
		let file = self.file(path);
		let meta: Meta = serde_json::from_slice(&std::fs::read(Self::meta(&file)).ok()?).ok()?;
		let written = written(&file)?;
		(written == (meta.size, meta.written)).then_some(Facts { size: meta.size, mtime: meta.mtime })
	}

	fn part(&self) -> std::io::Result<(PathBuf, File)> {
		std::fs::create_dir_all(&self.folder)?;
		let part = self.folder.join(format!(".part-{}", glib::uuid_string_random()));
		let file = File::create(&part)?;
		Ok((part, file))
	}

	/// What was written to `part` is the copy of `path` now, with its facts, in the copy's place at once: a view that
	/// reads the copy before reads it whole. Two reads of the same file that end together take turns.
	fn publish(&self, part: &Path, facts: Facts, path: &str) -> std::io::Result<PathBuf> {
		static PUBLISHING: std::sync::Mutex<()> = std::sync::Mutex::new(());
		let _turn = PUBLISHING.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
		let file = self.file(path);
		let meta = Self::meta(&file);
		let _ = std::fs::remove_file(&meta);
		std::fs::rename(part, &file)?;
		let (_, written) = written(&file).ok_or_else(|| std::io::Error::other("The copy is gone"))?;
		std::fs::write(&meta, serde_json::to_vec(&Meta { size: facts.size, mtime: facts.mtime, written }).map_err(std::io::Error::other)?)?;
		Ok(file)
	}

	/// The copy of `path` as the computer said it still holds, where it does here too; off the window's thread.
	pub fn same(&self, path: &str, facts: Facts) -> impl Future<Output = Option<Whole>> + use<> {
		let (kept, path) = (self.clone(), path.to_owned());
		async move {
			gio::spawn_blocking(move || {
				(kept.facts(&path) == Some(facts)).then(|| kept.file(&path)).and_then(|file| Some(Whole { head: head(&file).ok()?, file, size: facts.size }))
			})
			.await
			.ok()
			.flatten()
		}
	}
}

/// The file a read came to, and its first bytes, at most `PREVIEW`.
pub struct Whole {
	pub file: PathBuf,
	pub head: Vec<u8>,
	pub size: u64,
}

fn root(id: &str) -> PathBuf {
	glib::user_cache_dir().join(crate::settings::NAME).join("files").join(id)
}

/// FNV-1a, as the Apple apps name their copies: the same on every start.
fn hash(text: &str) -> String {
	let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
	for byte in text.bytes() {
		hash = (hash ^ u64::from(byte)).wrapping_mul(0x100_0000_01b3);
	}
	format!("{hash:x}")
}

/// A copy's own size and time, in seconds.
fn written(file: &Path) -> Option<(u64, f64)> {
	let meta = std::fs::metadata(file).ok()?;
	let time = meta.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_secs_f64();
	Some((meta.len(), time))
}

fn head(file: &Path) -> std::io::Result<Vec<u8>> {
	let mut head = Vec::new();
	File::open(file)?.take(PREVIEW as u64).read_to_end(&mut head)?;
	Ok(head)
}

/// A copy of the file for another program, named `name`, in a folder of its own: what that program changes stays in it,
/// and never shows as the computer's. Off the window's thread.
pub async fn export(file: PathBuf, name: String) -> std::io::Result<PathBuf> {
	gio::spawn_blocking(move || {
		let folder = glib::tmp_dir().join("omoi-files-out").join(glib::uuid_string_random().as_str());
		std::fs::create_dir_all(&folder)?;
		let copy = folder.join(if name.is_empty() { "file" } else { &name });
		std::fs::copy(&file, &copy)?;
		Ok(copy)
	})
	.await
	.unwrap_or_else(|_| Err(std::io::Error::other("The copy could not be made")))
}

/// The copy goes where the user chose, in place of what was there. Off the window's thread.
pub async fn save(file: PathBuf, to: PathBuf) -> std::io::Result<()> {
	gio::spawn_blocking(move || std::fs::copy(&file, &to).map(|_| ())).await.unwrap_or_else(|_| Err(std::io::Error::other("It could not be saved")))
}

enum Step {
	Piece(Vec<u8>),
	Whole { facts: Facts, done: oneshot::Sender<std::io::Result<Whole>> },
}

/// A read as it goes to disk, on a thread of its own. Dropped before it is whole, what came of it goes.
pub struct Download {
	steps: mpsc::Sender<Step>,
}

impl Download {
	/// A read of `asked`, kept in `kept` once whole.
	pub fn start(kept: Kept, asked: String) -> Download {
		let (steps, coming) = mpsc::channel::<Step>();
		std::thread::spawn(move || {
			let (part, mut file) = match kept.part() {
				Ok(made) => (Some(made.0), Some(made.1)),
				Err(_) => (None, None),
			};
			let mut failed: Option<std::io::Error> = None;
			for step in coming {
				match step {
					Step::Piece(bytes) => {
						if let (Some(writing), None) = (file.as_mut(), &failed)
							&& let Err(error) = writing.write_all(&bytes)
						{
							failed = Some(error);
						}
					}
					Step::Whole { facts, done } => {
						drop(file.take());
						let whole = match (part.as_deref(), failed.take()) {
							(_, Some(error)) => Err(error),
							(None, None) => Err(std::io::Error::other("No copy could be made here")),
							// Its first bytes from what was written: the copy may be another read's by then.
							(Some(part), None) => head(part).and_then(|head| Ok(Whole { file: kept.publish(part, facts, &asked)?, head, size: facts.size })),
						};
						if whole.is_err()
							&& let Some(part) = &part
						{
							let _ = std::fs::remove_file(part);
						}
						let _ = done.send(whole);
						return;
					}
				}
			}
			// Given up before it was whole.
			drop(file);
			if let Some(part) = part {
				let _ = std::fs::remove_file(part);
			}
		});
		Download { steps }
	}

	pub fn piece(&self, bytes: Vec<u8>) {
		let _ = self.steps.send(Step::Piece(bytes));
	}

	/// All of it came, with these facts: the copy of it, once it is in place.
	pub fn finish(self, facts: Facts) -> impl Future<Output = std::io::Result<Whole>> {
		let (done, whole) = oneshot::channel();
		let _ = self.steps.send(Step::Whole { facts, done });
		async move { whole.await.unwrap_or_else(|_| Err(std::io::Error::other("The copy could not be made"))) }
	}
}
