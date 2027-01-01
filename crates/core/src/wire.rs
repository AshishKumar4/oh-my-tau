//! The lines a computer and the app exchange: one JSON object each, as `omp remote stdio` and `HubClient` speak them.

use omp_rpc::{Command, RpcNotification, encode_command};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::accounts::SignInFrame;
use crate::files::{Changed, ListFrame, ReadFrame};
use crate::hub::{PaneRef, Request, SessionsChange, TerminalsChange};
use crate::screen::Step;

/// The first line: who answers, and what it can do.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Ready {
	pub name: String,
	pub v: i64,
	#[serde(default)]
	pub features: Vec<String>,
	/// The home folder of the computer, to write paths in it as `~/…`.
	#[serde(default)]
	pub home: Option<String>,
	/// The same for the same computer and user, whatever name it is reached by: what the app keeps of its files is kept
	/// by it. None from an older service: nothing is kept from one connection to the next.
	#[serde(default)]
	pub machine: Option<String>,
}

#[derive(Debug)]
pub enum Incoming {
	Ready(Ready),
	Sessions(SessionsChange),
	Terminals(TerminalsChange),
	/// The answer to a request of the computer itself.
	Result { id: String, outcome: Result<Value, String> },
	/// A session ended, or could not be opened.
	Closed { pid: i64 },
	/// A session's answer to one of its commands; `data` may be absent for an empty one.
	Answer { pid: i64, id: String, outcome: Result<Option<Value>, String> },
	/// Anything else a session tells.
	Frame { pid: i64, frame: Box<RpcNotification> },
	/// One step of a screen.
	Screen { view: String, step: Box<Step> },
	/// How command `n` of the app's own went, sent through `view`: where tmux has the keys after it, or why it did not run.
	Ran { view: String, n: u64, outcome: Result<Keys, String> },
	/// A step of an account being added.
	SignIn(SignInFrame),
	/// A piece of a folder's entries.
	List(ListFrame),
	/// The head or a piece of a file.
	Read(ReadFrame),
	/// A file or folder the app watches changed.
	Changed(Changed),
	/// A ping of the computer among its frames, which the app answers with [`pong`] as it reads it: so the computer
	/// knows the line's pace, and shares it as `outbox.ts` says.
	Ping(u64),
	/// The computer refuses this connection, in its own words.
	Refused(String),
}

fn text(value: &Value, key: &str) -> Option<String> {
	value.get(key).and_then(Value::as_str).map(str::to_owned)
}

/// What one line says; `Ok(None)` for a line of a kind this app does not use.
pub fn parse(line: &str) -> Result<Option<Incoming>, serde_json::Error> {
	let mut value: Value = serde_json::from_str(line)?;
	if let Some(pid) = value.get("s").and_then(Value::as_i64) {
		let frame = value.get_mut("f").map(Value::take).unwrap_or_default();
		if frame.get("type").and_then(Value::as_str) == Some("response") {
			let Some(id) = text(&frame, "id") else { return Ok(None) };
			let outcome = if frame.get("success").and_then(Value::as_bool) == Some(true) {
				Ok(frame.get("data").filter(|data| !data.is_null()).cloned())
			} else {
				Err(text(&frame, "error").unwrap_or_else(|| format!("{} failed", text(&frame, "command").unwrap_or_else(|| "The command".into()))))
			};
			return Ok(Some(Incoming::Answer { pid, id, outcome }));
		}
		return Ok(Some(Incoming::Frame { pid, frame: Box::new(RpcNotification::from_value(frame)?) }));
	}
	if let Some(view) = text(&value, "v") {
		if value.get("n").is_some() {
			return Ok(Some(Incoming::Screen { view, step: Box::new(serde_json::from_value(value)?) }));
		}
		if let Some(ran) = value.get_mut("ran").map(Value::take) {
			let Some(n) = ran.get("n").and_then(Value::as_u64) else { return Ok(None) };
			let outcome = match text(&ran, "error") {
				Some(error) => Err(error),
				None => Ok(serde_json::from_value(ran)?),
			};
			return Ok(Some(Incoming::Ran { view, n, outcome }));
		}
		return Ok(None);
	}
	let incoming = match value.get("t").and_then(Value::as_str) {
		Some("ready") => Incoming::Ready(serde_json::from_value(value)?),
		Some("sessions") => Incoming::Sessions(serde_json::from_value(value)?),
		Some("terminals") => Incoming::Terminals(serde_json::from_value(value)?),
		Some("signIn") => Incoming::SignIn(serde_json::from_value(value)?),
		Some("list") => Incoming::List(serde_json::from_value(value)?),
		Some("read") => Incoming::Read(serde_json::from_value(value)?),
		Some("changed") => Incoming::Changed(serde_json::from_value(value)?),
		Some("ping") => match value.get("n").and_then(Value::as_u64) {
			Some(n) => Incoming::Ping(n),
			None => return Ok(None),
		},
		Some("result") => {
			let Some(id) = text(&value, "id") else { return Ok(None) };
			let outcome = match text(&value, "error") {
				Some(error) => Err(error),
				None => Ok(value.get_mut("data").map(Value::take).unwrap_or_default()),
			};
			Incoming::Result { id, outcome }
		}
		Some("closed") => match value.get("pid").and_then(Value::as_i64) {
			Some(pid) => Incoming::Closed { pid },
			None => return Ok(None),
		},
		Some("error") => Incoming::Refused(text(&value, "message").unwrap_or_else(|| "The computer refused the connection.".into())),
		_ => return Ok(None),
	};
	Ok(Some(incoming))
}

/// Where tmux has the keys after a command: its window, and the pane with the process there.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Keys {
	pub terminal: String,
	pub pane: PaneRef,
}

fn line(value: Value) -> String {
	value.to_string()
}

/// A request to the computer, with the id its answer carries.
pub fn request(id: &str, request: &Request) -> String {
	let mut value = serde_json::to_value(request).expect("a request is JSON");
	if let Value::Object(map) = &mut value {
		map.insert("id".into(), Value::String(id.to_owned()));
	}
	line(value)
}

/// A command for one session, with the id its answer carries.
pub fn command<C: Command>(pid: i64, id: &str, command: &C) -> String {
	line(json!({"s": pid, "f": encode_command(id, command).expect("a command is JSON")}))
}

/// A frame for one session that has no answer, such as the reply to a question.
pub fn session_frame(pid: i64, frame: Map<String, Value>) -> String {
	line(json!({"s": pid, "f": frame}))
}

/// What the user does in a view, in order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Input {
	Text(String),
	/// A key by its tmux name, such as `C-c` or `S-Enter`.
	Key(String),
	Paste(String),
	/// `[action, button, y, x, mods]`: press, release, move or drag; left, middle, right, wheel-up, wheel-down or none.
	Mouse { action: &'static str, button: &'static str, y: usize, x: usize, mods: String },
	/// A tmux command as the user's key has it, numbered for the connection.
	Command { command: String, n: u64 },
}

impl Input {
	fn value(&self) -> Value {
		match self {
			Input::Text(text) => json!({"t": text}),
			Input::Key(key) => json!({"k": key}),
			Input::Paste(text) => json!({"p": text}),
			Input::Mouse { action, button, y, x, mods } => json!({"m": [action, button, y, x, mods]}),
			Input::Command { command, n } => json!({"c": command, "n": n}),
		}
	}
}

/// The computer keeps a screen of two columns at least: a pane of one is asked for with two, rather than lose its view.
const LEAST_COLUMNS: usize = 2;

/// Opens a view of a pane; `sizes` gives the window this size. It follows: when its pane ends, it goes on with the pane
/// tmux made active, which its next step names, and what is typed goes there (CONTRACT 3a, 3b).
pub fn view_open(v: &str, pane: &str, pid: i64, columns: usize, rows: usize, sizes: bool) -> String {
	line(json!({"v": v, "op": "view", "pane": {"id": pane, "pid": pid}, "columns": columns.max(LEAST_COLUMNS), "rows": rows, "sizes": sizes, "follows": true}))
}

pub fn view_ack(v: &str, n: i64) -> String {
	line(json!({"v": v, "ack": n}))
}

/// What the user did in view `v`, in order, with the pane it showed then: what is on its way when a followed pane changes
/// goes nowhere, rather than into the next one (CONTRACT 3b). `seen` is the last command whose outcome the user could see.
pub fn view_input(v: &str, pane: &PaneRef, input: &[Input], seen: u64) -> String {
	line(json!({"v": v, "pane": {"id": pane.id, "pid": pane.pid}, "input": input.iter().map(Input::value).collect::<Vec<_>>(), "seen": seen}))
}

pub fn view_size(v: &str, columns: usize, rows: usize) -> String {
	line(json!({"v": v, "size": [columns.max(LEAST_COLUMNS), rows]}))
}

/// Takes the window's size back.
pub fn view_sizes(v: &str) -> String {
	line(json!({"v": v, "sizes": true}))
}

pub fn view_close(v: &str) -> String {
	line(json!({"v": v, "close": true}))
}

/// The answer to the computer's ping `n`; `n` 0, before any, says the app answers them.
pub fn pong(n: u64) -> String {
	line(json!({"op": "pong", "n": n}))
}

pub fn open(pid: i64) -> String {
	line(json!({"op": "open", "pid": pid}))
}

pub fn close(pid: i64) -> String {
	line(json!({"op": "close", "pid": pid}))
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn reads_every_kind_of_line() {
		let ready = parse(r#"{"t":"ready","name":"pc","v":1,"features":["terminals"]}"#).unwrap();
		assert!(matches!(&ready, Some(Incoming::Ready(Ready { name, v: 1, features, home: None, machine: None })) if name == "pc" && features == &["terminals"]));
		let known = parse(r#"{"t":"ready","name":"pc","v":1,"machine":"3f9a"}"#).unwrap();
		assert!(matches!(&known, Some(Incoming::Ready(Ready { machine: Some(machine), .. })) if machine == "3f9a"));
		let answer = parse(r#"{"s":4,"f":{"type":"response","id":"c1","command":"prompt","success":false,"error":"Another conversation is open there now"}}"#).unwrap();
		assert!(matches!(&answer, Some(Incoming::Answer { pid: 4, id, outcome: Err(error) }) if id == "c1" && error.starts_with("Another")));
		let empty = parse(r#"{"s":4,"f":{"type":"response","id":"c2","command":"abort","success":true}}"#).unwrap();
		assert!(matches!(empty, Some(Incoming::Answer { outcome: Ok(None), .. })));
		let frame = parse(r#"{"s":4,"f":{"type":"live","phase":"text","text":"Hi"}}"#).unwrap();
		assert!(matches!(&frame, Some(Incoming::Frame { pid: 4, frame }) if matches!(**frame, RpcNotification::Live(_))));
		let result = parse(r#"{"t":"result","id":"a","error":"No"}"#).unwrap();
		assert!(matches!(&result, Some(Incoming::Result { outcome: Err(error), .. }) if error == "No"));
		assert!(matches!(parse(r#"{"t":"closed","pid":9}"#).unwrap(), Some(Incoming::Closed { pid: 9 })));
		assert!(parse(r#"{"t":"something new"}"#).unwrap().is_none());
		let recent: Value = serde_json::from_str(&request("r1", &Request::Recent)).unwrap();
		assert_eq!(recent, json!({"id": "r1", "op": "recent"}));
	}
}
