//! What the user does in the terminals of one computer, as the one ordered stream the computer delivers (CONTRACT 3b).
//! The app never works out where a key goes. What it types goes to the pane of the view it was typed in; behind a
//! command of its own, typed in the same view before the user could see the outcome, it goes where tmux has the keys
//! after that command, as the computer knows. A paste holds what comes after it until the clipboard has answered: that
//! is the only thing that waits here.

use std::collections::VecDeque;

use crate::hub::PaneRef;
use crate::wire::{Input, view_close, view_input};

#[derive(Debug, Default)]
pub struct Stream {
	/// The newest command numbered on this connection; the numbers count from 1 on each connection.
	issued: u64,
	/// The view the newest command was typed in, while what is typed there goes behind that command: until the user
	/// saw its outcome or chose a pane.
	follows: Option<String>,
	/// What waits behind a paste whose text the clipboard has not given yet.
	held: VecDeque<Held>,
	pastes: u64,
}

#[derive(Debug)]
enum Held {
	Line(String),
	/// A paste in view `view`, on the pane it showed, with `seen` as it was when it was pasted; `text` once the clipboard
	/// answered.
	Paste { id: u64, view: String, pane: PaneRef, seen: u64, text: Option<Option<String>> },
}

impl Stream {
	/// What a frame from `view` says the user has seen: below the newest command while it goes behind that.
	fn seen(&self, view: &str) -> u64 {
		if self.follows.as_deref() == Some(view) { self.issued - 1 } else { self.issued }
	}

	/// What was typed in `view`, which showed `pane`: lines that may go now, in order.
	pub fn input(&mut self, view: &str, pane: &PaneRef, input: &[Input]) -> Vec<String> {
		let line = view_input(view, pane, input, self.seen(view));
		self.push(Held::Line(line))
	}

	/// A command of the user's key table, typed in `view`: its number, and lines that may go now. What is typed after
	/// it in this view goes where tmux has the keys after it.
	pub fn command(&mut self, view: &str, pane: &PaneRef, command: &str) -> (u64, Vec<String>) {
		let seen = self.seen(view);
		self.issued += 1;
		let n = self.issued;
		self.follows = Some(view.to_owned());
		(n, self.push(Held::Line(view_input(view, pane, &[Input::Command { command: command.to_owned(), n }], seen))))
	}

	/// A paste in `view`: its place in the stream, which holds what comes after it until `pasted`.
	pub fn paste(&mut self, view: &str, pane: &PaneRef) -> u64 {
		self.pastes += 1;
		let seen = self.seen(view);
		self.held.push_back(Held::Paste { id: self.pastes, view: view.to_owned(), pane: pane.clone(), seen, text: None });
		self.pastes
	}

	/// The clipboard answered paste `id`, with no text when it held none: lines that may go now.
	pub fn pasted(&mut self, id: u64, text: Option<String>) -> Vec<String> {
		for held in &mut self.held {
			if let Held::Paste { id: waiting, text: slot @ None, .. } = held
				&& *waiting == id {
					*slot = Some(text);
					break;
				}
		}
		self.release()
	}

	/// The view closes, after what was sent to it before.
	pub fn close(&mut self, view: &str) -> Vec<String> {
		self.push(Held::Line(view_close(view)))
	}

	/// The user chose where the keys go: what comes now goes to the pane of its view.
	pub fn moved(&mut self) {
		self.follows = None;
	}

	/// The user can see the outcome of command `n` now, where the app put the keys.
	pub fn shown(&mut self, n: u64) {
		if n == self.issued {
			self.follows = None;
		}
	}

	/// Command `n` is the newest: the keys go where it put them.
	pub fn is_newest(&self, n: u64) -> bool {
		n == self.issued
	}

	/// Whether what is typed in `view` goes behind the newest command.
	pub fn follows(&self, view: &str) -> bool {
		self.follows.as_deref() == Some(view)
	}

	/// A new connection: its own numbers, and nothing of the one before; a paste still read goes nowhere.
	pub fn reset(&mut self) {
		*self = Stream { pastes: self.pastes, ..Stream::default() };
	}

	fn push(&mut self, held: Held) -> Vec<String> {
		self.held.push_back(held);
		self.release()
	}

	fn release(&mut self) -> Vec<String> {
		let mut lines = Vec::new();
		while let Some(front) = self.held.front() {
			match front {
				Held::Paste { text: None, .. } => break,
				Held::Line(_) | Held::Paste { .. } => {}
			}
			match self.held.pop_front() {
				Some(Held::Line(line)) => lines.push(line),
				Some(Held::Paste { view, pane, seen, text: Some(Some(text)), .. }) => lines.push(view_input(&view, &pane, &[Input::Paste(text)], seen)),
				_ => {}
			}
		}
		lines
	}
}

#[cfg(test)]
mod tests {
	use serde_json::{Value, json};

	use super::*;

	fn pane(view: &str) -> PaneRef {
		PaneRef { id: format!("s.1@1%{view}"), pid: 7 }
	}

	fn frames(lines: &[String]) -> Vec<Value> {
		lines.iter().map(|line| serde_json::from_str(line).expect("a frame")).collect()
	}

	/// Two splits typed through: each command and what follows it goes behind the one before, until the user sees.
	#[test]
	fn what_is_typed_behind_commands_follows_them_until_the_user_sees() {
		let mut stream = Stream::default();
		let mut lines = stream.input("a", &pane("a"), &[Input::Text("x".into())]);
		lines.extend(stream.command("a", &pane("a"), "split-window -h").1);
		lines.extend(stream.command("a", &pane("a"), "split-window -h").1);
		lines.extend(stream.input("a", &pane("a"), &[Input::Text("y".into())]));
		// Another view, as a pane the user clicked, does not follow.
		lines.extend(stream.input("b", &pane("b"), &[Input::Text("z".into())]));
		stream.shown(1);
		lines.extend(stream.input("a", &pane("a"), &[Input::Text("w".into())]));
		stream.shown(2);
		lines.extend(stream.input("a", &pane("a"), &[Input::Text("v".into())]));
		let seen: Vec<(Value, Value)> = frames(&lines).into_iter().map(|frame| (frame["input"][0].clone(), frame["seen"].clone())).collect();
		assert_eq!(
			seen,
			[
				(json!({"t": "x"}), json!(0)),
				(json!({"c": "split-window -h", "n": 1}), json!(0)),
				(json!({"c": "split-window -h", "n": 2}), json!(0)),
				(json!({"t": "y"}), json!(1)),
				(json!({"t": "z"}), json!(2)),
				// The outcome of the first is not the one the keys follow.
				(json!({"t": "w"}), json!(1)),
				(json!({"t": "v"}), json!(2)),
			]
		);
	}

	/// The user chose a pane: what comes now goes there, also typed in the view the command came from.
	#[test]
	fn a_choice_of_the_user_ends_the_following() {
		let mut stream = Stream::default();
		stream.command("a", &pane("a"), "split-window");
		assert!(stream.follows("a"));
		stream.moved();
		assert_eq!(frames(&stream.input("a", &pane("a"), &[Input::Text("x".into())]))[0]["seen"], json!(1));
		// A new connection counts anew.
		stream.reset();
		assert_eq!(stream.command("b", &pane("b"), "new-window").0, 1);
	}

	/// A paste holds what comes after it, in every view, and goes with the `seen` and the pane it was pasted with, also
	/// when the view shows another pane by the time the clipboard answers.
	#[test]
	fn a_paste_holds_what_comes_after_it() {
		let mut stream = Stream::default();
		stream.command("a", &pane("a"), "split-window");
		let paste = stream.paste("a", &pane("a"));
		assert!(stream.input("b", &pane("b"), &[Input::Text("after".into())]).is_empty());
		assert!(stream.close("a").is_empty());
		let empty = stream.paste("b", &pane("b"));
		assert!(stream.pasted(empty, None).is_empty());
		let lines = frames(&stream.pasted(paste, Some("pasted".into())));
		assert_eq!(lines[0], json!({"v": "a", "pane": {"id": "s.1@1%a", "pid": 7}, "input": [{"p": "pasted"}], "seen": 0}));
		assert_eq!(lines[1], json!({"v": "b", "pane": {"id": "s.1@1%b", "pid": 7}, "input": [{"t": "after"}], "seen": 1}));
		assert_eq!(lines[2], json!({"v": "a", "close": true}));
		// The empty clipboard held nothing more: the paste after it is all that was left.
		assert_eq!(lines.len(), 3);
	}
}
