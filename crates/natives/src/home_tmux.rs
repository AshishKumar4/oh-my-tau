//! tmux's layouts and the user's tmux keys as Home reads them, by the core the omoi apps share: one rule for every
//! client.

use napi_derive::napi;
use omoi_core::keys::{self, Action, Needs, WindowStep};
use omoi_core::layout::{self, Holds};

/// A cell of a window's layout: a pane (`pane`), or cells side by side (`across`) or one above another (`down`).
#[napi(object)]
pub struct TmuxCell {
	/// `pane`, `across` or `down`.
	pub kind:    String,
	/// The number of the pane, as in `%3`.
	pub pane:    Option<u32>,
	pub left:    u32,
	pub top:     u32,
	pub columns: u32,
	pub rows:    u32,
	pub cells:   Option<Vec<TmuxCell>>,
}

fn cells(count: usize) -> u32 {
	u32::try_from(count).expect("a layout of fewer cells than u32 holds")
}

fn cell_of(cell: layout::Cell) -> TmuxCell {
	let (kind, pane, cells_in) = match cell.holds {
		Holds::Pane(pane) => ("pane", Some(pane), None),
		Holds::Across(inner) => ("across", None, Some(inner)),
		Holds::Down(inner) => ("down", None, Some(inner)),
	};
	TmuxCell {
		kind: kind.to_owned(),
		pane,
		left: cells(cell.x),
		top: cells(cell.y),
		columns: cells(cell.columns),
		rows: cells(cell.rows),
		cells: cells_in.map(|inner| inner.into_iter().map(cell_of).collect()),
	}
}

/// The cells of `#{window_layout}`; none for what is no layout.
#[napi(js_name = "tmuxLayout")]
pub fn tmux_layout(layout: String) -> Option<TmuxCell> {
	layout::parse(&layout).map(cell_of)
}

/// What Home does for a key bound to a command.
#[napi(object)]
pub struct TmuxKeyAction {
	/// `run`, `zoom`, `sidebar`, `rename`, `kill`, `window`, `keys`, `copy` or `needsTmux`.
	pub kind:    String,
	/// What runs as written, or needs tmux.
	pub written: Option<String>,
	/// For `kill`: `pane` or `window`.
	pub what:    Option<String>,
	/// For `window`: `next`, `previous` or `last`, else `number`.
	pub which:   Option<String>,
	pub number:  Option<i64>,
}

fn home_action(kind: &str, written: Option<&str>) -> TmuxKeyAction {
	TmuxKeyAction { kind: kind.to_owned(), written: written.map(str::to_owned), what: None, which: None, number: None }
}

/// What Home does for a key bound to `written`: what it does itself, or runs in tmux as written. What an app opens,
/// goes to, sends or asks about first, Home runs as written; what closes windows no app has open, Home, which has them
/// all, runs too.
#[napi(js_name = "tmuxKeyAction")]
pub fn tmux_key_action(written: String) -> TmuxKeyAction {
	match keys::action(&written) {
		Action::Tmux(_)
		| Action::NewWindow(_)
		| Action::Pane(_)
		| Action::CloseOthers
		| Action::Ending(_)
		| Action::Respawn(_)
		| Action::SendPrefix
		| Action::NeedsTmux(Needs::ClosesUnseen) => home_action("run", Some(&written)),
		Action::NeedsTmux(Needs::Shown) => home_action("needsTmux", Some(&written)),
		Action::Zoom => home_action("zoom", None),
		Action::Find | Action::Sidebar => home_action("sidebar", None),
		Action::Rename => home_action("rename", None),
		Action::ClosePane => TmuxKeyAction { what: Some("pane".to_owned()), ..home_action("kill", None) },
		Action::CloseWindow => TmuxKeyAction { what: Some("window".to_owned()), ..home_action("kill", None) },
		Action::Window(step) => {
			let (which, number) = match step {
				WindowStep::Next => ("next", None),
				WindowStep::Previous => ("previous", None),
				WindowStep::Last => ("last", None),
				WindowStep::Number(number) => ("number", Some(number)),
			};
			TmuxKeyAction { which: Some(which.to_owned()), number, ..home_action("window", None) }
		}
		Action::Keys => home_action("keys", None),
		Action::CopyMode => home_action("copy", None),
	}
}

/// What the panel of keys says a command does, in a few words; none for one it leaves out.
#[napi(js_name = "tmuxKeyWords")]
pub fn tmux_key_words(written: String) -> Option<String> {
	keys::describe(&written).map(str::to_owned)
}

/// A key of the prefix table and what it runs, as `list-keys` writes it.
#[napi(object)]
pub struct TmuxBinding {
	pub key:     String,
	pub command: String,
	pub repeat:  bool,
}

/// The prefix table as `list-keys -T prefix` prints it, a line each, in its order; a key listed again as the later line
/// binds it.
#[napi(js_name = "tmuxKeyTable")]
pub fn tmux_key_table(lines: Vec<String>) -> Vec<TmuxBinding> {
	keys::key_table(lines.iter().map(String::as_str))
		.into_iter()
		.map(|binding| TmuxBinding { key: binding.key, command: binding.command, repeat: binding.repeat })
		.collect()
}

/// Commands as `list-keys` writes them, as lines of a file tmux sources: a line a group; none for what tmux would not
/// have written.
#[napi(js_name = "tmuxCommandGroups")]
pub fn tmux_command_groups(written: String) -> Option<Vec<String>> {
	keys::command_groups(&written)
}

/// Whether `written` is one command that lays out the panes as Home knows it to.
#[napi(js_name = "tmuxLaysOut")]
pub fn tmux_lays_out(written: String) -> bool {
	keys::lays_out(&written)
}

/// `written` when it is one command that makes a window, as tmux runs it with the session's current window left as it
/// is and naming the window it made by `format`; none for any other.
#[napi(js_name = "tmuxDetachedMaking")]
pub fn tmux_detached_making(written: String, format: String) -> Option<String> {
	keys::detached_making(&written, &format)
}
