//! Spawn-to-exit latency of one external (`/usr/bin/true`), the cost behind
//! the `exec` benchmark (target ≤ 1.05× bash).
//!
//! - `std_command`: `std::process::Command` spawn + wait, the baseline.
//! - `posix_spawn`: `NativeSpawner`, umask equal to the process's, nothing
//!   ignored: the `posix_spawn` path.
//! - `fork_exec`: the same with a different umask: the fork + `pre_exec` path.
//! - `posix_spawn_pumped`: `posix_spawn` with stdout pumped into an engine file
//!   (pump thread + completion on drain).
//! - `posix_spawn_group`, `fork_exec_group` (Linux, `-- --own-scope`): the two
//!   paths with the child born in a command's cgroup
//!   (`omp_shell::sys::cgroup`), made once; `group_per_spawn`: a group made and
//!   removed around each spawn, the cost of a command of one external.
//!
//! Run: `cango bench -p omp-shell --bench sys_spawn`. With `--own-scope`, the
//! built bench binary run alone in a scope delegated to it, which it arranges
//! as a session does before it measures anything, so every path spawns where
//! a session's do: `systemd-run --user --scope -p Delegate=yes
//! target/…/sys_spawn-… --own-scope`.
//! Reports median and p99 after untimed warmup, like the engine benches.

#[cfg(unix)]
#[path = "common/statistics.rs"]
mod statistics;

#[cfg(unix)]
mod unix {
	use std::{
		hint::black_box,
		io,
		process::Command,
		sync::Arc,
		task::{Context, Poll, Wake, Waker},
		thread,
		time::Instant,
	};

	use bstr::{BString, ByteSlice};
	use omp_shell::{
		bash::{
			CmdTag, EnvView, ExitStatus, ExtProc, File, FileKind, JobId, OsHandle, PgroupSpec, RunId,
			SigSet, SpawnSpec, StdioSpec, Vpid,
		},
		sys::{NativeSpawner, cgroup},
	};

	use crate::statistics::quantiles;

	struct Unpark(thread::Thread);

	impl Wake for Unpark {
		fn wake(self: Arc<Self>) {
			self.0.unpark();
		}
	}

	fn wait(mut p: Box<dyn ExtProc>) -> ExitStatus {
		let waker = Waker::from(Arc::new(Unpark(thread::current())));
		let mut cx = Context::from_waker(&waker);
		loop {
			if let Poll::Ready(s) = p.poll_wait(&mut cx) {
				return s;
			}
			thread::park();
		}
	}

	/// Discards writes; no OS handle, so the spawner pumps.
	struct Sink;

	impl File for Sink {
		fn poll_read(&mut self, _: &mut Context<'_>, _: &mut [u8]) -> Poll<io::Result<usize>> {
			Poll::Ready(Ok(0))
		}

		fn poll_write(&mut self, _: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
			Poll::Ready(Ok(buf.len()))
		}

		fn poll_flush(&mut self, _: &mut Context<'_>) -> Poll<io::Result<()>> {
			Poll::Ready(Ok(()))
		}

		fn seek(&mut self, _: io::SeekFrom) -> io::Result<u64> {
			Err(io::ErrorKind::Unsupported.into())
		}

		fn kind(&self) -> FileKind {
			FileKind::Pipe
		}

		fn os_handle(&self) -> Option<OsHandle> {
			None
		}

		fn dup(&self) -> io::Result<Box<dyn File>> {
			Ok(Box::new(Self))
		}
	}

	fn process_umask() -> u32 {
		omp_builtins::read_process_umask().expect("read process umask")
	}

	fn spec<'a>(argv: &'a [BString], env: &'a EnvView, umask: u32, out: StdioSpec) -> SpawnSpec<'a> {
		SpawnSpec {
			path: argv[0].as_bstr(),
			argv,
			env,
			cwd: b"/".as_bstr(),
			stdio: [StdioSpec::Null, out, StdioSpec::Null],
			extra_fds: Vec::new(),
			pgroup: PgroupSpec::New(JobId(1)),
			tag: CmdTag { run: RunId(1), vpid: Vpid(Vpid::BASE), seq: 1 },
			vpid: Vpid(Vpid::BASE),
			umask,
			sigmask_ign: SigSet::EMPTY,
			rlimits: &[],
			lineage: omp_shell::bash::Lineage::default(),
			redirs: None,
			ctty: None,
		}
	}

	const WARMUP: usize = 50;
	const ITERS: usize = 1_000;

	fn measure<T>(name: &str, mut run: impl FnMut() -> T) {
		for _ in 0..WARMUP {
			black_box(run());
		}
		let mut samples = Vec::with_capacity(ITERS);
		for _ in 0..ITERS {
			let start = Instant::now();
			black_box(run());
			samples.push(start.elapsed());
		}
		let (median, p99) = quantiles(&mut samples);
		println!("{name}: median {median:?}, p99 {p99:?} over {ITERS} iterations");
	}

	/// Measure the four external-process spawn paths with the engine bench
	/// reporter.
	pub fn run() {
		let argv = vec![BString::from("/usr/bin/true")];
		let env = EnvView::default();
		let host = process_umask();
		let s = NativeSpawner::default();
		let own_scope = std::env::args().any(|arg| arg == "--own-scope");
		if own_scope {
			arrange_scope();
		}
		measure("std_command", || Command::new("/usr/bin/true").status().unwrap());
		measure("posix_spawn", || wait(s.spawn(spec(&argv, &env, host, StdioSpec::Null)).unwrap()));
		measure("fork_exec", || {
			wait(
				s.spawn(spec(&argv, &env, host ^ 0o002, StdioSpec::Null))
					.unwrap(),
			)
		});
		measure("posix_spawn_pumped", || {
			let out = StdioSpec::File(Box::new(Sink));
			wait(s.spawn(spec(&argv, &env, host, out)).unwrap())
		});
		if own_scope {
			let group = cgroup::Group::new("cmd").expect("groups in this scope");
			let born = |umask: u32| {
				wait(
					s.spawn_tracked(spec(&argv, &env, umask, StdioSpec::Null), None, Some(&group))
						.unwrap(),
				)
			};
			measure("posix_spawn_group", || born(host));
			measure("fork_exec_group", || born(host ^ 0o002));
			measure("group_per_spawn", || {
				let group = cgroup::Group::new("cmd").expect("groups in this scope");
				wait(
					s.spawn_tracked(spec(&argv, &env, host, StdioSpec::Null), None, Some(&group))
						.unwrap(),
				)
			});
		}
	}

	/// Arrange the scope this bench runs in, delegated to it, as a session's:
	/// this process in a leaf, the memory controller on for the groups.
	fn arrange_scope() {
		let membership = std::fs::read_to_string("/proc/self/cgroup").expect("read own cgroup");
		let own = membership
			.lines()
			.find_map(|line| line.strip_prefix("0::"))
			.expect("cgroup v2");
		let root = std::path::PathBuf::from(format!("/sys/fs/cgroup{own}"));
		std::fs::create_dir(root.join("bench")).expect("make the bench's leaf");
		std::fs::write(root.join("bench/cgroup.procs"), "0").expect("enter the leaf");
		std::fs::write(root.join("cgroup.subtree_control"), "+memory")
			.expect("memory for the groups");
		assert!(cgroup::set_root(&root).expect("read the scope"), "groups in this scope");
	}
}

#[cfg(unix)]
fn main() {
	unix::run();
}

#[cfg(not(unix))]
fn main() {}
