//! The memory the shell's own process may still take, and what holds much of
//! it. An external runs in a cgroup of its own and ends alone when it runs
//! away; a builtin that holds its whole input and a `$(…)` live in the
//! session's process. Each asks [`hold`] as it grows, so a source without end
//! ends the one that reads it, with an error of its own.

use std::{
	io::{self, Read},
	path::Path,
};

/// What is held without a look at what is left.
const UNCHECKED: usize = 1 << 30;
/// Past that, one look for each so many bytes: 256 MiB, as a power of two.
const STEP: u32 = 28;

/// Whether something that holds `held` bytes may take `more`: past 1 GiB, only
/// while as much again is left.
///
/// # Errors
///
/// [`io::ErrorKind::OutOfMemory`], with how much is held and how much is left.
pub fn hold(held: usize, more: usize) -> io::Result<()> {
	let next = held.saturating_add(more);
	if next < UNCHECKED || next >> STEP == held >> STEP {
		return Ok(());
	}
	match available() {
		Some(left) if left < next as u128 => Err(io::Error::new(
			io::ErrorKind::OutOfMemory,
			format!("not enough memory: {} held, {} left", gigabytes(held as u128), gigabytes(left)),
		)),
		_ => Ok(()),
	}
}

fn gigabytes(bytes: u128) -> String {
	format!("{:.1} GB", bytes as f64 / 1e9)
}

/// [`Read::read_to_end`] of a `reader`, asking [`hold`] as `buf` grows.
///
/// # Errors
///
/// The read error, or [`hold`]'s; `buf` keeps what was read.
pub fn read_to_end(mut reader: impl Read, buf: &mut Vec<u8>) -> io::Result<usize> {
	let start = buf.len();
	loop {
		// The standard loop, which sizes its reads itself, over the next part.
		let held = buf.len();
		let read = reader.by_ref().take(STEP_BYTES as u64).read_to_end(buf)?;
		if read < STEP_BYTES {
			return Ok(buf.len() - start);
		}
		hold(held, read)?;
	}
}

const STEP_BYTES: usize = 1 << STEP;

/// The memory this process may still take: the lower of what the system has
/// available and the headroom of the tightest limited cgroup on its path.
/// `None` where neither is known.
#[must_use]
pub fn available() -> Option<u128> {
	let system = system_available();
	#[cfg(target_os = "linux")]
	let system = match (system, linux_cgroup_memory_headroom()) {
		(Some(system), Some(cgroup)) => Some(system.min(cgroup)),
		(system, cgroup) => system.or(cgroup),
	};
	system
}

fn system_available() -> Option<u128> {
	#[cfg(target_os = "linux")]
	if let Some(bytes) =
		std::fs::read_to_string("/proc/meminfo").ok().as_deref().and_then(meminfo_available_bytes)
	{
		return Some(bytes);
	}

	physical()
}

/// The memory available to start new work, from the text of
/// `/proc/meminfo`: `MemAvailable`, or on kernels without it `MemFree +
/// Buffers + Cached`. The file counts in KiB. (uucore's reader multiplied
/// the procfs crate's values, already in bytes, by 1024 again, so available
/// memory always gave the 1 GiB maximum; only a cgroup limit made the hint
/// smaller.)
#[cfg(any(target_os = "linux", test))]
fn meminfo_available_bytes(meminfo: &str) -> Option<u128> {
	let field = |name: &str| -> Option<u128> {
		meminfo
			.lines()
			.find_map(|line| line.strip_prefix(name)?.strip_prefix(':'))?
			.split_ascii_whitespace()
			.next()?
			.parse::<u128>()
			.ok()
	};
	let kib = field("MemAvailable").filter(|&kib| kib > 0).or_else(|| {
		let free = field("MemFree")? + field("Buffers").unwrap_or(0) + field("Cached").unwrap_or(0);
		(free > 0).then_some(free)
	})?;
	Some(kib * 1024)
}

/// Memory the process's cgroups still let it use. `/proc/meminfo` reports the
/// whole machine, so in a container or a systemd scope with a lower limit a
/// buffer sized from it gets the process killed.
#[cfg(target_os = "linux")]
fn linux_cgroup_memory_headroom() -> Option<u128> {
	let membership = std::fs::read_to_string("/proc/self/cgroup").ok()?;
	cgroup_memory_headroom(&membership, Path::new("/sys/fs/cgroup"))
}

/// The smallest `limit - usage` over the cgroup named in `membership` (the
/// text of `/proc/self/cgroup`) and its ancestors under `root`, where each
/// limit is the lower of `memory.max` and `memory.high` (cgroup v2), or
/// `memory.limit_in_bytes` (cgroup v1, mounted at `root/memory`). `None`
/// when no cgroup on the path sets a limit.
#[cfg(any(target_os = "linux", test))]
fn cgroup_memory_headroom(membership: &str, root: &Path) -> Option<u128> {
	for line in membership.lines() {
		let mut fields = line.splitn(3, ':');
		let (Some(_), Some(controllers), Some(path)) = (fields.next(), fields.next(), fields.next())
		else {
			continue;
		};
		let relative = path.trim_start_matches('/');
		let headroom = if controllers.is_empty() {
			// cgroup v2: one unified hierarchy.
			headroom_along(&root.join(relative), root, &CGROUP_V2)
		} else if controllers.split(',').any(|controller| controller == "memory") {
			let base = root.join("memory");
			headroom_along(&base.join(relative), &base, &CGROUP_V1)
		} else {
			None
		};
		if headroom.is_some() {
			return headroom;
		}
	}
	None
}

/// Where a cgroup version reports a memory limit and its use.
#[cfg(any(target_os = "linux", test))]
struct MemoryFiles {
	limits:      &'static [&'static str],
	usage:       &'static str,
	/// The `memory.stat` field counting page cache the kernel reclaims under
	/// pressure: usage includes it, though it is not taken.
	reclaimable: &'static str,
}

#[cfg(any(target_os = "linux", test))]
const CGROUP_V2: MemoryFiles = MemoryFiles {
	limits:      &["memory.max", "memory.high"],
	usage:       "memory.current",
	reclaimable: "inactive_file",
};

#[cfg(any(target_os = "linux", test))]
const CGROUP_V1: MemoryFiles = MemoryFiles {
	limits:      &["memory.limit_in_bytes"],
	usage:       "memory.usage_in_bytes",
	reclaimable: "total_inactive_file",
};

/// Walks from `dir` up to `top`, returning the smallest headroom that any
/// level with a numeric limit allows.
#[cfg(any(target_os = "linux", test))]
fn headroom_along(dir: &Path, top: &Path, files: &MemoryFiles) -> Option<u128> {
	let read = |dir: &Path, name: &str| -> Option<u128> {
		std::fs::read_to_string(dir.join(name)).ok()?.trim().parse().ok()
	};
	let reclaimable = |dir: &Path| -> Option<u128> {
		let stat = std::fs::read_to_string(dir.join("memory.stat")).ok()?;
		stat.lines().find_map(|line| line.strip_prefix(files.reclaimable)?.strip_prefix(' ')?.parse().ok())
	};
	let mut smallest: Option<u128> = None;
	let mut level = Some(dir);
	while let Some(dir) = level {
		// v2's "max" does not parse and so sets no limit; v1's "unlimited" is
		// a huge number that never wins the minimum.
		if let Some(limit) = files.limits.iter().filter_map(|name| read(dir, name)).min() {
			let usage = read(dir, files.usage)
				.unwrap_or(0)
				.saturating_sub(reclaimable(dir).unwrap_or(0));
			let headroom = limit.saturating_sub(usage);
			smallest = Some(smallest.map_or(headroom, |smallest| smallest.min(headroom)));
		}
		if dir == top {
			break;
		}
		level = dir.parent().filter(|parent| parent.starts_with(top));
	}
	smallest
}

/// The machine's physical memory; `None` where it cannot be read.
#[must_use]
pub fn physical() -> Option<u128> {
	#[cfg(all(
		target_family = "unix",
		not(target_os = "redox"),
		any(target_os = "linux", target_os = "android")
	))]
	{
		physical_memory_bytes_unix()
	}

	#[cfg(any(
		not(target_family = "unix"),
		target_os = "redox",
		not(any(target_os = "linux", target_os = "android"))
	))]
	{
		// No portable or safe API is available here to detect total physical memory.
		None
	}
}

#[cfg(all(
	target_family = "unix",
	not(target_os = "redox"),
	any(target_os = "linux", target_os = "android")
))]
fn physical_memory_bytes_unix() -> Option<u128> {
	use nix::unistd::{SysconfVar, sysconf};

	let pages = match sysconf(SysconfVar::_PHYS_PAGES) {
		Ok(Some(pages)) if pages > 0 => u128::try_from(pages).ok()?,
		_ => return None,
	};

	let page_size = match sysconf(SysconfVar::PAGE_SIZE) {
		Ok(Some(page_size)) if page_size > 0 => u128::try_from(page_size).ok()?,
		_ => return None,
	};

	Some(pages.saturating_mul(page_size))
}

#[cfg(test)]
mod tests {
	use super::*;

	// Failure mode: the available-memory hint read procfs's byte counts as
	// KiB, so a host with 3 GiB available got the 1 GiB maximum instead of a
	// quarter of what is available.
	#[test]
	fn meminfo_counts_kib() {
		const GIB: u128 = 1024 * 1024 * 1024;
		let meminfo = "MemTotal:       16384000 kB\nMemFree:          524288 kB\nMemAvailable:    3145728 kB\nBuffers:           10240 kB\nCached:          2097152 kB\nSwapCached:            0 kB\n";
		assert_eq!(meminfo_available_bytes(meminfo), Some(3 * GIB));
		// Kernels before 3.14 have no MemAvailable.
		let old = "MemTotal:       16384000 kB\nMemFree:          524288 kB\nBuffers:           10240 kB\nCached:          2097152 kB\nSwapCached:       999999 kB\n";
		assert_eq!(meminfo_available_bytes(old), Some((524_288 + 10_240 + 2_097_152) * 1024));
	}

	fn write_files(dir: &Path, files: &[(&str, &str)]) {
		std::fs::create_dir_all(dir).unwrap();
		for (name, contents) in files {
			std::fs::write(dir.join(name), contents).unwrap();
		}
	}

	// Failure mode: the automatic buffer came from /proc/meminfo alone, so in
	// a 2 GiB systemd scope on a large machine `sort` sized its chunks for the
	// machine and the scope's OOM killer took the host process.
	#[test]
	fn cgroup_headroom_is_the_tightest_limit_on_the_path() {
		let root = tempfile::tempdir().unwrap();
		let root = root.path();
		let scope = root.join("user.slice/app.scope");
		write_files(root, &[("memory.current", "999999999999")]);
		write_files(&root.join("user.slice"), &[("memory.max", "8000"), ("memory.current", "3000")]);
		write_files(&scope, &[("memory.max", "max"), ("memory.high", "max"), ("memory.current", "1000")]);
		let membership = "0::/user.slice/app.scope\n";
		assert_eq!(cgroup_memory_headroom(membership, root), Some(5000), "an ancestor's limit applies");

		write_files(&scope, &[("memory.high", "2500")]);
		assert_eq!(cgroup_memory_headroom(membership, root), Some(1500), "memory.high counts as a limit");

		write_files(&scope, &[("memory.current", "9000")]);
		assert_eq!(cgroup_memory_headroom(membership, root), Some(0), "usage past the limit leaves nothing");

		// Page cache the kernel can reclaim is not taken.
		write_files(&scope, &[("memory.stat", "anon 500\nactive_file 7\ninactive_file 8500\n")]);
		assert_eq!(cgroup_memory_headroom(membership, root), Some(2000), "inactive file cache is free");

		// cgroup v1 keeps the memory controller in a hierarchy of its own.
		let v1 = root.join("memory/job");
		write_files(&v1, &[
			("memory.limit_in_bytes", "4096"),
			("memory.usage_in_bytes", "1536"),
			("memory.stat", "inactive_file 99\ntotal_inactive_file 512\n"),
		]);
		write_files(&root.join("memory"), &[("memory.limit_in_bytes", "9223372036854771712")]);
		assert_eq!(cgroup_memory_headroom("4:cpu,cpuacct:/job\n3:memory:/job\n", root), Some(3072));

		let unlimited = root.join("free.scope");
		write_files(&unlimited, &[("memory.max", "max"), ("memory.current", "1000")]);
		assert_eq!(cgroup_memory_headroom("0::/free.scope\n", root), None, "no limit, no cap");
	}
}
