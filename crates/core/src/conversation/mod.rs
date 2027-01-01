//! One open session: its conversation, what it does now, and what waits to be sent to it. It does no I/O, asks no clock
//! and waits for nothing: the app feeds it frames, answers and what the user did, and does what it asks ([`Effect`]):
//! keep this copy, open that one, send this command, wake it after a while. So the rules hold the same in every app and
//! in tests.

mod sending;
#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};

use omp_rpc::{
	EditQueuedMessageCommand, FollowAgent, FollowCommand, FollowPin, FollowSnapshot, FollowStatus, GetEntryCommand, GetHistoryPageCommand,
	HistoryPage, LiveFrame, NotifyType, PromptCommand, RemoveWaitingMessageCommand, ReplyPhase, RpcAgentEvent, RpcNotification,
	RpcResponse, encode_command,
};
use serde::Deserialize;
use serde_json::{Map, Value};

pub use self::sending::{EditError, InLine, Ours};
use crate::copy::{Edit, Found, Image, Kept, NotTaken, Note, Pending, Unsettled, kept_from};
use crate::entry::Entry;
use crate::rows::Row;
use crate::tally::Tally;
use crate::turn::{Turn, TurnBounds, Turns, Work};

/// Why a command did not run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Failure {
	/// The computer said no, in its own words.
	Refused(String),
	/// The connection was lost before an answer came.
	Disconnected,
}

impl std::fmt::Display for Failure {
	fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		match self {
			Failure::Refused(reason) => formatter.write_str(reason),
			Failure::Disconnected => formatter.write_str("The connection was lost."),
		}
	}
}

/// How something the app asked for under a request of its own ended: an edit, a take back, a page above.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
	/// It went: the change took, the message is out of the line, a page came. False: it did not, and nothing went wrong.
	Done(bool),
	/// It did not go, or no answer came: why, in the user's words.
	Failed(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlockKind {
	Thinking,
	Text,
	Call,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ReplyBlock {
	/// Its place in the reply, which it keeps.
	pub id: u32,
	pub kind: BlockKind,
	/// What it thinks or says, or the end of the code it writes.
	pub text: String,
	pub tool: Option<String>,
	/// What the call is for.
	pub intent: Option<String>,
	pub lines: i64,
	/// The calls it is: one, or more of long ago (`Reply::fold`); none for what it thinks or says.
	pub steps: u32,
}

/// The reply being written, in the order it comes: some models think, speak and work in turns within one reply.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Reply {
	pub blocks: Vec<ReplyBlock>,
}

impl Reply {
	/// The newest blocks, which stay as they came.
	const WHOLE: usize = 40;

	fn begin(&mut self, kind: BlockKind) {
		let id = self.blocks.last().map_or(0, |block| block.id + 1);
		self.blocks.push(ReplyBlock { id, kind, text: String::new(), tool: None, intent: None, lines: 0, steps: u32::from(kind == BlockKind::Call) });
	}

	/// Of what came before the newest blocks, all the agent said stays, and what it did between is one block: agy writes
	/// hours of work as one reply, hundreds of calls with words to the user between them. Tells whether that changed any.
	fn fold(&mut self) -> bool {
		let known = self.blocks.len();
		let newest = self.blocks.split_off(known.saturating_sub(Self::WHOLE));
		for block in std::mem::take(&mut self.blocks) {
			match (block.kind, self.blocks.last_mut().filter(|last| last.kind == BlockKind::Call)) {
				(BlockKind::Thinking, _) => {}
				(BlockKind::Call, Some(last)) => (last.steps, last.tool) = (last.steps + block.steps, block.tool),
				_ => self.blocks.push(block),
			}
		}
		self.blocks.extend(newest);
		self.blocks.len() < known
	}

	fn current(&mut self, kind: BlockKind) -> &mut ReplyBlock {
		if self.blocks.last().map(|block| block.kind) != Some(kind) {
			self.begin(kind);
		}
		self.blocks.last_mut().expect("a block was begun")
	}

	/// Takes a frame, and tells what it changed: text added to the block written now, the code of a call anew, blocks
	/// begun.
	fn add(&mut self, frame: &LiveFrame) -> Vec<Change> {
		let known = self.blocks.len();
		let written = self.blocks.last().map_or(0, |block| block.text.len());
		let call = self.blocks.last().filter(|block| block.kind == BlockKind::Call).cloned();
		match frame.phase {
			Some(ReplyPhase::Thinking) => {
				self.current(BlockKind::Thinking);
			}
			Some(ReplyPhase::Text) => {
				self.current(BlockKind::Text);
			}
			Some(ReplyPhase::Tool) => {
				self.begin(BlockKind::Call);
				self.blocks.last_mut().expect("a call was begun").tool = frame.tool.clone();
			}
			_ => {}
		}
		if let Some(thinking) = &frame.thinking {
			self.current(BlockKind::Thinking).text.push_str(thinking);
		}
		if let Some(text) = &frame.text {
			self.current(BlockKind::Text).text.push_str(text);
		}
		if let Some(code) = &frame.code {
			let block = self.current(BlockKind::Call);
			block.text = code.clone();
			block.intent = frame.intent.clone();
			block.lines = frame.lines.unwrap_or(0);
			if frame.tool.is_some() {
				block.tool = frame.tool.clone();
			}
		}
		let mut changes = Vec::new();
		if let Some(block) = known.checked_sub(1).map(|last| &self.blocks[last]) {
			match &call {
				Some(before) if before != block => changes.push(Change::Code(block.clone())),
				Some(_) => {}
				None if block.text.len() > written => changes.push(Change::Appended { block: block.id, text: block.text[written..].to_owned() }),
				None => {}
			}
		}
		changes.extend(self.blocks[known..].iter().cloned().map(Change::Begun));
		changes
	}

	fn of(frames: &[LiveFrame]) -> Reply {
		let mut reply = Reply::default();
		for frame in frames {
			reply.add(frame);
		}
		reply.fold();
		reply
	}
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct RunningTool {
	pub output: String,
	pub done: bool,
	pub failed: bool,
}

/// Something to know that no entry keeps.
#[derive(Debug, Clone, PartialEq)]
pub struct Notice {
	/// Its number among the notices of this conversation, which no other has.
	pub id: u64,
	pub is_problem: bool,
	pub text: String,
}

/// Where the conversation stands, as a view shows it around the entries.
#[derive(Debug, Clone, PartialEq)]
pub struct State {
	pub session_id: Option<String>,
	/// It shows the conversation as it is now, not only as the app last saw it.
	pub is_current: bool,
	/// The computer answered from the session's file and asks the session meanwhile (CONTRACT 3d): the copy shows, what
	/// is written waits, and nothing is concluded of messages on their way.
	pub is_asking: bool,
	/// What shows is what is now, as far as the computer told: from the session, or while it is asked from its file. Not
	/// where that page does not show, being of another conversation or of one the app does not know yet, nor where the
	/// file told nothing.
	pub shows_now: bool,
	/// Older entries precede the first one.
	pub has_more: bool,
	pub has_ended: bool,
	/// Messages of before a restart that are a draft now, or still to be one.
	pub held_messages: usize,
	/// Nothing is on its way out, and nothing waits to go: the app may close the session when it is not shown.
	pub is_settled: bool,
	/// The session's own process changes a waiting message where it stands, and takes one out of its line, by number:
	/// its `ready` says so, after each follow. Neither until it came, nor elsewhere (`omp --mode rpc`, an older session).
	pub can_edit_waiting: bool,
	pub can_remove_waiting: bool,
	/// An unpin went out and neither the pins changed nor the session answered it: the places of the others may move,
	/// so no other goes meanwhile.
	pub is_unpinning: bool,
	/// The agent was asked and has not begun to answer, and no step of its runs.
	pub is_thinking: bool,
	/// Our messages it has though the conversation does not show them yet, by number: it thinks about these, so they
	/// stand before that, and the others, which wait until it is done, after it.
	pub with_agent: Vec<String>,
}

/// What changed for the views, by kind: only this crosses to an app that keeps its own copy, never the whole
/// conversation for a word.
#[derive(Debug, Clone, PartialEq)]
pub enum Change {
	/// The entries anew: another conversation, or the computer's newest page in place of what was known.
	Entries(Vec<Entry>),
	/// Entries at the end, each in place of the one with its id where there is one.
	Put(Vec<Entry>),
	/// Entries above the first one.
	Older(Vec<Entry>),
	/// The reply anew, or none.
	Reply(Option<Reply>),
	/// A block of the reply was begun.
	Begun(ReplyBlock),
	/// Text added at the end of a block of the reply, named by its id.
	Appended { block: u32, text: String },
	/// The code a call writes, so far, in place of what it was: the computer sends the end of it.
	Code(ReplyBlock),
	/// What the session does now, whole but its agents (`agents` is none here): only when a field of it changed.
	Status(Box<FollowStatus>),
	/// Agents that changed or came, by id, each in its place or at the end, and the ids of those that left.
	Agents { put: Vec<FollowAgent>, gone: Vec<String> },
	/// The agents anew, when their order changed otherwise.
	AllAgents(Vec<FollowAgent>),
	/// What waits: every message of ours, and the computer's line, each message once, ours by their number.
	Waiting { outbox: Vec<Ours>, line: Vec<InLine>, had: Vec<String> },
	/// A tool's output so far.
	Tool { call: String, tool: RunningTool },
	/// Tools whose result is an entry now, or that a new page of the conversation left behind.
	ToolsGone(Vec<String>),
	Notices(Vec<Notice>),
	State(State),
	/// The words of changes that did not take, for the drafts they came from.
	NotTaken(Vec<NotTaken>),
	/// The turns from `from` on, in place of those there were: after each change of the entries, from the first turn
	/// that changed. An app that builds turns itself builds these again, and no others.
	Turns { from: usize, turns: Vec<TurnBounds> },
	/// The rows of the list from `from` on, in place of those there were: from the first row that is not as it was.
	Rows { from: usize, rows: Vec<Row> },
	/// The phase at `row`, the same phase still, from its item `from` on: what a step or thought added to it, or changed
	/// at its end, without the items before. `tally` is the phase's, whole.
	Items { row: usize, from: usize, items: Vec<Work>, tally: Tally },
	/// What the app asked for under `request` ended so: told once for each request.
	Answered { request: String, outcome: Outcome },
}

/// Why the bytes of a frame were not taken.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FrameError {
	/// They are no JSON.
	NotJson(String),
	/// JSON, not of the shape its `type` names.
	Malformed(String),
}

impl std::fmt::Display for FrameError {
	fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		match self {
			FrameError::NotJson(why) => write!(formatter, "A frame that is no JSON: {why}"),
			FrameError::Malformed(why) => write!(formatter, "A frame not of its kind's shape: {why}"),
		}
	}
}

impl std::error::Error for FrameError {}

/// A command for the session, which the app sends with an id of its own and whose answer it hands back.
#[derive(Debug, Clone, PartialEq)]
pub enum Command {
	Follow(FollowCommand),
	Prompt(PromptCommand),
	Edit(EditQueuedMessageCommand),
	Remove(RemoveWaitingMessageCommand),
	History(GetHistoryPageCommand),
	Entry(GetEntryCommand),
}

impl Command {
	/// The frame the session takes: `{"id", "type", ...}`.
	pub fn frame(&self, id: &str) -> Map<String, Value> {
		let frame = match self {
			Command::Follow(command) => encode_command(id, command),
			Command::Prompt(command) => encode_command(id, command),
			Command::Edit(command) => encode_command(id, command),
			Command::Remove(command) => encode_command(id, command),
			Command::History(command) => encode_command(id, command),
			Command::Entry(command) => encode_command(id, command),
		};
		match frame.expect("a command is JSON") {
			Value::Object(frame) => frame,
			_ => unreachable!("encode_command makes an object"),
		}
	}

	/// The computer opens the session for it first.
	pub fn opens(&self) -> bool {
		matches!(self, Command::Follow(_))
	}
}

/// What the conversation asks the app to do, in the order given.
#[derive(Debug, Clone, PartialEq)]
pub enum Effect {
	/// Keep `bytes` as the copy of `conversation`, in place of the one before and after every earlier save of it, and
	/// answer with [`Conversation::saved`] once they are on disk or [`Conversation::not_saved`]. An `Open` of it gets these
	/// bytes from now on, written or not.
	Save { conversation: String, save: u64, bytes: Vec<u8> },
	/// Keep `bytes` as the note of the session in process `pid`, which does not know its conversation yet, in place of
	/// the one before: after a restart it is read with [`Note::read`] and handed to [`Conversation::restore`].
	Note { pid: i64, bytes: Vec<u8> },
	/// The note of process `pid` is in its conversation's copy now, or was let go: remove it.
	ForgetNote { pid: i64 },
	/// Read the copy of `conversation` and hand it to [`Conversation::opened`]. Frames and answers wait in order until then.
	Open { conversation: String },
	/// Send `command` to the session, and hand its answer to [`Conversation::answered`] in the order it is read among the
	/// frames. Every call is answered: with `Disconnected` when the connection is lost before its answer.
	Call { call: u64, command: Command },
	/// Call [`Conversation::woke`] with `wake` once `after_ms` milliseconds have passed.
	Wake { wake: u64, after_ms: u64 },
}

/// What a call was for.
#[derive(Debug, Clone, PartialEq)]
enum Purpose {
	Follow,
	Prompt,
	/// A change, which is also the app's request.
	Edit { submission: String, edit: Edit },
	/// Taking back a waiting message of ours, for the app's request.
	Remove { submission: String, request: String },
	/// The page above `first`, for the app's requests that came while it was on its way.
	History { first: String, requests: Vec<String> },
	/// The steps of the stretch from entry `from` to `to`, for the app's requests.
	Steps { from: String, to: String, requests: Vec<String> },
	/// The whole entry of the change `change`, which its cut entry could not tell of.
	Whole { change: String },
}

/// A message on its way out: written down first, then sent once that is on disk.
#[derive(Debug, Clone, PartialEq)]
struct Outgoing {
	id: String,
	/// The conversation it was written for.
	conversation: Option<String>,
}

/// Where the message that goes out now is on its way.
#[derive(Debug, Clone, PartialEq)]
enum Delivery {
	Idle,
	/// Marked sent and saved: it goes out once that save is on disk.
	Writing { outgoing: Outgoing, save: u64 },
	/// Out: its answer comes. In an older session, the entry with its words may come first.
	Calling { outgoing: Outgoing, call: u64, seen: Option<String> },
}

/// What comes in the order the connection read it, and waits behind a copy being opened.
enum Wired {
	Snapshot(Box<FollowSnapshot>),
	Frame(Box<RpcNotification>),
	Answered(u64, Result<Option<Value>, Failure>),
	LostConnection,
	Interrupted,
	Unlocked,
}

/// The page the computer answered from the session's file while it asks the session (CONTRACT 3d, the app's rule):
/// kept unseen, in memory only, and read together with the session's own snapshot.
struct Early {
	entries: Vec<Entry>,
	reset: bool,
	has_more: bool,
	leaf: Option<String>,
}

/// What the app knows of the conversation while it shows the file's page.
struct Known {
	entries: Vec<Entry>,
	has_more: bool,
}

pub struct Conversation {
	/// The process it runs in, which changes when it is resumed.
	pub pid: i64,
	/// The folder it works in, as the list says: with its process, it names what was written before it knew its
	/// conversation.
	pub folder: Option<String>,
	entries: Vec<Entry>,
	/// The turns, each built again only when it changed.
	turns: Vec<Turn>,
	/// The rows of the list, as the apps show them, and where the rows of each turn begin.
	rows: Vec<Row>,
	row_starts: Vec<usize>,
	/// Where each turn stands among the entries.
	turn_bounds: Turns,
	has_more: bool,
	status: FollowStatus,
	/// The reply being written; its saved entry takes its place.
	reply: Option<Reply>,
	tools: HashMap<String, RunningTool>,
	/// Newest last.
	notices: Vec<Notice>,
	/// Messages the conversation does not show yet, oldest first.
	outbox: Vec<Pending>,
	/// The unpin on its way, and the pins it went out for.
	unpinning: Option<(String, Vec<FollowPin>)>,
	is_current: bool,
	has_ended: bool,
	session_id: Option<String>,
	/// The last line of the transcript the app knows of; more than its last entry when the computer keeps notes of its own.
	leaf: Option<String>,
	/// The status's fields but `agents`, which are kept typed in `status`, so that one agent changed does not read
	/// them all again.
	fields: Map<String, Value>,
	/// The follow's answer said `agentChanges`: a status tells only the agents that changed or came, and in `agentsGone`
	/// the ids of those that left; a snapshot tells them whole.
	agents_by_change: bool,
	/// Where each agent of the status stands, by its id.
	agent_at: HashMap<String, usize>,
	early: Option<Early>,
	/// While the file's page shows, for the eye alone: what is asked, concluded and kept on disk goes by this.
	known: Option<Known>,
	/// The entry known last before a break whose history is not read yet: until it is, nothing waiting from before it is
	/// taken for taken back or for never arrived.
	gap: Option<String>,
	/// The computer's line as the last status told it, in an older session: only what comes into it since tells of a
	/// message.
	line: Vec<String>,
	/// The page above that is on its way, by its call.
	loading_older: Option<u64>,
	/// One message goes out at a time, in order.
	delivery: Delivery,
	/// The session takes messages: one that is only read would refuse them for good, so they wait.
	takes_messages: bool,
	/// The session's own `ready` says it changes a waiting message where it stands, and takes one out by its number;
	/// false again at each follow.
	edits_allowed: bool,
	removes_allowed: bool,
	/// Ours being taken back: until the answer, a status without them tells nothing. Only while the app runs.
	taking_back: HashSet<String>,
	/// Changes that did not take, until the app gave their words back.
	edits_not_taken: Vec<NotTaken>,
	/// Changes of waiting messages written down and waiting for that save, by save: the message and the change.
	edits_saving: BTreeMap<u64, (String, String)>,
	/// Changes whose entries came so cut that they could not tell whether they took, until their answer or their whole
	/// entry does; on disk.
	edits_unsettled: Vec<Unsettled>,
	/// Changes whose whole entry is being asked for.
	resolving: HashSet<String>,
	/// The app keeps a copy, which an empty conversation has to replace.
	is_kept: bool,
	/// The copy could not be read, so it must not be replaced by what is known without it.
	is_copy_closed: bool,
	/// A note of this process holds messages that its conversation's copy does not yet: it goes once that copy is
	/// written.
	noted: bool,
	/// The save that has the note's messages, after which the note goes.
	note_settled_by: Option<u64>,
	/// What was written here before a restart, while it did not know its conversation: a draft now.
	draft: Option<Note>,
	/// The process whose note of before a restart is in a composer now, and how many messages it holds.
	held: Option<(i64, usize)>,
	/// The pictures of messages sent from here, by their entry.
	pictures: HashMap<String, Vec<Image>>,
	/// A follow is on its way.
	following: bool,
	/// Follows refused or closed one after another; the next waits for `backoff`.
	refusals: u32,
	backoff: Option<u64>,
	/// A follow was asked for while waiting: it goes once the wait is over.
	wants_follow: bool,
	/// The wake after which what could not be written down is tried again.
	retry: Option<u64>,
	wakes: u64,
	/// What the app is asked to do, oldest first.
	effects: Vec<Effect>,
	/// Saves asked for and not answered yet, by their number, with the conversation each keeps.
	unsaved: BTreeMap<u64, String>,
	saves: u64,
	calls: u64,
	/// Calls out and not answered yet, and what each is for.
	purposes: BTreeMap<u64, Purpose>,
	/// The copy being opened, and what was found once the app answered.
	opening: Option<(String, Option<Found>)>,
	/// Frames and answers that came while a copy was opened, in the order they came.
	held_input: VecDeque<Wired>,
	/// What changed since it was last asked, oldest first.
	changes: Vec<Change>,
}

/// The copy as the app found it, and whether one is there that cannot be read now. Bytes that hold no conversation
/// are as none: what is kept from now on takes their place.
fn read(found: Found) -> (Option<Kept>, bool) {
	match found {
		Found::Nothing => (None, false),
		Found::Bytes(bytes) => (Kept::read(&bytes), false),
		Found::Unreadable => (None, true),
	}
}

impl Conversation {
	/// `found` is what the app has of the copy of `session_id`.
	pub fn new(pid: i64, session_id: Option<String>, found: Found) -> Conversation {
		let (kept, is_copy_closed) = read(found);
		let is_kept = kept.is_some();
		let kept = kept.unwrap_or_default();
		let mut conversation = Conversation {
			pid,
			folder: None,
			turns: Vec::new(),
			rows: Vec::new(),
			row_starts: Vec::new(),
			turn_bounds: Turns::of(&kept.entries),
			entries: kept.entries,
			has_more: kept.has_more,
			status: FollowStatus::default(),
			reply: None,
			tools: HashMap::new(),
			notices: Vec::new(),
			outbox: kept.outbox,
			unpinning: None,
			is_current: false,
			has_ended: false,
			session_id,
			leaf: kept.leaf,
			fields: Map::new(),
			agents_by_change: false,
			agent_at: HashMap::new(),
			early: None,
			known: None,
			gap: kept.gap,
			line: Vec::new(),
			loading_older: None,
			delivery: Delivery::Idle,
			takes_messages: false,
			edits_allowed: false,
			removes_allowed: false,
			taking_back: HashSet::new(),
			edits_not_taken: kept.edits_not_taken,
			edits_saving: BTreeMap::new(),
			edits_unsettled: kept.edits_unsettled,
			resolving: HashSet::new(),
			is_kept,
			is_copy_closed,
			noted: false,
			note_settled_by: None,
			draft: None,
			held: None,
			pictures: HashMap::new(),
			following: false,
			refusals: 0,
			backoff: None,
			wants_follow: false,
			retry: None,
			wakes: 0,
			effects: Vec::new(),
			unsaved: BTreeMap::new(),
			saves: 0,
			calls: 0,
			purposes: BTreeMap::new(),
			opening: None,
			held_input: VecDeque::new(),
			changes: Vec::new(),
		};
		// What it opens with is read at once (`turns`, `rows`), not told as changes.
		conversation.turns = conversation.turn_bounds.bounds().iter().map(|bounds| Turn::at(bounds, &conversation.entries)).collect();
		conversation.relist(0);
		conversation.changes.clear();
		conversation
	}

	// MARK: What it is

	/// What the app is asked to do now, in this order; each is asked once.
	pub fn effects(&mut self) -> Vec<Effect> {
		std::mem::take(&mut self.effects)
	}

	/// What changed since this was asked last, in order; each is told once.
	pub fn changes(&mut self) -> Vec<Change> {
		std::mem::take(&mut self.changes)
	}

	pub fn entries(&self) -> &[Entry] {
		&self.entries
	}

	/// What the conversation shows. The running reply is not in it, so a new word redraws only that.
	pub fn turns(&self) -> &[Turn] {
		&self.turns
	}

	/// The rows of the list, as the apps show them (Mac's rule: `Row::phases`).
	pub fn rows(&self) -> &[Row] {
		&self.rows
	}

	pub fn reply(&self) -> Option<&Reply> {
		self.reply.as_ref()
	}

	pub fn status(&self) -> &FollowStatus {
		&self.status
	}

	pub fn tools(&self) -> &HashMap<String, RunningTool> {
		&self.tools
	}

	pub fn notices(&self) -> &[Notice] {
		&self.notices
	}

	/// Every message the conversation does not show yet, oldest first; [`Conversation::ours`] tells what can be done with
	/// each.
	pub fn outbox(&self) -> &[Pending] {
		&self.outbox
	}

	pub fn edits_not_taken(&self) -> &[NotTaken] {
		&self.edits_not_taken
	}

	pub fn session_id(&self) -> Option<&str> {
		self.session_id.as_deref()
	}

	pub fn has_more(&self) -> bool {
		self.has_more
	}

	pub fn is_current(&self) -> bool {
		self.is_current
	}

	pub fn has_ended(&self) -> bool {
		self.has_ended
	}

	pub fn is_working(&self) -> bool {
		self.status.working == Some(true)
	}

	/// A follow is on its way, and its answer was not read yet.
	pub fn is_following(&self) -> bool {
		self.following
	}

	pub fn is_asking(&self) -> bool {
		self.status.asking == Some(true)
	}

	fn shows_now(&self) -> bool {
		// Of its page the file told nothing new, where it goes on from what the app knows.
		let is_same = self.early.as_ref().is_some_and(|early| !early.reset && early.entries.is_empty() && self.status.session_id == self.session_id);
		self.is_current && (!self.is_asking() || self.known.is_some() || is_same)
	}

	pub fn state(&self) -> State {
		State {
			session_id: self.session_id.clone(),
			is_current: self.is_current,
			is_asking: self.is_asking(),
			shows_now: self.shows_now(),
			has_more: self.has_more,
			has_ended: self.has_ended,
			held_messages: self.held_messages(),
			is_settled: self.is_settled(),
			can_edit_waiting: self.edits_allowed,
			can_remove_waiting: self.removes_allowed,
			is_unpinning: self.is_unpinning(),
			is_thinking: self.is_thinking(),
			with_agent: self.with_agent(),
		}
	}

	fn is_thinking(&self) -> bool {
		let answers = self.reply.as_ref().is_some_and(|reply| !reply.blocks.is_empty());
		let runs = self.turns.last().and_then(|turn| turn.steps().last()).is_some_and(|step| step.result.is_none());
		self.is_working() && !answers && !runs
	}

	fn with_agent(&self) -> Vec<String> {
		if !self.is_working() {
			return Vec::new();
		}
		let in_line = |message: &Pending| self.status.waiting.iter().flatten().any(|item| item.submission.as_deref() == Some(&message.id));
		let here: Vec<&Pending> = self.outbox.iter().filter(|message| message.sent && message.problem.is_none() && !message.in_doubt && !message.taken_back && !in_line(message)).collect();
		// The computer that changes or takes back by number tells its whole line: what it took and is not in it, the agent has.
		let has: Vec<String> = here.iter().filter(|message| message.taken && (self.edits_allowed || self.removes_allowed)).map(|message| message.id.clone()).collect();
		if !has.is_empty() {
			return has;
		}
		// Its last turn is over, and it works: for the first of them, though the computer did not tell of that one yet.
		let is_over = self.turns.last().is_some_and(|turn| matches!(turn.work.iter().rfind(|work| !matches!(work, Work::Event(_))), Some(Work::Said { .. })));
		here.first().filter(|_| is_over || self.turns.is_empty()).map(|message| message.id.clone()).into_iter().collect()
	}

	/// What the user pinned for the agents, in order; none in a session of an older omp.
	pub fn pins(&self) -> &[FollowPin] {
		self.status.pins.as_deref().unwrap_or_default()
	}

	fn is_unpinning(&self) -> bool {
		self.unpinning.as_ref().is_some_and(|(id, pins)| pins == self.pins() && self.outbox.iter().any(|message| message.id == *id))
	}

	/// Pins `text` word for word for the agent and every subagent, as the command `/keep` typed in the message field
	/// does. `id` is its number, as a message's.
	pub fn pin(&mut self, id: String, text: &str) {
		self.send(id, format!("/keep {text}"), Vec::new(), false);
	}

	/// Unpins the pin at `index` of `pins()` by its place, as `/kept drop` does. Until the pins change, or the session
	/// answered without changing them, no other goes: its place may have moved.
	pub fn unpin(&mut self, id: String, index: usize) {
		if self.is_unpinning() || index >= self.pins().len() {
			return;
		}
		self.unpinning = Some((id.clone(), self.pins().to_vec()));
		self.send(id, format!("/kept drop {}", index + 1), Vec::new(), false);
	}

	/// Why what waits to go out is not on disk, when it is not: it is lost if the app ends before it goes.
	pub fn unkept(&self) -> Option<String> {
		if self.outbox.iter().all(|message| message.taken) {
			return None;
		}
		if self.is_copy_closed {
			return Some("Not saved: the file of this conversation here cannot be read".to_owned());
		}
		self.outbox.iter().find_map(|message| message.waits.as_ref().map(|waits| format!("Not sent yet: {}", waits.sentence())))
	}

	/// Something waits to be sent that the computer has not refused.
	pub fn is_sending(&self) -> bool {
		self.outbox.iter().any(|message| message.problem.is_none() && !message.taken)
	}

	/// Nothing is on its way out, nothing waits to go, and no request of the app waits for its answer: a change of a
	/// waiting message, from its save on, a take back, or a page above it asked for. The app may close the session when
	/// it is not shown; one closed before an answer would never tell the app.
	pub fn is_settled(&self) -> bool {
		let asked = |purpose: &Purpose| match purpose {
			Purpose::Edit { .. } | Purpose::Remove { .. } => true,
			Purpose::History { requests, .. } | Purpose::Steps { requests, .. } => !requests.is_empty(),
			Purpose::Follow | Purpose::Prompt | Purpose::Whole { .. } => false,
		};
		self.delivery == Delivery::Idle && !self.is_sending() && self.edits_saving.is_empty() && !self.purposes.values().any(asked)
	}

	/// The pictures of a message sent from here, while the app has them: the computer's copy leaves them out.
	pub fn pictures(&self, entry: &str) -> &[Image] {
		self.pictures.get(entry).map_or(&[], Vec::as_slice)
	}

	/// The computer knows messages by their numbers (CONTRACT 3c): its status tells what it took, and an entry which
	/// message it came of. An older one says neither, and the text decides.
	fn knows_numbers(&self) -> bool {
		self.status.taken.is_some()
	}

	/// The message on its way now, and whether it is out or only being written down.
	fn in_flight(&self) -> Option<(&str, bool)> {
		match &self.delivery {
			Delivery::Idle => None,
			Delivery::Writing { outgoing, .. } => Some((&outgoing.id, false)),
			Delivery::Calling { outgoing, .. } => Some((&outgoing.id, true)),
		}
	}

	// MARK: Input, in order

	/// Each thing the app hands in goes through here: what the views read around the entries is compared before and
	/// after, and told when it changed.
	fn input<R>(&mut self, act: impl FnOnce(&mut Self) -> R) -> R {
		let (state, outbox, line, had) = (self.state(), self.ours(), self.line(), self.numbers_had());
		let result = act(self);
		let (now_outbox, now_line, now_had) = (self.ours(), self.line(), self.numbers_had());
		if now_outbox != outbox || now_line != line || now_had != had {
			self.changes.push(Change::Waiting { outbox: now_outbox, line: now_line, had: now_had });
		}
		let now = self.state();
		if now != state {
			self.changes.push(Change::State(now));
		}
		result
	}

	/// A frame of the session: its bytes, which the core reads itself.
	pub fn read(&mut self, bytes: &[u8]) -> Result<(), FrameError> {
		let value: Value = serde_json::from_slice(bytes).map_err(|error| FrameError::NotJson(error.to_string()))?;
		self.read_value(value)
	}

	fn read_value(&mut self, value: Value) -> Result<(), FrameError> {
		self.receive(frame_of(value)?);
		Ok(())
	}

	/// The hub's message with the session's answer to `call`, as the connection read it: its `data`, or why it said no.
	pub fn answered_message(&mut self, call: u64, bytes: &[u8]) {
		let result = match serde_json::from_slice::<Carried<RpcResponse>>(bytes) {
			Ok(Carried { f: RpcResponse { success: true, data, .. } }) => Ok(data.filter(|data| !data.is_null())),
			Ok(Carried { f: RpcResponse { error, command, .. } }) => Err(Failure::Refused(error.unwrap_or_else(|| format!("{command} failed")))),
			Err(error) => Err(Failure::Refused(format!("An answer not of its shape: {error}"))),
		};
		self.answered(call, result);
	}

	pub fn receive(&mut self, frame: RpcNotification) {
		self.input(|conversation| conversation.wired(Wired::Frame(Box::new(frame))));
	}

	/// The answer to `call`: its `data`, or why there is none, read where it came among the frames.
	pub fn answered(&mut self, call: u64, result: Result<Option<Value>, Failure>) {
		self.input(|conversation| conversation.wired(Wired::Answered(call, result)));
	}

	pub fn lost_connection(&mut self) {
		self.input(|conversation| conversation.wired(Wired::LostConnection));
	}

	/// The computer stopped telling of it: it ended, or its own connection broke.
	pub fn interrupted(&mut self) {
		self.input(|conversation| conversation.wired(Wired::Interrupted));
	}

	/// The copy that could not be read, while the phone was locked, can be read now.
	pub fn unlocked(&mut self) {
		self.input(|conversation| conversation.wired(Wired::Unlocked));
	}

	/// What the connection read waits, in order, while a copy is being opened.
	fn wired(&mut self, input: Wired) {
		if self.opening.is_some() || !self.held_input.is_empty() {
			self.held_input.push_back(input);
			return;
		}
		self.run(input);
	}

	fn run(&mut self, input: Wired) {
		match input {
			Wired::Snapshot(snapshot) => self.snapshot(*snapshot),
			Wired::Frame(frame) => self.frame(*frame),
			Wired::Answered(call, result) => self.answer(call, result),
			Wired::LostConnection => {
				(self.is_current, self.following) = (false, false);
				// What a follow of before is answered yet tells of a session nobody hears any more.
				self.purposes.retain(|_, purpose| !matches!(purpose, Purpose::Follow));
				self.save();
			}
			Wired::Interrupted => {
				self.is_current = false;
				self.set_reply(None);
				self.save();
			}
			Wired::Unlocked => self.unlock(),
		}
	}

	/// The copy of `conversation` the app was asked to open; frames and answers that waited for it follow.
	pub fn opened(&mut self, conversation: &str, found: Found) {
		self.input(|this| {
			match &mut this.opening {
				Some((opening, wanted)) if opening == conversation && wanted.is_none() => *wanted = Some(found),
				_ => return,
			}
			while this.opening.as_ref().is_none_or(|(_, found)| found.is_some()) {
				let Some(input) = this.held_input.pop_front() else { break };
				this.run(input);
			}
		});
	}

	/// What was found of `conversation`'s copy, once the app answered; else the copy is asked for and `input` waits for
	/// it, before all that came after it.
	fn copy_of(&mut self, conversation: &str, input: impl FnOnce() -> Wired) -> Option<Found> {
		match self.opening.take() {
			Some((opening, Some(found))) if opening == conversation => Some(found),
			_ => {
				self.opening = Some((conversation.to_owned(), None));
				self.held_input.push_front(input());
				self.effects.push(Effect::Open { conversation: conversation.to_owned() });
				None
			}
		}
	}

	fn frame(&mut self, frame: RpcNotification) {
		// The session told something of itself after the answer to its follow: the follow took, and the next need not wait.
		if self.is_current
			&& matches!(frame, RpcNotification::Entry(_) | RpcNotification::Status(_) | RpcNotification::Live(_) | RpcNotification::Tool(_))
		{
			self.refusals = 0;
			if self.backoff.take().is_some() && self.wants_follow {
				self.ask_follow();
			}
		}
		match frame {
			RpcNotification::Snapshot(frame) => self.snapshot(frame.snapshot),
			RpcNotification::Entry(frame) => {
				let Some(entry) = Entry::from_json(&frame.entry) else { return };
				// While the computer asks the session, what its file tells goes with the early page, and is read with the
				// session's own answer (CONTRACT 3d): nothing is concluded of it.
				if let Some(early) = self.early.as_mut().filter(|_| self.status.asking == Some(true)) {
					put(&mut early.entries, entry);
					return self.show_early();
				}
				// It can come before the answer to the message; after a break nothing would tell of it any more.
				self.arrived(std::slice::from_ref(&entry));
				self.leaf = entry.id.split('#').next().map(str::to_owned);
				self.append(vec![entry]);
			}
			RpcNotification::Status(frame) => self.status_frame(frame.status),
			RpcNotification::Live(frame) => self.live(&frame),
			RpcNotification::Tool(frame) => {
				let tool = self.tools.entry(frame.tool_call_id.clone()).or_default();
				if let Some(output) = frame.output {
					tool.output = output;
				}
				tool.done = frame.done.unwrap_or(false);
				tool.failed = frame.is_error.unwrap_or(false);
				let tool = tool.clone();
				self.changes.push(Change::Tool { call: frame.tool_call_id, tool });
			}
			RpcNotification::Ready(ready) => {
				self.edits_allowed = ready.supports_edit_queued_message == Some(true);
				self.removes_allowed = ready.supports_remove_waiting_message == Some(true);
			}
			RpcNotification::RpcAgentEvent(RpcAgentEvent::Notice(notice)) => self.notice(notice.level != NotifyType::Info, notice.message),
			// What a command sent from here answered, as `/keep` tells what it kept: quiet, as the terminal shows it.
			RpcNotification::CommandOutput(output) => self.notice(false, output.text.trim_end().to_owned()),
			_ => {}
		}
	}

	/// Something to know, after the last ones.
	fn notice(&mut self, is_problem: bool, text: String) {
		let keep = self.notices.len().saturating_sub(4);
		self.notices.drain(..keep);
		let id = self.notices.last().map_or(0, |last| last.id + 1);
		self.notices.push(Notice { id, is_problem, text });
		self.changes.push(Change::Notices(self.notices.clone()));
	}

	fn status_frame(&mut self, changes: Map<String, Value>) {
		// The conversation is known now, or another: its copy first.
		let next = changes.get("sessionId").and_then(Value::as_str).filter(|next| Some(*next) != self.session_id.as_deref()).map(str::to_owned);
		let found = match next.as_deref().filter(|_| !self.is_asking()) {
			Some(next) => match self.copy_of(next, || Wired::Frame(Box::new(RpcNotification::Status(omp_rpc::StatusFrame { status: changes.clone() })))) {
				Some(found) => Some((next.to_owned(), found)),
				None => return,
			},
			None => None,
		};
		let tells_taken = changes.contains_key("taken");
		self.merge(changes, false);
		// While the computer asks the session, a status gives the title and state to show, and nothing else: not another
		// conversation, not what was taken (CONTRACT 3d). The session's own answer tells those.
		if self.is_asking() {
			return;
		}
		if let Some((next, found)) = found {
			self.change_to(next, found);
			self.reconcile();
			self.save();
			self.deliver();
		}
		// Its status tells what it took whole, whenever that changes; an older one has a line that only text tells of.
		if tells_taken {
			self.listed(false);
		} else if !self.knows_numbers() {
			self.in_line();
		}
	}

	// MARK: Following

	/// Asks for the conversation: at once, or once a wait after refusals is over. The answer and what comes after it are
	/// read in their order; a busy session answers from its file first (CONTRACT 3d).
	pub fn follow(&mut self) {
		self.input(Self::ask_follow);
	}

	/// A follow goes only to a session not current, and none goes while one is on its way: the app asks whenever its list
	/// or its connection may have changed that, and the core decides in its turn, after all the connection told before.
	fn ask_follow(&mut self) {
		if self.following || self.is_current {
			return;
		}
		if self.backoff.is_some() {
			self.wants_follow = true;
			return;
		}
		(self.wants_follow, self.following) = (false, true);
		// The session tells these again right after the answer, from the process it runs in now.
		(self.agents_by_change, self.edits_allowed, self.removes_allowed, self.early) = (false, false, false, None);
		let after = if self.known().0.is_empty() { None } else { self.leaf.clone() };
		self.call(Purpose::Follow, Command::Follow(FollowCommand { after, limit: None, early: Some(true), tallies: self.gap.is_none().then_some(true) }));
	}

	/// The computer would not follow it, or closed it right after: the next follow waits twice as long as the one before,
	/// up to half a minute, unless the session tells something of itself meanwhile.
	pub fn refused(&mut self) {
		self.input(Self::back_off);
	}

	fn back_off(&mut self) {
		// The session is asked again once the wait is over.
		self.wants_follow = true;
		self.refusals += 1;
		let seconds = 2_u64.saturating_pow(self.refusals).min(30);
		self.backoff = Some(self.wake(seconds * 1_000));
	}

	fn wake(&mut self, after_ms: u64) -> u64 {
		self.wakes += 1;
		self.effects.push(Effect::Wake { wake: self.wakes, after_ms });
		self.wakes
	}

	/// The time asked for by [`Effect::Wake`] has passed.
	pub fn woke(&mut self, wake: u64) {
		self.input(|this| {
			if this.backoff == Some(wake) {
				this.backoff = None;
				if this.wants_follow {
					this.ask_follow();
				}
			}
			if this.retry == Some(wake) {
				this.retry = None;
				this.deliver();
			}
		});
	}

	fn call(&mut self, purpose: Purpose, command: Command) -> u64 {
		self.calls += 1;
		self.purposes.insert(self.calls, purpose);
		self.effects.push(Effect::Call { call: self.calls, command });
		self.calls
	}

	fn answer(&mut self, call: u64, result: Result<Option<Value>, Failure>) {
		let Some(purpose) = self.purposes.remove(&call) else { return };
		match purpose {
			Purpose::Follow => {
				self.following = false;
				match result.and_then(decoded::<FollowCommand>) {
					Ok(snapshot) => self.snapshot(snapshot),
					Err(Failure::Refused(_)) => self.back_off(),
					Err(Failure::Disconnected) => {}
				}
			}
			Purpose::Prompt => self.answered_prompt(call, result.and_then(decoded::<PromptCommand>)),
			Purpose::Edit { submission, edit } => self.answered_edit(&submission, edit, result.and_then(decoded::<EditQueuedMessageCommand>).map(|answer| answer.edited)),
			Purpose::Remove { submission, request } => {
				let outcome = self.answered_take_back(&submission, result.and_then(decoded::<RemoveWaitingMessageCommand>).map(|answer| answer.removed));
				self.answer_request(request, outcome);
			}
			Purpose::History { first, requests } => {
				self.loading_older = None;
				let outcome = match result.and_then(decoded::<GetHistoryPageCommand>) {
					Ok(page) => {
						self.older(&first, page);
						Outcome::Done(true)
					}
					Err(failure) => Outcome::Failed(failure.to_string()),
				};
				for request in requests {
					self.answer_request(request, outcome.clone());
				}
			}
			Purpose::Steps { from, to, requests } => {
				let outcome = match result.and_then(decoded::<GetHistoryPageCommand>) {
					Ok(steps) => Outcome::Done(self.unfolded(&from, &to, &steps)),
					Err(failure) => Outcome::Failed(failure.to_string()),
				};
				for request in requests {
					self.answer_request(request, outcome.clone());
				}
			}
			Purpose::Whole { change } => {
				self.resolving.remove(&change);
				// Not had now: asked for again after the next follow.
				if let Ok(whole) = result.and_then(decoded::<GetEntryCommand>) {
					self.resolved(&change, &whole);
				}
			}
		}
	}

	/// What the app asked for under `request` ended so.
	pub(super) fn answer_request(&mut self, request: String, outcome: Outcome) {
		self.changes.push(Change::Answered { request, outcome });
	}

	fn snapshot(&mut self, snapshot: FollowSnapshot) {
		let asking = snapshot.status.asking == Some(true);
		// Another conversation, or ours whose copy could not be read: its copy first, and the snapshot waits for it. While
		// the computer asks the session, the conversation is not another yet.
		let next = snapshot.status.session_id.clone().filter(|next| !asking && Some(next) != self.session_id.as_ref());
		let found = match next.clone().or_else(|| self.session_id.clone().filter(|_| self.is_copy_closed)) {
			Some(conversation) => match self.copy_of(&conversation, || Wired::Snapshot(Box::new(snapshot.clone()))) {
				Some(found) => Some(found),
				None => return,
			},
			None => None,
		};
		let received: Vec<Entry> = snapshot.entries.iter().filter_map(Entry::from_json).collect();
		let status = serde_json::to_value(&snapshot.status).ok().and_then(|value| if let Value::Object(map) = value { Some(map) } else { None });
		self.merge(status.unwrap_or_default(), true);
		self.agents_by_change = snapshot.agent_changes == Some(true);
		let mut found = found;
		if next.is_none()
			&& let Some(found) = found.take()
		{
			self.open_copy(found);
		}
		if asking {
			// From the file, while the computer asks the session: it shows, with the early status's title and state, and
			// nothing else changes.
			let leaf = snapshot.leaf.or_else(|| received.last().map(|entry| entry.id.clone()));
			self.early = Some(Early { entries: received, reset: snapshot.reset, has_more: snapshot.has_more, leaf });
			self.is_current = true;
			return self.show_early();
		}
		self.hide_early();
		// The session's own snapshot: an increment on the early page, or the conversation anew. Read together, once.
		let (page, reset, more, leaf) = match self.early.take() {
			Some(early) if !snapshot.reset => {
				let ids: HashSet<String> = early.entries.iter().map(|entry| entry.id.clone()).collect();
				let mut page = early.entries;
				page.extend(received.into_iter().filter(|entry| !ids.contains(&entry.id)));
				(page, early.reset, early.has_more, snapshot.leaf.or(early.leaf))
			}
			_ => (received, snapshot.reset, snapshot.has_more, snapshot.leaf),
		};
		let before = self.entries.last().map(|entry| entry.id.clone());
		// A fork goes on from the same entries, and is another conversation all the same.
		if let (Some(next), Some(found)) = (next, found) {
			self.change_to(next, found);
		}
		let known: HashSet<String> = self.entries.iter().map(|entry| entry.id.clone()).collect();
		let last = page.last().map(|entry| entry.id.clone());
		self.show(page, reset, more);
		self.set_reply(snapshot.reply.as_deref().map(Reply::of));
		self.leaf = leaf.or(last).or(self.leaf.take());
		// Only the newest page came, and where the app was before the break is not on it: what came between is read
		// first, for what went out before the break. A gap stays open until it is read, also through another follow; all
		// of the history closes it. One with nothing waiting for it is not kept.
		if reset {
			let end = self.gap.take().or(before);
			let outstanding: Vec<bool> = self.outbox.iter().map(|message| message.sent || message.taken || message.before_gap).collect();
			let is_on_page = end.as_ref().is_some_and(|id| self.entries.iter().any(|entry| entry.id == *id));
			self.gap = end.filter(|_| more && outstanding.contains(&true) && !is_on_page);
			let is_gap = self.gap.is_some();
			for (message, outstanding) in self.outbox.iter_mut().zip(outstanding) {
				message.before_gap = is_gap && outstanding;
			}
		}
		// What is new is read as if it came by itself, and so is the line: all of it is news to a follow.
		let new: Vec<Entry> = self.entries.iter().filter(|entry| !known.contains(&entry.id)).cloned().collect();
		self.arrived(&new);
		self.line = Vec::new();
		if self.knows_numbers() {
			self.listed(true);
		} else {
			self.in_line();
			self.settle();
		}
		self.is_current = true;
		self.save();
		// Changes whose outcome is still open are asked after every follow the session answered, also one that brought
		// nothing new: a restart or a lost answer leaves them there.
		self.resolve_unsettled();
		self.fill_gap();
		self.deliver();
	}

	/// What the app knows of the conversation, its entries and whether there are more above, whatever shows meanwhile.
	fn known(&self) -> (&[Entry], bool) {
		self.known.as_ref().map_or((&self.entries, self.has_more), |known| (&known.entries, known.has_more))
	}

	/// Shows the file's page while the computer asks the session, which can take long when it is busy. A page of another
	/// conversation does not show, nor one the app does not know yet: whether it goes there, the session tells, and what
	/// is written meanwhile must be for what shows.
	fn show_early(&mut self) {
		let is_ours = self.session_id.is_some() && self.status.session_id == self.session_id;
		let Some(early) = self.early.as_ref().filter(|early| is_ours && !early.entries.is_empty()) else { return self.hide_early() };
		let known = self.known.take().unwrap_or_else(|| Known { entries: self.entries.clone(), has_more: self.has_more });
		let mut entries = if early.reset { Vec::new() } else { known.entries.clone() };
		for entry in &early.entries {
			put(&mut entries, entry.clone());
		}
		self.has_more = if early.reset { early.has_more } else { known.has_more };
		self.known = Some(known);
		// What was heard of a reply before the connection broke: the page has it whole, or is of another turn.
		self.set_reply(None);
		self.changes.push(Change::Entries(entries.clone()));
		self.set_entries(entries, 0);
	}

	/// What the app knows is what it has again: the session's own answer is read against that. The app draws what came of
	/// both at once.
	fn hide_early(&mut self) {
		let Some(known) = self.known.take() else { return };
		self.has_more = known.has_more;
		self.changes.push(Change::Entries(known.entries.clone()));
		self.set_entries(known.entries, 0);
	}

	/// What a snapshot brings, in place of what shows or after it.
	fn show(&mut self, received: Vec<Entry>, reset: bool, has_more: bool) {
		if reset {
			self.has_more = has_more;
			let gone: Vec<String> = self.tools.drain().map(|(call, _)| call).collect();
			if !gone.is_empty() {
				self.changes.push(Change::ToolsGone(gone));
			}
			self.changes.push(Change::Entries(received.clone()));
			self.set_entries(received, 0);
		} else {
			self.append(received);
		}
	}

	/// The entries, of which those from `changed` on are new or other than they were.
	fn set_entries(&mut self, entries: Vec<Entry>, changed: usize) {
		self.entries = entries;
		// The turns lose what changed, take it again, and those that changed on the way are told.
		let taken_back = self.turn_bounds.take_back(changed);
		let added = self.entries[changed..].iter().map(|entry| self.turn_bounds.add(entry)).min();
		if let Some(from) = taken_back.into_iter().chain(added).min() {
			let last_before = self.turns.len().checked_sub(1);
			let bounds = &self.turn_bounds.bounds()[from..];
			self.turns.truncate(from);
			self.turns.extend(bounds.iter().map(|bounds| Turn::at(bounds, &self.entries)));
			let last_now = self.turns.len().checked_sub(1);
			self.tell_turns(from);
			// The last turn's rows are those of a running turn while the session works: the turn that was last and the one
			// that is last now are listed again with those that changed.
			self.relist([last_before, last_now].into_iter().flatten().fold(from, usize::min));
		}
	}

	/// The turns from `from` on are told, once for all that changed them before the app is told: an earlier change of
	/// them that waits to be told is taken into this one, from the lower of both, so that each told turn is as it is now.
	fn tell_turns(&mut self, from: usize) {
		let earlier = self.changes.iter().position(|change| matches!(change, Change::Turns { .. })).map(|at| self.changes.remove(at));
		let from = match earlier {
			Some(Change::Turns { from: was, .. }) => was.min(from),
			_ => from,
		};
		self.changes.push(Change::Turns { from, turns: self.turn_bounds.bounds()[from..].to_vec() });
	}

	/// The rows of the turns from `from` on are made again; what differs from them is told, from the first row that
	/// differs: a row above it is never made anew, and one made again the same is not told.
	fn relist(&mut self, from: usize) {
		let first = self.row_starts.get(from).copied().unwrap_or(self.rows.len());
		let working = self.is_working();
		let last = self.turns.len().checked_sub(1);
		let mut rows = Vec::new();
		self.row_starts.truncate(from);
		for (at, turn) in self.turns.iter().enumerate().skip(from) {
			self.row_starts.push(first + rows.len());
			rows.extend(Row::of_turn(turn, working && Some(at) == last));
		}
		let same = self.rows[first..].iter().zip(&rows).take_while(|(was, now)| was == now).count();
		if same == rows.len() && first + same == self.rows.len() {
			return;
		}
		// The first row that changed, where it is the same phase still, is told by its items from the first that changed:
		// a busy phase grows by one step at a time, and has hundreds.
		let mut kept = same;
		if let (Some(Row::Work { id: was_id, items: was }), Some(Row::Work { id, items })) = (self.rows.get(first + same), rows.get(same))
			&& was_id == id
		{
			let from = was.iter().zip(items).take_while(|(was, now)| was == now).count();
			self.changes.push(Change::Items { row: first + same, from, items: items[from..].to_vec(), tally: Tally::of(items) });
			kept += 1;
		}
		let told: Vec<Row> = rows.split_off(kept);
		let is_told = self.rows.get(first + kept..) != Some(told.as_slice());
		self.rows.truncate(first + same);
		self.rows.extend(rows.drain(same..));
		self.rows.extend(told.iter().cloned());
		if is_told {
			self.changes.push(Change::Rows { from: first + kept, rows: told });
		}
	}

	pub fn turn_bounds(&self) -> &[TurnBounds] {
		self.turn_bounds.bounds()
	}

	fn append(&mut self, received: Vec<Entry>) {
		if received.is_empty() {
			return;
		}
		self.changes.push(Change::Put(received.clone()));
		let mut next = std::mem::take(&mut self.entries);
		let mut changed = next.len();
		let mut gone = Vec::new();
		for entry in received {
			if entry.role() == Some("assistant") {
				self.set_reply(None);
			}
			if let Some(call) = entry.message.as_ref().and_then(|message| message.tool_call_id.as_ref())
				&& self.tools.remove(call).is_some()
			{
				gone.push(call.clone());
			}
			changed = changed.min(put(&mut next, entry));
		}
		self.set_entries(next, changed);
		if !gone.is_empty() {
			self.changes.push(Change::ToolsGone(gone));
		}
	}

	fn set_reply(&mut self, reply: Option<Reply>) {
		if self.reply.is_none() && reply.is_none() {
			return;
		}
		self.changes.push(Change::Reply(reply.clone()));
		self.reply = reply;
	}

	fn live(&mut self, frame: &LiveFrame) {
		if frame.phase == Some(ReplyPhase::End) {
			return self.set_reply(None);
		}
		if frame.phase == Some(ReplyPhase::Start) || self.reply.is_none() {
			self.set_reply(Some(Reply::default()));
		}
		let Some(reply) = &mut self.reply else { return };
		let changes = reply.add(frame);
		if reply.fold() {
			self.changes.push(Change::Reply(Some(reply.clone())));
		} else {
			self.changes.extend(changes);
		}
	}

	/// The fields of a status that changed; `agents` as the status tells them, if it names them: all of them, or, when
	/// the follow's answer said `agentChanges`, only those that changed or came, by id, with the ids of those that left in
	/// `agentsGone`. A snapshot's status is whole: what it leaves out is gone. What changed is told by kind: the status
	/// but its agents, when a field of it changed; the agents by id, so that one agent changed crosses as one.
	fn merge(&mut self, mut changes: Map<String, Value>, snapshot: bool) {
		let agents = changes.remove("agents");
		let gone: Vec<String> = changes.remove("agentsGone").and_then(|gone| serde_json::from_value(gone).ok()).unwrap_or_default();
		if snapshot {
			self.fields = Map::new();
		}
		for (field, value) in changes {
			if value.is_null() {
				self.fields.remove(&field);
			} else {
				self.fields.insert(field, value);
			}
		}
		let old = self.status.agents.take();
		// Absent: as they were; null: none; else the list, whole or by id.
		let named: Option<Option<Vec<FollowAgent>>> = agents.map(|agents| if agents.is_null() { None } else { serde_json::from_value(agents).ok() });
		let by_id = !snapshot && (self.agents_by_change || named.is_none());
		let (list, change) = match named {
			None if snapshot => self.agents_whole(old.as_deref(), None),
			None if gone.is_empty() => (old, None),
			named if by_id => {
				let mut list = old.unwrap_or_default();
				let change = by_change(&mut list, &mut self.agent_at, named.flatten().unwrap_or_default(), &gone);
				(Some(list), change)
			}
			named => self.agents_whole(old.as_deref(), named.flatten()),
		};
		match serde_json::from_value::<FollowStatus>(Value::Object(self.fields.clone())) {
			Ok(status) if status != self.status => {
				self.changes.push(Change::Status(Box::new(status.clone())));
				let was_working = self.is_working();
				self.status = status;
				// While a turn runs all it says shows: its rows are made again when that changes.
				if self.is_working() != was_working
					&& let Some(last) = self.turns.len().checked_sub(1)
				{
					self.relist(last);
				}
			}
			_ => {}
		}
		self.changes.extend(change);
		self.status.agents = list;
	}

	/// The agents told whole: by id where that gives them as they are, else anew; the index follows them.
	fn agents_whole(&mut self, old: Option<&[FollowAgent]>, new: Option<Vec<FollowAgent>>) -> (Option<Vec<FollowAgent>>, Option<Change>) {
		let change = agents_anew(old.unwrap_or_default(), new.as_deref().unwrap_or_default());
		self.agent_at = index_of(new.as_deref().unwrap_or_default());
		(new, change)
	}

	/// Another conversation in this terminal. What waits to be sent stays with its own; what the computer took goes along:
	/// a fork keeps its line, numbers and all, and a new or resumed conversation at the terminal leaves it out of what it
	/// takes, which tells that it was taken back there.
	fn change_to(&mut self, next: String, found: Found) {
		let along: Vec<Pending> = if self.knows_numbers() { self.outbox.iter().filter(|message| message.taken).cloned().collect() } else { Vec::new() };
		// The message being written down to go stays with its own conversation, where it never went.
		if let Delivery::Writing { outgoing, .. } = &self.delivery {
			let id = outgoing.id.clone();
			self.did_not_go(&id);
		}
		if self.session_id.is_some() {
			self.outbox.retain(|message| !message.taken);
			self.save();
			self.outbox = Vec::new();
		}
		self.session_id = Some(next);
		self.open_copy(found);
		self.outbox.extend(along);
	}

	/// What the app kept of the conversation waits before what was written since. What went out of it, and what the
	/// computer took, is settled by the follow, which tells what came since.
	fn open_copy(&mut self, found: Found) {
		let (kept, is_copy_closed) = read(found);
		self.is_kept = kept.is_some();
		self.is_copy_closed = is_copy_closed;
		let kept = kept.unwrap_or_default();
		self.gap = kept.gap;
		self.edits_not_taken = kept.edits_not_taken;
		self.edits_unsettled = kept.edits_unsettled;
		let mut waiting = kept.outbox;
		waiting.append(&mut self.outbox);
		self.outbox = waiting;
		self.changes.push(Change::NotTaken(self.edits_not_taken.clone()));
	}

	/// Reads the copy that could not be read while the phone was locked; until a follow, nothing tells what came of it.
	fn unlock(&mut self) {
		let Some(conversation) = self.session_id.clone().filter(|_| self.is_copy_closed) else { return };
		let Some(found) = self.copy_of(&conversation, || Wired::Unlocked) else { return };
		self.open_copy(found);
		// While the computer asks the session, nothing is concluded: the session's own snapshot reconciles.
		if self.is_current && !self.is_asking() {
			self.reconcile();
		}
		self.save();
		self.deliver();
	}

	// MARK: Older entries, and the gap of a break

	/// Loads the page above the first entry, when there is one to load. `request`, the app's, is answered once that page
	/// came, or at once with `Done(false)` when there is none to load now.
	pub fn load_older(&mut self, request: Option<String>) {
		self.input(|this| {
			if !this.ask_older(request.clone())
				&& let Some(request) = request
			{
				this.answer_request(request, Outcome::Done(false));
			}
		});
	}

	/// Asks for the page above, or joins the request to the one on its way; false when there is none to load now.
	fn ask_older(&mut self, request: Option<String>) -> bool {
		// While the computer asks the session, the conversation can be another by its answer: nothing is read before it.
		if !self.has_more || !self.is_current || self.is_asking() {
			return false;
		}
		if let Some(Purpose::History { requests, .. }) = self.loading_older.and_then(|call| self.purposes.get_mut(&call)) {
			requests.extend(request);
			return true;
		}
		let Some(first) = self.entries.first().map(|entry| entry.id.clone()) else { return false };
		// What waits to be found in a gap is found by its entry: nothing of it is kept back.
		let command = GetHistoryPageCommand { before: Some(first.clone()), limit: Some(30), compact: Some(true), tallies: self.gap.is_none().then_some(true), from: None, to: None };
		self.loading_older = Some(self.call(Purpose::History { first, requests: request.into_iter().collect() }, Command::History(command)));
		true
	}

	/// Loads the steps of the stretch `from` that the computer kept back, once the reader opens it: the last of them where
	/// there are many, the rest again as a stretch. `request` is answered once they are there, or at once when there are
	/// none to load.
	pub fn unfold(&mut self, from: &str, request: String) {
		self.input(|this| {
			let to = this.entries.iter().find(|entry| entry.id == from).and_then(|entry| entry.to.clone());
			// While the computer asks the session, it reads the conversation of the page it told: the one that shows, or none.
			let is_read = this.is_current && (!this.is_asking() || this.known.is_some());
			let Some(to) = to.filter(|_| is_read) else { return this.answer_request(request, Outcome::Done(false)) };
			let same = |purpose: &&mut Purpose| matches!(purpose, Purpose::Steps { from: asked, to: until, .. } if asked == from && *until == to);
			if let Some(Purpose::Steps { requests, .. }) = this.purposes.values_mut().find(same) {
				return requests.push(request);
			}
			let command = GetHistoryPageCommand { before: None, limit: None, compact: Some(true), tallies: Some(true), from: Some(from.to_owned()), to: Some(to.clone()) };
			this.call(Purpose::Steps { from: from.to_owned(), to, requests: vec![request] }, Command::History(command));
		});
	}

	/// Puts the steps in the place of their stretch, where it still stands (in what shows alone, while the computer asks
	/// the session); false when these are not its steps, as from a
	/// computer that does not know stretches.
	fn unfolded(&mut self, from: &str, to: &str, steps: &HistoryPage) -> bool {
		let Some(at) = self.entries.iter().position(|entry| entry.id == from && entry.to.as_deref() == Some(to)) else { return false };
		let steps: Vec<Entry> = steps.entries.iter().filter_map(Entry::from_json).collect();
		let last = steps.iter().rev().find(|entry| entry.role() != Some("toolResult"));
		if steps.first().is_none_or(|entry| entry.id != from) || last.is_none_or(|entry| entry.to.as_deref().unwrap_or(&entry.id) != to) {
			return false;
		}
		let mut entries = std::mem::take(&mut self.entries);
		entries.splice(at..=at, steps);
		self.changes.push(Change::Entries(entries.clone()));
		self.set_entries(entries, at);
		true
	}

	/// Reads the pages between the newest one and the entry the app knew last before the break, so that what is waited
	/// for is found by its number before anything is taken for taken back or for never arrived.
	fn fill_gap(&mut self) {
		if self.gap.is_some() && self.outbox.iter().any(|message| message.before_gap) {
			self.ask_older(None);
		}
	}

	/// The page above `first`.
	fn older(&mut self, first: &str, page: HistoryPage) {
		if self.known.is_some() || self.entries.first().map(|entry| entry.id.as_str()) != Some(first) {
			return;
		}
		let older: Vec<Entry> = page.entries.iter().filter_map(Entry::from_json).collect();
		self.changes.push(Change::Older(older.clone()));
		let mut entries = older.clone();
		entries.append(&mut self.entries);
		self.has_more = page.has_more;
		self.set_entries(entries, 0);
		// What came during a break, after the entry the app knew last, is read as if it came by itself.
		if let Some(end) = self.gap.clone() {
			let after = older.iter().position(|entry| entry.id == end).map_or(&older[..], |at| &older[at + 1..]);
			self.arrived(after);
		}
		// A number found later always wins, also before the entry known last: its message is there, and its entry tells of
		// an open change of it, as when it came.
		let numbered: Vec<Entry> = older
			.iter()
			.filter(|entry| entry.message.as_ref().and_then(|message| message.submission.as_ref()).is_some_and(|number| self.outbox.iter().any(|message| message.id == *number)))
			.cloned()
			.collect();
		self.arrived(&numbered);
		// What came during the break is all here now: what waited for it is decided.
		if let Some(end) = self.gap.clone() {
			if !self.has_more || self.entries.iter().any(|entry| entry.id == end) {
				self.gap = None;
				for message in &mut self.outbox {
					message.before_gap = false;
				}
				if self.knows_numbers() {
					self.listed(true);
				}
				self.save();
				// What never arrived goes again now: nothing else may come that would send it.
				self.deliver();
			} else if !older.is_empty() {
				self.fill_gap();
			}
		}
	}

	// MARK: Keeping

	/// Keeps the copy, once the conversation has something to keep; without a conversation yet, what was written is
	/// noted by the process and folder, and comes back as a draft after a restart.
	pub fn save(&mut self) {
		self.keep();
	}

	/// Keeps the copy, and the number of the save that does it.
	fn keep(&mut self) -> Option<u64> {
		let Some(session_id) = self.session_id.clone() else {
			let waiting: Vec<Pending> = self.outbox.iter().filter(|message| !message.sent).cloned().collect();
			if waiting.is_empty() {
				if std::mem::take(&mut self.noted) {
					self.effects.push(Effect::ForgetNote { pid: self.pid });
				}
			} else {
				self.noted = true;
				let note = Note { pid: self.pid, folder: self.folder.clone(), messages: waiting };
				self.effects.push(Effect::Note { pid: self.pid, bytes: note.bytes() });
			}
			return None;
		};
		if self.is_copy_closed || !(self.is_kept || !self.known().0.is_empty() || !self.outbox.is_empty()) {
			return None;
		}
		self.is_kept = true;
		let (entries, has_more) = self.known();
		let start = kept_from(entries);
		let kept = Kept {
			entries: entries[start..].to_vec(),
			has_more: has_more || start > 0,
			leaf: self.leaf.clone(),
			outbox: self.outbox.clone(),
			gap: self.gap.clone(),
			edits_not_taken: self.edits_not_taken.clone(),
			edits_unsettled: self.edits_unsettled.clone(),
		};
		self.saves += 1;
		self.unsaved.insert(self.saves, session_id.clone());
		self.effects.push(Effect::Save { conversation: session_id, save: self.saves, bytes: kept.bytes() });
		if std::mem::take(&mut self.noted) {
			self.note_settled_by = Some(self.saves);
		}
		Some(self.saves)
	}

	/// Save `save` is on disk, and with it every earlier save of its conversation.
	pub fn saved(&mut self, save: u64) {
		self.input(|this| {
			let Some(conversation) = this.unsaved.remove(&save) else { return };
			this.unsaved.retain(|number, of| *number > save || *of != conversation);
			if this.note_settled_by.is_some_and(|settles| settles <= save) {
				this.note_settled_by = None;
				this.effects.push(Effect::ForgetNote { pid: this.pid });
			}
			this.written();
		});
	}

	/// Save `save` could not be written: a message it marked sent does not go out, as it would go again should the app
	/// end now, and is tried again in a while; a change of a message does not go.
	pub fn not_saved(&mut self, save: u64, why: String) {
		self.input(|this| {
			let Some(conversation) = this.unsaved.remove(&save) else { return };
			this.unsaved.retain(|number, of| *number > save || *of != conversation);
			this.unwritten(save, &why);
		});
	}
}

/// What the computer's hub carries for a session: a frame, or an answer, in `f`.
#[derive(Deserialize)]
struct Carried<T> {
	f: T,
}

/// A message of the computer's hub for a session, as the connection read it: the frame it carries, read whole, so that
/// the conversation only takes it in.
pub fn frame_of_message(bytes: &[u8]) -> Result<RpcNotification, FrameError> {
	let carried: Carried<Value> = serde_json::from_slice(bytes).map_err(FrameError::of)?;
	frame_of(carried.f)
}

fn frame_of(value: Value) -> Result<RpcNotification, FrameError> {
	RpcNotification::from_value(value).map_err(|error| FrameError::Malformed(error.to_string()))
}

impl FrameError {
	/// Bytes that are no JSON, or JSON not of the shape asked for.
	pub fn of(error: serde_json::Error) -> FrameError {
		if error.is_data() { FrameError::Malformed(error.to_string()) } else { FrameError::NotJson(error.to_string()) }
	}
}

fn decoded<C: omp_rpc::Command>(data: Option<Value>) -> Result<C::Output, Failure> {
	C::decode(data).map_err(|error| Failure::Refused(format!("An answer that could not be read: {error}")))
}

/// Where each agent stands in `list`, by its id.
fn index_of(list: &[FollowAgent]) -> HashMap<String, usize> {
	list.iter().enumerate().map(|(at, agent)| (agent.id.clone(), at)).collect()
}

/// A change told by id: each agent in its place, found by `at`, or at the end; those gone out. One agent changed costs
/// the same however many there are; one gone moves those after it.
fn by_change(known: &mut Vec<FollowAgent>, at: &mut HashMap<String, usize>, named: Vec<FollowAgent>, gone: &[String]) -> Option<Change> {
	let mut put = Vec::new();
	for agent in named {
		match at.get(&agent.id) {
			Some(&index) if known[index] == agent => {}
			Some(&index) => {
				known[index] = agent.clone();
				put.push(agent);
			}
			None => {
				at.insert(agent.id.clone(), known.len());
				known.push(agent.clone());
				put.push(agent);
			}
		}
	}
	let gone: Vec<String> = gone.iter().filter(|id| at.contains_key(*id)).cloned().collect();
	if !gone.is_empty() {
		known.retain(|agent| !gone.contains(&agent.id));
		*at = index_of(known);
	}
	(!put.is_empty() || !gone.is_empty()).then_some(Change::Agents { put, gone })
}

/// What changed from `old` to `new`, told whole: by id where that gives `new` as it is, else the list anew.
fn agents_anew(old: &[FollowAgent], new: &[FollowAgent]) -> Option<Change> {
	if old == new {
		return None;
	}
	let (was, now) = (index_of(old), index_of(new));
	let gone: Vec<String> = old.iter().filter(|agent| !now.contains_key(&agent.id)).map(|agent| agent.id.clone()).collect();
	let put: Vec<FollowAgent> = new.iter().filter(|agent| was.get(&agent.id).is_none_or(|&at| old[at] != **agent)).cloned().collect();
	let mut told = old.to_vec();
	by_change(&mut told, &mut was.clone(), put.clone(), &gone);
	if told == new { Some(Change::Agents { put, gone }) } else { Some(Change::AllAgents(new.to_vec())) }
}

/// Puts an entry in the place of the one with its id, or at the end; where it stands. A snapshot and the first frames
/// after it can both carry one.
fn put(entries: &mut Vec<Entry>, entry: Entry) -> usize {
	match entries.iter().rposition(|known| known.id == entry.id) {
		Some(at) => {
			entries[at] = entry;
			at
		}
		None => {
			entries.push(entry);
			entries.len() - 1
		}
	}
}
