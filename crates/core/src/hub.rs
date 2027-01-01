//! What a computer tells of itself: its sessions, its terminals, and the answers to what it is asked.

use std::collections::HashMap;

use omp_rpc::ExtensionUiRequest;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::files::Facts;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
	Asking,
	Working,
	Idle,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Agent {
	pub id: String,
	pub name: String,
}

/// A session of the computer, as its list shows it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubSession {
	pub pid: i64,
	/// The agent it runs, such as `codex`; none for Omoi Agent.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub agent: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub session_id: Option<String>,
	/// What the owner calls it: the name of its tmux window.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub name: Option<String>,
	/// The terminal it runs on; in tmux, the terminal of one of its window's panes.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub tty: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub title: Option<String>,
	pub project: String,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub cwd: Option<String>,
	pub status: Status,
	/// The request the session waits on, as its own connection carries it. Kept as it came: a kind this app does
	/// not know is still a question, answered in the session's terminal.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub dialog: Option<Value>,
	/// What it does now, or the last thing it said.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub line: Option<String>,
	/// The tool behind `line`, or `thinking` or `writing`; absent at rest.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub doing: Option<String>,
	/// The end of what its command puts out.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub output: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub model: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub context_percent: Option<i64>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub cost: Option<f64>,
	/// Todos done, and all of them.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub todos: Option<Vec<i64>>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub todo: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub agents: Option<Vec<Agent>>,
	/// Epoch milliseconds of the last change of `status`.
	pub since: f64,
	#[serde(default)]
	pub running_agents: i64,
	/// Background commands it started and waits on; named services, which never end, are none. Zero from a session of
	/// an older omp, which does not tell.
	#[serde(default)]
	pub running_jobs: i64,
	/// It takes a name live (`name_session`); one of an older omp takes its window's name when it starts again.
	#[serde(default)]
	pub can_name: bool,
	/// Why its last turn failed.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub problem: Option<String>,
	/// The question it asks in its terminal only.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub asks: Option<String>,
	/// False for a session of an older omp, which can be read but not written to.
	pub controllable: bool,
	/// Its final answer to the user's last message, until they read it on any device or write again (CONTRACT 3f).
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub reply: Option<Reply>,
}

/// When a session answered, in epoch milliseconds, and how the answer begins.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Reply {
	pub at: f64,
	pub text: String,
}

impl HubSession {
	/// The folder it works in.
	pub fn folder(&self) -> &str {
		self.project.rsplit('/').find(|part| !part.is_empty()).unwrap_or(&self.project)
	}

	/// The tmux window it runs in: the one with a pane on its terminal.
	pub fn window_in<'a>(&self, terminals: &'a [Terminal]) -> Option<&'a Terminal> {
		let tty = self.tty.as_ref()?;
		terminals.iter().find(|terminal| terminal.panes.iter().any(|pane| &pane.tty == tty))
	}

	pub fn label(&self) -> Title {
		Title::new(self.title.as_deref(), self.name.as_deref(), self.folder())
	}

	/// The question as this app can answer it; `None` also for a kind it does not know.
	pub fn request(&self) -> Option<ExtensionUiRequest> {
		self.dialog.as_ref().and_then(|dialog| ExtensionUiRequest::from_value(dialog.clone()).ok())
	}
}

/// The title of a session in its parts: `🏎️ media: Speed up image pipeline`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Title {
	/// An emoji or a sign of the terminal's font.
	pub icon: Option<String>,
	pub name: String,
	/// What it is about.
	pub topic: Option<String>,
}

impl Title {
	pub fn new(title: Option<&str>, name: Option<&str>, folder: &str) -> Self {
		let card = title.and_then(card);
		// A window cannot draw the private signs of a terminal font.
		let icon = card.and_then(|(icon, _, _)| (!icon.chars().any(is_private_use)).then(|| icon.to_owned()));
		Title {
			icon,
			name: name.or(card.map(|(_, name, _)| name)).or(title).unwrap_or(folder).to_owned(),
			topic: card.map(|(_, _, topic)| topic.to_owned()).or(if name.is_some() { title.map(str::to_owned) } else { None }),
		}
	}
}

/// `(\S{1,8}) ([^:]{1,40}): (\S.*)`, where only an icon without ASCII tells a name from a plain title with a colon.
fn card(title: &str) -> Option<(&str, &str, &str)> {
	let (icon, rest) = title.split_once(' ')?;
	let icon_length = icon.chars().count();
	if !(1..=8).contains(&icon_length) || icon.chars().any(|c| c.is_whitespace() || c.is_ascii()) {
		return None;
	}
	let (name, topic) = rest.split_once(": ")?;
	if !(1..=40).contains(&name.chars().count()) || name.contains('\n') {
		return None;
	}
	if topic.starts_with(char::is_whitespace) || topic.is_empty() || topic.contains('\n') {
		return None;
	}
	Some((icon, name, topic))
}

fn is_private_use(c: char) -> bool {
	matches!(c as u32, 0xE000..=0xF8FF | 0xF0000..=0xFFFFD | 0x100000..=0x10FFFD)
}

/// Names of the themes omp uses on the computer.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ThemeNames {
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub dark: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub light: Option<String>,
}

/// The whole list of sessions, or what differs from the last one.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct SessionsChange {
	pub theme: Option<ThemeNames>,
	pub sessions: Option<Vec<HubSession>>,
	pub changed: Option<Vec<HubSession>>,
	pub gone: Option<Vec<i64>>,
}

impl SessionsChange {
	/// Whether it tells of sessions at all, rather than of the theme only.
	pub fn has_sessions(&self) -> bool {
		self.sessions.is_some() || self.changed.is_some() || self.gone.is_some()
	}

	pub fn apply(self, list: &mut HashMap<i64, HubSession>) {
		if let Some(sessions) = self.sessions {
			*list = sessions.into_iter().map(|session| (session.pid, session)).collect();
		}
		for pid in self.gone.unwrap_or_default() {
			list.remove(&pid);
		}
		for session in self.changed.unwrap_or_default() {
			list.insert(session.pid, session);
		}
	}
}

/// One pane of a terminal window.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Pane {
	pub id: String,
	pub pid: i64,
	pub tty: String,
	pub active: bool,
}

/// A pane and the process it runs: tmux keeps the id when another program takes the pane over.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct PaneRef {
	pub id: String,
	pub pid: i64,
}

impl Pane {
	pub fn named(&self) -> PaneRef {
		PaneRef { id: self.id.clone(), pid: self.pid }
	}
}

impl Terminal {
	/// Windows of the same tmux session, on the same server.
	pub fn is_beside(&self, other: &Terminal) -> bool {
		self.server == other.server && self.group == other.group
	}
}

/// A tmux window of the computer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Terminal {
	pub id: String,
	/// The tmux server it is on: a word without meaning here, new when that server starts again. A computer of one server
	/// may leave it out, as the apps' made-up ones do.
	#[serde(default)]
	pub server: String,
	/// The tmux session it belongs to, on its server.
	pub group: String,
	pub index: i64,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub name: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub command: Option<String>,
	pub cwd: String,
	pub active_at: f64,
	/// tmux's `#{window_layout}`.
	pub layout: String,
	pub panes: Vec<Pane>,
}

/// All terminals, or what differs from the last list.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct TerminalsChange {
	pub terminals: Option<Vec<Terminal>>,
	pub changed: Option<Vec<Terminal>>,
	pub gone: Option<Vec<String>>,
}

impl TerminalsChange {
	pub fn apply(self, list: &mut HashMap<String, Terminal>) {
		if let Some(terminals) = self.terminals {
			*list = terminals.into_iter().map(|terminal| (terminal.id.clone(), terminal)).collect();
		}
		for id in self.gone.unwrap_or_default() {
			list.remove(&id);
		}
		for terminal in self.changed.unwrap_or_default() {
			list.insert(terminal.id.clone(), terminal);
		}
	}
}

/// What the computer does on a terminal: `{op:"terminal", do, ...}`.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "do", rename_all = "lowercase")]
pub enum TerminalAct {
	Start { cwd: String },
	Rename { terminal: String, name: String },
	/// Only while it has exactly these panes, each still with its process.
	Close { terminal: String, panes: Vec<PaneRef> },
	/// All of its panes but `keep`, only while it has exactly these, each still with its process.
	#[serde(rename = "closeOthers")]
	CloseOthers { terminal: String, panes: Vec<PaneRef>, keep: String },
	/// One tmux command on that pane, through the view open on it; the computer puts in the target.
	Command { pane: PaneRef, command: String },
	/// The prefix and key table of the tmux server of `terminal`.
	Bindings { terminal: String },
}

/// A request to the computer itself rather than to one session. The connection adds its `id`.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Request {
	/// Answered at once, in order with what came before it: proof that the computer read everything sent until then.
	Ping,
	Recent,
	Usage,
	Answer {
		pid: i64,
		response: Value,
	},
	Start {
		cwd: String,
		#[serde(skip_serializing_if = "Option::is_none")]
		session_id: Option<String>,
		/// The agent to run there; none for Omoi Agent.
		#[serde(skip_serializing_if = "Option::is_none")]
		agent: Option<String>,
		/// The conversation of another agent to go on with in a copy.
		#[serde(skip_serializing_if = "Option::is_none")]
		fork: Option<String>,
	},
	/// The agents this computer can start ([`AgentOffer`]s).
	Agents,
	/// Ends it only while it still shows that conversation.
	End {
		pid: i64,
		#[serde(skip_serializing_if = "Option::is_none")]
		session_id: Option<String>,
	},
	/// The answer of that time was read.
	Seen {
		session_id: String,
		at: f64,
	},
	Terminals,
	Terminal(TerminalAct),
	/// The computer's folders for what is typed: those that begin so, or, after a `/`, that folder and those in it.
	Folders {
		path: String,
	},
	/// Sets an account aside, for good or until then, or releases it.
	Hold {
		provider: String,
		credential_id: i64,
		held: bool,
		#[serde(skip_serializing_if = "Option::is_none")]
		until: Option<f64>,
		#[serde(skip_serializing_if = "Option::is_none")]
		family: Option<String>,
	},
	/// Sessions use this account; the others of its provider are set aside.
	Use {
		provider: String,
		credential_id: i64,
	},
	/// Forgets the rate limits omp waits out; holds stay.
	Unblock {
		provider: String,
		credential_id: i64,
	},
	SignOut {
		provider: String,
		credential_id: i64,
	},
	/// The providers an account can be added of.
	Providers,
	/// Adds an account by its provider's sign-in, or a key; answers `Adding`, and the steps come as frames.
	Add {
		provider: String,
		how: Way,
		accepted: bool,
		/// agy only: signs agy itself in again, rather than add one more Google account.
		#[serde(skip_serializing_if = "std::ops::Not::not")]
		own: bool,
		#[serde(skip_serializing_if = "Option::is_none")]
		key: Option<String>,
	},
	/// What the user typed or pasted for step `n` of a sign-in, counted from 1.
	SignInReply {
		sign_in: String,
		n: usize,
		text: String,
	},
	SignInCancel {
		sign_in: String,
	},
	/// History lines of a view, at most 500.
	Lines {
		v: String,
		from: i64,
		to: i64,
	},
	/// A folder's entries, in pieces (`files::ListFrame`). Paths are whole, as `files::whole_path` makes them.
	List {
		path: String,
	},
	/// A file's bytes, in pieces (`files::ReadFrame`); none but its facts while those the app keeps still hold.
	Read {
		path: String,
		#[serde(skip_serializing_if = "Option::is_none")]
		have: Option<Facts>,
	},
	/// Gives up the list or read of that request.
	Stop {
		read: String,
	},
	/// Which of these paths are there, and what they are.
	Stat {
		paths: Vec<String>,
	},
	/// The file or folder changes are told of (`files::Changed`), until it is unwatched by the path asked or answered.
	Watch {
		path: String,
	},
	Unwatch {
		path: String,
	},
	/// Drops what the user pinned for the agents of a session, by when it was pinned (`FollowPin::at`): one that is gone
	/// already is dropped once, whoever asked first.
	Unpin {
		pid: i64,
		at: f64,
	},
}

/// How an account is added.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Way {
	SignIn,
	Key,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Folders {
	pub folders: Vec<String>,
}

/// Recent folders and saved sessions, newest first.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct RecentWork {
	pub projects: Vec<RecentProject>,
	pub sessions: Vec<SavedSession>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentProject {
	pub cwd: String,
	pub at: f64,
	/// Its sessions, each counting half as much per week since, as the PC weighs uses; 0 from an older service.
	#[serde(default)]
	pub uses: f64,
	/// Its last conversation; none from an older service.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub session_id: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedSession {
	pub session_id: String,
	/// The agent whose conversation it is; none for Omoi Agent.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub agent: Option<String>,
	pub title: String,
	pub cwd: String,
	pub at: f64,
}

/// An agent this computer can start beside Omoi Agent, or why it cannot now.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentOffer {
	pub id: String,
	pub name: String,
	/// Why it cannot start now, and what to do about it.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub problem: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Started {
	pub pid: i64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct StartedTerminal {
	pub terminal: Terminal,
}

/// What is left of each account.
#[cfg(test)]
mod tests {
	use super::*;

	/// Each request as the computer reads it (hub.ts, terminals.ts).
	#[test]
	fn requests_as_the_computer_reads_them() {
		let sent = |request: &Request| serde_json::to_value(request).expect("a request");
		let pane = PaneRef { id: "%1".into(), pid: 7 };
		assert_eq!(
			sent(&Request::Terminal(TerminalAct::CloseOthers { terminal: "@1".into(), panes: vec![pane], keep: "%1".into() })),
			serde_json::json!({"op": "terminal", "do": "closeOthers", "terminal": "@1", "panes": [{"id": "%1", "pid": 7}], "keep": "%1"})
		);
		assert_eq!(sent(&Request::Seen { session_id: "s".into(), at: 5.0 }), serde_json::json!({"op": "seen", "sessionId": "s", "at": 5.0}));
		assert_eq!(sent(&Request::Use { provider: "p".into(), credential_id: 3 }), serde_json::json!({"op": "use", "provider": "p", "credentialId": 3}));
		assert_eq!(sent(&Request::SignInReply { sign_in: "a".into(), n: 2, text: "t".into() }), serde_json::json!({"op": "signInReply", "signIn": "a", "n": 2, "text": "t"}));
		assert_eq!(
			sent(&Request::Add { provider: "p".into(), how: Way::SignIn, accepted: true, own: false, key: None }),
			serde_json::json!({"op": "add", "provider": "p", "how": "signIn", "accepted": true})
		);
		assert_eq!(sent(&Request::End { pid: 1, session_id: Some("s".into()) }), serde_json::json!({"op": "end", "pid": 1, "sessionId": "s"}));
	}

	#[test]
	fn a_title_names_its_parts_only_with_an_icon() {
		let card = Title::new(Some("🏎️ media: Speed up image pipeline"), None, "x");
		assert_eq!((card.icon.as_deref(), card.name.as_str(), card.topic.as_deref()), (Some("🏎️"), "media", Some("Speed up image pipeline")));
		let plain = Title::new(Some("Note: this is plain"), None, "x");
		assert_eq!((plain.icon, plain.name.as_str(), plain.topic), (None, "Note: this is plain", None));
		let named = Title::new(Some("🏎️ media: Speed"), Some("window"), "x");
		assert_eq!((named.name.as_str(), named.topic.as_deref()), ("window", Some("Speed")));
		let private = Title::new(Some("\u{e0a0} git: Branches"), None, "x");
		assert_eq!((private.icon, private.name.as_str()), (None, "git"));
		assert_eq!(Title::new(None, None, "shop").name, "shop");
	}

	#[test]
	fn requests_carry_their_op_beside_their_fields() {
		let start = serde_json::to_value(Request::Terminal(TerminalAct::Start { cwd: "/a".into() })).unwrap();
		assert_eq!(start, serde_json::json!({"op": "terminal", "do": "start", "cwd": "/a"}));
		let end = serde_json::to_value(Request::End { pid: 3, session_id: Some("s".into()) }).unwrap();
		assert_eq!(end, serde_json::json!({"op": "end", "pid": 3, "sessionId": "s"}));
		assert_eq!(serde_json::to_value(Request::Recent).unwrap(), serde_json::json!({"op": "recent"}));
		let codex = serde_json::to_value(Request::Start { cwd: "/a".into(), session_id: None, agent: Some("codex".into()), fork: None }).unwrap();
		assert_eq!(codex, serde_json::json!({"op": "start", "cwd": "/a", "agent": "codex"}));
		// What is closed or run is named with its process, as it was shown.
		let pane = PaneRef { id: "d.1@0%1".into(), pid: 42 };
		let close = serde_json::to_value(Request::Terminal(TerminalAct::Close { terminal: "d.1@0".into(), panes: vec![pane.clone()] })).unwrap();
		assert_eq!(close, serde_json::json!({"op": "terminal", "do": "close", "terminal": "d.1@0", "panes": [{"id": "d.1@0%1", "pid": 42}]}));
		let command = serde_json::to_value(Request::Terminal(TerminalAct::Command { pane, command: "kill-pane".into() })).unwrap();
		assert_eq!(command, serde_json::json!({"op": "terminal", "do": "command", "pane": {"id": "d.1@0%1", "pid": 42}, "command": "kill-pane"}));
		let bindings = serde_json::to_value(Request::Terminal(TerminalAct::Bindings { terminal: "d.1@0".into() })).unwrap();
		assert_eq!(bindings, serde_json::json!({"op": "terminal", "do": "bindings", "terminal": "d.1@0"}));
	}

	/// Two tmux servers can both have a session `0`: windows beside each other are on the same server.
	#[test]
	fn windows_beside_each_other_share_server_and_session() {
		let window = |id: &str, server: &str| -> Terminal {
			serde_json::from_value(serde_json::json!({"id": id, "server": server, "group": "0", "index": 0, "cwd": "/", "activeAt": 0, "layout": "", "panes": []})).expect("a terminal")
		};
		assert!(window("a.1@0", "a.1").is_beside(&window("a.1@1", "a.1")));
		assert!(!window("a.1@0", "a.1").is_beside(&window("b.2@0", "b.2")));
	}
}
