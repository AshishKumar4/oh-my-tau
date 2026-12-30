//! The user's own tmux keys: the prefix, the table after it, and what the app does for a key. What tmux can do by
//! itself runs in tmux; the app does what needs a window, as Home does.

use serde::Deserialize;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Binding {
	pub key: String,
	pub command: String,
	#[serde(default)]
	pub repeat: bool,
}

/// The answer to `bindings`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bindings {
	pub prefix: String,
	#[serde(default)]
	pub prefix2: Option<String>,
	#[serde(default)]
	pub repeat_time: u64,
	#[serde(default)]
	pub keys: Vec<Binding>,
}

/// A key as `list-keys` prints it, without the backslash it puts before some characters.
pub fn plain_key(key: &str) -> &str {
	match key.strip_prefix('\\') {
		Some(rest) if rest.chars().count() == 1 => rest,
		_ => key,
	}
}

impl Bindings {
	pub fn is_prefix(&self, key: &str) -> bool {
		key == self.prefix || self.prefix2.as_deref() == Some(key)
	}

	pub fn find(&self, key: &str) -> Option<&Binding> {
		self.keys.iter().find(|binding| plain_key(&binding.key) == key)
	}

	/// The key bound to a command whose first word is `name`, to show in the panel of keys.
	pub fn key_for(&self, name: &str) -> Option<&str> {
		self.keys.iter().find(|binding| first_word(&binding.command) == name).map(|binding| plain_key(&binding.key))
	}
}

fn first_word(command: &str) -> &str {
	command.split_whitespace().next().unwrap_or("")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WindowStep {
	Next,
	Previous,
	Last,
	/// By its number in the tmux session, as the hand knows it.
	Number(i64),
}

/// What a key after the prefix does.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
	/// tmux runs the command on the pane by itself; the computer puts in the target.
	Tmux(String),
	/// tmux opens a window with the user's own arguments; the app opens it then.
	NewWindow(String),
	Window(WindowStep),
	/// The next pane of the window, or the one before, by tmux's order.
	Pane(bool),
	/// Choosing, or leaving: the sidebar has it.
	Sidebar,
	Rename,
	/// Closes the pane, after a question.
	ClosePane,
	/// Closes every other pane of the window, after a question.
	CloseOthers,
	/// Closes the whole window, after a question.
	CloseWindow,
	/// Ends what runs in the pane and starts it again, after a question.
	Respawn(String),
	/// Ends what the app does not show, so it is left to tmux itself.
	NeedsTmux(&'static str),
	/// Ends something it names itself: asked about, then run as it is written.
	Confirm(String),
	CopyMode,
	/// The prefix itself goes to the program.
	SendPrefix,
	/// The panel of keys.
	Keys,
}

/// The words of a tmux command, its quotes taken off.
pub fn words(command: &str) -> Vec<String> {
	let mut words = Vec::new();
	let mut word = String::new();
	let mut quote: Option<char> = None;
	let mut has_word = false;
	let mut chars = command.chars();
	while let Some(c) = chars.next() {
		match (quote, c) {
			(Some(open), c) if c == open => quote = None,
			(Some('"'), '\\') | (None, '\\') => word.extend(chars.next()),
			(Some(_), c) => word.push(c),
			(None, '"' | '\'') => {
				quote = Some(c);
				has_word = true;
			}
			(None, c) if c.is_whitespace() => {
				if has_word || !word.is_empty() {
					words.push(std::mem::take(&mut word));
				}
				has_word = false;
			}
			(None, c) => word.push(c),
		}
	}
	if has_word || !word.is_empty() {
		words.push(word);
	}
	words
}

pub fn action(command: &str) -> Action {
	let words = words(command);
	// A target of its own: what it ends is what it says, not the pane the key was typed in.
	let names_target = words.iter().skip(1).any(|word| word.starts_with('-') && !word.starts_with("--") && word[1..].contains('t'));
	let has = |flag: &str| words.iter().skip(1).any(|word| word.starts_with('-') && !word.starts_with("--") && word[1..].contains(flag));
	let target = || words.windows(2).find(|pair| pair[0] == "-t").map(|pair| pair[1].trim_start_matches(':').trim_start_matches('=').to_owned());
	match words.first().map(String::as_str).unwrap_or("") {
		"new-window" | "neww" => Action::NewWindow(command.to_owned()),
		"next-window" | "next" => Action::Window(WindowStep::Next),
		"previous-window" | "prev" => Action::Window(WindowStep::Previous),
		"last-window" | "last" => Action::Window(WindowStep::Last),
		"select-window" | "selectw" => match target().and_then(|target| target.parse().ok()) {
			Some(number) => Action::Window(WindowStep::Number(number)),
			None => Action::Tmux(command.to_owned()),
		},
		"select-pane" | "selectp" if matches!(target().as_deref(), Some(".+" | ".-")) => Action::Pane(target().as_deref() == Some(".+")),
		"choose-tree" | "choose-session" | "choose-window" | "choose-client" | "detach-client" | "detach" => Action::Sidebar,
		"rename-window" | "renamew" => Action::Rename,
		"command-prompt" if command.contains("rename-window") => Action::Rename,
		"kill-pane" | "killp" | "kill-window" | "killw" | "respawn-pane" | "respawnp" if names_target => Action::Confirm(command.to_owned()),
		"kill-pane" | "killp" if has("a") => Action::CloseOthers,
		"kill-pane" | "killp" => Action::ClosePane,
		"kill-window" | "killw" if has("a") => Action::NeedsTmux("It closes windows that are not open here."),
		"kill-window" | "killw" => Action::CloseWindow,
		"respawn-pane" | "respawnp" if has("k") => Action::Respawn(command.to_owned()),
		"respawn-window" | "respawnw" if has("k") => Action::NeedsTmux("It ends what runs in every pane of the window."),
		"kill-session" | "kill-server" | "unlink-window" | "unlinkw" => Action::NeedsTmux("It closes windows that are not open here."),
		// The question is the app's: what it asks about is what goes.
		"confirm-before" | "confirm" => match inner(&words) {
			Some(inner) => action(&inner),
			None => Action::Tmux(command.to_owned()),
		},
		"copy-mode" => Action::CopyMode,
		"send-prefix" => Action::SendPrefix,
		"list-keys" | "lsk" => Action::Keys,
		_ => Action::Tmux(command.to_owned()),
	}
}

/// The command `confirm-before` asks about: what follows its flags.
fn inner(words: &[String]) -> Option<String> {
	let mut at = 1;
	while let Some(word) = words.get(at) {
		match word.as_str() {
			"-p" | "-c" | "-t" => at += 2,
			flag if flag.starts_with('-') => at += 1,
			_ => break,
		}
	}
	let rest = words.get(at..).filter(|rest| !rest.is_empty())?;
	Some(rest.join(" "))
}

/// What the panel of keys shows, in Home's order: the words, and what a command must be to do that.
const PANEL: [(&str, fn(&[&str]) -> bool); 12] = [
	("new window", |words| matches!(words[0], "new-window" | "neww")),
	("split side by side", |words| matches!(words[0], "split-window" | "splitw") && words.contains(&"-h")),
	("split below", |words| matches!(words[0], "split-window" | "splitw") && !words.contains(&"-h")),
	("go to a pane", |words| matches!(words[0], "select-pane" | "selectp") && words.iter().any(|word| matches!(*word, "-L" | "-R" | "-U" | "-D"))),
	("only this pane", |words| matches!(words[0], "resize-pane" | "resizep") && words.contains(&"-Z")),
	("close the pane", |words| matches!(words[0], "kill-pane" | "killp") || (words[0] == "confirm-before" && words.contains(&"kill-pane"))),
	("rename", |words| matches!(words[0], "rename-window" | "renamew") || (words[0] == "command-prompt" && words.iter().any(|word| word.contains("rename-window")))),
	("next, previous", |words| matches!(words[0], "next-window" | "next" | "previous-window" | "prev") && words.len() == 1),
	("window by number", |words| matches!(words[0], "select-window" | "selectw") && words.iter().any(|word| word.trim_start_matches(':').trim_start_matches('=').parse::<i64>().is_ok())),
	("the sidebar", |words| matches!(words[0], "choose-tree" | "choose-session" | "choose-window")),
	("scroll and copy", |words| words[0] == "copy-mode" && words.len() == 1),
	("back to the list", |words| matches!(words[0], "detach-client" | "detach")),
];

/// The panel of keys, in Home's order, each line with the user's keys for it; what they did not bind stays out.
pub fn panel(bindings: &Bindings) -> Vec<(String, &'static str)> {
	PANEL
		.iter()
		.filter_map(|(words, test)| {
			let keys: Vec<&str> = bindings
				.keys
				.iter()
				.filter(|binding| {
					let command: Vec<&str> = binding.command.split_whitespace().collect();
					!command.is_empty() && test(&command)
				})
				.map(|binding| plain_key(&binding.key))
				.collect();
			let plain: Vec<&str> = keys.iter().copied().filter(|key| !key.contains('-') || key.len() == 1).collect();
			let keys = if plain.is_empty() { keys } else { plain };
			(!keys.is_empty()).then(|| (shown_keys(&keys), *words))
		})
		.collect()
}

/// Keys as the panel writes them: arrows as arrows, a run of numbers as its ends, else the first two.
fn shown_keys(keys: &[&str]) -> String {
	const ARROWS: [(&str, char); 4] = [("Left", '←'), ("Up", '↑'), ("Down", '↓'), ("Right", '→')];
	if keys.iter().all(|key| ARROWS.iter().any(|(name, _)| name == key)) {
		return ARROWS.iter().filter(|(name, _)| keys.contains(name)).map(|(_, arrow)| arrow).collect();
	}
	let numbers: Vec<i64> = keys.iter().filter_map(|key| key.parse().ok()).collect();
	if numbers.len() > 2 && numbers.len() == keys.len() {
		return format!("{}…{}", numbers.iter().min().unwrap_or(&0), numbers.iter().max().unwrap_or(&0));
	}
	keys.iter().take(2).copied().collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn a_key_does_what_its_command_says() {
		assert_eq!(action("split-window -h"), Action::Tmux("split-window -h".into()));
		assert_eq!(action("new-window -c \"$HOME\""), Action::NewWindow("new-window -c \"$HOME\"".into()));
		assert_eq!(action("select-window -t :3"), Action::Window(WindowStep::Number(3)));
		assert_eq!(action("select-window -t :=1"), Action::Window(WindowStep::Number(1)));
		assert_eq!(action("command-prompt -I \"#W\" { rename-window -- \"%%\" }"), Action::Rename);
		assert_eq!(action("confirm-before -p \"kill-pane #P? (y/n)\" kill-pane"), Action::ClosePane);
		// What closes is what the command names, and what ends a program asks first.
		assert_eq!(action("kill-pane -a"), Action::CloseOthers);
		assert_eq!(action("confirm-before -p \"kill others? (y/n)\" \"kill-pane -a\""), Action::CloseOthers);
		assert_eq!(action("respawn-pane -k"), Action::Respawn("respawn-pane -k".into()));
		assert_eq!(action("respawn-pane"), Action::Tmux("respawn-pane".into()));
		assert!(matches!(action("kill-session"), Action::NeedsTmux(_)));
		assert!(matches!(action("kill-window -a"), Action::NeedsTmux(_)));
		assert_eq!(action("kill-window"), Action::CloseWindow);
		assert_eq!(action("kill-pane -t :.+"), Action::Confirm("kill-pane -t :.+".into()));
		assert_eq!(words(r#"confirm-before -p "a 'b' c" 'kill-pane -a'"#), ["confirm-before", "-p", "a 'b' c", "kill-pane -a"]);
		assert_eq!(action("choose-tree -Zw"), Action::Sidebar);
		assert_eq!(action("select-pane -t :.+"), Action::Pane(true));
		assert_eq!(action("select-pane -U"), Action::Tmux("select-pane -U".into()));
		assert_eq!(action("command-prompt"), Action::Tmux("command-prompt".into()));
		let bindings: Bindings = serde_json::from_str(r#"{"prefix":"C-a","prefix2":"C-b","repeatTime":500,"keys":[{"key":"\\\"","command":"split-window","repeat":false},{"key":"Up","command":"select-pane -U","repeat":true}]}"#).expect("bindings");
		assert!(bindings.is_prefix("C-b") && bindings.is_prefix("C-a"));
		assert_eq!(bindings.find("\"").map(|binding| binding.command.as_str()), Some("split-window"));
		assert_eq!(bindings.key_for("select-pane"), Some("Up"));
		let defaults: Bindings = serde_json::from_str(r#"{"prefix":"C-b","keys":[
			{"key":"c","command":"new-window"},{"key":"Left","command":"select-pane -L"},{"key":"Up","command":"select-pane -U"},
			{"key":"n","command":"next-window"},{"key":"M-n","command":"next-window -a"},{"key":"p","command":"previous-window"},
			{"key":"0","command":"select-window -t :=0"},{"key":"1","command":"select-window -t :=1"},{"key":"9","command":"select-window -t :=9"}]}"#).expect("bindings");
		assert_eq!(panel(&defaults), vec![("c".into(), "new window"), ("←↑".into(), "go to a pane"), ("n p".into(), "next, previous"), ("0…9".into(), "window by number")]);
	}
}
