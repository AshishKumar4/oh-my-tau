//! The session's own memory, guarded while a command runs work in it.
//!
//! A command's externals run in a cgroup of their own; what a command does in
//! the engine runs in the session's process, where no group protects anything:
//! a value it captures (`$(…)`), a builtin stage holding its input (`tail`'s
//! last lines, `tac`, a line with no end), shell code building a value. A
//! source without end takes the whole session down.
//!
//! So each command that has such a part (a capture, a builtin task, a turn the
//! engine had to yield) is [`Meter`]ed: when the part begins, the meter takes
//! the process's anonymous memory and its line, the growth it may reach: half
//! of what this process could still take then
//! ([`omp_builtins::memory::available`]), never less than 1 GiB. While any
//! metered command runs, one thread samples the process every 100 ms. Once the
//! memory passes a command's line, the youngest command that holds something
//! in the engine is ended, as its cancellation would end it, and says so; the
//! next youngest only if the memory is still past a line after the samples
//! that follow. A command that only waits for its externals holds nothing and
//! is never ended. A capture also checks its own size on every write, so a
//! `$(…)` past its line stops at once.
//!
//! Nothing below a line changes; the cost is a registration per command, a
//! thread-local per engine turn, and, for a metered command only, the reads
//! at its start and one of `/proc/self/statm` per sample. Off Linux nothing is
//! metered.

use std::{
	cell::RefCell,
	sync::{
		Arc, LazyLock, OnceLock, Weak,
		atomic::{AtomicU64, AtomicUsize, Ordering},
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
	/// The process's anonymous memory when the in-engine part began.
	start: u64,
	/// The growth allowed past it.
	limit: u64,
}

/// One command of a session, as the guard sees it.
pub struct Meter {
	/// Registration order: the youngest has the highest.
	seq:      u64,
	/// Ends the command (its cancellation, at once).
	end:      Box<dyn Fn() + Send + Sync>,
	/// Set when its in-engine part began; unset, it is not sampled.
	line:     OnceLock<Line>,
	ended:    OnceLock<MemoryEnd>,
	/// Engine turns it had to yield: shell code or a read with more to do.
	yields:   AtomicU64,
	/// `yields` at the last sample.
	seen:     AtomicU64,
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
			line:     OnceLock::new(),
			ended:    OnceLock::new(),
			yields:   AtomicU64::new(0),
			seen:     AtomicU64::new(0),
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
		Entered(CURRENT.with(|current| current.replace(Some(Arc::clone(self)))))
	}

	/// The engine yielded a turn of the command: it still had work to do.
	pub fn yielded(&self) {
		self.yields.fetch_add(1, Ordering::Relaxed);
		self.engage();
	}

	/// How the guard ended the command, if it did.
	pub fn ended(&self) -> Option<MemoryEnd> {
		self.ended.get().copied()
	}

	/// Its in-engine part began: take its line, once, and wake the sampler.
	fn engage(&self) {
		if self.line.get().is_some() {
			return;
		}
		let Some(start) = anon_bytes() else {
			return;
		};
		let available = omp_builtins::memory::available()
			.map_or(0, |bytes| u64::try_from(bytes).unwrap_or(u64::MAX));
		if self
			.line
			.set(Line { start, limit: (available / 2).max(FLOOR) })
			.is_ok()
		{
			GUARD.wake();
		}
	}

	/// Whether it holds something in the engine now: a builtin task or a
	/// capture alive, or a turn it yielded since the last sample.
	fn holds(&self) -> bool {
		self.tasks.load(Ordering::Relaxed) > 0
			|| self.captures.load(Ordering::Relaxed) > 0
			|| self.yields.load(Ordering::Relaxed) != self.seen.load(Ordering::Relaxed)
	}

	/// End it: at `now`, the process's anonymous memory.
	fn end_at(&self, now: u64) {
		let Some(line) = self.line.get() else {
			return;
		};
		if self
			.ended
			.set(MemoryEnd { grew: now.saturating_sub(line.start), limit: line.limit })
			.is_ok()
		{
			(self.end)();
		}
	}
}

/// The meter of the turn on this thread, put back when dropped.
pub struct Entered(Option<Arc<Meter>>);

impl Drop for Entered {
	fn drop(&mut self) {
		CURRENT.with(|current| *current.borrow_mut() = self.0.take());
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
		if meter.ended.get().is_some() {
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

	/// The metered commands running, oldest first; waits while there are
	/// none.
	fn running(&self) -> Vec<Arc<Meter>> {
		let mut meters = self.meters.lock();
		loop {
			meters.retain(|meter| meter.strong_count() > 0);
			let running: Vec<Arc<Meter>> = meters
				.iter()
				.filter_map(Weak::upgrade)
				.filter(|meter| meter.line.get().is_some() && meter.ended.get().is_none())
				.collect();
			if !running.is_empty() {
				return running;
			}
			self.engaged.wait(&mut meters);
		}
	}

	fn sample(&self) {
		let mut grace = 0;
		loop {
			let running = self.running();
			std::thread::sleep(PERIOD);
			let Some(now) = anon_bytes() else {
				return;
			};
			let past = running.iter().any(|meter| {
				meter
					.line
					.get()
					.is_some_and(|line| now > line.start.saturating_add(line.limit))
			});
			if !past {
				grace = 0;
			} else if grace > 0 {
				grace -= 1;
			} else if let Some(youngest) = running
				.iter()
				// Still running: its driver holds it too.
				.filter(|meter| Arc::strong_count(meter) > 1 && meter.holds())
				.max_by_key(|meter| meter.seq)
			{
				youngest.end_at(now);
				grace = GRACE;
			}
			for meter in &running {
				meter
					.seen
					.store(meter.yields.load(Ordering::Relaxed), Ordering::Relaxed);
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
