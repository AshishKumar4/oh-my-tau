//! Command groups: a cgroup of its own for each command a session runs.
//!
//! The memory killers end a cgroup, not a process: systemd-oomd ends the leaf
//! cgroup with the most swap or memory pressure (and one with
//! `memory.oom.group` set, which it does not look into), and the kernel ends
//! the whole of a cgroup with `memory.oom.group` set whose process it chose.
//! A session whose commands share its cgroup goes with the command that ran
//! away. Under a root that delegates the memory controller to its children
//! ([`set_root`]: the session's scope, with the session process in a leaf of
//! its own), each command is born in a group beside that leaf ([`Group`]), so
//! what ends a command ends it alone, and the group tells who ended it
//! ([`Group::ended_for`]).
//!
//! A group is made when its command spawns its first process, so a command of
//! builtins alone costs nothing, and it is removed once its owner let go of
//! it and no process is left in it: what a command left running, detached or
//! not, keeps its group until it ends. Without a root (no systemd, no cgroup
//! v2, a scope not delegated, off Linux) there are no groups, and everything
//! runs where it ran.

#[cfg(target_os = "linux")]
pub use linux::*;

/// The leaf of a root the process that arranged it runs in, beside its
/// commands' groups.
pub const LEAF: &str = "omp";

/// Who ended a command for the memory it used.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Ender {
	/// systemd-oomd killed every process of its group.
	Oomd,
	/// The kernel's OOM killer ended its group.
	Kernel,
}

#[cfg(not(target_os = "linux"))]
mod other {
	use std::path::Path;

	use super::Ender;

	/// No groups off Linux.
	pub fn set_root(_scope: &Path) -> std::io::Result<bool> {
		Ok(false)
	}

	/// Never called off Linux: there are no groups to join.
	///
	/// # Safety
	/// None needed.
	pub const unsafe fn join(_procs: i32) {}

	pub fn is_on() -> bool {
		false
	}

	pub struct Group(());

	/// Never made off Linux.
	pub struct Made(());

	impl Made {
		pub const fn procs(&self) -> i32 {
			-1
		}
	}

	impl Group {
		pub const fn new(_kind: &'static str) -> Option<std::sync::Arc<Self>> {
			None
		}

		pub const fn made(&self) -> Option<std::sync::Arc<Made>> {
			None
		}

		pub fn adopt(&self, _pid: u32) -> std::io::Result<()> {
			Ok(())
		}

		pub const fn of_kept(_pid: u32, _kind: &'static str) -> Option<std::sync::Arc<Self>> {
			None
		}

		pub const fn ended_for(&self) -> Option<Ender> {
			None
		}

		pub const fn failure(&self) -> Option<&str> {
			None
		}

		pub const fn check(&self, _pid: u32) {}
	}
}
#[cfg(not(target_os = "linux"))]
pub use other::*;

#[cfg(target_os = "linux")]
mod linux {
	use std::{
		collections::HashMap,
		ffi::CString,
		fs, io,
		os::{
			fd::{AsRawFd, BorrowedFd, FromRawFd, OwnedFd, RawFd},
			unix::ffi::OsStrExt,
		},
		path::{Path, PathBuf},
		sync::{
			Arc, LazyLock, OnceLock,
			atomic::{AtomicU64, Ordering},
		},
	};

	use parking_lot::Mutex;

	use super::Ender;

	/// `CLONE_INTO_CGROUP` (Linux 5.7).
	const CLONE_INTO_CGROUP: u64 = 1 << 33;

	/// `struct clone_args` up to `cgroup` (`CLONE_ARGS_SIZE_VER2`).
	#[repr(C)]
	#[derive(Default)]
	struct CloneArgs {
		flags:        u64,
		pidfd:        u64,
		child_tid:    u64,
		parent_tid:   u64,
		exit_signal:  u64,
		stack:        u64,
		stack_size:   u64,
		tls:          u64,
		set_tid:      u64,
		set_tid_size: u64,
		cgroup:       u64,
	}

	/// The root groups are made in: the session's delegated scope.
	static ROOT: OnceLock<PathBuf> = OnceLock::new();
	static NEXT: AtomicU64 = AtomicU64::new(1);

	/// Make `scope` (a cgroup's directory) the root commands' groups are made
	/// in.
	///
	/// It must hand the memory controller to its children already, and a
	/// process must be able to be born in one of them; false, and no groups,
	/// when not. The first root set stays.
	///
	/// # Errors
	/// When `scope` cannot be read.
	pub fn set_root(scope: &Path) -> io::Result<bool> {
		let control = fs::read_to_string(scope.join("cgroup.subtree_control"))?;
		if !control
			.split_whitespace()
			.any(|controller| controller == "memory")
		{
			return Ok(false);
		}
		if ROOT.get().is_some() {
			return Ok(true);
		}
		if !born_there(scope)? {
			return Ok(false);
		}
		let _ = ROOT.set(scope.to_path_buf());
		Ok(true)
	}

	/// Whether a process can be born in a child of `scope` here: the kernel
	/// takes `CLONE_INTO_CGROUP`, and the cgroup is this process's to place
	/// children in.
	fn born_there(scope: &Path) -> io::Result<bool> {
		let probe = Made::new(scope, "probe")?;
		// SAFETY: the child only exits.
		let pid = match unsafe { clone_into(Some(probe.dir())) } {
			// SAFETY: async-signal-safe, in the child.
			Ok(0) => unsafe { libc::_exit(0) },
			Ok(pid) => pid,
			Err(_) => return Ok(false),
		};
		let mut status = 0;
		// SAFETY: reaps the child just made.
		unsafe { libc::waitpid(pid, &raw mut status, 0) };
		fs::remove_dir(&probe.path)?;
		Ok(true)
	}

	/// Whether commands get groups of their own.
	pub fn is_on() -> bool {
		ROOT.get().is_some()
	}

	/// `fork`, with the child born in the cgroup `dir` when given
	/// (`clone3` with `CLONE_INTO_CGROUP`): 0 in the child, its pid in the
	/// parent.
	///
	/// # Safety
	/// As `fork` in a process that may have threads: until it execs or
	/// exits, the child may only call async-signal-safe functions, and none
	/// that reads this thread's cached identity from libc.
	pub unsafe fn clone_into(dir: Option<BorrowedFd<'_>>) -> io::Result<libc::pid_t> {
		let Some(dir) = dir else {
			// SAFETY: as the caller promised.
			let pid = unsafe { libc::fork() };
			return if pid < 0 {
				Err(io::Error::last_os_error())
			} else {
				Ok(pid)
			};
		};
		let args = CloneArgs {
			flags: CLONE_INTO_CGROUP,
			exit_signal: libc::SIGCHLD as u64,
			cgroup: dir.as_raw_fd() as u64,
			..CloneArgs::default()
		};
		// SAFETY: `args` is a valid `clone_args` of the size passed; without
		// `CLONE_VM` the child runs on a copy of this stack, as after fork.
		let pid = unsafe {
			libc::syscall(libc::SYS_clone3, &raw const args, std::mem::size_of::<CloneArgs>())
		};
		if pid < 0 {
			Err(io::Error::last_os_error())
		} else {
			Ok(pid as libc::pid_t)
		}
	}

	/// Join, in a forked child before it execs, the group of `procs`.
	///
	/// `procs` is the group's `cgroup.procs`, open for writing; what the child
	/// starts is born there. Only async-signal-safe calls. A child that cannot
	/// stays in its parent's cgroup, as without a group, and its parent tells
	/// ([`Group::check`]).
	///
	/// # Safety
	/// `procs` is open in the child.
	pub unsafe fn join(procs: RawFd) {
		// SAFETY: a write of a static buffer to a descriptor the caller holds.
		unsafe { libc::write(procs, b"0".as_ptr().cast(), 1) };
	}

	/// A command's group, made when its command spawns its first process.
	/// Dropping the last handle lets go of it: it is removed once no process
	/// is left in it.
	pub struct Group {
		kind:    &'static str,
		made:    Mutex<Option<Arc<Made>>>,
		/// Why the making failed: the command runs where the session does.
		failure: OnceLock<String>,
	}

	impl Group {
		/// A group for a command of `kind` (`cmd`, `eval`, `pty`); none
		/// without a root.
		pub fn new(kind: &'static str) -> Option<Arc<Self>> {
			ROOT.get()?;
			Some(Arc::new(Self { kind, made: Mutex::new(None), failure: OnceLock::new() }))
		}

		/// The group, made now if it is not yet; none when it cannot be made
		/// (the scope's limits, its permissions changed): its command then
		/// runs in the session's cgroup, as without groups, and
		/// [`Self::failure`] says why.
		pub fn made(&self) -> Option<Arc<Made>> {
			let mut made = self.made.lock();
			if let Some(made) = made.as_ref() {
				return Some(Arc::clone(made));
			}
			if self.failure.get().is_some() {
				return None;
			}
			let root = ROOT.get()?;
			match Made::new(root, self.kind) {
				Ok(group) => {
					let group = Arc::new(group);
					*made = Some(Arc::clone(&group));
					Some(group)
				},
				Err(error) => {
					let _ = self
						.failure
						.set(format!("cannot make a cgroup in {}: {error}", root.display()));
					None
				},
			}
		}

		/// Why the group could not be made, its command running in the
		/// session's cgroup; none when it was, or was not needed.
		pub fn failure(&self) -> Option<&str> {
			self.failure.get().map(String::as_str)
		}

		/// After process `pid` started to join the group itself ([`join`]):
		/// when it runs elsewhere, [`Self::failure`] says so. One gone already
		/// tells nothing.
		pub fn check(&self, pid: u32) {
			let Some(made) = self.made.lock().clone() else {
				return;
			};
			let Ok(membership) = fs::read_to_string(format!("/proc/{pid}/cgroup")) else {
				return;
			};
			let Ok(wanted) = made.path.strip_prefix("/sys/fs/cgroup") else {
				return;
			};
			let joined = membership
				.lines()
				.filter_map(|line| line.strip_prefix("0::"))
				.any(|cgroup| {
					Path::new(cgroup)
						.strip_prefix("/")
						.is_ok_and(|cgroup| cgroup == wanted)
				});
			if !joined {
				let _ = self
					.failure
					.set(format!("process {pid} could not join its cgroup {}", made.path.display()));
			}
		}

		/// The group of a process `pid` this one kept across a re-exec: the
		/// root's group it runs in, made by an image before; or, for one in the
		/// root's leaf (an older image's, which ran it without a group, or
		/// what followed this process there), a new group of `kind` it moves
		/// into with every process of its tree in that leaf. None for one that
		/// runs anywhere else, such as a session that moved into a scope of its
		/// own: it is left where it runs.
		pub fn of_kept(pid: u32, kind: &'static str) -> Option<Arc<Self>> {
			let root = ROOT.get()?;
			let path = cgroup_of(pid)?;
			let leaf = root.join(super::LEAF);
			// One of the groups made here, `<kind>-<n>`: anything else under the
			// root is not this process's to take.
			let made_here = path
				.file_name()
				.and_then(|name| name.to_str())
				.is_some_and(|name| {
					name
						.rsplit_once('-')
						.is_some_and(|(kind, n)| !kind.is_empty() && n.parse::<u64>().is_ok())
				});
			if path.parent() == Some(root.as_path()) && made_here {
				let made = Made::open(path).ok()?;
				// Made already: its kind names no other.
				return Some(Arc::new(Self {
					kind:    "",
					made:    Mutex::new(Some(Arc::new(made))),
					failure: OnceLock::new(),
				}));
			}
			if path != leaf {
				return None;
			}
			let group = Self::new(kind)?;
			group.adopt_tree(pid, &leaf).ok()?;
			Some(group)
		}

		/// Move process `pid` and every process of its tree that runs in
		/// `from` into the group: the leader first, so what it starts later is
		/// born there; then again until none of the tree is left in `from`.
		/// What `from` lists is what runs there: an exited process not reaped
		/// yet is not listed, and is not waited for.
		fn adopt_tree(&self, pid: u32, from: &Path) -> io::Result<()> {
			let made = self
				.made()
				.ok_or_else(|| io::Error::other(self.failure().unwrap_or("no group").to_owned()))?;
			let procs = made.path.join("cgroup.procs");
			loop {
				let listed = fs::read_to_string(from.join("cgroup.procs"))?;
				let mut left: Vec<u32> = listed
					.lines()
					.filter_map(|line| line.trim().parse::<u32>().ok())
					.filter(|&p| descends_from(p, pid))
					.collect();
				if left.is_empty() {
					return Ok(());
				}
				// The leader first.
				left.sort_by_key(|&p| p != pid);
				for p in left {
					match fs::write(&procs, p.to_string()) {
						Ok(()) => {},
						// It exited meanwhile.
						Err(error) if error.raw_os_error() == Some(libc::ESRCH) => {},
						Err(error) => return Err(error),
					}
				}
			}
		}

		/// Move process `pid` into the group, made now if it is not yet: for
		/// a process that cannot be born there, before it runs anything of its
		/// command's.
		///
		/// # Errors
		/// When the group cannot be made or the process cannot be moved.
		pub fn adopt(&self, pid: u32) -> io::Result<()> {
			let made = self
				.made()
				.ok_or_else(|| io::Error::other(self.failure().unwrap_or("no group").to_owned()))?;
			fs::write(made.path.join("cgroup.procs"), pid.to_string())
		}

		/// Who ended processes of the group for memory, if anyone did.
		pub fn ended_for(&self) -> Option<Ender> {
			self.made.lock().as_ref()?.ended_for()
		}
	}

	impl Drop for Group {
		fn drop(&mut self) {
			if let Some(made) = self.made.get_mut().take() {
				Lingering::let_go(made);
			}
		}
	}

	/// A group's directory, open.
	pub struct Made {
		path:  PathBuf,
		dir:   OwnedFd,
		procs: OwnedFd,
	}

	impl Made {
		fn new(root: &Path, kind: &str) -> io::Result<Self> {
			let path = loop {
				let path = root.join(format!("{kind}-{}", NEXT.fetch_add(1, Ordering::Relaxed)));
				match fs::create_dir(&path) {
					Ok(()) => break path,
					// One of a process the session's scope held before (a
					// relaunch in place) that a command of it keeps.
					Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {},
					Err(error) => return Err(error),
				}
			};
			let made = (|| {
				// The kernel ends the whole group of the process it chose; oomd
				// takes the group as one, whatever it holds.
				fs::write(path.join("memory.oom.group"), "1")?;
				Self::open(path.clone())
			})();
			if made.is_err() {
				let _ = fs::remove_dir(&path);
			}
			made
		}

		fn open(path: PathBuf) -> io::Result<Self> {
			Ok(Self {
				dir: open(&path, libc::O_DIRECTORY)?,
				procs: open(&path.join("cgroup.procs"), libc::O_WRONLY)?,
				path,
			})
		}

		/// The group's directory, as `CLONE_INTO_CGROUP` takes it.
		pub fn dir(&self) -> BorrowedFd<'_> {
			// SAFETY: owned by `self`, which outlives the borrow.
			unsafe { BorrowedFd::borrow_raw(self.dir.as_raw_fd()) }
		}

		/// Its `cgroup.procs`, open for writing: a forked child joins the group
		/// by writing `0` to it before it execs.
		pub fn procs(&self) -> RawFd {
			self.procs.as_raw_fd()
		}

		pub fn path(&self) -> &Path {
			&self.path
		}

		fn ended_for(&self) -> Option<Ender> {
			// oomd counts on the group it chose that it chose it, before it kills
			// (`user.oomd_ooms`), and what it killed, after (`user.oomd_kill`):
			// the command may be over before the second.
			if xattr_count(&self.path, c"user.oomd_ooms") > 0
				|| xattr_count(&self.path, c"user.oomd_kill") > 0
			{
				return Some(Ender::Oomd);
			}
			let events = fs::read_to_string(self.path.join("memory.events")).ok()?;
			let count = |name: &str| {
				events
					.lines()
					.find_map(|line| {
						line
							.strip_prefix(name)?
							.strip_prefix(' ')?
							.trim()
							.parse::<u64>()
							.ok()
					})
					.unwrap_or(0)
			};
			(count("oom_group_kill") > 0 || count("oom_kill") > 0).then_some(Ender::Kernel)
		}

		fn is_populated(&self) -> bool {
			fs::read_to_string(self.path.join("cgroup.events"))
				.is_ok_and(|events| events.lines().any(|line| line == "populated 1"))
		}
	}

	/// The directory of the cgroup process `pid` runs in; none once it is
	/// gone.
	fn cgroup_of(pid: u32) -> Option<PathBuf> {
		let membership = fs::read_to_string(format!("/proc/{pid}/cgroup")).ok()?;
		let own = membership
			.lines()
			.find_map(|line| line.strip_prefix("0::"))?;
		Some(Path::new("/sys/fs/cgroup").join(own.trim_start_matches('/')))
	}

	/// Whether process `pid` is `ancestor` or one of its descendants, by the
	/// parents `/proc` names; false once a link of it is gone.
	fn descends_from(mut pid: u32, ancestor: u32) -> bool {
		loop {
			if pid == ancestor {
				return true;
			}
			let Some(parent) = parent_of(pid) else {
				return false;
			};
			if parent <= 1 {
				return false;
			}
			pid = parent;
		}
	}

	/// The parent of `pid`, from `/proc/<pid>/stat`; `None` once it is gone.
	fn parent_of(pid: u32) -> Option<u32> {
		let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
		// The command name is parenthesized and may hold anything, so fields
		// count from its close.
		let (_, fields) = stat.rsplit_once(')')?;
		fields.split_whitespace().nth(1)?.parse().ok()
	}

	fn open(path: &Path, flags: libc::c_int) -> io::Result<OwnedFd> {
		let path = CString::new(path.as_os_str().as_bytes())?;
		// SAFETY: a valid NUL-terminated path.
		let fd = unsafe { libc::open(path.as_ptr(), flags | libc::O_CLOEXEC) };
		if fd < 0 {
			return Err(io::Error::last_os_error());
		}
		// SAFETY: just opened, owned here.
		Ok(unsafe { OwnedFd::from_raw_fd(fd) })
	}

	/// The count in extended attribute `name` of `path`; 0 without one.
	fn xattr_count(path: &Path, name: &std::ffi::CStr) -> u64 {
		let Ok(path) = CString::new(path.as_os_str().as_bytes()) else {
			return 0;
		};
		let mut value = [0u8; 32];
		// SAFETY: valid path and name, and a buffer of the length passed.
		let n = unsafe {
			libc::getxattr(path.as_ptr(), name.as_ptr(), value.as_mut_ptr().cast(), value.len())
		};
		let Ok(n) = usize::try_from(n) else {
			return 0;
		};
		std::str::from_utf8(&value[..n])
			.ok()
			.and_then(|text| text.trim_matches(char::from(0)).trim().parse().ok())
			.unwrap_or(0)
	}

	/// The groups let go of that a process is still in: each is removed once
	/// its last process is gone, as the kernel tells through its
	/// `cgroup.events`.
	struct Lingering {
		inotify: OwnedFd,
		groups:  Mutex<HashMap<i32, Arc<Made>>>,
	}

	static LINGERING: LazyLock<Option<Lingering>> = LazyLock::new(Lingering::start);

	impl Lingering {
		fn let_go(made: Arc<Made>) {
			if !made.is_populated() && fs::remove_dir(&made.path).is_ok() {
				return;
			}
			let Some(lingering) = &*LINGERING else {
				return;
			};
			let Ok(events) = CString::new(made.path.join("cgroup.events").as_os_str().as_bytes())
			else {
				return;
			};
			// SAFETY: a valid inotify descriptor and path.
			let wd = unsafe {
				libc::inotify_add_watch(lingering.inotify.as_raw_fd(), events.as_ptr(), libc::IN_MODIFY)
			};
			if wd < 0 {
				return;
			}
			lingering.groups.lock().insert(wd, Arc::clone(&made));
			// It may have emptied before the watch was there.
			lingering.check(wd);
		}

		fn start() -> Option<Self> {
			// SAFETY: plain syscall.
			let fd = unsafe { libc::inotify_init1(libc::IN_CLOEXEC) };
			if fd < 0 {
				return None;
			}
			// SAFETY: just made, owned here.
			let inotify = unsafe { OwnedFd::from_raw_fd(fd) };
			std::thread::Builder::new()
				.name("omp-cgroup-groups".into())
				.spawn(|| {
					// Waits until this start returned; the static lives for the
					// process.
					if let Some(lingering) = &*LINGERING {
						lingering.watch();
					}
				})
				.ok()?;
			Some(Self { inotify, groups: Mutex::new(HashMap::new()) })
		}

		fn watch(&self) {
			let mut buffer = [0u8; 4096];
			loop {
				// SAFETY: reads into a buffer of the length passed.
				let n = unsafe {
					libc::read(self.inotify.as_raw_fd(), buffer.as_mut_ptr().cast(), buffer.len())
				};
				let Ok(n) = usize::try_from(n) else {
					if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
						continue;
					}
					return;
				};
				let mut at = 0;
				while at + std::mem::size_of::<libc::inotify_event>() <= n {
					// SAFETY: the kernel wrote whole events into the buffer.
					let event = unsafe {
						std::ptr::read_unaligned(buffer[at..].as_ptr().cast::<libc::inotify_event>())
					};
					self.check(event.wd);
					at += std::mem::size_of::<libc::inotify_event>() + event.len as usize;
				}
			}
		}

		/// Remove the group of watch `wd` if no process is left in it.
		fn check(&self, wd: i32) {
			let mut groups = self.groups.lock();
			let Some(made) = groups.get(&wd) else {
				return;
			};
			if made.is_populated() || fs::remove_dir(&made.path).is_err() {
				return;
			}
			groups.remove(&wd);
			// SAFETY: a valid inotify descriptor and watch.
			unsafe { libc::inotify_rm_watch(self.inotify.as_raw_fd(), wd) };
		}
	}
}
