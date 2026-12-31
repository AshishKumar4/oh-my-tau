//! Moving this process into a systemd user scope of its own.
//!
//! A process starts in its parent's cgroup and shares that cgroup's fate.
//! Two omp processes should not:
//!
//! - The omp daemon outlives the session that started it and serves others;
//!   whatever stops or kills that session's cgroup, such as systemd-oomd under
//!   memory pressure or a scope a terminal closes, would take it down too.
//!   [`enter_daemon_scope`] always moves it, into a scope delegated to it that
//!   it arranges as a session does its own: each process it starts for a unit
//!   runs in a group of its own, so a service that runs away ends alone, not
//!   with the daemon and every other service. A session it starts leaves that
//!   scope, as any other that is not its own.
//! - A session must not go with a command it runs. systemd-oomd ends a leaf
//!   cgroup, the one with the most swap or memory pressure, and a session and
//!   its commands in one cgroup would be one leaf; the kernel's OOM kill stops
//!   a scope with `OOMPolicy=stop` (each tmux pane's, `systemd-run --scope`'s).
//!   [`enter_session_scope`] runs the session in a scope delegated to it
//!   (`Delegate=yes`), in a leaf of its own (`omp`), with the memory controller
//!   on for its children: each command is born in a group beside that leaf
//!   (`omp_shell::sys::cgroup`), so what ends a command ends it alone. The
//!   session's leaf holds only its process, so oomd ranks it as that process,
//!   never above what the scope ranked before.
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
//! its scopes keep running after such a kill, and they start without the
//! property.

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
	/// It stays: no systemd user manager answers within a few seconds, or it
	/// does not manage this process (off Linux, without a session bus, with no
	/// systemd on it, a bus that stalls, a login session's scope).
	#[napi(value = "unavailable")]
	Unavailable,
}

/// Move this process, the omp daemon, into its own transient user scope.
///
/// The scope is `omp-daemon-<pid>.scope`, described as `description`,
/// whatever unit it runs in now, and arranged for its units' groups. A
/// re-executed image keeps the scope and arranges it again.
///
/// # Errors
/// When the manager is there but refuses the scope, or the scope cannot be
/// arranged.
#[napi]
pub fn enter_daemon_scope(description: String) -> task::Promise<ScopeEntry> {
	task::blocking("user_scope.enter", (), move |_| {
		platform::enter_daemon(std::process::id(), &description)
	})
}

/// How the daemon's scope is named: this, its pid, `.scope`. A session it
/// starts tells the daemon's scope by it.
#[cfg(target_os = "linux")]
const DAEMON_SCOPE: &str = "omp-daemon-";

/// Where a session runs after [`enter_session_scope`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[napi(string_enum)]
pub enum SessionScope {
	/// In a scope delegated to it, in a leaf of its own, and each command it
	/// runs is born in a group of its own beside that leaf.
	#[napi(value = "groups")]
	Groups,
	/// It stays where it runs, with its commands: a service's process
	/// belongs to it, a scope with a memory limit keeps it (a limit the user
	/// set is never escaped), a process deeper in a scope is another
	/// session's command, or the scope cannot hand the memory controller to
	/// children.
	#[napi(value = "stays")]
	Stays,
	/// As [`Self::Groups`], in a scope delegated to it that stops or is
	/// killed whole once the kernel OOM-kills a process in it
	/// (`OOMPolicy=stop` or `kill`) and that limits memory, so it is not
	/// left: systemd-oomd ends a command alone, but a command the kernel
	/// ends takes the scope, and the session, with it.
	#[napi(value = "groups-for-oomd")]
	GroupsForOomd,
	/// As [`ScopeEntry::Unavailable`].
	#[napi(value = "unavailable")]
	Unavailable,
}

/// Run this session where its commands get groups of their own.
///
/// In place, in a scope delegated to it that keeps running after an OOM kill
/// (one it made before, as for a relaunch in place, or one made for it with
/// `Delegate=yes`), or in the new transient user scope `name` (ending in
/// `.scope`), described as `description`, in the slice of the scope it
/// leaves. A scope that limits memory is never left.
///
/// # Errors
/// When the manager is there but cannot be read or refuses the scope, or the
/// scope's cgroup cannot be arranged.
#[napi]
pub fn enter_session_scope(name: String, description: String) -> task::Promise<SessionScope> {
	task::blocking("user_scope.enter_session", (), move |_| {
		platform::enter_session(&name, &description)
	})
}

#[cfg(not(target_os = "linux"))]
mod platform {
	use super::{ScopeEntry, SessionScope};

	pub fn enter_daemon(_pid: u32, _description: &str) -> napi::Result<ScopeEntry> {
		Ok(ScopeEntry::Unavailable)
	}

	pub fn enter_session(_name: &str, _description: &str) -> napi::Result<SessionScope> {
		Ok(SessionScope::Unavailable)
	}
}

#[cfg(target_os = "linux")]
mod platform {
	use std::time::Duration;

	use futures::StreamExt;
	use napi::{Error, Result};
	use omp_shell::sys::cgroup::LEAF;
	use zbus::{
		Connection, MatchRule, MessageStream,
		connection::Builder,
		message::Type,
		zvariant::{OwnedObjectPath, OwnedValue, Value},
	};

	use super::{DAEMON_SCOPE, ScopeEntry, SessionScope};
	use crate::dbus_rt::run;

	const SYSTEMD: &str = "org.freedesktop.systemd1";
	const SYSTEMD_PATH: &str = "/org/freedesktop/systemd1";
	const SYSTEMD_MANAGER: &str = "org.freedesktop.systemd1.Manager";
	const PROPERTIES: &str = "org.freedesktop.DBus.Properties";
	const SCOPE: &str = "org.freedesktop.systemd1.Scope";
	/// The manager's answer for a process outside every unit it loaded.
	const NO_UNIT_FOR_PID: &str = "org.freedesktop.systemd1.NoUnitForPID";
	const SERVICE_UNKNOWN: &str = "org.freedesktop.DBus.Error.ServiceUnknown";
	/// A manager's answer to reading a property its interface does not have.
	const UNKNOWN_PROPERTY: &str = "org.freedesktop.DBus.Error.UnknownProperty";
	/// A manager's answer to a new unit with the name of one it has.
	const UNIT_EXISTS: &str = "org.freedesktop.systemd1.UnitExists";
	/// A manager's answer to a new unit with a property it does not take.
	const PROPERTY_READ_ONLY: &str = "org.freedesktop.DBus.Error.PropertyReadOnly";
	/// Bounds the whole move: connecting, authenticating, subscribing,
	/// starting the unit and its job. A bus that stalls costs this, once.
	const DEADLINE: Duration = Duration::from_secs(5);
	/// Where a scope has no limit (`infinity`).
	const UNLIMITED: u64 = u64::MAX;
	/// How long a process exiting in a scope's root may hold off its
	/// controllers: counted there until its exit is through.
	const EXITING: Duration = Duration::from_millis(100);

	/// Where the manager has a session run.
	enum Placed {
		Unavailable,
		Stays,
		/// It runs in a new scope of its own, at its root.
		Moved,
		/// The scope it runs in is delegated to it: this cgroup; `false`
		/// when the scope ends with a process the kernel OOM-kills.
		InPlace(String, bool),
	}

	pub fn enter_session(name: &str, description: &str) -> Result<SessionScope> {
		let Some(cgroup) = own_cgroup()? else {
			return Ok(SessionScope::Unavailable);
		};
		let attempt = async {
			match tokio::time::timeout(DEADLINE, place_session(name, description, &cgroup)).await {
				Ok(placed) => placed,
				Err(_) => Ok(Placed::Unavailable),
			}
		};
		let placed = run(attempt)
			.map_err(|error| Error::from_reason(format!("StartTransientUnit {name}: {error}")))?;
		match placed {
			Placed::Unavailable => Ok(SessionScope::Unavailable),
			Placed::Stays => Ok(SessionScope::Stays),
			// What it started before it moved follows it into its leaf once the
			// scope's root hands memory to its children: none of it ever was in
			// that root, where one exiting would hold the controller off.
			Placed::Moved => {
				let scope = own_cgroup()?.unwrap_or_else(|| cgroup.clone());
				let arranged = arrange(&scope);
				follow(&cgroup)?;
				arranged
			},
			Placed::InPlace(scope, true) => arrange(&scope),
			Placed::InPlace(scope, false) => Ok(match arrange(&scope)? {
				SessionScope::Groups => SessionScope::GroupsForOomd,
				other => other,
			}),
		}
	}

	/// The session's process and its descendants in the scope's root into the
	/// scope's leaf, and the memory controller on for the scope's children:
	/// what groups need. What a relaunch in place finds arranged already
	/// stays.
	fn arrange(scope: &str) -> Result<SessionScope> {
		let root = std::path::PathBuf::from(format!("/sys/fs/cgroup{scope}"));
		let failed = |what: &str, error: std::io::Error| {
			Error::from_reason(format!("{what} in {scope}: {error}"))
		};
		let leaf = root.join(LEAF);
		match std::fs::create_dir(&leaf) {
			Ok(()) => {},
			Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {},
			Err(error) => return Err(failed("make the session's leaf", error)),
		}
		// `0`: the writer.
		std::fs::write(leaf.join("cgroup.procs"), "0")
			.map_err(|error| failed("enter the session's leaf", error))?;
		let controls = |file: &str| {
			std::fs::read_to_string(root.join(file)).map(|text| {
				text
					.split_whitespace()
					.any(|controller| controller == "memory")
			})
		};
		if controls("cgroup.subtree_control").map_err(|error| failed("read", error))? {
			follow(scope)?;
		} else {
			if !controls("cgroup.controllers").map_err(|error| failed("read", error))? {
				follow(scope)?;
				return Ok(SessionScope::Stays);
			}
			let deadline = std::time::Instant::now() + EXITING;
			loop {
				follow(scope)?;
				match std::fs::write(root.join("cgroup.subtree_control"), "+memory") {
					Ok(()) => break,
					// A process in the root still: one not this session's, listed
					// there, keeps it; one exiting, counted there until its exit
					// is through but listed nowhere, goes in a moment.
					Err(error) if error.raw_os_error() == Some(libc::EBUSY) => {
						let listed = std::fs::read_to_string(root.join("cgroup.procs"))
							.map_err(|error| failed("read", error))?;
						let ours = descendants_in(scope).map_err(|error| failed("read", error))?;
						let stranger = listed
							.lines()
							.filter_map(|line| line.trim().parse::<u32>().ok())
							.any(|pid| !ours.contains(&pid));
						if stranger || std::time::Instant::now() >= deadline {
							return Ok(SessionScope::Stays);
						}
						// One of its own started meanwhile follows next round.
						if ours.is_empty() {
							std::thread::sleep(Duration::from_millis(1));
						}
					},
					Err(error) => {
						return Err(failed("hand the memory controller to the scope's children", error));
					},
				}
			}
		}
		match omp_shell::sys::cgroup::set_root(&root) {
			Ok(true) => Ok(SessionScope::Groups),
			Ok(false) => Ok(SessionScope::Stays),
			Err(error) => Err(failed("set up the groups", error)),
		}
	}

	/// Where the session runs: in place in a scope delegated to it, in a new
	/// scope of its own beside the scope it runs in, or where it is.
	async fn place_session(name: &str, description: &str, cgroup: &str) -> zbus::Result<Placed> {
		let Some(connection) = connect().await? else {
			return Ok(Placed::Unavailable);
		};
		let unit = match unit_of_caller(&connection).await {
			Ok(unit) => unit,
			Err(error) if answers_absent(&error) => return Ok(Placed::Unavailable),
			Err(error) => return Err(error),
		};
		let id = string_property(&connection, &unit, "org.freedesktop.systemd1.Unit", "Id").await?;
		// A service's process belongs to it. The type ends a unit's name.
		if id.rsplit('.').next() != Some("scope") {
			return Ok(Placed::Stays);
		}
		let scope_cgroup = string_property(&connection, &unit, SCOPE, "ControlGroup").await?;
		if id.starts_with(DAEMON_SCOPE) {
			// The daemon's, which a session it started runs in a unit's group of:
			// left as a scope of no one's, unless a limit keeps it.
			if limits_memory(&connection, &unit).await? {
				return Ok(Placed::Stays);
			}
		} else if bool_property(&connection, &unit, SCOPE, "Delegate").await? {
			// Its root, or the leaf of it: the session's own scope (a relaunch in
			// place starts in the leaf), or one made for it. Deeper, it is a
			// command of another session's.
			if cgroup != scope_cgroup && cgroup != format!("{scope_cgroup}/{LEAF}") {
				return Ok(Placed::Stays);
			}
			if keeps_running_on_oom(&connection, &unit).await? {
				return Ok(Placed::InPlace(scope_cgroup, true));
			}
			// One that stops or is killed whole with a process the kernel
			// OOM-kills is left as any other, unless a limit keeps it there.
			if limits_memory(&connection, &unit).await? {
				return Ok(Placed::InPlace(scope_cgroup, false));
			}
		} else if cgroup != scope_cgroup || limits_memory(&connection, &unit).await? {
			// A cgroup someone made in a scope that is not delegated is theirs
			// to arrange; a limit set on the scope is never escaped.
			return Ok(Placed::Stays);
		}
		let slice = string_property(&connection, &unit, SCOPE, "Slice").await?;
		match start_scope(&connection, name, description, Some(&slice)).await {
			Ok(result) if result == "done" => Ok(Placed::Moved),
			Ok(result) => Err(zbus::Error::Failure(format!("the scope's start job ended {result}"))),
			Err(error) if answers_absent(&error) => Ok(Placed::Unavailable),
			Err(error) => Err(error),
		}
	}

	/// Whether the scope keeps running once the kernel OOM-kills a process in
	/// it (`OOMPolicy=continue`), as every scope does where scopes have no
	/// such policy (systemd before 253).
	async fn keeps_running_on_oom(
		connection: &Connection,
		unit: &OwnedObjectPath,
	) -> zbus::Result<bool> {
		match string_property(connection, unit, SCOPE, "OOMPolicy").await {
			Ok(policy) => Ok(policy == "continue"),
			Err(error) if answers(&error, UNKNOWN_PROPERTY) => Ok(true),
			Err(error) => Err(error),
		}
	}

	/// Whether the scope sets any memory limit; one this manager does not know
	/// is none.
	async fn limits_memory(connection: &Connection, unit: &OwnedObjectPath) -> zbus::Result<bool> {
		for limit in ["MemoryMax", "MemoryHigh", "MemorySwapMax", "MemoryZswapMax"] {
			match u64_property(connection, unit, SCOPE, limit).await {
				Ok(value) if value != UNLIMITED => return Ok(true),
				Ok(_) => {},
				Err(error) if answers(&error, UNKNOWN_PROPERTY) => {},
				Err(error) => return Err(error),
			}
		}
		Ok(false)
	}

	pub fn enter_daemon(pid: u32, description: &str) -> Result<ScopeEntry> {
		// The unified hierarchy's; a host without it has no scope to move into.
		let Some(cgroup) = own_cgroup()? else {
			return Ok(ScopeEntry::Unavailable);
		};
		let stem = format!("{DAEMON_SCOPE}{pid}");
		let attempt = async {
			match tokio::time::timeout(DEADLINE, place_daemon(&stem, description, &cgroup)).await {
				Ok(placed) => placed,
				Err(_) => Ok(Placed::Unavailable),
			}
		};
		let placed = run(attempt)
			.map_err(|error| Error::from_reason(format!("StartTransientUnit {stem}: {error}")))?;
		match placed {
			Placed::Unavailable | Placed::Stays => Ok(ScopeEntry::Unavailable),
			Placed::InPlace(scope, _) => {
				arrange(&scope)?;
				Ok(ScopeEntry::Entered)
			},
			// Arranged before what it started follows, into its leaf: a kept
			// unit of an older daemon's scope, each one, which gets its group
			// once it is there.
			Placed::Moved => {
				let scope = own_cgroup()?.unwrap_or_else(|| cgroup.clone());
				let arranged = arrange(&scope);
				follow(&cgroup)?;
				arranged?;
				Ok(ScopeEntry::Entered)
			},
		}
	}

	/// Where the daemon `stem` (`omp-daemon-<pid>`) runs: in place in its
	/// own scope, delegated, as a re-executed image finds it; else in a new
	/// one, named `stem.scope`, or `stem-<n>.scope` beside an older daemon's
	/// scope of that name, made without delegation, which it leaves
	/// ([`start_scope`]).
	async fn place_daemon(stem: &str, description: &str, cgroup: &str) -> zbus::Result<Placed> {
		let Some(connection) = connect().await? else {
			return Ok(Placed::Unavailable);
		};
		let scope = cgroup.strip_suffix(&format!("/{LEAF}")).unwrap_or(cgroup);
		let unit = scope.rsplit('/').next().unwrap_or_default();
		let own = unit == format!("{stem}.scope")
			|| unit
				.strip_prefix(&format!("{stem}-"))
				.and_then(|rest| rest.strip_suffix(".scope"))
				.is_some_and(|n| n.parse::<u32>().is_ok());
		if own {
			let unit = match unit_of_caller(&connection).await {
				Ok(unit) => unit,
				Err(error) if answers_absent(&error) => return Ok(Placed::Unavailable),
				Err(error) => return Err(error),
			};
			if bool_property(&connection, &unit, SCOPE, "Delegate").await? {
				return Ok(Placed::InPlace(scope.to_owned(), true));
			}
		}
		match start_scope(&connection, &format!("{stem}.scope"), description, None).await {
			Ok(result) if result == "done" => Ok(Placed::Moved),
			Ok(result) => Err(zbus::Error::Failure(format!("the scope's start job ended {result}"))),
			Err(error) if answers_absent(&error) => Ok(Placed::Unavailable),
			Err(error) => Err(error),
		}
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
	/// The scope is delegated to it, for the groups of what it runs; a
	/// session's goes in `slice`, the slice of the scope it leaves.
	fn properties<'a>(
		description: &'a str,
		slice: Option<&'a str>,
		oom_policy: bool,
	) -> Vec<(&'static str, Value<'a>)> {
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
		properties.push(("Delegate", Value::from(true)));
		if let Some(slice) = slice {
			properties.push(("Slice", Value::from(slice)));
		}
		properties
	}

	/// The session bus; none without one.
	async fn connect() -> zbus::Result<Option<Connection>> {
		match async { Builder::session()?.build().await }.await {
			Ok(connection) => Ok(Some(connection)),
			Err(zbus::Error::Address(_)) => Ok(None),
			Err(zbus::Error::Connection(source, _) | zbus::Error::InputOutput(source))
				if source.kind() == std::io::ErrorKind::NotFound =>
			{
				Ok(None)
			},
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

	/// The unit the caller runs in.
	async fn unit_of_caller(connection: &Connection) -> zbus::Result<OwnedObjectPath> {
		connection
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
			.deserialize()
	}

	async fn property(
		connection: &Connection,
		unit: &OwnedObjectPath,
		interface: &str,
		property: &str,
	) -> zbus::Result<OwnedValue> {
		let reply = connection
			.call_method(Some(SYSTEMD), unit, Some(PROPERTIES), "Get", &(interface, property))
			.await?;
		reply.body().deserialize::<OwnedValue>()
	}

	async fn bool_property(
		connection: &Connection,
		unit: &OwnedObjectPath,
		interface: &str,
		name: &str,
	) -> zbus::Result<bool> {
		Ok(bool::try_from(property(connection, unit, interface, name).await?)?)
	}

	async fn u64_property(
		connection: &Connection,
		unit: &OwnedObjectPath,
		interface: &str,
		name: &str,
	) -> zbus::Result<u64> {
		Ok(u64::try_from(property(connection, unit, interface, name).await?)?)
	}

	async fn string_property(
		connection: &Connection,
		unit: &OwnedObjectPath,
		interface: &str,
		name: &str,
	) -> zbus::Result<String> {
		Ok(String::try_from(property(connection, unit, interface, name).await?)?)
	}

	/// Start the scope and wait for its start job, which moves the processes:
	/// they run in it once this returns the job's result.
	async fn start_scope(
		connection: &Connection,
		name: &str,
		description: &str,
		slice: Option<&str>,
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
		// `name`, or `<stem>-<n>.scope` beside a unit of that name: an older
		// image's scope of this process, made without delegation, which it
		// leaves (its pid names it).
		let stem = name.strip_suffix(".scope").unwrap_or(name);
		let mut name = name.to_owned();
		let mut taken = 0u32;
		let job = loop {
			match start_transient(connection, &name, properties(description, slice, true)).await {
				// The one property a manager before systemd 253 does not take for
				// a scope, whose scopes keep running after an OOM kill anyway.
				Err(error) if answers(&error, PROPERTY_READ_ONLY) => {
					break start_transient(connection, &name, properties(description, slice, false))
						.await?;
				},
				Err(error) if answers(&error, UNIT_EXISTS) => {
					taken += 1;
					name = format!("{stem}-{taken}.scope");
				},
				job => break job?,
			}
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
