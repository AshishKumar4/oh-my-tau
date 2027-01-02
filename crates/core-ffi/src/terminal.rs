//! Terminals as the apps show them: where tmux lays out the panes of a window.

use omoi_core::echo::{Echo, Seen};
use omoi_core::layout::{self, Side};

/// Where tmux puts each pane of a window, in cells.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct LaidOut {
	pub columns: i64,
	pub rows: i64,
	/// In tmux's order of the window's panes.
	pub panes: Vec<PanePlace>,
}

/// One pane's place in its window; panes are one cell apart, where tmux draws its border.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct PanePlace {
	/// The number of the pane, as in `%3`.
	pub pane: u32,
	pub x: i64,
	pub y: i64,
	pub columns: i64,
	pub rows: i64,
}

/// A way out of a pane, to the pane beside it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum PaneSide {
	Left,
	Right,
	Up,
	Down,
}

impl From<PaneSide> for Side {
	fn from(side: PaneSide) -> Self {
		match side {
			PaneSide::Left => Self::Left,
			PaneSide::Right => Self::Right,
			PaneSide::Up => Self::Up,
			PaneSide::Down => Self::Down,
		}
	}
}

impl From<Side> for PaneSide {
	fn from(side: Side) -> Self {
		match side {
			Side::Left => Self::Left,
			Side::Right => Self::Right,
			Side::Up => Self::Up,
			Side::Down => Self::Down,
		}
	}
}

fn cells(count: usize) -> i64 {
	i64::try_from(count).expect("a layout of fewer cells than i64 holds")
}

/// The panes of `#{window_layout}`, such as `b25d,80x24,0,0{40x24,0,0,1,39x24,41,0,2}`; none for what is no layout.
#[uniffi::export]
pub fn tmux_layout(text: String) -> Option<LaidOut> {
	let ((columns, rows), panes) = layout::panes(&text)?;
	let panes = panes.into_iter().map(|place| PanePlace { pane: place.pane, x: cells(place.x), y: cells(place.y), columns: cells(place.columns), rows: cells(place.rows) }).collect();
	Some(LaidOut { columns: cells(columns), rows: cells(rows), panes })
}

/// The number of a pane id such as `default.4242@3%7`.
#[uniffi::export]
pub fn pane_number(id: String) -> Option<u32> {
	layout::pane_number(&id)
}

/// The pane on that side of `id` among `ids` in the window laid out so, as tmux goes there: across the border, or round
/// from the edge of the window.
#[uniffi::export]
pub fn pane_beside(layout: String, id: String, among: Vec<String>, side: PaneSide) -> Option<String> {
	layout::beside(&layout, &id, among.iter().map(String::as_str), side.into()).map(str::to_owned)
}

/// The first cell a room of `room` cells shows of a window of `whole`, along one side, the pane with the keyboard from
/// `pane_from` to before `pane_to` and its cursor at `cursor`: what shows from `shown` now stays while it may.
#[uniffi::export]
pub fn shown_from(shown: i64, room: i64, whole: i64, pane_from: i64, pane_to: i64, cursor: Option<i64>) -> i64 {
	layout::shown(shown, room, whole, pane_from..pane_to, cursor)
}

// MARK: Keys

use std::sync::{Arc, Mutex};

use omoi_core::keys::{self, Action, Latch, PaneStep, Took, WindowStep};

/// Another window of the same tmux session, by the app's own looking.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum KeyWindow {
	Next,
	Previous,
	/// The last one gone into.
	Last,
	/// By its number in the tmux session.
	Number(i64),
}

/// Another pane of the window, as the app shows them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum KeyPane {
	Next,
	Previous,
	/// The one that had the keys before.
	Last,
	Side(PaneSide),
}

/// What a key bound to a command does in an app; see `omoi_core::keys::Action`.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum KeyAction {
	/// tmux runs it as written, on the pane the key was typed in.
	Tmux(String),
	/// tmux makes a window with the user's own arguments; the app opens it then.
	NewWindow(String),
	Window(KeyWindow),
	Pane(KeyPane),
	Zoom,
	/// tmux's choosers, which the app's own finding takes the place of.
	Find,
	/// Leaving, in place of detaching.
	Sidebar,
	Rename,
	ClosePane,
	CloseWindow,
	/// Every other pane of the window, after a question.
	CloseOthers,
	/// Something else a kill names, run as written after a question.
	Ending(String),
	/// What runs ends and starts again, after a question.
	Respawn(String),
	CopyMode,
	SendPrefix,
	/// The panel of all keys.
	Keys,
	/// Only tmux itself can do it, for this reason, in the user's words.
	NeedsTmux(String),
}

impl From<Action> for KeyAction {
	fn from(action: Action) -> Self {
		match action {
			Action::Tmux(written) => Self::Tmux(written),
			Action::NewWindow(written) => Self::NewWindow(written),
			Action::Window(step) => Self::Window(match step {
				WindowStep::Next => KeyWindow::Next,
				WindowStep::Previous => KeyWindow::Previous,
				WindowStep::Last => KeyWindow::Last,
				WindowStep::Number(number) => KeyWindow::Number(number),
			}),
			Action::Pane(step) => Self::Pane(match step {
				PaneStep::Next => KeyPane::Next,
				PaneStep::Previous => KeyPane::Previous,
				PaneStep::Last => KeyPane::Last,
				PaneStep::Side(side) => KeyPane::Side(side.into()),
			}),
			Action::Zoom => Self::Zoom,
			Action::Find => Self::Find,
			Action::Sidebar => Self::Sidebar,
			Action::Rename => Self::Rename,
			Action::ClosePane => Self::ClosePane,
			Action::CloseWindow => Self::CloseWindow,
			Action::CloseOthers => Self::CloseOthers,
			Action::Ending(written) => Self::Ending(written),
			Action::Respawn(written) => Self::Respawn(written),
			Action::CopyMode => Self::CopyMode,
			Action::SendPrefix => Self::SendPrefix,
			Action::Keys => Self::Keys,
			Action::NeedsTmux(needs) => Self::NeedsTmux(needs.reason().to_owned()),
		}
	}
}

/// What a key typed in a terminal is, read through the prefix and its table.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum KeyTook {
	/// Not for the keys: it goes to the program.
	Program,
	/// The prefix: the next key is one of its table.
	Prefix,
	/// A key of the table: what it does, and what the app asks before it, if it asks.
	Act { action: KeyAction, question: Option<String> },
	/// After the prefix, a key the table binds to nothing.
	Unbound,
	/// Escape after the prefix, bound to nothing: the prefix is let go.
	LetGo,
}

impl From<Took> for KeyTook {
	fn from(took: Took) -> Self {
		match took {
			Took::Program => Self::Program,
			Took::Prefix => Self::Prefix,
			Took::Act(action) => Self::Act { question: action.question(), action: action.into() },
			Took::Unbound { .. } => Self::Unbound,
			Took::LetGo => Self::LetGo,
		}
	}
}

/// The user's keys of a tmux server: its prefixes, how long a key bound with `-r` repeats, in ms, and its prefix table.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct TmuxBindings {
	pub prefix: String,
	pub prefix2: Option<String>,
	pub repeat_time: u64,
	pub keys: Vec<TmuxBinding>,
}

/// What a key of the prefix table runs, as `list-keys` writes it, and whether it repeats.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct TmuxBinding {
	pub key: String,
	pub command: String,
	pub repeat: bool,
}

impl From<TmuxBindings> for keys::Bindings {
	fn from(bindings: TmuxBindings) -> Self {
		let keys = bindings.keys.into_iter().map(|binding| keys::Binding { key: binding.key, command: binding.command, repeat: binding.repeat }).collect();
		Self { prefix: bindings.prefix, prefix2: bindings.prefix2, repeat_time: bindings.repeat_time, keys }
	}
}

/// What a key bound to `written` does, and what the app asks before it, if it asks.
#[uniffi::export]
pub fn key_action(written: String) -> KeyAction {
	keys::action(&written).into()
}

/// What an app asks before a key bound to `written` does it; none for what it asks in its own words, or does at once.
#[uniffi::export]
pub fn key_question(written: String) -> Option<String> {
	keys::action(&written).question()
}

/// What the panel of keys says a command does, in a few words; none for one it leaves out.
#[uniffi::export]
pub fn key_words(written: String) -> Option<String> {
	keys::describe(&written).map(str::to_owned)
}

/// The prefix of a terminal, as tmux reads it: the prefix, then a key of its table, and a key bound with `-r` again
/// without it for a while. It keeps no clock: each key comes with the time it was typed.
#[derive(uniffi::Object)]
pub struct PrefixLatch(Mutex<Latch>);

#[uniffi::export]
impl PrefixLatch {
	#[uniffi::constructor]
	pub fn new() -> Arc<Self> {
		Arc::new(Self(Mutex::new(Latch::default())))
	}

	/// The key `key`, as tmux names it, typed at `now_ms`, read through the keys `bindings`.
	pub fn take(&self, bindings: TmuxBindings, key: String, now_ms: u64) -> KeyTook {
		self.latch().take(&bindings.into(), &key, now_ms).into()
	}

	pub fn cancel(&self) {
		self.latch().cancel();
	}

	pub fn is_prefixed(&self) -> bool {
		self.latch().is_prefixed()
	}
}

impl PrefixLatch {
	fn latch(&self) -> std::sync::MutexGuard<'_, Latch> {
		self.0.lock().expect("a latch no call panicked in")
	}
}

/// The cursor as the computer told it last, on line `line`, and what each column of that line shows.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct SeenLine {
	pub line: i64,
	pub column: u32,
	pub is_visible: bool,
	pub columns: u32,
	/// A cell the program conceals has U+FFFC here, never its text.
	pub cells: Vec<String>,
}

/// What shows before the computer said so: `text` from `column` of `line` on, and the cursor in that line.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct AheadText {
	pub line: i64,
	pub column: u32,
	pub text: String,
	pub cursor: u32,
}

/// What the user types in one screen, shown before the computer's answer has it. It keeps no clock: each call comes with
/// the time in ms, of a clock that never goes back.
#[derive(uniffi::Object)]
pub struct TypedAhead(Mutex<Echo>);

#[uniffi::export]
impl TypedAhead {
	#[uniffi::constructor]
	pub fn new() -> Arc<Self> {
		Arc::new(Self(Mutex::new(Echo::default())))
	}

	/// One for another view of the same program: it knows its prompts, and nothing of what is on its way.
	pub fn again(&self) -> Arc<Self> {
		Arc::new(Self(Mutex::new(self.echo().again())))
	}

	/// Whether something typed waits for its picture.
	pub fn is_waiting(&self) -> bool {
		self.echo().is_waiting()
	}

	/// `text` was typed, as input `number`: they count up from 1 in each opening of the view.
	pub fn typed(&self, number: u64, text: String, now_ms: u64) {
		self.echo().typed(number, &text, now_ms);
	}

	/// The key that takes back the letter before the cursor.
	pub fn erased(&self, number: u64, now_ms: u64) {
		self.echo().erased(number, now_ms);
	}

	/// Anything else that went to the program.
	pub fn other(&self, number: u64, now_ms: u64) {
		self.echo().other(number, now_ms);
	}

	/// The computer told of the screen; `done`: this picture is complete up to that input.
	pub fn stepped(&self, seen: SeenLine, done: Option<u64>, now_ms: u64) {
		self.echo().stepped(seen.seen(), done, now_ms);
	}

	/// To be asked every now and then while something waits: what the program never showed ends.
	pub fn expire(&self, now_ms: u64) {
		self.echo().expire(now_ms);
	}

	pub fn ahead(&self) -> Option<AheadText> {
		let ahead = self.echo().ahead()?;
		Some(AheadText { line: ahead.line, column: column(ahead.column), text: ahead.text, cursor: column(ahead.cursor) })
	}

	/// The view was opened anew, on the same program.
	pub fn clear(&self) {
		self.echo().clear();
	}
}

impl TypedAhead {
	fn echo(&self) -> std::sync::MutexGuard<'_, Echo> {
		self.0.lock().expect("an echo no call panicked in")
	}
}

impl SeenLine {
	fn seen(&self) -> Seen<'_> {
		Seen { line: self.line, column: self.column as usize, is_visible: self.is_visible, columns: self.columns as usize, cells: &self.cells }
	}
}

fn column(column: usize) -> u32 {
	u32::try_from(column).expect("a screen of fewer columns than u32 holds")
}
