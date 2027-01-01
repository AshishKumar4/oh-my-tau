//! The core of the omoi apps as Swift sees it, made by `UniFFI`. A conversation takes the bytes of frames, answers and
//! what the user did, and gives back what changed and what to do: only owned values cross, and of a conversation that
//! is open only what changed. What the core keeps as it is crosses as its own type; what it keeps of its own (a message's
//! way, pictures shared as bytes) crosses as a record of what an app shows of it.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};

use omoi_core::conversation::{self, BlockKind, Failure, FrameError, InLine, Notice, Outcome, Reply, ReplyBlock, RunningTool};
use omoi_core::copy::{self, Found, Why};
use omoi_core::entry::{AgentRun, Block, Entry, Facts, Job, Message, NoticeFile, NoticeNote, Phase, Source, TodoTask};
use omoi_core::list::{Section, Sign};
use omoi_core::tally::{ChangedFile, Done, Tally};
use omp_rpc::{
	AgentMode, AgentModeApproval, ConfiguredThinkingLevel, RpcNotification, FollowAgent, FollowGoal, FollowModel, FollowPin, FollowRetry, FollowStatus, FollowTaken, FollowWaiting, FollowWaitingKind, GoalStatus,
	SubagentStatus, TodoItem, TodoPhase, TodoStatus, UsageLimitLowPriority, UsageLimitState, UsageLimitWrapUp,
};
use serde_json::{Map, Value};

uniffi::setup_scaffolding!();

#[cfg(test)]
mod any_text;
mod files;
mod look;
mod notes;
mod questions;
mod reading;
mod terminal;
mod usage;

use reading::{ReadRow, ReadTurn, TurnWork, WorkTally};

// MARK: What the core keeps, as it crosses

/// The arguments of a tool call: any JSON object, which crosses as its text.
type JsonObject = Map<String, Value>;

uniffi::custom_type!(JsonObject, String, {
	remote,
	lower: |object| Value::Object(object).to_string(),
	try_lift: |text| match serde_json::from_str(&text)? {
		Value::Object(object) => Ok(object),
		other => Err(uniffi::deps::anyhow::anyhow!("a JSON object, not {other}")),
	},
});

type EntryNotice = omoi_core::entry::Notice;
type FileEdit = omoi_core::entry::Change;
type QuestionAnswer = omoi_core::entry::Answer;

#[uniffi::remote(Record)]
pub struct Entry {
	pub kind: String,
	pub id: String,
	pub timestamp: Option<String>,
	pub message: Option<Message>,
	pub custom_type: Option<String>,
	pub content: Option<Vec<Block>>,
	pub notice: Option<EntryNotice>,
	pub summary: Option<String>,
	pub model: Option<String>,
	pub thinking_level: Option<String>,
	pub to: Option<String>,
	pub tally: Option<Tally>,
}

#[uniffi::remote(Record)]
pub struct Tally {
	pub id: String,
	pub done: Vec<Done>,
	pub failed: i64,
	pub changes: Vec<ChangedFile>,
	pub last: Option<String>,
	pub started_at: Option<f64>,
	pub ended_at: Option<f64>,
	pub cost: f64,
}

#[uniffi::remote(Record)]
pub struct Done {
	pub what: String,
	pub times: i64,
}

#[uniffi::remote(Record)]
pub struct ChangedFile {
	pub path: Option<String>,
	pub added: i64,
	pub removed: i64,
}

#[uniffi::remote(Record)]
pub struct Message {
	pub role: String,
	pub submission: Option<String>,
	pub content: Option<Vec<Block>>,
	pub stop_reason: Option<String>,
	pub error_message: Option<String>,
	pub tool_call_id: Option<String>,
	pub tool_name: Option<String>,
	pub is_error: Option<bool>,
	pub details: Option<Facts>,
	pub command: Option<String>,
	pub code: Option<String>,
	pub exit_code: Option<i64>,
	pub custom_type: Option<String>,
	pub display: Option<bool>,
	pub summary: Option<String>,
	pub cost: Option<f64>,
}

#[uniffi::remote(Record)]
pub struct Block {
	pub kind: String,
	pub text: Option<String>,
	pub tail: Option<String>,
	pub thinking: Option<String>,
	pub elided: Option<i64>,
	pub id: Option<String>,
	pub name: Option<String>,
	pub arguments: Option<JsonObject>,
	pub lines: Option<i64>,
	pub changes: Option<Vec<FileEdit>>,
	pub mime_type: Option<String>,
	pub data: Option<String>,
}

#[uniffi::remote(Record)]
pub struct EntryNotice {
	pub jobs: Option<Vec<Job>>,
	pub notes: Option<Vec<NoticeNote>>,
	pub files: Option<Vec<NoticeFile>>,
	pub from: Option<String>,
	pub to: Option<String>,
	pub message: Option<String>,
}

#[uniffi::remote(Record)]
pub struct NoticeNote {
	pub note: Option<String>,
	pub severity: Option<String>,
}

#[uniffi::remote(Record)]
pub struct NoticeFile {
	pub path: Option<String>,
	pub summary: Option<String>,
	pub errored: Option<bool>,
}

#[uniffi::remote(Record)]
pub struct FileEdit {
	pub path: Option<String>,
	pub diff: String,
	pub added: i64,
	pub removed: i64,
}

#[uniffi::remote(Record)]
pub struct Job {
	pub id: Option<String>,
	pub kind: Option<String>,
	pub status: Option<String>,
	pub label: Option<String>,
	pub intent: Option<String>,
	pub exit_code: Option<i64>,
	pub ms: Option<f64>,
	pub output: Option<String>,
}

#[uniffi::remote(Record)]
pub struct AgentRun {
	pub id: Option<String>,
	pub agent: Option<String>,
	pub task: Option<String>,
	pub status: Option<String>,
	pub tools: Option<i64>,
	pub ms: Option<f64>,
	pub cost: Option<f64>,
	pub output: Option<String>,
	pub error: Option<String>,
}

#[uniffi::remote(Record)]
pub struct Source {
	pub title: Option<String>,
	pub url: Option<String>,
}

#[uniffi::remote(Record)]
pub struct QuestionAnswer {
	pub question: Option<String>,
	pub answer: Option<String>,
}

#[uniffi::remote(Record)]
pub struct TodoTask {
	pub content: String,
	pub status: TodoStatus,
}

#[uniffi::remote(Record)]
pub struct Phase {
	pub name: Option<String>,
	pub tasks: Vec<TodoTask>,
}

#[uniffi::remote(Record)]
pub struct Facts {
	pub ms: Option<f64>,
	pub exit_code: Option<i64>,
	pub timed_out: Option<bool>,
	pub language: Option<String>,
	pub total_lines: Option<i64>,
	pub match_count: Option<i64>,
	pub job: Option<Job>,
	pub to: Option<String>,
	pub changes: Option<Vec<FileEdit>>,
	pub diff: Option<String>,
	pub added: Option<i64>,
	pub removed: Option<i64>,
	pub todos: Option<Vec<Phase>>,
	pub agents: Option<Vec<AgentRun>>,
	pub jobs: Option<Vec<Job>>,
	pub sources: Option<Vec<Source>>,
	pub answers: Option<Vec<QuestionAnswer>>,
}

#[uniffi::remote(Enum)]
pub enum BlockKind {
	Thinking,
	Text,
	Call,
}

#[uniffi::remote(Record)]
pub struct ReplyBlock {
	pub id: u32,
	pub kind: BlockKind,
	pub text: String,
	pub tool: Option<String>,
	pub intent: Option<String>,
	pub lines: i64,
	pub steps: u32,
}

#[uniffi::remote(Record)]
pub struct Reply {
	pub blocks: Vec<ReplyBlock>,
}

#[uniffi::remote(Record)]
pub struct RunningTool {
	pub output: String,
	pub done: bool,
	pub failed: bool,
}

#[uniffi::remote(Record)]
pub struct Notice {
	pub id: u64,
	pub is_problem: bool,
	pub text: String,
}

#[uniffi::remote(Enum)]
pub enum FollowWaitingKind {
	Steering,
	FollowUp,
}

#[uniffi::remote(Record)]
pub struct InLine {
	pub text: String,
	pub kind: FollowWaitingKind,
	pub message: Option<String>,
	pub editable: bool,
	pub can_take_back: bool,
}

#[uniffi::remote(Enum)]
pub enum Found {
	Nothing,
	Bytes(Vec<u8>),
	Unreadable,
}

#[uniffi::remote(Error)]
#[uniffi(flat_error)]
pub enum FrameError {
	NotJson(String),
	Malformed(String),
}

#[uniffi::remote(Enum)]
pub enum Outcome {
	Done(bool),
	Failed(String),
}

// MARK: What the session does now, as its status tells it

#[uniffi::remote(Record)]
pub struct FollowStatus {
	pub session_id: Option<String>,
	pub title: Option<String>,
	pub cwd: Option<String>,
	pub model: Option<FollowModel>,
	pub thinking_level: Option<ConfiguredThinkingLevel>,
	pub thinking_levels: Option<Vec<ConfiguredThinkingLevel>>,
	pub fast_mode: Option<bool>,
	pub working: Option<bool>,
	pub compacting: Option<bool>,
	pub context_window: Option<f64>,
	pub context_percent: Option<i64>,
	pub cache_hit_percent: Option<f64>,
	pub steering: Option<Vec<String>>,
	pub follow_up: Option<Vec<String>>,
	pub todos: Option<Vec<TodoPhase>>,
	pub goal: Option<FollowGoal>,
	pub agents: Option<Vec<FollowAgent>>,
	pub agents_gone: Option<Vec<String>>,
	pub jobs: Option<f64>,
	pub usage_limit: Option<UsageLimitState>,
	pub cost: Option<f64>,
	pub retry: Option<FollowRetry>,
	pub waiting: Option<Vec<FollowWaiting>>,
	pub taken: Option<Vec<FollowTaken>>,
	pub asking: Option<bool>,
	pub can: Option<Vec<String>>,
	pub mode: Option<AgentMode>,
	pub pins: Option<Vec<FollowPin>>,
	pub problem: Option<String>,
}

#[uniffi::remote(Record)]
pub struct AgentMode {
	pub approval: AgentModeApproval,
	pub plan: bool,
}

#[uniffi::remote(Enum)]
pub enum AgentModeApproval {
	Yolo,
	Ask,
}

#[uniffi::remote(Record)]
pub struct FollowModel {
	pub provider: String,
	pub id: String,
	pub name: String,
}

#[uniffi::remote(Enum)]
pub enum ConfiguredThinkingLevel {
	Auto,
	Inherit,
	Off,
	Minimal,
	Low,
	Medium,
	High,
	Xhigh,
	Max,
}

#[uniffi::remote(Record)]
pub struct TodoPhase {
	pub name: String,
	pub tasks: Vec<TodoItem>,
}

#[uniffi::remote(Record)]
pub struct TodoItem {
	pub content: String,
	pub status: TodoStatus,
	pub details: Option<String>,
	pub notes: Option<Vec<String>>,
}

#[uniffi::remote(Enum)]
pub enum TodoStatus {
	Pending,
	InProgress,
	Completed,
	Abandoned,
}

#[uniffi::remote(Record)]
pub struct FollowGoal {
	pub objective: String,
	pub status: GoalStatus,
}

#[uniffi::remote(Enum)]
pub enum GoalStatus {
	Active,
	Paused,
	BudgetLimited,
	Complete,
	Dropped,
}

#[uniffi::remote(Record)]
pub struct FollowAgent {
	pub id: String,
	pub name: String,
	pub status: SubagentStatus,
	pub task: Option<String>,
	pub doing: Option<String>,
	pub tool: Option<String>,
	pub call: Option<String>,
	pub model: Option<String>,
	pub started_at: Option<f64>,
	pub seconds: Option<i64>,
	pub cost: Option<f64>,
	pub tools: Option<i64>,
	pub context_percent: Option<i64>,
}

#[uniffi::remote(Enum)]
pub enum SubagentStatus {
	Pending,
	Running,
	Completed,
	Failed,
	Aborted,
}

#[uniffi::remote(Enum)]
pub enum UsageLimitState {
	LowPriority(UsageLimitLowPriority),
	WrapUp(UsageLimitWrapUp),
}

#[uniffi::remote(Record)]
pub struct UsageLimitLowPriority {
	pub resets_at_sec: f64,
	pub allowance_left_percent: Option<i64>,
}

#[uniffi::remote(Record)]
pub struct UsageLimitWrapUp {
	pub extra_usage: bool,
	pub resets_at_sec: Option<f64>,
}

#[uniffi::remote(Record)]
pub struct FollowRetry {
	pub attempt: i64,
	pub of: i64,
	pub at: f64,
	pub error: String,
}

#[uniffi::remote(Record)]
pub struct FollowPin {
	pub text: String,
	pub at: f64,
}

#[uniffi::remote(Record)]
pub struct FollowWaiting {
	pub text: String,
	pub kind: FollowWaitingKind,
	pub submission: Option<String>,
}

#[uniffi::remote(Record)]
pub struct FollowTaken {
	pub submission: String,
	pub text: String,
}

// MARK: What an app shows of the core's own state

/// A picture of a message: its bytes, which cross once.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct Picture {
	pub data: Vec<u8>,
	pub mime_type: String,
}

impl From<copy::Image> for Picture {
	fn from(image: copy::Image) -> Self {
		Self { data: image.data.to_vec(), mime_type: image.mime_type }
	}
}

impl From<Picture> for copy::Image {
	fn from(picture: Picture) -> Self {
		Self { data: picture.data.into(), mime_type: picture.mime_type }
	}
}

fn pictures(images: Vec<copy::Image>) -> Vec<Picture> {
	images.into_iter().map(Picture::from).collect()
}

/// New words for a waiting message, and pictures where they change: none keeps them, an empty list takes them away.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct Edit {
	/// This change, as the app named it when it asked for it.
	pub id: String,
	pub text: String,
	pub images: Option<Vec<Picture>>,
}

impl From<copy::Edit> for Edit {
	fn from(edit: copy::Edit) -> Self {
		Self { id: edit.id, text: edit.text, images: edit.images.map(pictures) }
	}
}

/// The words of a change that did not take, for the draft of its message's conversation.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct NotTaken {
	pub submission: String,
	pub edit: Edit,
	pub why: Why,
}

#[uniffi::remote(Enum)]
pub enum Why {
	Late,
	TakenBack,
}

impl From<copy::NotTaken> for NotTaken {
	fn from(change: copy::NotTaken) -> Self {
		Self { submission: change.submission, edit: change.edit.into(), why: change.why }
	}
}

/// A message of ours the conversation does not show yet, as an app shows it.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct Pending {
	/// Also its number for the computer.
	pub id: String,
	pub text: String,
	pub images: Vec<Picture>,
	/// It went out, and its answer did not come.
	pub sent: bool,
	/// The computer took it, and has not written it down yet.
	pub is_taken: bool,
	/// The owner decides whether it goes again: taken back at the terminal, or nothing tells whether it arrived.
	pub asks: bool,
	/// Of `asks`: it was taken back at the terminal.
	pub is_taken_back: bool,
	pub problem: Option<String>,
	/// A change of it whose outcome is not known yet.
	pub editing: Option<Edit>,
	/// Why it waits, after "Not sent yet:", while it does.
	pub waits: Option<String>,
	/// Of `waits`: only for its session to start, which is no problem.
	pub is_starting: bool,
	/// It can be changed where it stands, and taken back into the message field, now.
	pub editable: bool,
	pub can_take_back: bool,
}

impl From<conversation::Ours> for Pending {
	fn from(ours: conversation::Ours) -> Self {
		let message = ours.message;
		Self {
			editable: ours.editable,
			can_take_back: ours.can_take_back,
			asks: message.asks(),
			is_taken_back: message.taken_back,
			waits: message.waits.as_ref().map(copy::Waits::sentence),
			is_starting: message.waits == Some(copy::Waits::Starting),
			id: message.id,
			text: message.text,
			images: pictures(message.images),
			sent: message.sent,
			is_taken: message.taken,
			problem: message.problem,
			editing: message.editing.map(Edit::from),
		}
	}
}

/// Where the conversation stands, around its entries.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct ConversationState {
	pub session_id: Option<String>,
	pub is_current: bool,
	pub is_asking: bool,
	/// What shows is what is now, as far as the computer told.
	pub shows_now: bool,
	pub has_more: bool,
	pub has_ended: bool,
	pub held_messages: u64,
	/// Nothing is on its way out, and nothing waits to go: the app may close the session when it is not shown.
	pub is_settled: bool,
	/// The session's own process changes a waiting message, and takes one back, by its number: its `ready` says so.
	pub can_edit_waiting: bool,
	pub can_remove_waiting: bool,
	/// An unpin went out and neither the pins changed nor the session answered it: no other goes meanwhile.
	pub is_unpinning: bool,
	/// The agent was asked and has not begun to answer, and no step of its runs.
	pub is_thinking: bool,
	/// Our messages it has though the conversation does not show them yet, by number: they stand before its thinking,
	/// and the others after it.
	pub with_agent: Vec<String>,
}

impl From<conversation::State> for ConversationState {
	fn from(state: conversation::State) -> Self {
		Self {
			session_id: state.session_id,
			is_current: state.is_current,
			is_asking: state.is_asking,
			shows_now: state.shows_now,
			has_more: state.has_more,
			has_ended: state.has_ended,
			held_messages: u64::try_from(state.held_messages).expect("a count fits 64 bits"),
			is_settled: state.is_settled,
			can_edit_waiting: state.can_edit_waiting,
			can_remove_waiting: state.can_remove_waiting,
			is_unpinning: state.is_unpinning,
			is_thinking: state.is_thinking,
			with_agent: state.with_agent,
		}
	}
}

fn index(at: usize) -> u64 {
	u64::try_from(at).expect("an index fits 64 bits")
}

/// What changed for the views, by kind.
#[derive(Debug, Clone, PartialEq, uniffi::Enum)]
#[allow(clippy::large_enum_variant, reason = "UniFFI hands enums across by value; a status changes seldom")]
pub enum Change {
	/// The entries changed, anew, at the end or above: there are `count` now. They stay in the core (`Core::entries`);
	/// what the apps draw of them crosses as turns and rows.
	Entries { count: u64 },
	/// The reply anew, or none.
	Reply { reply: Option<Reply> },
	Begun { block: ReplyBlock },
	/// Text added at the end of the block with this id.
	Appended { block: u32, text: String },
	/// The code a call writes, in place of what it was.
	Code { block: ReplyBlock },
	/// What the session does now, whole but its agents (`agents` is none here): only when a field of it changed.
	Status { status: FollowStatus },
	/// Agents that changed or came, by id, each in its place or at the end, and the ids of those that left.
	Agents { put: Vec<FollowAgent>, gone: Vec<String> },
	/// The agents anew, when their order changed otherwise.
	AllAgents { agents: Vec<FollowAgent> },
	/// Every message of ours, and the computer's line, each message once, ours by their number.
	/// `had`: the numbers of the messages the conversation has, among its last entries, where one still named as waiting
	/// comes.
	Waiting { outbox: Vec<Pending>, line: Vec<InLine>, had: Vec<String> },
	Tool { call: String, tool: RunningTool },
	/// Tools whose result is an entry now, or that a new page of the conversation left behind.
	ToolsGone { calls: Vec<String> },
	Notices { notices: Vec<Notice> },
	State { state: ConversationState },
	NotTaken { changes: Vec<NotTaken> },
	/// The turns from `from` on, in place of those there were.
	Turns { from: u64, turns: Vec<ReadTurn> },
	/// The rows of the list from `from` on, in place of those there were: from the first that is not as it was.
	Rows { from: u64, rows: Vec<ReadRow> },
	/// The phase at `row`, the same phase still, from its item `from` on, and what all of it adds up to.
	Items { row: u64, from: u64, items: Vec<TurnWork>, tally: WorkTally },
	/// What the app asked for under `request` ended so: told once for each request.
	Answered { request: String, outcome: Outcome },
}

impl Change {
	/// A change of the core as it crosses; turns cross as the core has them now.
	fn of(change: conversation::Change, core: &conversation::Conversation) -> Self {
		use conversation::Change as Core;
		match change {
			Core::Entries(_) | Core::Put(_) | Core::Older(_) => Self::Entries { count: index(core.entries().len()) },
			Core::Reply(reply) => Self::Reply { reply },
			Core::Begun(block) => Self::Begun { block },
			Core::Appended { block, text } => Self::Appended { block, text },
			Core::Code(block) => Self::Code { block },
			Core::Status(status) => Self::Status { status: *status },
			Core::Agents { put, gone } => Self::Agents { put, gone },
			Core::AllAgents(agents) => Self::AllAgents { agents },
			Core::Waiting { outbox, line, had } => Self::Waiting { outbox: outbox.into_iter().map(Pending::from).collect(), line, had },
			Core::Tool { call, tool } => Self::Tool { call, tool },
			Core::ToolsGone(calls) => Self::ToolsGone { calls },
			Core::Notices(notices) => Self::Notices { notices },
			Core::State(state) => Self::State { state: state.into() },
			Core::NotTaken(changes) => Self::NotTaken { changes: changes.into_iter().map(NotTaken::from).collect() },
			Core::Turns { from, .. } => Self::Turns { from: index(from), turns: core.turns()[from.min(core.turns().len())..].iter().map(ReadTurn::from).collect() },
			Core::Rows { from, rows } => Self::Rows { from: index(from), rows: rows.iter().map(ReadRow::from).collect() },
			Core::Items { row, from, items, tally } => Self::Items { row: index(row), from: index(from), items: items.iter().map(TurnWork::from).collect(), tally: (&tally).into() },
			Core::Answered { request, outcome } => Self::Answered { request, outcome },
		}
	}
}

/// What the conversation asks the app to do, in the order given.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum Effect {
	/// Keep `bytes` as the copy of `conversation`, and answer with `saved` or `not_saved`.
	Save { conversation: String, save: u64, bytes: Vec<u8> },
	/// Keep `bytes` as the note of process `pid`, in place of the one before; after a restart, hand it to `restore`.
	Note { pid: i64, bytes: Vec<u8> },
	/// The note of process `pid` goes.
	ForgetNote { pid: i64 },
	/// Read the copy of `conversation` and hand it to `opened`.
	Open { conversation: String },
	/// Send `command`, its JSON with its `type`, under an id of the app's own (the computer opens the session for it
	/// first when `opens`), and hand its answer to `answered` in the order it is read among the frames. Every call is
	/// answered: with `disconnected` when the connection is lost before its answer.
	Call { call: u64, command: String, opens: bool },
	/// Call `woke` with `wake` once `after_ms` milliseconds have passed.
	Wake { wake: u64, after_ms: u64 },
}

impl From<conversation::Effect> for Effect {
	fn from(effect: conversation::Effect) -> Self {
		use conversation::Effect as Core;
		match effect {
			Core::Save { conversation, save, bytes } => Self::Save { conversation, save, bytes },
			Core::Note { pid, bytes } => Self::Note { pid, bytes },
			Core::ForgetNote { pid } => Self::ForgetNote { pid },
			Core::Open { conversation } => Self::Open { conversation },
			Core::Call { call, command } => {
				let mut frame = command.frame("");
				frame.remove("id");
				Self::Call { call, command: Value::Object(frame).to_string(), opens: command.opens() }
			}
			Core::Wake { wake, after_ms } => Self::Wake { wake, after_ms },
		}
	}
}

/// The answer to a call.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum CallAnswer {
	/// The hub's message with the session's answer, as the connection read it: `{"s": …, "f": {"type": "response", …}}`.
	Answered { message: Vec<u8> },
	/// The connection was lost before the answer came, or the call could not go now.
	Disconnected,
}

/// What one thing the app handed in changed, and what the app is to do now.
#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct Update {
	pub changes: Vec<Change>,
	pub effects: Vec<Effect>,
}

/// The conversation as it is when the app opens it: what it shows before what changes comes.
#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct Opened {
	pub state: ConversationState,
	pub entry_count: u64,
	pub turns: Vec<ReadTurn>,
	pub rows: Vec<ReadRow>,
	pub reply: Option<Reply>,
	pub status: FollowStatus,
	/// Every message of ours the conversation does not show yet.
	pub outbox: Vec<Pending>,
	pub line: Vec<InLine>,
	pub had: Vec<String>,
	pub tools: HashMap<String, RunningTool>,
	pub notices: Vec<Notice>,
	pub edits_not_taken: Vec<NotTaken>,
}

/// A draft of before a restart, for the composer.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct Draft {
	pub text: String,
	pub images: Vec<Picture>,
}

// MARK: The conversation

/// A frame of a session, read whole from the hub's message where reading takes long, for `Core::receive`: the
/// conversation takes it in where the app shows it, so that what it holds is what shows.
#[derive(uniffi::Object)]
pub struct Frame(Mutex<Option<RpcNotification>>);

/// A message of the computer's hub for a session, as the connection read it: `{"s": …, "f": frame}`.
#[uniffi::export]
pub fn read_frame(message: Vec<u8>) -> Result<Arc<Frame>, FrameError> {
	Ok(Arc::new(Frame(Mutex::new(Some(conversation::frame_of_message(&message)?)))))
}

/// The core of one open session; `Conversation`, in Swift, is the layer over it that `SwiftUI` reads. Calls from any
/// thread take their turn.
#[derive(uniffi::Object)]
pub struct Core(Mutex<conversation::Conversation>);

impl Core {
	fn core(&self) -> MutexGuard<'_, conversation::Conversation> {
		// A panic inside surfaces in the app as the error of its call; what it left half done is not used again.
		self.0.lock().expect("a conversation no call panicked in")
	}

	fn update(&self, act: impl FnOnce(&mut conversation::Conversation)) -> Update {
		let mut core = self.core();
		act(&mut core);
		let effects = core.effects().into_iter().map(Effect::from).collect();
		let changes = core.changes();
		Update { changes: changes.into_iter().map(|change| Change::of(change, &core)).collect(), effects }
	}
}

#[uniffi::export]
impl Core {
	/// `found` is what the app has of the copy of `session_id`.
	#[uniffi::constructor]
	pub fn new(pid: i64, session_id: Option<String>, found: Found) -> Self {
		Self(Mutex::new(conversation::Conversation::new(pid, session_id, found)))
	}

	pub fn at_open(&self) -> Opened {
		let core = self.core();
		Opened {
			state: core.state().into(),
			entry_count: index(core.entries().len()),
			turns: core.turns().iter().map(ReadTurn::from).collect(),
			rows: core.rows().iter().map(ReadRow::from).collect(),
			reply: core.reply().cloned(),
			status: core.status().clone(),
			outbox: core.ours().into_iter().map(Pending::from).collect(),
			line: core.line(),
			had: core.numbers_had(),
			tools: core.tools().clone(),
			notices: core.notices().to_vec(),
			edits_not_taken: core.edits_not_taken().iter().cloned().map(NotTaken::from).collect(),
		}
	}

	/// The entries, as they are now: asked for where they are read whole, not with each change.
	pub fn entries(&self) -> Vec<Entry> {
		self.core().entries().to_vec()
	}

	// MARK: In the order the connection read it

	/// A frame as the connection read it: the bytes of its JSON.
	pub fn read(&self, frame: Vec<u8>) -> Result<Update, FrameError> {
		let mut read = Ok(());
		let update = self.update(|core| read = core.read(&frame));
		read.map(|()| update)
	}

	/// A frame read by `read_frame`, taken in: once.
	pub fn receive(&self, frame: Arc<Frame>) -> Update {
		let frame = frame.0.lock().expect("a frame is taken by one").take().expect("a frame is received once");
		self.update(|core| core.receive(frame))
	}

	pub fn answered(&self, call: u64, answer: CallAnswer) -> Update {
		match answer {
			CallAnswer::Answered { message } => self.update(|core| core.answered_message(call, &message)),
			CallAnswer::Disconnected => self.update(|core| core.answered(call, Err(Failure::Disconnected))),
		}
	}

	pub fn lost_connection(&self) -> Update {
		self.update(conversation::Conversation::lost_connection)
	}

	/// The computer stopped telling of it: it ended, or its own connection broke.
	pub fn interrupted(&self) -> Update {
		self.update(conversation::Conversation::interrupted)
	}

	// MARK: Following

	pub fn follow(&self) -> Update {
		self.update(conversation::Conversation::follow)
	}

	/// The computer closed it right after answering: the next follow waits.
	pub fn refused(&self) -> Update {
		self.update(conversation::Conversation::refused)
	}

	pub fn woke(&self, wake: u64) -> Update {
		self.update(|core| core.woke(wake))
	}

	/// Loads the page above the first entry; `request`, the app's, is answered once it came, or at once when there is none
	/// to load now.
	pub fn load_older(&self, request: String) -> Update {
		self.update(|core| core.load_older(Some(request)))
	}

	/// Loads the steps the computer keeps back from entry `from` on, the last of them where there are many; `request` is
	/// answered once they are in their row.
	pub fn unfold(&self, from: String, request: String) -> Update {
		self.update(|core| core.unfold(&from, request))
	}

	// MARK: Keeping

	pub fn saved(&self, save: u64) -> Update {
		self.update(|core| core.saved(save))
	}

	pub fn not_saved(&self, save: u64, why: String) -> Update {
		self.update(|core| core.not_saved(save, why))
	}

	pub fn opened(&self, conversation: String, found: Found) -> Update {
		self.update(|core| core.opened(&conversation, found))
	}

	/// The copy that could not be read while the phone was locked can be read now.
	pub fn unlocked(&self) -> Update {
		self.update(conversation::Conversation::unlocked)
	}

	/// The folder the list says it works in: with its process, it names a note of what was written before it knew its
	/// conversation.
	pub fn set_folder(&self, folder: Option<String>) -> Update {
		self.update(|core| core.folder = folder)
	}

	/// A note of this process and folder from before a restart, as `Effect::Note` kept it; bytes that hold none change
	/// nothing.
	pub fn restore(&self, note: Vec<u8>) -> Update {
		self.update(|core| {
			if let Some(note) = copy::Note::read(&note) {
				core.restore(note);
			}
		})
	}

	pub fn take_draft(&self) -> Option<Draft> {
		self.core().take_draft().map(|(text, images)| Draft { text, images: pictures(images) })
	}

	/// The conversation goes on in another process, which its session was resumed in.
	pub fn moved(&self, pid: i64) {
		self.core().pid = pid;
	}

	/// Opened again after the app let it go, in process `pid`: the next follow goes at once.
	pub fn goes_on(&self, pid: i64) -> Update {
		self.update(|core| core.goes_on(pid))
	}

	pub fn settle_draft(&self) -> Update {
		self.update(conversation::Conversation::settle_draft)
	}

	// MARK: What the user does

	/// Keeps a message to send; `id` is its number on every try, made once by the app, as a UUID. `composed`: the
	/// composer's own message, which holds the draft of before a restart if it took one.
	pub fn send(&self, id: String, text: String, images: Vec<Picture>, composed: bool) -> Update {
		self.update(|core| core.send(id, text, images.into_iter().map(copy::Image::from).collect(), composed))
	}

	pub fn discard(&self, id: String) -> Update {
		self.update(|core| core.discard(&id))
	}

	/// Pins `text` word for word for the agent and every subagent (`/keep`), as a command typed in the message field
	/// goes; `id` is its number, as a message's.
	pub fn pin(&self, id: String, text: String) -> Update {
		self.update(|core| core.pin(id, &text))
	}

	/// Unpins the pin at `index` of the status's pins, by its place (`/kept drop`); none other until it is done.
	pub fn unpin(&self, id: String, index: u32) -> Update {
		self.update(|core| core.unpin(id, index as usize))
	}

	pub fn retry(&self, id: String) -> Update {
		self.update(|core| core.retry(&id))
	}

	/// Changes our message `id` where it waits in the computer's line. `change` names the change, made by the app as a
	/// UUID, and is the request its outcome is told under: at once when it cannot go now.
	pub fn edit(&self, change: String, id: String, text: String, images: Option<Vec<Picture>>) -> Update {
		let images = images.map(|images| images.into_iter().map(copy::Image::from).collect());
		self.update(|core| core.edit(&change, &id, text, images))
	}

	/// Takes our message `id` out of the computer's line by its number: its words come back in `edits_not_taken`. The
	/// outcome is told under `request`: at once when it cannot go now.
	pub fn take_back(&self, request: String, id: String) -> Update {
		self.update(|core| core.take_back(&request, &id))
	}

	/// The words of a change that did not take were given back to the user.
	pub fn gave_back(&self, submission: String) -> Update {
		self.update(|core| core.gave_back(&submission))
	}

	/// Whether the session takes messages: one that is only read would refuse them for good.
	pub fn set_takes_messages(&self, takes: bool) -> Update {
		self.update(|core| core.set_takes_messages(takes))
	}

	pub fn set_ended(&self, ended: bool) -> Update {
		self.update(|core| core.set_ended(ended))
	}
}

/// What was written in a session before it knew its conversation, kept by its process and folder: after a restart it
/// comes back as a draft of that session, or of a new one.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct StartingNote {
	pub pid: i64,
	pub folder: Option<String>,
	/// What the user wrote, as one text, and its pictures.
	pub text: String,
	pub images: Vec<Picture>,
	pub messages: u32,
}

/// The note in `bytes`, as the platform kept it; none when they hold none.
#[uniffi::export]
pub fn read_note(bytes: Vec<u8>) -> Option<StartingNote> {
	let note = copy::Note::read(&bytes)?;
	let messages = u32::try_from(note.messages.len()).expect("a note's messages are counted in 32 bits");
	let text = note.text();
	let images = pictures(note.messages.into_iter().flat_map(|message| message.images).collect());
	Some(StartingNote { pid: note.pid, folder: note.folder, text, images, messages })
}

/// What a conversation's copy holds that is nowhere else: messages that wait to be sent, and words to give back or that
/// may come back.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct Held {
	pub messages: u32,
	pub words: u32,
}

/// What the copy in `bytes` holds that is nowhere else; none when they hold no copy.
#[uniffi::export]
pub fn held(copy: Vec<u8>) -> Option<Held> {
	let kept = copy::Kept::read(&copy)?;
	let count = |count: usize| u32::try_from(count).expect("a copy's messages are counted in 32 bits");
	Some(Held { messages: count(kept.outbox.len()), words: count(kept.edits_not_taken.len() + kept.edits_unsettled.len()) })
}

// MARK: The list

#[uniffi::remote(Enum)]
pub enum Section {
	Asks,
	Replied,
	Working,
	Ready,
	Terminals,
}

#[uniffi::remote(Enum)]
pub enum Sign {
	Failed,
	Asks,
	Works,
	New,
	Nothing,
}

/// What one computer lists.
///
/// Its sessions and its terminals as the hub tells them (each a JSON array of its records), its home folder, and when the
/// owner last looked at each conversation, where the app keeps that.
#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct Listing {
	pub sessions: Vec<u8>,
	pub terminals: Vec<u8>,
	pub home: Option<String>,
	pub seen: Option<HashMap<String, f64>>,
}

/// A line of the list, of the computer at `computer` among those listed.
#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct Listed {
	pub computer: u32,
	/// `s<pid>` for a session, the window's id for a terminal.
	pub key: String,
	/// The session's process, for a session.
	pub pid: Option<i64>,
	/// The window it runs in, or is.
	pub window: Option<String>,
	pub section: Section,
	pub name: String,
	/// What it is about, in words; empty when only its folder tells.
	pub topic: String,
	/// Its folder, as `~/…` under the computer's home.
	pub place: String,
	pub since: f64,
	/// What stands after its name.
	pub sign: Sign,
	/// The quiet line under it: what it asks, what it does now, or what it is about.
	pub quiet: String,
}

/// A folder to start in at once, named as the sidebar names its sessions (crates/core recent.rs).
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct QuickStart {
	pub cwd: String,
	pub icon: Option<String>,
	pub name: String,
	/// Its last conversation, to go on with; none from an older service.
	pub session_id: Option<String>,
	pub title: Option<String>,
}

/// The `most` folders used most of the hub's answer to `recent`, the most used first.
#[uniffi::export]
pub fn quick_starts(recent: Vec<u8>, most: u32) -> Result<Vec<QuickStart>, FrameError> {
	let work: omoi_core::hub::RecentWork = serde_json::from_slice(&recent).map_err(FrameError::of)?;
	Ok(omoi_core::recent::starts(&work, most as usize)
		.into_iter()
		.map(|start| QuickStart { cwd: start.cwd, icon: start.icon, name: start.name, session_id: start.session_id, title: start.title })
		.collect())
}

/// The sign of an agent that is not Omoi Agent, and the place of its color among the tints of a theme.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct AgentMark {
	pub sign: String,
	pub tint: u32,
}

#[uniffi::export]
pub fn agent_mark(agent: String) -> AgentMark {
	let (sign, tint) = omoi_core::list::agent_mark(&agent);
	AgentMark { sign, tint: tint as u32 }
}

/// The list of every computer given, in the one order of every client (crates/core list.rs); bytes that hold no list
/// say why.
#[uniffi::export]
pub fn list(computers: Vec<Listing>) -> Result<Vec<Listed>, FrameError> {
	let mut per_computer = Vec::with_capacity(computers.len());
	let mut seen = Vec::with_capacity(computers.len());
	for computer in computers {
		let sessions: Vec<omoi_core::hub::HubSession> = serde_json::from_slice(&computer.sessions).map_err(FrameError::of)?;
		let terminals: Vec<omoi_core::hub::Terminal> = serde_json::from_slice(&computer.terminals).map_err(FrameError::of)?;
		per_computer.push(omoi_core::list::rows(&sessions, &terminals, computer.home.as_deref(), computer.seen.as_ref()));
		seen.push(computer.seen.unwrap_or_default());
	}
	Ok(omoi_core::list::merged(per_computer)
		.into_iter()
		.map(|(at, row)| Listed {
			computer: u32::try_from(at).expect("computers are counted in 32 bits"),
			sign: row.sign(&seen[at]),
			quiet: row.quiet_line(),
			pid: row.session.as_ref().map(|session| session.pid),
			window: row.terminal.as_ref().map(|terminal| terminal.id.clone()),
			key: row.key,
			section: row.section,
			name: row.name,
			topic: row.topic,
			place: row.place,
			since: row.since,
		})
		.collect())
}

/// The title of a session in its parts: `🏎️ media: Speed up image pipeline` has an icon, a name and what it is about.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct TitleParts {
	pub icon: Option<String>,
	pub name: String,
	pub topic: Option<String>,
}

/// The parts of `title`; `name`, the window's name, wins over the title's own, and `folder` names one without either.
#[uniffi::export]
pub fn title_parts(title: Option<String>, name: Option<String>, folder: String) -> TitleParts {
	let parts = omoi_core::hub::Title::new(title.as_deref(), name.as_deref(), &folder);
	TitleParts { icon: parts.icon, name: parts.name, topic: parts.topic }
}

/// An entry as the computer writes it, read as the core reads those of a conversation: for what the app asks for itself,
/// a whole entry (`get_entry`) or an agent's transcript (`get_subagent_messages`).
#[uniffi::export]
pub fn read_entry(json: Vec<u8>) -> Result<Entry, FrameError> {
	serde_json::from_slice(&json).map_err(FrameError::of)
}

#[cfg(test)]
mod tests {
	use super::*;

	/// A note and a copy read as the core keeps them: what the app lists of a note, and what a copy holds that is nowhere
	/// else; bytes that hold neither, nothing.
	#[test]
	fn notes_and_copies_say_what_they_hold() {
		let note = br#"{"pid":7,"folder":"/w","messages":[{"id":"A","text":"one","images":["/9j/AA=="]},{"id":"B","text":"two","images":[]}]}"#;
		let read = read_note(note.to_vec()).expect("a note");
		assert_eq!((read.pid, read.folder.as_deref(), read.text.as_str(), read.images.len(), read.messages), (7, Some("/w"), "one\n\ntwo", 1, 2));
		let copy = br#"{"entries":[],"hasMore":false,"outbox":[{"id":"A","text":"one","images":[]}],"editsNotTaken":[{"submission":"B","edit":{"text":"x"}}]}"#;
		assert_eq!(held(copy.to_vec()), Some(Held { messages: 1, words: 1 }));
		assert_eq!((read_note(b"{}".to_vec()), held(b"[]".to_vec())), (None, None));
	}

	/// Two computers listed at once: the one order, the questions across computers by how long they waited; the sign
	/// knows what the owner saw; a title's parts are the core's.
	#[test]
	fn the_list_crosses_in_its_order() {
		let here = br#"[{"pid":1,"sessionId":"a","project":"/home/me/work","status":"idle","since":5,"runningAgents":0,"controllable":true},{"pid":2,"sessionId":"b","project":"/home/me/work","status":"asking","since":9,"asks":"Which?","runningAgents":0,"controllable":true}]"#;
		let there = br#"[{"pid":7,"sessionId":"c","project":"/w","status":"asking","since":3,"runningAgents":0,"controllable":true}]"#;
		let windows = br#"[{"id":"@1","group":"0","index":1,"cwd":"/home/me","activeAt":1,"layout":"","panes":[]}]"#;
		let listed = list(vec![
			Listing { sessions: here.to_vec(), terminals: windows.to_vec(), home: Some("/home/me".into()), seen: Some(HashMap::new()) },
			Listing { sessions: there.to_vec(), terminals: b"[]".to_vec(), home: None, seen: None },
		])
		.expect("a list");
		let order: Vec<(u32, &str, Sign)> = listed.iter().map(|row| (row.computer, row.key.as_str(), row.sign)).collect();
		assert_eq!(order, [(1, "s7", Sign::Asks), (0, "s2", Sign::Asks), (0, "s1", Sign::New), (0, "@1", Sign::Nothing)]);
		assert_eq!((listed[1].quiet.as_str(), listed[2].place.as_str()), ("Which?", "~/work"));
		assert_eq!((listed[0].pid, listed[3].pid, listed[3].window.as_deref()), (Some(7), None, Some("@1")));
		assert!(matches!(list(vec![Listing { sessions: b"[".to_vec(), terminals: b"[]".to_vec(), home: None, seen: None }]), Err(FrameError::NotJson(_))));
		assert_eq!(title_parts(Some("🏎️ media: Speed up".into()), None, "w".into()), TitleParts { icon: Some("🏎️".into()), name: "media".into(), topic: Some("Speed up".into()) });
	}

	/// An entry the app asked for itself reads as the conversation's do; what is no entry says why.
	#[test]
	fn an_entry_asked_for_reads_as_the_conversations() {
		let entry = read_entry(br#"{"type":"message","id":"e1","message":{"role":"toolResult","toolCallId":"c1","content":[{"type":"text","text":"done"}]}}"#.to_vec()).expect("an entry");
		assert_eq!((entry.id.as_str(), entry.text()), ("e1", "done".to_owned()));
		assert!(matches!(read_entry(b"{".to_vec()), Err(FrameError::NotJson(_))));
		assert!(matches!(read_entry(br#"{"id":"e1"}"#.to_vec()), Err(FrameError::Malformed(_))));
	}

	/// What crosses is what the core holds: the first snapshot in the view, then a word as only that word; bytes that are
	/// no frame come back as an error. A message goes once its copy is saved, and its answer settles it.
	#[test]
	fn the_border_gives_what_the_core_holds() {
		let conversation = Core::new(1, Some("a".into()), Found::Nothing);
		let snapshot = br#"{"type":"snapshot","snapshot":{"entries":[{"type":"message","id":"e1","message":{"role":"user","content":[{"type":"text","text":"hi"}]}}],"reset":true,"hasMore":false,"status":{"sessionId":"a","title":"Fix it"},"reply":[{"type":"live","phase":"start"},{"type":"live","text":"Hel"}]}}"#;
		conversation.read(snapshot.to_vec()).expect("a snapshot");
		let view = conversation.at_open();
		assert_eq!(view.entry_count, 1);
		assert_eq!(conversation.entries().iter().map(|entry| entry.id.as_str()).collect::<Vec<_>>(), ["e1"]);
		assert_eq!(view.reply.map(|reply| reply.blocks.into_iter().map(|block| block.text).collect::<Vec<_>>()), Some(vec!["Hel".to_owned()]));
		assert!(view.state.is_current && view.status.title.as_deref() == Some("Fix it"));
		let word = conversation.read(br#"{"type":"live","text":"lo"}"#.to_vec()).expect("a word");
		assert_eq!(word, Update { changes: vec![Change::Appended { block: 0, text: "lo".into() }], effects: vec![] });
		assert!(matches!(conversation.read(b"{".to_vec()), Err(FrameError::NotJson(_))));

		conversation.set_takes_messages(true);
		let picture = Picture { data: vec![1, 2], mime_type: "image/png".into() };
		let kept = conversation.send("m1".into(), "hello".into(), vec![picture.clone()], false);
		let Some(Effect::Save { save, .. }) = kept.effects.last() else { panic!("the message is kept first: {kept:?}") };
		let sent = conversation.saved(*save);
		let [Effect::Call { call, command, opens: false }] = sent.effects.as_slice() else { panic!("then it goes: {sent:?}") };
		let command: Value = serde_json::from_str(command).expect("the command is JSON");
		assert_eq!((command["type"].as_str(), command["message"].as_str(), command["submission"].as_str()), (Some("prompt"), Some("hello"), Some("m1")));
		assert_eq!(command["images"][0]["data"].as_str(), Some("AQI="));
		let answered = conversation.answered(*call, CallAnswer::Answered { message: br#"{"s":1,"f":{"type":"response","command":"prompt","success":true,"data":{}}}"#.to_vec() });
		assert!(answered.changes.iter().any(|change| matches!(change, Change::Waiting { outbox, .. } if outbox[0].is_taken && outbox[0].images == [picture.clone()])));
		let refused = conversation.edit("c1".into(), "m1".into(), "new".into(), None);
		assert!(matches!(refused.changes.as_slice(), [Change::Answered { request, outcome: Outcome::Failed(_) }] if request == "c1"));

		// As the hub carries them: a frame in its message, and an answer that says no, in its own words.
		let carried = conversation.receive(read_frame(br#"{"s":1,"f":{"type":"live","text":"!"}}"#.to_vec()).expect("a frame in its message"));
		assert_eq!(carried.changes, [Change::Appended { block: 0, text: "!".into() }]);
		assert!(matches!(read_frame(br#"{"s":1}"#.to_vec()), Err(FrameError::Malformed(_))));
		let kept = conversation.send("m2".into(), "again".into(), vec![], false);
		let Some(Effect::Save { save, .. }) = kept.effects.last() else { panic!("kept first: {kept:?}") };
		let sent = conversation.saved(*save);
		let [Effect::Call { call, .. }] = sent.effects.as_slice() else { panic!("then it goes: {sent:?}") };
		let refused = conversation.answered(*call, CallAnswer::Answered { message: br#"{"s":1,"f":{"type":"response","command":"prompt","success":false,"error":"busy"}}"#.to_vec() });
		assert!(refused.changes.iter().any(|change| matches!(change, Change::Waiting { outbox, .. } if outbox.iter().any(|message| message.id == "m2" && message.problem.as_deref() == Some("busy")))));
	}
}
