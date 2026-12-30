//! Moving this process into a systemd user scope of its own.
//!
//! A process starts in its parent's cgroup. A process that outlives its
//! parent and serves others (the omp daemon, started by whichever session
//! needed it first) would share that parent's fate: whatever stops or kills
//! the parent's cgroup, such as systemd-oomd under memory pressure or a scope
//! a terminal closes, takes it down too. [`enter_user_scope`] asks the user's
//! service manager for a transient scope holding just this process; children
//! it starts later are born there.

use napi::Result;
use napi_derive::napi;

/// Move this process into the transient systemd user scope `name` (ending in
/// `.scope`), described as `description`.
///
/// Returns true once the process is in that scope (also when it already was:
/// a re-executed image keeps its cgroup), false where no systemd user manager
/// answers: off Linux, without a session bus, or with no systemd on it.
///
/// # Errors
/// When the manager is there but refuses the scope.
#[napi]
pub fn enter_user_scope(name: String, description: String) -> Result<bool> {
	#[cfg(target_os = "linux")]
	{
		linux::enter(&name, &description)
	}
	#[cfg(not(target_os = "linux"))]
	{
		let _ = (name, description);
		Ok(false)
	}
}

#[cfg(target_os = "linux")]
mod linux {
	use std::time::Duration;

	use napi::{Error, Result};
	use zbus::{connection::Builder, zvariant::Value};

	use crate::dbus_rt::run;

	const SYSTEMD: &str = "org.freedesktop.systemd1";
	const SYSTEMD_PATH: &str = "/org/freedesktop/systemd1";
	const SYSTEMD_MANAGER: &str = "org.freedesktop.systemd1.Manager";
	/// Bounds a hung bus; the caller is starting up and waits for the answer.
	const CALL_TIMEOUT: Duration = Duration::from_secs(5);

	pub fn enter(name: &str, description: &str) -> Result<bool> {
		let cgroup = std::fs::read_to_string("/proc/self/cgroup")
			.map_err(|error| Error::from_reason(format!("read /proc/self/cgroup: {error}")))?;
		if cgroup
			.lines()
			.any(|line| line.rsplit('/').next() == Some(name))
		{
			return Ok(true);
		}
		let connection = match run(async { Builder::session()?.method_timeout(CALL_TIMEOUT).build().await }) {
			Ok(connection) => connection,
			Err(zbus::Error::Address(_)) => return Ok(false),
			Err(zbus::Error::Connection(source, _) | zbus::Error::InputOutput(source))
				if source.kind() == std::io::ErrorKind::NotFound =>
			{
				return Ok(false);
			},
			Err(error) => return Err(Error::from_reason(format!("connect to the session bus: {error}"))),
		};
		let properties: Vec<(&str, Value<'_>)> = vec![
			("Description", Value::from(description)),
			("PIDs", Value::from(vec![std::process::id()])),
			// Forget the scope once its processes are gone, failed or not.
			("CollectMode", Value::from("inactive-or-failed")),
		];
		let auxiliary: Vec<(&str, Vec<(&str, Value<'_>)>)> = Vec::new();
		match run(connection.call_method(
			Some(SYSTEMD),
			SYSTEMD_PATH,
			Some(SYSTEMD_MANAGER),
			"StartTransientUnit",
			&(name, "fail", properties, auxiliary),
		)) {
			Ok(_) => Ok(true),
			Err(zbus::Error::MethodError(error, ..))
				if error.as_str() == "org.freedesktop.DBus.Error.ServiceUnknown" =>
			{
				Ok(false)
			},
			Err(error) => Err(Error::from_reason(format!("StartTransientUnit {name}: {error}"))),
		}
	}
}
