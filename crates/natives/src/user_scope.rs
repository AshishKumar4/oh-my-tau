//! Moving this process into a systemd user scope of its own.
//!
//! A process starts in its parent's cgroup. A process that outlives its
//! parent and serves others (the omp daemon, started by whichever session
//! needed it first) would share that parent's fate: whatever stops or kills
//! the parent's cgroup, such as systemd-oomd under memory pressure or a scope
//! a terminal closes, takes it down too. [`enter_user_scope`] asks the user's
//! service manager for a transient scope holding this process and the
//! children it has started (a re-executed image keeps its children); children
//! it starts later are born there.

use napi_derive::napi;

use crate::task;

/// Move this process into the transient systemd user scope `name` (ending in
/// `.scope`), described as `description`.
///
/// Resolves true once the process is in that scope (also when it already
/// was: a re-executed image keeps its cgroup), false where no systemd user
/// manager answers within a few seconds: off Linux, without a session bus,
/// with no systemd on it, or with a bus that stalls. The process then stays
/// where it is.
///
/// # Errors
/// When the manager is there but refuses the scope.
#[napi]
pub fn enter_user_scope(name: String, description: String) -> task::Promise<bool> {
	task::blocking("user_scope.enter", (), move |_| platform::enter(&name, &description))
}

#[cfg(not(target_os = "linux"))]
mod platform {
	pub fn enter(_name: &str, _description: &str) -> napi::Result<bool> {
		Ok(false)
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
		zvariant::{OwnedObjectPath, Value},
	};

	use crate::dbus_rt::run;

	const SYSTEMD: &str = "org.freedesktop.systemd1";
	const SYSTEMD_PATH: &str = "/org/freedesktop/systemd1";
	const SYSTEMD_MANAGER: &str = "org.freedesktop.systemd1.Manager";
	/// Bounds the whole move: connecting, authenticating, subscribing,
	/// starting the unit and its job. A bus that stalls costs this, once.
	const DEADLINE: Duration = Duration::from_secs(5);

	pub fn enter(name: &str, description: &str) -> Result<bool> {
		let membership = std::fs::read_to_string("/proc/self/cgroup")
			.map_err(|error| Error::from_reason(format!("read /proc/self/cgroup: {error}")))?;
		// The unified hierarchy's line; a host without it has no scope to move
		// into.
		let Some(cgroup) = membership.lines().find_map(|line| line.strip_prefix("0::")) else {
			return Ok(false);
		};
		if cgroup.rsplit('/').next() == Some(name) {
			return Ok(true);
		}
		let properties: Vec<(&str, Value<'_>)> = vec![
			("Description", Value::from(description)),
			("PIDs", Value::from(own_tree(cgroup)?)),
			// Forget the scope once its processes are gone, failed or not.
			("CollectMode", Value::from("inactive-or-failed")),
		];
		let attempt = async {
			match tokio::time::timeout(DEADLINE, start(name, properties)).await {
				Ok(entered) => entered,
				Err(_) => Ok(false),
			}
		};
		run(attempt)
			.map_err(|error| Error::from_reason(format!("StartTransientUnit {name}: {error}")))
	}

	/// Connect to the session bus and start the scope; false where no
	/// systemd user manager is there to ask.
	async fn start(name: &str, properties: Vec<(&str, Value<'_>)>) -> zbus::Result<bool> {
		let connect = async { Builder::session()?.build().await };
		let connection = match connect.await {
			Ok(connection) => connection,
			Err(zbus::Error::Address(_)) => return Ok(false),
			Err(zbus::Error::Connection(source, _) | zbus::Error::InputOutput(source))
				if source.kind() == std::io::ErrorKind::NotFound =>
			{
				return Ok(false);
			},
			Err(error) => return Err(error),
		};
		match start_scope(&connection, name, properties).await {
			Ok(result) if result == "done" => Ok(true),
			Ok(result) => Err(zbus::Error::Failure(format!("the scope's start job ended {result}"))),
			Err(zbus::Error::MethodError(error, ..))
				if error.as_str() == "org.freedesktop.DBus.Error.ServiceUnknown" =>
			{
				Ok(false)
			},
			Err(error) => Err(error),
		}
	}

	/// Start the scope and wait for its start job, which moves the processes:
	/// they run in it once this returns the job's result.
	async fn start_scope(
		connection: &Connection,
		name: &str,
		properties: Vec<(&str, Value<'_>)>,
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
		let auxiliary: Vec<(&str, Vec<(&str, Value<'_>)>)> = Vec::new();
		let job: OwnedObjectPath = connection
			.call_method(
				Some(SYSTEMD),
				SYSTEMD_PATH,
				Some(SYSTEMD_MANAGER),
				"StartTransientUnit",
				&(name, "fail", properties, auxiliary),
			)
			.await?
			.body()
			.deserialize()?;
		while let Some(signal) = removed.next().await {
			let (_, path, _, result): (u32, OwnedObjectPath, String, String) =
				signal?.body().deserialize()?;
			if path == job {
				return Ok(result);
			}
		}
		Err(zbus::Error::Failure("the bus closed before the scope started".to_owned()))
	}

	/// This process and its descendants in `cgroup`: what it started before
	/// it moves goes with it. A child that starts while the move is under way
	/// stays behind.
	fn own_tree(cgroup: &str) -> Result<Vec<u32>> {
		let me = std::process::id();
		let procs = format!("/sys/fs/cgroup{cgroup}/cgroup.procs");
		let members = std::fs::read_to_string(&procs)
			.map_err(|error| Error::from_reason(format!("read {procs}: {error}")))?;
		Ok(std::iter::once(me)
			.chain(
				members
					.lines()
					.filter_map(|line| line.trim().parse::<u32>().ok())
					.filter(|&pid| pid != me && descends_from(pid, me)),
			)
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
