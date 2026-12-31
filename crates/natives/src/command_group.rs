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

/// A group for a command the session runs outside its shell; `null` where
/// commands get none (no systemd scope of the session's own, no cgroup v2,
/// off Linux).
#[napi]
pub fn command_group() -> Option<CommandGroup> {
	Group::new("eval").map(|group| CommandGroup { group: Mutex::new(Some(group)) })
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

	/// Let go of the group: it is removed once no process is left in it.
	#[napi]
	pub fn release(&self) {
		self.group.lock().take();
	}
}
