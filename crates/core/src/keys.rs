//! The user's own tmux keys: the prefix, the table after it, the commands bound there as `list-keys` writes them, and
//! what a key does in Home and in the apps. What tmux can do by itself runs in tmux; what needs a window, a question or
//! the sidebar is the client's own.

use serde::Deserialize;

use crate::layout::Side;

/// What a key of the prefix table runs, as `list-keys` writes it, and whether it repeats (`bind-key -r`).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Binding {
	pub key: String,
	pub command: String,
	#[serde(default)]
	pub repeat: bool,
}

/// The answer to `bindings`: the prefixes, how long a key bound with `-r` repeats, in ms, and the prefix table.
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

	/// The key bound to `list-keys -N`, which shows them all.
	pub fn all_keys(&self) -> Option<&str> {
		self.keys.iter().find(|binding| action(&binding.command) == Action::Keys).map(|binding| plain_key(&binding.key))
	}
}

/// The prefix table as `list-keys -T prefix` prints it, a line each: `bind-key [-r] -T prefix <key> <command>`. A key
/// listed again is bound as the later line says.
pub fn key_table<'a>(lines: impl IntoIterator<Item = &'a str>) -> Vec<Binding> {
	let mut keys: Vec<Binding> = Vec::new();
	for line in lines {
		let Some(bound) = binding_of(line) else { continue };
		match keys.iter_mut().find(|known| known.key == bound.key) {
			Some(known) => *known = bound,
			None => keys.push(bound),
		}
	}
	keys
}

fn binding_of(line: &str) -> Option<Binding> {
	let text: Vec<char> = line.chars().collect();
	let mut next = word_at(&text, 0).filter(|word| word.word == "bind-key")?;
	let mut repeat = false;
	loop {
		next = word_at(&text, next.end)?;
		match next.word.as_str() {
			"-T" => break,
			"-r" => repeat = true,
			_ => {}
		}
	}
	let table = word_at(&text, next.end)?;
	let key = word_at(&text, table.end)?;
	let command: String = text[key.end..].iter().collect::<String>().trim().to_owned();
	(!key.word.is_empty() && !command.is_empty()).then_some(Binding { key: key.word, command, repeat })
}

// MARK: Commands as `list-keys` writes them

/// A word of a command as tmux reads it, or a block of commands in braces, `{ … }`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Argument {
	Word(String),
	Block(Vec<Written>),
}

/// One command as `list-keys` writes it: its name, its arguments, its text as it is written, and its group: an error in
/// a command skips the rest of its group, and the next group runs all the same.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Written {
	pub name: String,
	pub args: Vec<Argument>,
	pub text: String,
	pub group: usize,
}

struct Word {
	word: String,
	end: usize,
	/// Nothing in it was quoted or escaped.
	bare: bool,
}

/// One word of tmux's command syntax as `list-keys` writes it (`args_escape`), from `from`: bare, `\X` for one
/// character, or in quotes, `"…"` with backslash escapes or `'…'` as it is.
fn word_at(text: &[char], from: usize) -> Option<Word> {
	let mut at = from;
	while text.get(at) == Some(&' ') {
		at += 1;
	}
	if at >= text.len() {
		return None;
	}
	let (mut word, mut bare) = (String::new(), true);
	while let Some(&char) = text.get(at).filter(|char| **char != ' ') {
		match char {
			'\'' | '"' => {
				bare = false;
				at += 1;
				while let Some(&inner) = text.get(at).filter(|inner| **inner != char) {
					if char == '"' && inner == '\\' {
						at += 1;
						// What a backslash and these letters stand for in double quotes (`VIS_CSTYLE`).
						word.extend(text.get(at).map(|escaped| match escaped {
							'n' => '\n',
							't' => '\t',
							'r' => '\r',
							other => *other,
						}));
					} else {
						word.push(inner);
					}
					at += 1;
				}
				at += 1;
			}
			'\\' => {
				bare = false;
				word.extend(text.get(at + 1));
				at += 2;
			}
			_ => {
				word.push(char);
				at += 1;
			}
		}
	}
	Some(Word { word, end: at.min(text.len()), bare })
}

/// The commands of `written`, as `list-keys` writes a key's (`cmd_list_print`): `\;` between them, `\;\;` between
/// groups of them, and blocks in braces with `;` between the commands within; none for what tmux would not have written.
pub fn command_list(written: &str) -> Option<Vec<Written>> {
	let text: Vec<char> = written.chars().collect();
	let mut at = 0;
	list(&text, &mut at, None)
}

/// Commands up to `close`, `}` within a block, the end at the top.
fn list(text: &[char], at: &mut usize, close: Option<&str>) -> Option<Vec<Written>> {
	let mut commands = Vec::new();
	let mut args: Vec<Argument> = Vec::new();
	let (mut from, mut group) = (*at, 0);
	let end = |commands: &mut Vec<Written>, args: &mut Vec<Argument>, from: usize, up_to: usize, group: usize| -> bool {
		let Some(Argument::Word(name)) = args.first().filter(|name| !matches!(name, Argument::Word(name) if name.is_empty())).cloned() else { return false };
		let written: String = text[from..up_to].iter().collect();
		commands.push(Written { name, args: args.split_off(1), text: written.trim().to_owned(), group });
		args.clear();
		true
	};
	loop {
		let before = *at;
		let Some(next) = word_at(text, *at) else {
			return (close.is_none() && end(&mut commands, &mut args, from, text.len(), group)).then_some(commands);
		};
		let start = text[before..].iter().position(|char| !char.is_whitespace()).map_or(before, |offset| before + offset);
		let raw: String = text[start..next.end].iter().collect();
		*at = next.end;
		if next.bare && Some(next.word.as_str()) == close {
			return end(&mut commands, &mut args, from, before, group).then_some(commands);
		}
		let separates = if close.is_none() { raw == "\\;" || raw == "\\;\\;" } else { next.bare && next.word == ";" };
		if separates {
			if !end(&mut commands, &mut args, from, before, group) {
				return None;
			}
			if raw == "\\;\\;" {
				group += 1;
			}
			from = *at;
		} else if next.bare && next.word == "{" {
			args.push(Argument::Block(list(text, at, Some("}"))?));
		} else {
			args.push(Argument::Word(next.word));
		}
	}
}

/// Commands as `list-keys` writes them, as lines of a file tmux sources: a line a group, the commands of one separated
/// as tmux reads them there, so that an error ends no more than its own group.
pub fn command_groups(written: &str) -> Option<Vec<String>> {
	let mut groups: Vec<Vec<String>> = Vec::new();
	for command in command_list(written)? {
		if groups.len() <= command.group {
			groups.resize_with(command.group + 1, Vec::new);
		}
		groups[command.group].push(command.text);
	}
	Some(groups.into_iter().map(|group| group.join(" ; ")).collect())
}

/// Whether `written` is one command that lays out the panes as Home knows it to: it splits, closes or resizes a pane,
/// and waits for nothing, so how the window is laid out after it is that command's doing.
pub fn lays_out(written: &str) -> bool {
	matches!(command_list(written).as_deref(), Some([only]) if matches!(only.name.as_str(), "split-window" | "kill-pane" | "resize-pane"))
}

/// `written` when it is one command that makes a window and makes it the session's current one, such as `new-window -c
/// "$HOME"`: as tmux runs it with `-d`, which leaves the session's current window as it is, and `-P -F format`, which
/// names the window it made. None for any other, one already with any of those, or within a list.
pub fn detached_making(written: &str, format: &str) -> Option<String> {
	let commands = command_list(written)?;
	let [only] = commands.as_slice() else { return None };
	if !matches!(only.name.as_str(), "new-window" | "break-pane") {
		return None;
	}
	let flags = only.args.iter().filter_map(word).filter(|word| word.len() > 1 && word.starts_with('-') && word[1..].chars().all(|char| char.is_ascii_alphabetic()));
	if flags.clone().any(|flag| flag[1..].contains(['d', 'P', 'F'])) {
		return None;
	}
	let rest: String = only.text.chars().skip(only.name.chars().count()).collect();
	// tmux reads single-quoted words as a POSIX shell does.
	Some(format!("{} -d -P -F '{}'{rest}", only.name, format.replace('\'', "'\\''")))
}

fn word(argument: &Argument) -> Option<&str> {
	match argument {
		Argument::Word(word) => Some(word),
		Argument::Block(_) => None,
	}
}

/// Whether `args` are exactly `want`, words only.
fn exactly(args: &[Argument], want: &[&str]) -> bool {
	args.len() == want.len() && args.iter().zip(want).all(|(arg, want)| word(arg) == Some(want))
}

/// tmux's commands by their full names, each of its short forms to it.
fn full_name(name: &str) -> &str {
	match name {
		"splitw" => "split-window",
		"selectp" => "select-pane",
		"lastp" => "last-pane",
		"resizep" => "resize-pane",
		"swapp" => "swap-pane",
		"killp" => "kill-pane",
		"breakp" => "break-pane",
		"joinp" => "join-pane",
		"movep" => "move-pane",
		"nextl" => "next-layout",
		"prevl" => "previous-layout",
		"selectl" => "select-layout",
		"rotatew" => "rotate-window",
		"pasteb" => "paste-buffer",
		"run" => "run-shell",
		"send" => "send-keys",
		"respawnp" => "respawn-pane",
		"respawnw" => "respawn-window",
		"clearhist" => "clear-history",
		"neww" => "new-window",
		"next" => "next-window",
		"prev" => "previous-window",
		"last" => "last-window",
		"selectw" => "select-window",
		"renamew" => "rename-window",
		"killw" => "kill-window",
		"unlinkw" => "unlink-window",
		"detach" => "detach-client",
		"confirm" => "confirm-before",
		"lsk" => "list-keys",
		"displayp" => "display-panes",
		"menu" => "display-menu",
		"popup" => "display-popup",
		"findw" => "find-window",
		_ => name,
	}
}

// MARK: What a key does

/// Another window of the same tmux session, by the client's own looking.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowStep {
	Next,
	Previous,
	/// The last one gone into.
	Last,
	/// By its number in the tmux session, as the hand knows it.
	Number(i64),
}

/// Another pane of the window, as the client shows them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PaneStep {
	/// The next one in tmux's order.
	Next,
	Previous,
	/// The one that had the keys before.
	Last,
	/// The one on that side, as tmux goes there.
	Side(Side),
}

/// Why a command needs tmux itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Needs {
	/// tmux shows it on a client of its own: a prompt, a menu, a popup, a chooser, or a mode no client here shows.
	Shown,
	/// It closes windows that are not open in an app; Home, on the computer, has them all and runs it.
	ClosesUnseen,
}

/// What a key bound to a command does. Home does the first kinds itself and runs the rest in tmux as written; an app
/// also opens a window it made, goes between its own panes, sends the prefix, and asks before what ends a program.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
	/// tmux runs it as written, on the pane the key was typed in.
	Tmux(String),
	/// tmux makes a window with the user's own arguments; an app opens it then.
	NewWindow(String),
	Window(WindowStep),
	Pane(PaneStep),
	/// The pane alone, and the rest back: tmux's zoom.
	Zoom,
	/// tmux's choosers, which the sidebar shows in their place.
	Find,
	/// Leaving, in place of detaching: the sidebar, or the list.
	Sidebar,
	/// A new name for the window, asked by the client.
	Rename,
	/// The pane, after a question.
	ClosePane,
	/// The whole window, after a question.
	CloseWindow,
	/// Every other pane of the window, after a question in an app.
	CloseOthers,
	/// What ends something else than the pane or the window it was typed in, or more than one command of which one ends
	/// something: run as written after a question in an app, which names it as written.
	Ending(String),
	/// What runs in the pane it was typed in ends and starts again, after a question in an app.
	Respawn(String),
	/// tmux's copy mode, which the client has its own way to.
	CopyMode,
	/// The prefix itself goes to the program.
	SendPrefix,
	/// The panel of all keys.
	Keys,
	NeedsTmux(Needs),
}

impl Action {
	/// What an app asks before it does this; none for what it asks in its own words, or does at once.
	pub fn question(&self) -> Option<String> {
		match self {
			Action::CloseOthers => Some("Close the other panes of this window?".to_owned()),
			Action::Ending(written) if matches!(command_list(written).as_deref(), Some([only]) if full_name(&only.name) == "kill-window" && exactly(&only.args, &["-a"])) => {
				Some("Close the other windows?".to_owned())
			}
			Action::Ending(written) => Some(format!("{written}?")),
			Action::Respawn(_) => Some("Start again what runs in this pane? What runs there now ends.".to_owned()),
			_ => None,
		}
	}
}

impl Needs {
	/// Why, in the user's words.
	pub fn reason(self) -> &'static str {
		match self {
			Needs::Shown => "tmux shows it on a screen of its own.",
			Needs::ClosesUnseen => "It closes windows that are not open here.",
		}
	}
}

/// What a key bound to `written` does. Home's own kinds only in the exact forms understood whole; a list of commands
/// runs as written, unless tmux would show one of them on a client of its own.
pub fn action(written: &str) -> Action {
	let Some(list) = command_list(written) else { return Action::NeedsTmux(Needs::Shown) };
	if let [only] = list.as_slice()
		&& let Some(own) = alone(only)
	{
		return own;
	}
	if list.iter().any(needs_tmux) {
		return Action::NeedsTmux(Needs::Shown);
	}
	if let [only] = list.as_slice() {
		let own = as_written(only, written);
		if !matches!(own, Action::Tmux(_)) {
			return own;
		}
	}
	// What ends something anywhere in it, in any of its commands or blocks, is asked about whole, as written.
	match reach(&list) {
		Some(Needs::ClosesUnseen) => Action::NeedsTmux(Needs::ClosesUnseen),
		Some(Needs::Shown) => Action::Ending(written.to_owned()),
		None => Action::Tmux(written.to_owned()),
	}
}

/// What the commands end, within their blocks too: windows no app has open (`ClosesUnseen`), or something an app asks
/// about first (`Shown`, as it shows the question); none for what ends nothing.
fn reach(commands: &[Written]) -> Option<Needs> {
	let mut found: Vec<Needs> = Vec::new();
	for command in commands {
		let flagged = |flag: char| command.args.iter().filter_map(word).any(|word| word.starts_with('-') && !word.starts_with("--") && word[1..].contains(flag));
		found.extend(match full_name(&command.name) {
			"kill-session" | "kill-server" | "unlink-window" => Some(Needs::ClosesUnseen),
			"kill-pane" | "kill-window" => Some(Needs::Shown),
			"respawn-pane" | "respawn-window" if flagged('k') || flagged('t') => Some(Needs::Shown),
			_ => None,
		});
		found.extend(command.args.iter().filter_map(|arg| if let Argument::Block(block) = arg { reach(block) } else { None }));
	}
	if found.contains(&Needs::ClosesUnseen) { Some(Needs::ClosesUnseen) } else { found.first().copied() }
}

/// What Home does itself for `command` on its own, understood whole; none for what it leaves to tmux.
fn alone(command: &Written) -> Option<Action> {
	let args = &command.args;
	match full_name(&command.name) {
		"resize-pane" if exactly(args, &["-Z"]) => Some(Action::Zoom),
		"kill-pane" if args.is_empty() => Some(Action::ClosePane),
		"kill-window" if args.is_empty() => Some(Action::CloseWindow),
		"confirm-before" => confirmed(args),
		"command-prompt" => is_rename(args).then_some(Action::Rename),
		// The flags of tmux's choosers that only say what to show, which the sidebar has its own way of showing.
		"choose-tree" | "choose-session" | "choose-window" => args
			.iter()
			.all(|arg| word(arg).is_some_and(|word| word.len() > 1 && word.starts_with('-') && word[1..].chars().all(|char| "ZswNrG".contains(char))))
			.then_some(Action::Find),
		"detach-client" if args.is_empty() => Some(Action::Sidebar),
		"list-keys" if exactly(args, &["-N"]) => Some(Action::Keys),
		"copy-mode" if args.is_empty() || exactly(args, &["-u"]) => Some(Action::CopyMode),
		"next-window" if args.is_empty() => Some(Action::Window(WindowStep::Next)),
		"previous-window" if args.is_empty() => Some(Action::Window(WindowStep::Previous)),
		"last-window" if args.is_empty() => Some(Action::Window(WindowStep::Last)),
		"select-window" => match args.as_slice() {
			[Argument::Word(flag), Argument::Word(target)] if flag == "-t" => target
				.strip_prefix(":=")
				.filter(|number| !number.is_empty() && number.chars().all(|char| char.is_ascii_digit()))
				.and_then(|number| number.parse().ok())
				.map(|number| Action::Window(WindowStep::Number(number))),
			_ => None,
		},
		_ => None,
	}
}

/// The commands of a word or a block.
fn commands_of(argument: &Argument) -> Option<Vec<Written>> {
	match argument {
		Argument::Word(word) => command_list(word),
		Argument::Block(block) => Some(block.clone()),
	}
}

/// A command `confirm-before` asks about, given as a word or a block: what is asked about by the client itself, if it is
/// a plain close.
fn confirmed(args: &[Argument]) -> Option<Action> {
	let rest = if args.first().and_then(word) == Some("-p") { args.get(2..)? } else { args };
	let [inner] = rest else { return None };
	let list = commands_of(inner)?;
	let [only] = list.as_slice() else { return None };
	alone(only).filter(|action| matches!(action, Action::ClosePane | Action::CloseWindow))
}

/// Whether `args` of `command-prompt` ask for the window's name and rename it with it, and nothing else.
fn is_rename(args: &[Argument]) -> bool {
	let prompt = if args.first().and_then(word) == Some("-p") { args.get(2..).unwrap_or_default() } else { args };
	let [flag, name, template] = prompt else { return false };
	if word(flag) != Some("-I") || word(name) != Some("#W") {
		return false;
	}
	matches!(commands_of(template).as_deref(), Some([only]) if full_name(&only.name) == "rename-window" && (exactly(&only.args, &["%%"]) || exactly(&only.args, &["--", "%%"])))
}

/// Whether `command`, or one within its blocks, is one tmux shows on a client of its own.
fn needs_tmux(command: &Written) -> bool {
	const SHOWN: [&str; 14] = [
		"confirm-before",
		"command-prompt",
		"display-menu",
		"display-popup",
		"display-panes",
		"choose-buffer",
		"choose-client",
		"choose-tree",
		"choose-session",
		"choose-window",
		"customize-mode",
		"copy-mode",
		"clock-mode",
		"find-window",
	];
	SHOWN.contains(&full_name(&command.name))
		|| command.args.iter().any(|arg| matches!(arg, Argument::Block(block) if block.iter().any(needs_tmux)))
}

/// One command Home runs as written, as an app does it: what it opens, goes to, sends or asks about itself.
fn as_written(command: &Written, written: &str) -> Action {
	let args = &command.args;
	let has = |flag: char| args.iter().filter_map(word).any(|word| word.starts_with('-') && !word.starts_with("--") && word[1..].contains(flag));
	match full_name(&command.name) {
		"new-window" => Action::NewWindow(written.to_owned()),
		"select-pane" => {
			let step = match args.iter().map(word).collect::<Option<Vec<_>>>().as_deref() {
				Some(["-L"]) => PaneStep::Side(Side::Left),
				Some(["-R"]) => PaneStep::Side(Side::Right),
				Some(["-U"]) => PaneStep::Side(Side::Up),
				Some(["-D"]) => PaneStep::Side(Side::Down),
				Some(["-t", ":.+"]) => PaneStep::Next,
				Some(["-t", ":.-"]) => PaneStep::Previous,
				_ => return Action::Tmux(written.to_owned()),
			};
			Action::Pane(step)
		}
		"last-pane" if args.is_empty() => Action::Pane(PaneStep::Last),
		"kill-pane" if exactly(args, &["-a"]) => Action::CloseOthers,
		"kill-pane" | "kill-window" => Action::Ending(written.to_owned()),
		// The pane it was typed in, started again: what targets another, or the whole window, is asked about as written.
		"respawn-pane" if has('k') && !has('t') => Action::Respawn(written.to_owned()),
		"kill-session" | "kill-server" | "unlink-window" => Action::NeedsTmux(Needs::ClosesUnseen),
		"send-prefix" if args.is_empty() => Action::SendPrefix,
		_ => Action::Tmux(written.to_owned()),
	}
}

/// What the panel of keys says a command does, in a few words; none for one it leaves out.
pub fn describe(written: &str) -> Option<&'static str> {
	let action = action(written);
	match action {
		Action::Zoom => return Some("only this pane"),
		Action::ClosePane => return Some("close the pane"),
		Action::CloseWindow => return Some("close the window"),
		Action::Rename => return Some("rename"),
		Action::Window(WindowStep::Number(_)) => return Some("window by number"),
		Action::Window(WindowStep::Last) => return Some("last window"),
		Action::Window(_) => return Some("next, previous"),
		Action::Keys => return Some("all keys"),
		Action::CopyMode => return Some("scroll and copy"),
		_ => {}
	}
	let list = command_list(written)?;
	let [first] = list.as_slice() else { return None };
	let name = full_name(&first.name);
	if matches!(action, Action::Find | Action::Sidebar) {
		return Some(if name == "detach-client" { "back to the list" } else { "the sidebar" });
	}
	match name {
		"split-window" => Some(if first.args.iter().any(|arg| word(arg) == Some("-h")) { "split side by side" } else { "split below" }),
		"select-pane" if exactly(&first.args, &["-t", ":.+"]) => Some("next pane"),
		"new-window" => Some("new window"),
		_ if action == Action::NeedsTmux(Needs::Shown) => None,
		"select-pane" => Some("go to a pane"),
		"last-pane" => Some("last pane"),
		"send-prefix" => Some("the prefix itself"),
		"next-layout" => Some("next layout"),
		"swap-pane" => Some("swap panes"),
		"break-pane" => Some("pane to a window"),
		"rotate-window" => Some("rotate panes"),
		"paste-buffer" => Some("paste"),
		_ => None,
	}
}

/// The keys of the table as the panel lists them: with their command's words, those of the same words together in the
/// table's order, digits as `0…9` where there are more than two. With `all`, every key, its command's words or its first
/// word. How many keys share a line is the client's, by its room.
pub fn panel(bindings: &Bindings, all: bool) -> Vec<(Vec<String>, String)> {
	let mut by_words: Vec<(String, Vec<String>)> = Vec::new();
	for binding in &bindings.keys {
		let words = describe(&binding.command).map(str::to_owned).or_else(|| all.then(|| binding.command.split_whitespace().next().unwrap_or_default().to_owned()));
		let Some(words) = words else { continue };
		let key = plain_key(&binding.key).to_owned();
		match by_words.iter_mut().find(|(known, _)| *known == words) {
			Some((_, keys)) => keys.push(key),
			None => by_words.push((words, vec![key])),
		}
	}
	let is_digit = |key: &&String| key.len() == 1 && key.chars().all(|char| char.is_ascii_digit());
	by_words
		.into_iter()
		.map(|(words, named)| {
			let digits: Vec<&String> = named.iter().filter(is_digit).collect();
			let mut keys: Vec<String> = match digits.as_slice() {
				[first, .., last] if digits.len() > 2 => vec![format!("{first}…{last}")],
				_ => digits.iter().map(|key| (*key).clone()).collect(),
			};
			keys.extend(named.iter().filter(|key| !is_digit(key)).cloned());
			(keys, words)
		})
		.collect()
}

// MARK: The prefix

/// What a key typed in a terminal is, read through the prefix and its table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Took {
	/// Not for the keys: it goes to the program.
	Program,
	/// The prefix: the next key is one of its table.
	Prefix,
	/// A key of the table, after the prefix or repeating: what it does.
	Act(Action),
	/// After the prefix, a key the table binds to nothing; `prefix` says it was the prefix again.
	Unbound { prefix: bool },
	/// Escape after the prefix, bound to nothing: the prefix is let go.
	LetGo,
}

/// The prefix as tmux reads it: the prefix, then a key of its table; a key bound with `-r` works again without the prefix
/// for `repeat_time` after it. It keeps no clock: each key comes with the time it was typed, in ms.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Latch {
	state: State,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum State {
	#[default]
	Idle,
	Prefixed,
	/// Keys bound with `-r` work without the prefix until then.
	Repeating { until: u64 },
}

impl Latch {
	/// The key `key`, as tmux names it, typed at `now`.
	pub fn take(&mut self, bindings: &Bindings, key: &str, now: u64) -> Took {
		match self.state {
			State::Idle => {
				if !bindings.is_prefix(key) {
					return Took::Program;
				}
				self.state = State::Prefixed;
				Took::Prefix
			}
			State::Prefixed => {
				self.state = State::Idle;
				let Some(binding) = bindings.find(key) else {
					return if key == "Escape" { Took::LetGo } else { Took::Unbound { prefix: bindings.is_prefix(key) } };
				};
				if binding.repeat {
					self.state = State::Repeating { until: now + bindings.repeat_time };
				}
				Took::Act(action(&binding.command))
			}
			State::Repeating { until } => match bindings.find(key).filter(|binding| binding.repeat && now < until) {
				Some(binding) => {
					self.state = State::Repeating { until: now + bindings.repeat_time };
					Took::Act(action(&binding.command))
				}
				None => {
					self.state = State::Idle;
					self.take(bindings, key, now)
				}
			},
		}
	}

	/// The prefix typed, and what was repeating, are let go: another terminal shows, or its keys are read anew.
	pub fn cancel(&mut self) {
		self.state = State::Idle;
	}

	pub fn is_prefixed(&self) -> bool {
		self.state == State::Prefixed
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn bindings() -> Bindings {
		serde_json::from_str(r#"{"prefix":"C-a","prefix2":"C-b","repeatTime":500,"keys":[{"key":"\\\"","command":"split-window","repeat":false},{"key":"Up","command":"select-pane -U","repeat":true},{"key":"?","command":"list-keys -N"}]}"#).expect("bindings")
	}

	/// Home's own kinds, only in the exact forms it understands whole; tmux's runs as written, never Home's question.
	#[test]
	fn a_key_does_what_its_command_says() {
		let run = |written: &str| Action::Tmux(written.to_owned());
		for (written, action) in [
			("split-window -h", run("split-window -h")),
			("splitw -v -c '#{pane_current_path}'", run("splitw -v -c '#{pane_current_path}'")),
			("break-pane", run("break-pane")),
			("split-window -h \\; select-layout even-horizontal", run("split-window -h \\; select-layout even-horizontal")),
			("resize-pane -Z", Action::Zoom),
			("resize-pane -Z -t :.1", run("resize-pane -Z -t :.1")),
			(r#"confirm-before -p "kill-pane #P? (y/n)" kill-pane"#, Action::ClosePane),
			(r#"confirm-before -p "kill-window #W? (y/n)" kill-window"#, Action::CloseWindow),
			("kill-pane", Action::ClosePane),
			(r#"confirm-before -p "kill all? (y/n)" "kill-pane -a""#, Action::NeedsTmux(Needs::Shown)),
			(r##"command-prompt -I "#W" { rename-window -- "%%" }"##, Action::Rename),
			(r##"command-prompt -I "#W" { rename-window "%%" }"##, Action::Rename),
			(r##"command-prompt -I "#S" { rename-session -- "%%" }"##, Action::NeedsTmux(Needs::Shown)),
			// The prompt's text is no command.
			(r#"command-prompt -p "kill-pane?" { send-keys "%%" }"#, Action::NeedsTmux(Needs::Shown)),
			("next-window", Action::Window(WindowStep::Next)),
			("next-window -a", run("next-window -a")),
			("previous-window", Action::Window(WindowStep::Previous)),
			("last-window", Action::Window(WindowStep::Last)),
			("select-window -t :=3", Action::Window(WindowStep::Number(3))),
			("select-window -t :3", run("select-window -t :3")),
			("select-window -t logs", run("select-window -t logs")),
			("choose-tree -Zs", Action::Find),
			("choose-tree -Zw -F '#{window_name}'", Action::NeedsTmux(Needs::Shown)),
			("detach-client", Action::Sidebar),
			("list-keys -N", Action::Keys),
			("copy-mode", Action::CopyMode),
			("copy-mode -u", Action::CopyMode),
			("copy-mode -e", Action::NeedsTmux(Needs::Shown)),
			("split-window -h \\; display-menu -T x a a { send-keys a }", Action::NeedsTmux(Needs::Shown)),
			("display-popup", Action::NeedsTmux(Needs::Shown)),
			("split-window {", Action::NeedsTmux(Needs::Shown)),
		] {
			assert_eq!(super::action(written), action, "{written}");
		}
	}

	/// What Home runs as written, an app opens, goes to, sends, or asks about first.
	#[test]
	fn an_app_does_more_of_what_home_runs_as_written() {
		assert_eq!(action("new-window"), Action::NewWindow("new-window".into()));
		assert_eq!(action(r#"neww -c "$HOME""#), Action::NewWindow(r#"neww -c "$HOME""#.into()));
		assert_eq!(action("send-prefix"), Action::SendPrefix);
		assert_eq!(action("send-prefix -2"), Action::Tmux("send-prefix -2".into()));
		assert_eq!(action("select-pane -t :.+"), Action::Pane(PaneStep::Next));
		assert_eq!(action("select-pane -t :.-"), Action::Pane(PaneStep::Previous));
		assert_eq!(action("select-pane -U"), Action::Pane(PaneStep::Side(Side::Up)));
		assert_eq!(action("select-pane -L -Z"), Action::Tmux("select-pane -L -Z".into()));
		assert_eq!(action("last-pane"), Action::Pane(PaneStep::Last));
		assert_eq!(action("kill-pane -a"), Action::CloseOthers);
		assert_eq!(action("kill-pane -t :.0"), Action::Ending("kill-pane -t :.0".into()));
		assert_eq!(action("kill-window -a").question().as_deref(), Some("Close the other windows?"));
		assert_eq!(action("kill-pane -t :.0").question().as_deref(), Some("kill-pane -t :.0?"));
		assert_eq!(action("respawn-pane -k"), Action::Respawn("respawn-pane -k".into()));
		assert_eq!(action("respawn-pane"), Action::Tmux("respawn-pane".into()));
		// What reaches beyond the pane is asked about as written, and the question names it so.
		assert_eq!(action("respawnw -k"), Action::Ending("respawnw -k".into()));
		assert_eq!(action("respawn-pane -k -t :.1").question().as_deref(), Some("respawn-pane -k -t :.1?"));
		assert_eq!(action("respawn-pane -t :.1"), Action::Ending("respawn-pane -t :.1".into()));
		// One command of several that ends something: the whole is asked about.
		assert_eq!(action(r"kill-pane \; select-layout tiled"), Action::Ending(r"kill-pane \; select-layout tiled".into()));
		assert_eq!(action(r"split-window \; respawn-pane -k"), Action::Ending(r"split-window \; respawn-pane -k".into()));
		assert_eq!(action("if-shell true { kill-pane }"), Action::Ending("if-shell true { kill-pane }".into()));
		assert_eq!(action(r"kill-pane \; kill-session"), Action::NeedsTmux(Needs::ClosesUnseen));
		assert_eq!(action(r"split-window \; select-layout tiled"), Action::Tmux(r"split-window \; select-layout tiled".into()));
		assert_eq!(action("kill-session"), Action::NeedsTmux(Needs::ClosesUnseen));
		assert_eq!(action("command-prompt"), Action::NeedsTmux(Needs::Shown));
		assert_eq!(bindings().all_keys(), Some("?"));
	}

	#[test]
	fn the_panel_says_in_a_few_words_what_a_command_does() {
		assert_eq!(describe("split-window -h"), Some("split side by side"));
		assert_eq!(describe(r##"split-window -c "#{pane_current_path}""##), Some("split below"));
		assert_eq!(describe("next-window"), Some("next, previous"));
		assert_eq!(describe("select-pane -t :.+"), Some("next pane"));
		assert_eq!(describe("select-pane -L"), Some("go to a pane"));
		assert_eq!(describe("detach-client"), Some("back to the list"));
		assert_eq!(describe("choose-tree -Zw"), Some("the sidebar"));
		assert_eq!(describe("new-window"), Some("new window"));
		assert_eq!(describe("display-panes"), None);
		assert_eq!(describe("kill-session"), None);
	}

	#[test]
	fn the_panel_lists_keys_of_the_same_words_together() {
		let defaults: Bindings = serde_json::from_str(
			r#"{"prefix":"C-b","keys":[
			{"key":"c","command":"new-window"},{"key":"Left","command":"select-pane -L"},{"key":"Up","command":"select-pane -U"},
			{"key":"n","command":"next-window"},{"key":"M-n","command":"next-window -a"},{"key":"p","command":"previous-window"},
			{"key":"0","command":"select-window -t :=0"},{"key":"1","command":"select-window -t :=1"},{"key":"9","command":"select-window -t :=9"}]}"#,
		)
		.expect("bindings");
		let shown = |all| panel(&defaults, all).into_iter().map(|(keys, words)| (keys.join(" "), words)).collect::<Vec<_>>();
		assert_eq!(
			shown(false),
			[("c".into(), "new window".into()), ("Left Up".into(), "go to a pane".into()), ("n p".into(), "next, previous".into()), ("0…9".into(), "window by number".into())]
		);
		assert!(shown(true).contains(&("M-n".into(), "next-window".into())));
	}

	#[test]
	fn reads_commands_as_list_keys_writes_them() {
		let written = r#"split-window -h \; display-message "a;b" \;\; send-keys "x \; y""#;
		let list = command_list(written).expect("commands");
		assert_eq!(list.iter().map(|command| command.name.as_str()).collect::<Vec<_>>(), ["split-window", "display-message", "send-keys"]);
		assert_eq!(list[1].args, [Argument::Word("a;b".into())]);
		// A line a group, as tmux sources them: an error ends no more than its own.
		assert_eq!(command_groups(written), Some(vec![r#"split-window -h ; display-message "a;b""#.to_owned(), r#"send-keys "x \; y""#.to_owned()]));
		let block = r##"command-prompt -I "#W" { rename-window -- "%%" }"##;
		assert_eq!(
			command_list(block).expect("a block")[0].args.last(),
			Some(&Argument::Block(vec![Written { name: "rename-window".into(), args: vec![Argument::Word("--".into()), Argument::Word("%%".into())], text: r#"rename-window -- "%%""#.into(), group: 0 }]))
		);
		assert_eq!(command_groups(block), Some(vec![block.to_owned()]));
		assert_eq!(command_list("split-window {"), None);
		assert!(lays_out("split-window -h") && !lays_out("split-window \\; kill-pane") && !lays_out("new-window"));
	}

	/// A window made by one command alone is made with the session's current window left as it is, naming it.
	#[test]
	fn makes_a_window_beside_the_current_one() {
		assert_eq!(detached_making(r#"new-window -c "$HOME""#, "made #{window_id}").as_deref(), Some(r#"new-window -d -P -F 'made #{window_id}' -c "$HOME""#));
		assert_eq!(detached_making("break-pane", "made").as_deref(), Some("break-pane -d -P -F 'made'"));
		assert_eq!(detached_making("new-window -d", "made"), None);
		assert_eq!(detached_making("new-window -P -F x", "made"), None);
		assert_eq!(detached_making(r"new-window \; split-window", "made"), None);
		assert_eq!(detached_making("split-window", "made"), None);
	}

	#[test]
	fn reads_the_prefix_table_as_list_keys_prints_it() {
		let table = key_table([
			r#"bind-key    -T prefix       \"                 split-window"#,
			r#"bind-key -r -T prefix       Up               select-pane -U"#,
			"bind-key    -T prefix       c                new-window",
			"bind-key    -T prefix       c                new-window -a",
			"set -g mouse on",
		]);
		assert_eq!(
			table,
			[
				Binding { key: "\"".into(), command: "split-window".into(), repeat: false },
				Binding { key: "Up".into(), command: "select-pane -U".into(), repeat: true },
				Binding { key: "c".into(), command: "new-window -a".into(), repeat: false },
			]
		);
	}

	/// The prefix, then a key of its table; one bound with `-r` again without the prefix, within the repeat time.
	#[test]
	fn the_prefix_takes_the_next_key_and_repeats_what_may() {
		let (bindings, mut latch) = (bindings(), Latch::default());
		assert_eq!(latch.take(&bindings, "x", 0), Took::Program);
		assert_eq!(latch.take(&bindings, "C-b", 0), Took::Prefix);
		assert!(latch.is_prefixed());
		assert_eq!(latch.take(&bindings, "Up", 10), Took::Act(Action::Pane(PaneStep::Side(Side::Up))));
		assert_eq!(latch.take(&bindings, "Up", 400), Took::Act(Action::Pane(PaneStep::Side(Side::Up))), "repeats within the time");
		assert_eq!(latch.take(&bindings, "Up", 1000), Took::Program, "too late: for the program");
		assert_eq!(latch.take(&bindings, "C-a", 1000), Took::Prefix);
		assert_eq!(latch.take(&bindings, "Up", 1010), Took::Act(Action::Pane(PaneStep::Side(Side::Up))));
		// A key that does not repeat ends the repeating, and is read anew: the prefix is the prefix again.
		assert_eq!(latch.take(&bindings, "C-b", 1100), Took::Prefix);
		assert_eq!(latch.take(&bindings, "C-b", 1110), Took::Unbound { prefix: true });
		assert_eq!(latch.take(&bindings, "C-b", 1120), Took::Prefix);
		assert_eq!(latch.take(&bindings, "Escape", 1130), Took::LetGo);
		assert_eq!(latch.take(&bindings, "C-b", 1140), Took::Prefix);
		assert_eq!(latch.take(&bindings, "z", 1150), Took::Unbound { prefix: false });
		assert_eq!(latch.take(&bindings, "C-b", 1160), Took::Prefix);
		latch.cancel();
		assert_eq!(latch.take(&bindings, "\"", 1170), Took::Program);
	}
}
