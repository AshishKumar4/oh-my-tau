//! Moving this process into a systemd user scope of its own.
//!
//! A process starts in its parent's cgroup and shares that cgroup's fate.
//! Two omp processes should not:
//!
//! - The omp daemon outlives the session that started it and serves others;
//!   whatever stops or kills that session's cgroup, such as systemd-oomd under
//!   memory pressure or a scope a terminal closes, would take it down too.
//!   [`enter_user_scope`] always moves it.
//! - An interactive session in a scope that stops once the kernel OOM-kills one
//!   of its processes: tmux puts each pane in a `tmux-spawn-*.scope` with the
//!   default `OOMPolicy=stop`, so the kernel's kill of a command omp runs would
//!   stop the scope with omp in it. [`leave_oom_stopping_scope`] moves it out
//!   of such a scope only.
//!
//! The manager is told only of the caller, as the request's sender, never by a
//! number from this process's PID namespace, which a manager in another one
//! (a container sharing the user bus) would read as another process. Once the
//! caller runs in the new scope, its descendants still in the old one follow
//! it (the units it restored, a re-executed image's, and those they started
//! meanwhile); children it starts later are born in the new scope. A scope made
//! here keeps running when the kernel kills one of its processes
//! (`OOMPolicy=continue`), so the kernel's choice costs only the process it
//! chose. A manager older than systemd 253 knows no `OOMPolicy` for a scope:
//! its scopes keep running after such a kill, so a session stays where it is,
//! and the daemon's scope starts without the property.

use napi_derive::napi;

use crate::task;

/// How a request to run in a scope of its own ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[napi(string_enum)]
pub enum ScopeEntry {
	/// The process runs in the requested scope: moved now, or already there
	/// (a re-executed image keeps its cgroup).
	#[napi(value = "entered")]
	Entered,
	/// It stays: the unit it runs in is not a scope that stops when the kernel
	/// OOM-kills one of its processes.
	#[napi(value = "unneeded")]
	Unneeded,
	/// It stays: no systemd user manager answers within a few seconds, or it
	/// does not manage this process (off Linux, without a session bus, with no
	/// systemd on it, a bus that stalls, a login session's scope).
	#[napi(value = "unavailable")]
	Unavailable,
}

/// Move this process into the transient systemd user scope `name` (ending in
/// `.scope`), described as `description`, whatever unit it runs in now.
///
/// # Errors
/// When the manager is there but refuses the scope.
#[napi]
pub fn enter_user_scope(name: String, description: String) -> task::Promise<ScopeEntry> {
	task::blocking("user_scope.enter", (), move |_| {
		platform::enter(&name, &description, Need::Always)
	})
}

/// Move this process into the transient systemd user scope `name` (ending in
/// `.scope`), described as `description`, when the scope it runs in stops
/// once the kernel OOM-kills one of its processes (`OOMPolicy=stop`).
///
/// # Errors
/// When the manager is there but cannot be read or refuses the scope.
#[napi]
pub fn leave_oom_stopping_scope(name: String, description: String) -> task::Promise<ScopeEntry> {
	task::blocking("user_scope.leave_oom_stopping", (), move |_| {
		platform::enter(&name, &description, Need::WhenOomStops)
	})
}

/// When a process leaves the unit it runs in.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Need {
	Always,
	WhenOomStops,
}

#[cfg(not(target_os = "linux"))]
mod platform {
	use super::{Need, ScopeEntry};

	pub fn enter(_name: &str, _description: &str, _need: Need) -> napi::Result<ScopeEntry> {
		Ok(ScopeEntry::Unavailable)
	}
}

#[cfg(target_os = "linux")]
mod platform {
	use std::time::Duration;

	use futures::StreamExt;
	use napi::{Error, Result};
	use zbus::{
		Connection, MatchRule, MessageStream,
		connection::Builder,
		message::Type,
		zvariant::{OwnedObjectPath, OwnedValue, Value},
	};

	use super::{Need, ScopeEntry};
	use crate::dbus_rt::run;

	const SYSTEMD: &str = "org.freedesktop.systemd1";
	const SYSTEMD_PATH: &str = "/org/freedesktop/systemd1";
	const SYSTEMD_MANAGER: &str = "org.freedesktop.systemd1.Manager";
	const PROPERTIES: &str = "org.freedesktop.DBus.Properties";
	/// The manager's answer for a process outside every unit it loaded.
	const NO_UNIT_FOR_PID: &str = "org.freedesktop.systemd1.NoUnitForPID";
	const SERVICE_UNKNOWN: &str = "org.freedesktop.DBus.Error.ServiceUnknown";
	/// A manager's answer to reading a property its interface does not have.
	const UNKNOWN_PROPERTY: &str = "org.freedesktop.DBus.Error.UnknownProperty";
	/// A manager's answer to a new unit with a property it does not take.
	const PROPERTY_READ_ONLY: &str = "org.freedesktop.DBus.Error.PropertyReadOnly";
	/// Bounds the whole move: connecting, authenticating, subscribing,
	/// starting the unit and its job. A bus that stalls costs this, once.
	const DEADLINE: Duration = Duration::from_secs(5);

	pub fn enter(name: &str, description: &str, need: Need) -> Result<ScopeEntry> {
		// The unified hierarchy's; a host without it has no scope to move into.
		let Some(cgroup) = own_cgroup()? else {
			return Ok(ScopeEntry::Unavailable);
		};
		if cgroup.rsplit('/').next() == Some(name) {
			return Ok(ScopeEntry::Entered);
		}
		let attempt = async {
			match tokio::time::timeout(DEADLINE, start(name, description, need)).await {
				Ok(entry) => entry,
				Err(_) => Ok(ScopeEntry::Unavailable),
			}
		};
		let entry = run(attempt)
			.map_err(|error| Error::from_reason(format!("StartTransientUnit {name}: {error}")))?;
		if entry == ScopeEntry::Entered {
			follow(&cgroup)?;
		}
		Ok(entry)
	}

	/// This process's cgroup in the unified hierarchy.
	fn own_cgroup() -> Result<Option<String>> {
		let membership = std::fs::read_to_string("/proc/self/cgroup")
			.map_err(|error| Error::from_reason(format!("read /proc/self/cgroup: {error}")))?;
		Ok(membership
			.lines()
			.find_map(|line| line.strip_prefix("0::"))
			.map(str::to_owned))
	}

	/// Move the descendants that `source` still holds after this process left
	/// it to the cgroup this process runs in now. The kernel reads the numbers
	/// written to `cgroup.procs` in this process's namespace. Each pass moves
	/// every one there is, and a process moved no longer starts children in
	/// `source`.
	fn follow(source: &str) -> Result<()> {
		let Some(target) = own_cgroup()? else {
			return Ok(());
		};
		if target == source {
			return Ok(());
		}
		let procs = format!("/sys/fs/cgroup{target}/cgroup.procs");
		loop {
			let left = match descendants_in(source) {
				Ok(left) => left,
				// A scope this process was the last one in is gone with it.
				Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
				Err(error) => return Err(Error::from_reason(format!("read {source}: {error}"))),
			};
			if left.is_empty() {
				return Ok(());
			}
			for pid in left {
				match std::fs::write(&procs, pid.to_string()) {
					Ok(()) => {},
					// It exited meanwhile.
					Err(error) if error.raw_os_error() == Some(libc::ESRCH) => {},
					Err(error) => {
						return Err(Error::from_reason(format!("move {pid} to {procs}: {error}")));
					},
				}
			}
		}
	}

	/// The scope's properties. The caller alone: a child named here that is
	/// reaped before the manager attaches it would make the manager refuse the
	/// whole scope. The children follow once the caller is in it (`follow`).
	fn properties(description: &str, oom_policy: bool) -> Vec<(&'static str, Value<'_>)> {
		let mut properties: Vec<(&str, Value<'_>)> = vec![
			("Description", Value::from(description)),
			// The caller: the manager reads 0 as the process that sent the
			// request.
			("PIDs", Value::from(vec![0u32])),
			// Forget the scope once its processes are gone, failed or not.
			("CollectMode", Value::from("inactive-or-failed")),
		];
		if oom_policy {
			// The kernel's OOM choice costs the process it chose, not the scope.
			properties.push(("OOMPolicy", Value::from("continue")));
		}
		properties
	}

	/// Connect to the session bus and start the scope where `need` asks for
	/// it.
	async fn start(name: &str, description: &str, need: Need) -> zbus::Result<ScopeEntry> {
		let connect = async { Builder::session()?.build().await };
		let connection = match connect.await {
			Ok(connection) => connection,
			Err(zbus::Error::Address(_)) => return Ok(ScopeEntry::Unavailable),
			Err(zbus::Error::Connection(source, _) | zbus::Error::InputOutput(source))
				if source.kind() == std::io::ErrorKind::NotFound =>
			{
				return Ok(ScopeEntry::Unavailable);
			},
			Err(error) => return Err(error),
		};
		if need == Need::WhenOomStops {
			match stops_on_oom(&connection).await {
				Ok(true) => {},
				Ok(false) => return Ok(ScopeEntry::Unneeded),
				Err(error) if answers_absent(&error) => return Ok(ScopeEntry::Unavailable),
				Err(error) => return Err(error),
			}
		}
		match start_scope(&connection, name, description).await {
			Ok(result) if result == "done" => Ok(ScopeEntry::Entered),
			Ok(result) => Err(zbus::Error::Failure(format!("the scope's start job ended {result}"))),
			Err(error) if answers_absent(&error) => Ok(ScopeEntry::Unavailable),
			Err(error) => Err(error),
		}
	}

	/// The manager is not on the bus, or does not manage this process.
	fn answers_absent(error: &zbus::Error) -> bool {
		answers(error, SERVICE_UNKNOWN) || answers(error, NO_UNIT_FOR_PID)
	}

	/// The call ended with the D-Bus error `name`.
	fn answers(error: &zbus::Error, name: &str) -> bool {
		matches!(error, zbus::Error::MethodError(error_name, ..) if error_name.as_str() == name)
	}

	/// Whether this process runs in a scope that stops when the kernel
	/// OOM-kills one of its processes. Only a scope is left: a service's
	/// process belongs to it.
	async fn stops_on_oom(connection: &Connection) -> zbus::Result<bool> {
		let unit: OwnedObjectPath = connection
			.call_method(
				Some(SYSTEMD),
				SYSTEMD_PATH,
				Some(SYSTEMD_MANAGER),
				"GetUnitByPID",
				// The caller: see `PIDs`.
				&(0u32,),
			)
			.await?
			.body()
			.deserialize()?;
		let id = string_property(connection, &unit, "org.freedesktop.systemd1.Unit", "Id").await?;
		if !id.ends_with(".scope") {
			return Ok(false);
		}
		match string_property(connection, &unit, "org.freedesktop.systemd1.Scope", "OOMPolicy").await
		{
			Ok(policy) => Ok(policy == "stop"),
			// Before systemd 253 a scope has no OOM policy and keeps running.
			Err(error) if answers(&error, UNKNOWN_PROPERTY) => Ok(false),
			Err(error) => Err(error),
		}
	}

	async fn string_property(
		connection: &Connection,
		unit: &OwnedObjectPath,
		interface: &str,
		property: &str,
	) -> zbus::Result<String> {
		let reply = connection
			.call_method(Some(SYSTEMD), unit, Some(PROPERTIES), "Get", &(interface, property))
			.await?;
		Ok(String::try_from(reply.body().deserialize::<OwnedValue>()?)?)
	}

	/// Start the scope and wait for its start job, which moves the processes:
	/// they run in it once this returns the job's result.
	async fn start_scope(
		connection: &Connection,
		name: &str,
		description: &str,
	) -> zbus::Result<String> {
		let rule = MatchRule::builder()
			.msg_type(Type::Signal)
			.sender(SYSTEMD)?
			.path(SYSTEMD_PATH)?
			.interface(SYSTEMD_MANAGER)?
			.member("JobRemoved")?
			.build();
		let mut removed = MessageStream::for_match_rule(rule, connection, None).await?;
		// The manager signals only the clients that subscribed.
		connection
			.call_method(Some(SYSTEMD), SYSTEMD_PATH, Some(SYSTEMD_MANAGER), "Subscribe", &())
			.await?;
		let job = match start_transient(connection, name, properties(description, true)).await {
			// The one property a manager before systemd 253 does not take for a
			// scope, whose scopes keep running after an OOM kill anyway.
			Err(error) if answers(&error, PROPERTY_READ_ONLY) => {
				start_transient(connection, name, properties(description, false)).await?
			},
			job => job?,
		};
		while let Some(signal) = removed.next().await {
			let (_, path, _, result): (u32, OwnedObjectPath, String, String) =
				signal?.body().deserialize()?;
			if path == job {
				return Ok(result);
			}
		}
		Err(zbus::Error::Failure("the bus closed before the scope started".to_owned()))
	}

	async fn start_transient(
		connection: &Connection,
		name: &str,
		properties: Vec<(&str, Value<'_>)>,
	) -> zbus::Result<OwnedObjectPath> {
		let auxiliary: Vec<(&str, Vec<(&str, Value<'_>)>)> = Vec::new();
		connection
			.call_method(
				Some(SYSTEMD),
				SYSTEMD_PATH,
				Some(SYSTEMD_MANAGER),
				"StartTransientUnit",
				&(name, "fail", properties, auxiliary),
			)
			.await?
			.body()
			.deserialize()
	}

	/// This process's descendants in `cgroup`, by their numbers in its PID
	/// namespace.
	fn descendants_in(cgroup: &str) -> std::io::Result<Vec<u32>> {
		let me = std::process::id();
		let members = std::fs::read_to_string(format!("/sys/fs/cgroup{cgroup}/cgroup.procs"))?;
		Ok(members
			.lines()
			.filter_map(|line| line.trim().parse::<u32>().ok())
			.filter(|&pid| pid != me && descends_from(pid, me))
			.collect())
	}

	fn descends_from(mut pid: u32, ancestor: u32) -> bool {
		while let Some(parent) = parent_of(pid) {
			if parent == ancestor {
				return true;
			}
			if parent <= 1 {
				return false;
			}
			pid = parent;
		}
		false
	}

	/// The parent of `pid`, from `/proc/<pid>/stat`; `None` once it has exited.
	fn parent_of(pid: u32) -> Option<u32> {
		let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
		// The command name is parenthesized and may hold anything, so fields
		// count from its close.
		let (_, fields) = stat.rsplit_once(')')?;
		fields.split_whitespace().nth(1)?.parse().ok()
	}
}
