//! The rows of Home's list, as the core the omoi apps share orders and names them: one rule for every client.

use napi::{Error, Result};
use napi_derive::napi;
use omoi_core::hub::{HubSession, Terminal};
use omoi_core::list::{Section, rows};

/// A row of Home's list, in its order.
#[napi(object)]
pub struct HomeListed {
	/// `s<pid>` for a session, the window's id for a terminal.
	pub key:     String,
	/// `asks`, `replied`, `working`, `ready` or `terminals`.
	pub section: String,
	pub name:    String,
	/// What it is about, in words; empty when only its folder tells.
	pub topic:   String,
	/// Its folder, as `~/…` under `home`.
	pub place:   String,
	/// Epoch ms since when it is as it is.
	pub since:   f64,
	/// The quiet line under a session: what it asks, what it does now, or what it is about.
	pub quiet:   String,
	/// The window it runs in, or is.
	pub window:  Option<String>,
	/// The pane Home shows and opens of it: the session's, or the one that was active in the window.
	pub pane:    Option<String>,
}

fn section(section: Section) -> &'static str {
	match section {
		Section::Asks => "asks",
		Section::Replied => "replied",
		Section::Working => "working",
		Section::Ready => "ready",
		Section::Terminals => "terminals",
	}
}

/// The rows of the computer's sessions and tmux windows, each a JSON array of the hub's records; Home keeps no `seen`, so
/// its Ready is newest first.
#[napi(js_name = "homeRows")]
pub fn home_rows(sessions: String, windows: String, home: Option<String>) -> Result<Vec<HomeListed>> {
	let sessions: Vec<HubSession> = serde_json::from_str(&sessions).map_err(|error| Error::from_reason(format!("sessions: {error}")))?;
	let windows: Vec<Terminal> = serde_json::from_str(&windows).map_err(|error| Error::from_reason(format!("windows: {error}")))?;
	Ok(rows(&sessions, &windows, home.as_deref(), None)
		.into_iter()
		.map(|row| HomeListed {
			section: section(row.section).to_owned(),
			quiet: row.quiet_line(),
			window: row.terminal.map(|terminal| terminal.id),
			pane: row.pane.map(|pane| pane.id),
			key: row.key,
			name: row.name,
			topic: row.topic,
			place: row.place,
			since: row.since,
		})
		.collect())
}
