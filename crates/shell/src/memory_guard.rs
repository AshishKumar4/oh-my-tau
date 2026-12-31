//! The session's own memory, guarded while a command runs work in it.
//!
//! A command's externals run in a cgroup of their own; what a command does in
//! the engine runs in the session's process, where no group protects anything:
//! a value it captures (`$(…)`), a builtin stage holding its input (`tail`'s
//! last lines, `tac`, a line with no end), shell code building a value. A
//! source without end takes the whole session down.
//!
//! So each command is [`Meter`]ed: at its first turn in the engine the meter
//! notes the process's anonymous memory, and once it does work there (a
//! capture, a builtin task, a turn that yielded or took a whole sample), its
//! line: the growth it may reach, half of what this process could still take
//! ([`omp_builtins::memory::available`]), never less than 1 GiB. While such a
//! command runs, one thread samples the process every 100 ms. Once the memory
//! passes a command's line, the youngest command that holds something in the
//! engine is ended, at its next operation, and says so; the next youngest only
//! if the memory is still past a line after the samples that follow. A command
//! that only waits for its externals holds nothing and is never ended. A
//! capture also checks its own size on every write, so a `$(…)` past its line
//! stops at once.
//!
//! One operation that alone takes more than is left (a value of gigabytes
//! doubled) runs between two samples and is not stopped.
//!
//! Nothing below a line changes; the cost is a registration and one read of
//! `/proc/self/statm` per command, a thread-local per engine turn, and, while
//! commands work in the engine, one more such read per sample. Off Linux
//! nothing is metered.

use std::{
	cell::RefCell,
	sync::{
		Arc, LazyLock, OnceLock, Weak,
		atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
	},
	time::Duration,
};

use parking_lot::{Condvar, Mutex};

use crate::bash::{Signal, Task};

/// Between two samples.
const PERIOD: Duration = Duration::from_millis(100);
/// Samples an ended command gets to give its memory back before the next one
/// is ended.
const GRACE: u32 = 3;
/// The least growth a line allows.
const FLOOR: u64 = 1 << 30;

/// How a command was ended for the memory it took in the session's process.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct MemoryEnd {
	/// The process's growth since the command's in-engine part began, bytes.
	pub grew:  u64,
	/// The growth its line allowed, bytes.
	pub limit: u64,
}

/// Where a metered command's line lies.
#[derive(Clone, Copy, Debug)]
struct Line {
	/// The process's anonymous memory at the command's first turn.
	start: u64,
	/// The growth allowed past it.
	limit: u64,
}

/// Whether a command can still be ended for its memory.
enum Fate {
	Running,
	Ended(MemoryEnd),
	/// Its run is over: ending it now would end what runs next.
	Over,
}

/// One command of a session, as the guard sees it.
pub struct Meter {
	/// Registration order: the youngest has the highest.
	seq:      u64,
	/// Ends the command at its next operation.
	end:      Box<dyn Fn() + Send + Sync>,
	fate:     Mutex<Fate>,
	/// The process's anonymous memory at its first turn; none where it cannot
	/// be read.
	start:    OnceLock<Option<u64>>,
	/// Set when its in-engine part began; unset, it is watched only while a
	/// turn of it runs.
	line:     OnceLock<Line>,
	/// The sampler looks at it after the next period.
	watched:  AtomicBool,
	/// Engine turns begun, and whether one runs now.
	turns:    AtomicU64,
	in_turn:  AtomicBool,
	/// Engine turns it had to yield: shell code or a read with more to do.
	yields:   AtomicU64,
	/// `turns` and `yields` at the last sample.
	seen:     Mutex<(u64, u64)>,
	/// Builtin tasks of it alive.
	tasks:    AtomicUsize,
	/// Captures of it open, and the bytes they took.
	captures: AtomicUsize,
	captured: AtomicU64,
}

impl Meter {
	/// A command that `end` ends; registered while the returned meter lives.
	pub fn register(end: impl Fn() + Send + Sync + 'static) -> Arc<Self> {
		static SEQ: AtomicU64 = AtomicU64::new(0);
		let meter = Arc::new(Self {
			seq:      SEQ.fetch_add(1, Ordering::Relaxed),
			end:      Box::new(end),
			fate:     Mutex::new(Fate::Running),
			start:    OnceLock::new(),
			line:     OnceLock::new(),
			watched:  AtomicBool::new(false),
			turns:    AtomicU64::new(0),
			in_turn:  AtomicBool::new(false),
			yields:   AtomicU64::new(0),
			seen:     Mutex::new((0, 0)),
			tasks:    AtomicUsize::new(0),
			captures: AtomicUsize::new(0),
			captured: AtomicU64::new(0),
		});
		let mut meters = GUARD.meters.lock();
		meters.retain(|meter| meter.strong_count() > 0);
		meters.push(Arc::downgrade(&meter));
		drop(meters);
		meter
	}

	/// Make this meter the one engine work on this thread counts towards,
	/// until the returned guard drops: around a turn of the command's engine.
	pub fn enter(self: &Arc<Self>) -> Entered {
		if self.start.get_or_init(anon_bytes).is_some() {
			self.turns.fetch_add(1, Ordering::Relaxed);
			self.in_turn.store(true, Ordering::SeqCst);
			self.watch();
		}
		Entered(CURRENT.with(|current| current.replace(Some(Arc::clone(self)))))
	}

	/// The engine yielded a turn of the command: it still had work to do.
	pub fn yielded(&self) {
		self.yields.fetch_add(1, Ordering::Relaxed);
		self.engage();
	}

	/// The command's run is over: it is ended no more. How the guard ended it,
	/// if it did.
	pub fn finish(&self) -> Option<MemoryEnd> {
		let mut fate = self.fate.lock();
		match *fate {
			Fate::Ended(end) => Some(end),
			Fate::Running | Fate::Over => {
				*fate = Fate::Over;
				None
			},
		}
	}

	fn is_running(&self) -> bool {
		matches!(*self.fate.lock(), Fate::Running)
	}

	/// The sampler looks at it after the next period.
	fn watch(&self) {
		if !self.watched.swap(true, Ordering::SeqCst) {
			GUARD.wake();
		}
	}

	/// It waits: its next turn is watched again. One that began meanwhile saw it
	/// watched still, and is.
	fn unwatch(&self) {
		if !self.in_turn.load(Ordering::SeqCst) {
			self.watched.store(false, Ordering::SeqCst);
			if self.in_turn.load(Ordering::SeqCst) {
				self.watched.store(true, Ordering::SeqCst);
			}
		}
	}

	/// Its in-engine part began: take its line, once.
	fn engage(&self) {
		let (None, Some(Some(start))) = (self.line.get(), self.start.get().copied()) else {
			return;
		};
		// What it took since its first turn is its own growth, too.
		let grew = anon_bytes().map_or(0, |now| now.saturating_sub(start));
		let available = omp_builtins::memory::available()
			.map_or(0, |bytes| u64::try_from(bytes).unwrap_or(u64::MAX));
		let limit = (available.saturating_add(grew) / 2).max(FLOOR);
		if self.line.set(Line { start, limit }).is_ok() {
			self.watch();
		}
	}

	/// One sample of it: whether it works or holds something in the engine now:
	/// a builtin task or a capture alive, a turn it yielded since the last
	/// sample, or one that has run since then.
	fn holds(&self) -> bool {
		let now = (self.turns.load(Ordering::Relaxed), self.yields.load(Ordering::Relaxed));
		let seen = std::mem::replace(&mut *self.seen.lock(), now);
		let is_one_turn = now.0 == seen.0 && self.in_turn.load(Ordering::Relaxed);
		is_one_turn
			|| now.1 != seen.1
			|| self.tasks.load(Ordering::Relaxed) > 0
			|| self.captures.load(Ordering::Relaxed) > 0
	}

	/// End it, unless its run is over: at `now`, the process's anonymous
	/// memory.
	fn end_at(&self, now: u64) {
		let Some(line) = self.line.get() else {
			return;
		};
		let mut fate = self.fate.lock();
		if matches!(*fate, Fate::Running) {
			*fate = Fate::Ended(MemoryEnd { grew: now.saturating_sub(line.start), limit: line.limit });
			(self.end)();
		}
	}
}

/// The meter of the turn on this thread, put back when dropped.
pub struct Entered(Option<Arc<Meter>>);

impl Drop for Entered {
	fn drop(&mut self) {
		let left = CURRENT.with(|current| current.replace(self.0.take()));
		if let Some(meter) = left {
			meter.in_turn.store(false, Ordering::Relaxed);
		}
	}
}

thread_local! {
	static CURRENT: RefCell<Option<Arc<Meter>>> = const { RefCell::new(None) };
}

/// The meter of the turn on this thread.
fn current() -> Option<Arc<Meter>> {
	CURRENT.with(|current| current.borrow().clone())
}

/// Counts one capture of the current command (a `$(…)`) while it lives, and
/// the bytes written to it; the default counts nothing.
#[derive(Default)]
pub struct CaptureMeter(Option<Arc<Meter>>);

impl CaptureMeter {
	/// For a capture opened in a turn of a command; none outside one.
	pub fn open() -> Self {
		let meter = current();
		if let Some(meter) = &meter {
			meter.captures.fetch_add(1, Ordering::Relaxed);
			meter.engage();
		}
		Self(meter)
	}

	/// `len` more bytes written. False once the command was ended: past its
	/// line, the capture alone, or by the sampler; what is written then is
	/// dropped.
	pub fn wrote(&self, len: usize) -> bool {
		let Some(meter) = &self.0 else {
			return true;
		};
		if !meter.is_running() {
			return false;
		}
		let total = meter.captured.fetch_add(len as u64, Ordering::Relaxed) + len as u64;
		match meter.line.get() {
			Some(line) if total > line.limit => {
				meter.end_at(anon_bytes().unwrap_or(line.start).max(line.start + total));
				false
			},
			_ => true,
		}
	}
}

impl Drop for CaptureMeter {
	fn drop(&mut self) {
		if let Some(meter) = &self.0 {
			meter.captures.fetch_sub(1, Ordering::Relaxed);
		}
	}
}

/// `task`, a builtin of the current command, counted while it lives; as it is
/// outside a turn of a command.
pub fn metered(task: Box<dyn Task>) -> Box<dyn Task> {
	match current() {
		Some(meter) => {
			meter.tasks.fetch_add(1, Ordering::Relaxed);
			meter.engage();
			Box::new(MeteredTask { task, meter })
		},
		None => task,
	}
}

struct MeteredTask {
	task:  Box<dyn Task>,
	meter: Arc<Meter>,
}

impl Task for MeteredTask {
	fn poll(&mut self, cx: &mut std::task::Context<'_>) -> std::task::Poll<i32> {
		self.task.poll(cx)
	}

	fn signal(&mut self, sig: Signal) {
		self.task.signal(sig);
	}

	fn pause(&mut self) {
		self.task.pause();
	}

	fn resume(&mut self) {
		self.task.resume();
	}

	fn checkpoint(&mut self) -> Option<Vec<u8>> {
		self.task.checkpoint()
	}
}

impl Drop for MeteredTask {
	fn drop(&mut self) {
		self.meter.tasks.fetch_sub(1, Ordering::Relaxed);
	}
}

struct Guard {
	meters:  Mutex<Vec<Weak<Meter>>>,
	engaged: Condvar,
	sampler: OnceLock<()>,
}

static GUARD: LazyLock<Guard> = LazyLock::new(|| Guard {
	meters:  Mutex::new(Vec::new()),
	engaged: Condvar::new(),
	sampler: OnceLock::new(),
});

impl Guard {
	/// A meter took its line: start the sampler once, and wake it (under the
	/// lock it waits under, so the wake cannot fall between its check and its
	/// wait).
	fn wake(&self) {
		self.sampler.get_or_init(|| {
			// Without its thread nothing is sampled; commands run as before.
			let _ = std::thread::Builder::new()
				.name("omp-memory-guard".into())
				.stack_size(64 << 10)
				.spawn(|| GUARD.sample());
		});
		let _meters = self.meters.lock();
		self.engaged.notify_one();
	}

	/// The commands to look at after this period; waits while there are none.
	fn watched(&self) -> Vec<Arc<Meter>> {
		let mut meters = self.meters.lock();
		loop {
			meters.retain(|meter| meter.strong_count() > 0);
			let watched: Vec<Arc<Meter>> = meters
				.iter()
				.filter_map(Weak::upgrade)
				.filter(|meter| meter.watched.load(Ordering::Relaxed) && meter.is_running())
				.collect();
			if !watched.is_empty() {
				return watched;
			}
			self.engaged.wait(&mut meters);
		}
	}

	fn sample(&self) {
		let mut grace = 0;
		loop {
			let watched = self.watched();
			std::thread::sleep(PERIOD);
			let Some(now) = anon_bytes() else {
				return;
			};
			let mut youngest: Option<&Arc<Meter>> = None;
			let mut is_past = false;
			for meter in &watched {
				if meter.holds() {
					meter.engage();
					youngest = youngest.filter(|other| other.seq > meter.seq).or(Some(meter));
				}
				match meter.line.get() {
					Some(line) => is_past |= now > line.start.saturating_add(line.limit),
					None => meter.unwatch(),
				}
			}
			if !is_past {
				grace = 0;
			} else if grace > 0 {
				grace -= 1;
			} else if let Some(youngest) = youngest {
				youngest.end_at(now);
				grace = GRACE;
			}
		}
	}
}

/// This process's anonymous resident memory, bytes; none off Linux.
fn anon_bytes() -> Option<u64> {
	#[cfg(target_os = "linux")]
	{
		static PAGE: LazyLock<u64> = LazyLock::new(|| {
			// SAFETY: plain sysconf query.
			let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
			u64::try_from(page).unwrap_or(4096)
		});
		let statm = std::fs::read_to_string("/proc/self/statm").ok()?;
		let mut pages = statm
			.split_whitespace()
			.skip(1)
			.map(|field| field.parse::<u64>().ok());
		let resident = pages.next()??;
		let shared = pages.next()??;
		Some(resident.saturating_sub(shared) * *PAGE)
	}
	#[cfg(not(target_os = "linux"))]
	{
		None
	}
}
