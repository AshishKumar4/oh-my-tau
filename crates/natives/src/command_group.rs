//! The cgroups of a session's commands, for what runs outside its shell (an
//! eval kernel), and how a command's end for memory is told
//! (`omp_shell::sys::cgroup`).

use std::sync::Arc;

use napi::Result;
use napi_derive::napi;
use omp_shell::sys::cgroup::{Ender, Group};
use parking_lot::Mutex;

/// How a result names who ended a command for the memory it used.
pub const fn ender_name(ender: Ender) -> &'static str {
	match ender {
		Ender::Oomd => "oomd",
		Ender::Kernel => "kernel",
	}
}

/// Who ended processes of `group` for memory, as a result names it.
pub fn ended_for(group: Option<&Group>) -> Option<String> {
	group?.ended_for().map(|ender| ender_name(ender).to_owned())
}

/// The cgroup of one command the session runs outside its shell.
///
/// Such as an eval kernel: what the memory killers end, they end alone. Let
/// go of it with `release()` once its process is gone; it is removed when
/// nothing runs in it any more.
#[napi]
pub struct CommandGroup {
	group: Mutex<Option<Arc<Group>>>,
}

/// A group for a process started outside the shell.
///
/// `eval`: a session's eval kernel; `unit`: a process the daemon runs for a
/// unit. `null` where there are none (no systemd scope of this process's
/// own, no cgroup v2, off Linux).
///
/// # Errors
/// For any other kind.
#[napi(ts_args_type = "kind: \"eval\" | \"unit\"")]
pub fn command_group(kind: String) -> Result<Option<CommandGroup>> {
	let kind = match kind.as_str() {
		"eval" => "eval",
		"unit" => "unit",
		other => return Err(napi::Error::from_reason(format!("no command group kind {other}"))),
	};
	Ok(Group::new(kind).map(|group| CommandGroup { group: Mutex::new(Some(group)) }))
}

/// The group of a unit's process `pid` this daemon kept across a re-exec.
///
/// The one it runs in, or, for one an older daemon ran without a group in
/// what is now the daemon's leaf, a new one it moves into with its tree.
/// `null` for one that runs anywhere else (a session that moved into a scope
/// of its own), which is left where it runs.
#[napi]
pub fn command_group_of(pid: u32) -> Option<CommandGroup> {
	Group::of_kept(pid, "unit").map(|group| CommandGroup { group: Mutex::new(Some(group)) })
}

impl CommandGroup {
	/// The group, until released.
	pub fn group(&self) -> Option<Arc<Group>> {
		self.group.lock().clone()
	}
}

#[napi]
impl CommandGroup {
	/// Move process `pid` into the group, before it runs anything of its
	/// command's: a process started without a way to be born there.
	///
	/// # Errors
	/// When the group cannot be made or the process cannot be moved.
	#[napi]
	pub fn adopt(&self, pid: u32) -> Result<()> {
		let group = self.group.lock().clone();
		let Some(group) = group else {
			return Err(napi::Error::from_reason("The group was released"));
		};
		group
			.adopt(pid)
			.map_err(|error| napi::Error::from_reason(format!("move {pid} into its group: {error}")))
	}

	/// Who ended processes of the group for the memory they used: `oomd`
	/// (systemd-oomd) or `kernel`; `null` when nobody did.
	#[napi(ts_return_type = "\"oomd\" | \"kernel\" | null")]
	pub fn ended_for(&self) -> Option<String> {
		ended_for(self.group.lock().as_deref())
	}

	/// Why a process meant for the group runs elsewhere: it could not be made
	/// or joined. `null` when it was not.
	#[napi]
	pub fn failure(&self) -> Option<String> {
		self.group.lock().as_ref()?.failure().map(str::to_owned)
	}

	/// Let go of the group: it is removed once no process is left in it.
	#[napi]
	pub fn release(&self) {
		self.group.lock().take();
	}
}
