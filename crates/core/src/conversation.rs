//! One open session: its conversation, what it does now, and what waits to be sent to it. It does no I/O and waits for
//! nothing: the app feeds it frames, answers and what the user did, and does what it asks ([`Effect`]): keep this copy,
//! open that one, send this message. So the rules of sending hold the same in every app and in tests.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};

use omp_rpc::{
	FollowCommand, FollowSnapshot, FollowStatus, GetHistoryPageCommand, HistoryPage, ImageContent, LitImage, LiveFrame, NotifyType,
	PromptAck, PromptCommand, ReplyPhase, RpcAgentEvent, RpcNotification, StreamingBehavior,
};
use serde_json::{Map, Value};

use crate::copy::{ENTRIES, Found, Image, Kept, Pending};
use crate::entry::Entry;
use crate::turn::Turn;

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
}

/// The reply being written, in the order it comes: some models think, speak and work in turns within one reply.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Reply {
	pub blocks: Vec<ReplyBlock>,
}

impl Reply {
	fn begin(&mut self, kind: BlockKind) {
		let id = self.blocks.last().map_or(0, |block| block.id + 1);
		self.blocks.push(ReplyBlock { id, kind, text: String::new(), tool: None, intent: None, lines: 0 });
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

#[derive(Debug, Clone, Default, PartialEq)]
pub struct RunningTool {
	pub output: String,
	pub done: bool,
	pub failed: bool,
}

/// Something to know that no entry keeps.
#[derive(Debug, Clone, PartialEq)]
pub struct Notice {
	pub is_problem: bool,
	pub text: String,
}

/// A message on its way out: written down first, then sent once that is on disk.
#[derive(Debug, Clone, PartialEq)]
struct Outgoing {
	id: String,
	/// The conversation it was written for.
	conversation: Option<String>,
}

/// What the conversation asks the app to do, in the order given.
#[derive(Debug, Clone, PartialEq)]
pub enum Effect {
	/// Keep `bytes` as the copy of `conversation`, in place of the one before and after every earlier save of it, and
	/// answer with [`Conversation::saved`] once they are on disk or [`Conversation::not_saved`]. An `Open` of it gets these
	/// bytes from now on, written or not.
	Save { conversation: String, save: u64, bytes: Vec<u8> },
	/// Read the copy of `conversation` and hand it to [`Conversation::opened`]. Frames and answers wait in order until then.
	Open { conversation: String },
	/// Send `command` to the session, and hand its answer to [`Conversation::answered`] in the order it is read among the
	/// frames.
	Call { call: u64, command: PromptCommand },
}

/// Where the message that goes out now is on its way.
#[derive(Debug, Clone, PartialEq)]
enum Delivery {
	Idle,
	/// Marked sent and saved: it goes out once that save is on disk.
	Writing { outgoing: Outgoing, save: u64 },
	/// Out: its answer comes.
	Calling { outgoing: Outgoing, call: u64 },
}

/// What comes in the order the connection read it, and waits behind a copy being opened.
enum Wired {
	Snapshot(Box<FollowSnapshot>),
	Frame(Box<RpcNotification>),
	Answered(u64, Result<PromptAck, Failure>),
	LostConnection,
	Interrupted,
}

pub struct Conversation {
	/// The process it runs in, which changes when it is resumed.
	pub pid: i64,
	entries: Vec<Entry>,
	turns: Vec<Turn>,
	/// Older entries precede the first one.
	pub has_more: bool,
	pub status: FollowStatus,
	/// The reply being written; its saved entry takes its place.
	reply: Option<Reply>,
	pub tools: HashMap<String, RunningTool>,
	/// Newest last.
	pub notices: Vec<Notice>,
	/// Messages the conversation does not show yet, oldest first.
	outbox: Vec<Pending>,
	/// Shows the conversation as it is now, not only as the app last saw it.
	pub is_current: bool,
	pub has_ended: bool,
	session_id: Option<String>,
	/// The last line of the transcript the app knows of; more than its last entry when the computer keeps notes of its own.
	leaf: Option<String>,
	fields: Map<String, Value>,
	loading_older: bool,
	/// One message goes out at a time, in order.
	delivery: Delivery,
	/// The session takes messages: one that is only read would refuse them for good, so they wait.
	takes_messages: bool,
	/// The app keeps a copy, which an empty conversation has to replace.
	is_kept: bool,
	/// The copy could not be read, so it must not be replaced by what is known without it.
	is_copy_closed: bool,
	/// The pictures of messages sent from here, by their entry, and of those delivered whose entry has not come yet.
	pictures: HashMap<String, Vec<Image>>,
	delivered_pictures: Vec<(String, Vec<Image>)>,
	/// What the app is asked to do, oldest first.
	effects: Vec<Effect>,
	/// Saves asked for and not answered yet, by their number, with the conversation each keeps.
	unsaved: BTreeMap<u64, String>,
	saves: u64,
	calls: u64,
	/// The copy being opened, and what was found once the app answered.
	opening: Option<(String, Option<Found>)>,
	/// Frames and answers that came while a copy was opened, in the order they came.
	held: VecDeque<Wired>,
	/// What changed since it was last asked, oldest first.
	changes: Vec<Change>,
}

fn empty_status() -> FollowStatus {
	serde_json::from_value(Value::Object(Map::new())).expect("every field of a status is optional")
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
		Conversation {
			pid,
			turns: Turn::turns(&kept.entries),
			entries: kept.entries,
			has_more: kept.has_more,
			status: empty_status(),
			reply: None,
			tools: HashMap::new(),
			notices: Vec::new(),
			outbox: kept.outbox,
			is_current: false,
			has_ended: false,
			session_id,
			leaf: kept.leaf,
			fields: Map::new(),
			loading_older: false,
			delivery: Delivery::Idle,
			takes_messages: false,
			is_kept,
			is_copy_closed,
			pictures: HashMap::new(),
			delivered_pictures: Vec::new(),
			effects: Vec::new(),
			unsaved: BTreeMap::new(),
			saves: 0,
			calls: 0,
			opening: None,
			held: VecDeque::new(),
			changes: Vec::new(),
		}
	}

	/// What the app is asked to do now, in this order; each is asked once.
	pub fn effects(&mut self) -> Vec<Effect> {
		std::mem::take(&mut self.effects)
	}

	/// What changed since this was asked last, in order; each is told once.
	pub fn changes(&mut self) -> Vec<Change> {
		std::mem::take(&mut self.changes)
	}

	pub fn reply(&self) -> Option<&Reply> {
		self.reply.as_ref()
	}

	fn set_reply(&mut self, reply: Option<Reply>) {
		if self.reply.is_none() && reply.is_none() {
			return;
		}
		self.changes.push(Change::Reply(reply.clone()));
		self.reply = reply;
	}

	pub fn entries(&self) -> &[Entry] {
		&self.entries
	}

	/// What the conversation shows. The running reply is not in it, so a new word redraws only that.
	pub fn turns(&self) -> &[Turn] {
		&self.turns
	}

	pub fn outbox(&self) -> &[Pending] {
		&self.outbox
	}

	pub fn session_id(&self) -> Option<&str> {
		self.session_id.as_deref()
	}

	pub fn is_working(&self) -> bool {
		self.status.working == Some(true)
	}

	/// Why what waits to go out is not on disk, when it is not: it is lost if the app ends before it goes.
	pub fn unkept(&self) -> Option<&'static str> {
		// One the computer took is there.
		if self.outbox.iter().all(|message| message.taken) {
			None
		} else if self.session_id.is_none() {
			Some("Not saved yet: the session is still starting")
		} else if self.is_copy_closed {
			Some("Not saved: the file of this conversation here cannot be read")
		} else {
			None
		}
	}

	/// Something waits to be sent that the computer has not refused.
	pub fn is_sending(&self) -> bool {
		self.outbox.iter().any(|message| message.problem.is_none() && !message.taken)
	}

	/// Nothing is on its way out, and nothing waits to go.
	pub fn is_settled(&self) -> bool {
		self.delivery == Delivery::Idle && !self.is_sending()
	}

	/// The message on its way now, and whether it is out or only being written down.
	fn in_flight(&self) -> Option<(&str, bool)> {
		match &self.delivery {
			Delivery::Idle => None,
			Delivery::Writing { outgoing, .. } => Some((&outgoing.id, false)),
			Delivery::Calling { outgoing, .. } => Some((&outgoing.id, true)),
		}
	}

	/// What waits in line on the computer, which shows it.
	fn queued(&self) -> Vec<String> {
		self.status.steering.iter().chain(&self.status.follow_up).flatten().cloned().collect()
	}

	fn set_entries(&mut self, entries: Vec<Entry>) {
		self.entries = entries;
		self.turns = Turn::turns(&self.entries);
	}

	// MARK: Following

	/// Opens the session, or continues after a lost connection with what is new since then.
	pub fn follow_command(&self) -> FollowCommand {
		FollowCommand { after: if self.entries.is_empty() { None } else { self.leaf.clone() }, limit: None, early: None }
	}

	pub fn lost_connection(&mut self) {
		self.wired(Wired::LostConnection);
	}

	/// The computer stopped telling of it: it ended, or its own connection broke.
	pub fn interrupted(&mut self) {
		self.wired(Wired::Interrupted);
	}

	/// Keeps the copy, once the conversation has something to keep.
	pub fn save(&mut self) {
		self.keep();
	}

	/// Keeps the copy, and the number of the save that does it.
	fn keep(&mut self) -> Option<u64> {
		let session_id = self.session_id.clone()?;
		if self.is_copy_closed || !(self.is_kept || !self.entries.is_empty() || !self.outbox.is_empty()) {
			return None;
		}
		self.is_kept = true;
		let start = self.entries.len().saturating_sub(ENTRIES);
		let kept = Kept { entries: self.entries[start..].to_vec(), has_more: self.has_more || start > 0, leaf: self.leaf.clone(), outbox: self.outbox.clone() };
		Some(self.keep_bytes(session_id, kept.bytes()))
	}

	fn keep_bytes(&mut self, conversation: String, bytes: Vec<u8>) -> u64 {
		self.saves += 1;
		self.unsaved.insert(self.saves, conversation.clone());
		self.effects.push(Effect::Save { conversation, save: self.saves, bytes });
		self.saves
	}

	/// Save `save` is on disk, and with it every earlier save of its conversation.
	pub fn saved(&mut self, save: u64) {
		let Some(conversation) = self.unsaved.remove(&save) else { return };
		self.unsaved.retain(|number, of| *number > save || *of != conversation);
		if let Delivery::Writing { outgoing, save: waits } = &self.delivery
			&& !self.unsaved.contains_key(waits)
		{
			let outgoing = outgoing.clone();
			self.release(outgoing);
		}
	}

	/// Save `save` could not be written: a message it marked sent does not go out, as it would go again should the app
	/// end now.
	pub fn not_saved(&mut self, save: u64, why: String) {
		let Some(conversation) = self.unsaved.remove(&save) else { return };
		self.unsaved.retain(|number, of| *number > save || *of != conversation);
		if let Delivery::Writing { outgoing, save: waits } = &self.delivery
			&& *waits <= save
			&& outgoing.conversation.as_ref() == Some(&conversation)
		{
			let id = outgoing.id.clone();
			if let Some(message) = self.outbox.iter_mut().find(|message| message.id == id) {
				message.sent = false;
				message.problem = Some(format!("Not sent: it could not be saved on this computer ({why})."));
			}
			self.delivery = Delivery::Idle;
		}
	}

	/// The copy of `conversation` the app was asked to open; frames and answers that waited for it follow.
	pub fn opened(&mut self, conversation: &str, found: Found) {
		match &mut self.opening {
			Some((opening, wanted)) if opening == conversation && wanted.is_none() => *wanted = Some(found),
			_ => return,
		}
		while self.opening.as_ref().is_none_or(|(_, found)| found.is_some()) {
			let Some(input) = self.held.pop_front() else { break };
			self.run(input);
		}
	}

	/// Whether the session takes messages now; what waited for it goes once it does.
	pub fn set_takes_messages(&mut self, takes: bool) {
		self.takes_messages = takes;
		self.deliver();
	}

	/// The answer to `call`, read where it came among the frames.
	pub fn answered(&mut self, call: u64, result: Result<PromptAck, Failure>) {
		self.wired(Wired::Answered(call, result));
	}

	pub fn receive(&mut self, frame: RpcNotification) {
		self.wired(Wired::Frame(Box::new(frame)));
	}

	/// A frame as the connection read it: its bytes, which the core reads itself.
	pub fn read(&mut self, bytes: &[u8]) -> Result<(), FrameError> {
		let value: Value = serde_json::from_slice(bytes).map_err(|error| FrameError::NotJson(error.to_string()))?;
		let frame = RpcNotification::from_value(value).map_err(|error| FrameError::Malformed(error.to_string()))?;
		self.receive(frame);
		Ok(())
	}

	/// Where the session stands, as `follow` or a `snapshot` frame tells it.
	pub fn apply(&mut self, snapshot: FollowSnapshot) {
		self.wired(Wired::Snapshot(Box::new(snapshot)));
	}

	/// What the connection read waits, in order, while a copy is being opened.
	fn wired(&mut self, input: Wired) {
		if self.opening.is_some() || !self.held.is_empty() {
			self.held.push_back(input);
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
				self.is_current = false;
				self.save();
			}
			Wired::Interrupted => {
				self.is_current = false;
				self.set_reply(None);
				self.save();
			}
		}
	}

	fn frame(&mut self, frame: RpcNotification) {
		match frame {
			RpcNotification::Snapshot(frame) => self.snapshot(frame.snapshot),
			RpcNotification::Entry(frame) => {
				let Some(entry) = Entry::from_json(&frame.entry) else { return };
				let waiting = self.outbox.len();
				// It can come before the answer to the message; after a break nothing would tell of it any more.
				self.arrived(std::slice::from_ref(&entry), &[]);
				// Answered, in a session that does not know submissions: a message the computer took is in there, if in other
				// words, as a template's is; unless it waits in line on the computer, behind the turn that answers now.
				if self.status.taken.is_none() && entry.role() == Some("assistant") {
					let queued = self.queued();
					self.outbox.retain(|message| !message.taken || queued.iter().any(|queued| message.is(queued)));
				}
				self.leaf = entry.id.split('#').next().map(str::to_owned);
				self.append(vec![entry]);
				// A message the conversation shows now is kept on disk no longer, and its entry is.
				if self.outbox.len() < waiting {
					self.save();
				}
			}
			RpcNotification::Status(frame) => {
				self.merge(frame.status);
				// On the wire an entry comes before the status that drops its number: what is gone was taken back.
				self.took(true);
			}
			RpcNotification::Live(frame) => self.live(&frame),
			RpcNotification::Tool(frame) => {
				let tool = self.tools.entry(frame.tool_call_id).or_default();
				if let Some(output) = frame.output {
					tool.output = output;
				}
				tool.done = frame.done.unwrap_or(false);
				tool.failed = frame.is_error.unwrap_or(false);
			}
			RpcNotification::RpcAgentEvent(RpcAgentEvent::Notice(notice)) => {
				let keep = self.notices.len().saturating_sub(4);
				self.notices.drain(..keep);
				self.notices.push(Notice { is_problem: notice.level != NotifyType::Info, text: notice.message });
			}
			_ => {}
		}
	}

	fn snapshot(&mut self, snapshot: FollowSnapshot) {
		// Another conversation, or one whose copy could not be read before: its copy is opened first, and the snapshot
		// waits for it, with what came after it.
		let next = snapshot.status.session_id.clone().filter(|next| Some(next) != self.session_id.as_ref());
		if let Some(conversation) = next.or_else(|| self.session_id.clone().filter(|_| self.is_copy_closed)) {
			let found = match self.opening.take() {
				Some((opening, Some(found))) if opening == conversation => found,
				_ => {
					self.opening = Some((conversation.clone(), None));
					self.held.push_front(Wired::Snapshot(Box::new(snapshot)));
					self.effects.push(Effect::Open { conversation });
					return;
				}
			};
			self.opening = Some((conversation, Some(found)));
		}
		let received: Vec<Entry> = snapshot.entries.iter().filter_map(Entry::from_json).collect();
		self.fields = Map::new();
		let status = serde_json::to_value(&snapshot.status).ok().and_then(|value| if let Value::Object(map) = value { Some(map) } else { None });
		self.merge(status.unwrap_or_default());
		// A fork goes on from the same entries, and is another conversation all the same.
		if let Some(now) = self.status.session_id.clone().filter(|now| Some(now) != self.session_id.as_ref()) {
			self.change_to(now);
		} else if self.is_copy_closed {
			self.open_copy();
		}
		let known: HashSet<&str> = self.entries.iter().map(|entry| entry.id.as_str()).collect();
		let new: Vec<Entry> = received.iter().filter(|entry| !known.contains(entry.id.as_str())).cloned().collect();
		let last = received.last().map(|entry| entry.id.clone());
		if snapshot.reset {
			self.has_more = snapshot.has_more;
			self.tools.clear();
			self.changes.push(Change::Entries(received.clone()));
			self.set_entries(received);
		} else {
			self.append(received);
		}
		self.set_reply(snapshot.reply.map(|frames| {
			let mut reply = Reply::default();
			for frame in &frames {
				reply.add(frame);
			}
			reply
		}));
		self.leaf = snapshot.leaf.or(last).or(self.leaf.take());
		let queued = self.queued();
		self.arrived(&new, &queued);
		// All that came since, or the whole conversation, tells whether a listed message was written; a page of the newest
		// alone does not.
		self.took(!snapshot.reset || !snapshot.has_more);
		self.settle(!snapshot.reset);
		self.is_current = true;
		self.opening = None;
		self.save();
		self.deliver();
	}

	/// What the copy being opened holds, as the app found it.
	fn found(&mut self) -> Found {
		match self.opening.as_mut() {
			Some((_, found)) => found.take().unwrap_or(Found::Nothing),
			None => Found::Nothing,
		}
	}

	/// Another conversation in this terminal. What waits to be sent stays with its own.
	fn change_to(&mut self, next: String) {
		if self.session_id.is_some() {
			// A fork goes on with what the session took and did not write down yet: it lists that under the same number.
			let numbers: Vec<&str> = self.status.taken.iter().flatten().map(|item| item.submission.as_str()).collect();
			let (carried, left) = std::mem::take(&mut self.outbox).into_iter().partition(|message| message.listed && numbers.contains(&message.id.as_str()));
			self.outbox = left;
			self.save();
			self.outbox = carried;
		}
		self.session_id = Some(next);
		self.open_copy();
	}

	/// What the app kept of the conversation waits before what was written since.
	fn open_copy(&mut self) {
		if self.session_id.is_none() {
			return;
		}
		let (kept, is_copy_closed) = read(self.found());
		self.is_kept = kept.is_some();
		self.is_copy_closed = is_copy_closed;
		let mut waiting = kept.map(|kept| kept.outbox).unwrap_or_default();
		// What the computer tells now does not begin where that copy ends; a session that knows submissions tells what it
		// took, and the rest goes again.
		if self.status.taken.is_none() {
			for message in waiting.iter_mut().filter(|message| message.sent) {
				message.doubt();
			}
		}
		waiting.append(&mut self.outbox);
		self.outbox = waiting;
	}

	fn append(&mut self, received: Vec<Entry>) {
		if received.is_empty() {
			return;
		}
		self.changes.push(Change::Put(received.clone()));
		let mut next = std::mem::take(&mut self.entries);
		for entry in received {
			if entry.role() == Some("assistant") {
				self.set_reply(None);
			}
			if let Some(call) = entry.message.as_ref().and_then(|message| message.tool_call_id.as_ref()) {
				self.tools.remove(call);
			}
			// The snapshot and the first frames after it can both carry an entry.
			match next.iter().rposition(|known| known.id == entry.id) {
				Some(known) => next[known] = entry,
				None => next.push(entry),
			}
		}
		self.set_entries(next);
	}

	fn merge(&mut self, changes: Map<String, Value>) {
		for (field, value) in changes {
			if value.is_null() {
				self.fields.remove(&field);
			} else {
				self.fields.insert(field, value);
			}
		}
		if let Ok(status) = serde_json::from_value(Value::Object(self.fields.clone())) {
			self.status = status;
		}
	}

	fn live(&mut self, frame: &LiveFrame) {
		if frame.phase == Some(ReplyPhase::End) {
			return self.set_reply(None);
		}
		if frame.phase == Some(ReplyPhase::Start) || self.reply.is_none() {
			self.set_reply(Some(Reply::default()));
		}
		let changes = self.reply.as_mut().map(|reply| reply.add(frame)).unwrap_or_default();
		self.changes.extend(changes);
	}

	/// The page above the first entry, when there is one to load.
	pub fn older_command(&mut self) -> Option<(GetHistoryPageCommand, String)> {
		if !self.has_more || !self.is_current || self.loading_older {
			return None;
		}
		let first = self.entries.first()?.id.clone();
		self.loading_older = true;
		Some((GetHistoryPageCommand { before: Some(first.clone()), limit: Some(30), compact: Some(true) }, first))
	}

	/// The page above `first`, or `None` when it could not be loaded.
	pub fn older(&mut self, first: &str, page: Option<HistoryPage>) {
		self.loading_older = false;
		let Some(page) = page else { return };
		if self.entries.first().map(|entry| entry.id.as_str()) != Some(first) {
			return;
		}
		let mut entries: Vec<Entry> = page.entries.iter().filter_map(Entry::from_json).collect();
		// A message in doubt after a break is there, if it was written further up.
		if self.status.taken.is_some() {
			let waiting = self.outbox.len();
			self.arrived_by_number(&entries);
			if self.outbox.len() < waiting {
				self.save();
			}
		}
		self.changes.push(Change::Older(entries.clone()));
		entries.append(&mut self.entries);
		self.has_more = page.has_more;
		self.set_entries(entries);
	}

	// MARK: Sending

	/// Keeps a message to send, now or as soon as the computer can be reached. While the session works, it steers it. `id`
	/// is its number on every try, made by the app once, as it makes a UUID.
	pub fn send(&mut self, id: String, text: String, images: Vec<Image>) {
		self.outbox.push(Pending::new(id, text, images));
		self.save();
		self.deliver();
	}

	/// Keeps a message written for the conversation named `written_for` (its draft's key); refused when this one is
	/// another conversation by now, so that it never goes where it was not written for.
	pub fn send_for(&mut self, written_for: &str, id: String, text: String, images: Vec<Image>) -> Result<(), String> {
		let now = crate::drafts::key(self.session_id.as_deref(), self.pid);
		if now != written_for {
			return Err("This is another conversation now. Your text stays with the one you wrote it for.".into());
		}
		self.send(id, text, images);
		Ok(())
	}

	pub fn discard(&mut self, message: &str) {
		self.outbox.retain(|pending| pending.id != message);
		self.save();
	}

	/// Sends it again, under the number `id`: one taken back at the terminal is taken anew.
	pub fn retry(&mut self, message: &str, id: String) {
		if let Some(pending) = self.outbox.iter_mut().find(|pending| pending.id == message) {
			(pending.id, pending.problem) = (id, None);
		}
		self.save();
		self.deliver();
	}

	/// Drops messages that went out and are on the computer: among its entries, or in line there.
	/// The pictures of a message sent from here, while the app has them: the computer's copy leaves them out.
	pub fn pictures(&self, entry: &str) -> &[Image] {
		self.pictures.get(entry).map_or(&[], Vec::as_slice)
	}

	fn arrived(&mut self, entries: &[Entry], queued: &[String]) {
		if self.status.taken.is_some() {
			return self.arrived_by_number(entries);
		}
		let in_flight = self.in_flight().map(|(id, is_out)| (id.to_owned(), is_out));
		let may_have = |message: &Pending| message.sent && in_flight.as_ref().is_none_or(|(id, is_out)| *id != message.id || *is_out);
		// In line on the computer, which this app does not show: it shows here until its entry comes. Each in line is one.
		let mut line: Vec<&String> = queued.iter().collect();
		for message in self.outbox.iter_mut().filter(|message| may_have(message)) {
			if let Some(at) = line.iter().position(|queued| message.is(queued)) {
				line.remove(at);
				message.taken = true;
			}
		}
		let mut there: Vec<(Vec<u16>, i64, &str)> = Vec::new();
		for entry in entries.iter().filter(|entry| entry.role() == Some("user")) {
			// The computer cuts and counts in UTF-16, so also within a character.
			let left = entry.blocks().iter().filter(|block| block.kind == "text").map(|block| block.elided.unwrap_or(0)).sum();
			there.push((entry.text().encode_utf16().collect(), left, entry.id.as_str()));
		}
		there.retain(|(text, _, _)| !text.is_empty());
		let fits = |text: &[u16], start: &[u16], left: i64| text.starts_with(start) && text.len() as i64 == start.len() as i64 + left;
		let mut pictures = Vec::new();
		// A message that went out with pictures, whose entry comes only now.
		for (start, left, entry) in &there {
			if let Some(at) = self.delivered_pictures.iter().position(|(text, _)| fits(&text.encode_utf16().collect::<Vec<u16>>(), start, *left)) {
				pictures.push(((*entry).to_owned(), self.delivered_pictures.remove(at).1));
			}
		}
		self.outbox.retain(|message| {
			if !may_have(message) {
				return true;
			}
			let text: Vec<u16> = message.text.encode_utf16().collect();
			let Some(index) = there.iter().position(|(start, left, _)| fits(&text, start, *left)) else { return true };
			// Its entry shows it, and its pictures as the app has them.
			let (_, _, entry) = there.remove(index);
			if !message.images.is_empty() {
				pictures.push((entry.to_owned(), message.images.clone()));
			}
			false
		});
		self.pictures.extend(pictures);
	}

	/// In a session that knows submissions: the entry that has the number of a message shows it.
	fn arrived_by_number(&mut self, entries: &[Entry]) {
		for entry in entries {
			let Some(number) = entry.message.as_ref().and_then(|message| message.submission.as_deref()) else { continue };
			let Some(at) = self.outbox.iter().position(|message| message.id == number) else { continue };
			let message = self.outbox.remove(at);
			// Its entry shows its pictures as the app has them.
			if !message.images.is_empty() {
				self.pictures.insert(entry.id.clone(), message.images);
			}
		}
	}

	/// What a session that knows submissions took, as its status lists it. One gone from the list without its entry was
	/// taken back at the terminal, when `complete` history shows that its entry did not come: the user decides whether it
	/// goes again. Without it, it may have been written further up, and the owner decides. Each change is kept at once.
	fn took(&mut self, complete: bool) {
		let Some(taken) = self.status.taken.as_ref() else { return };
		let mut changed = false;
		for message in &mut self.outbox {
			if taken.iter().any(|item| item.submission == message.id) {
				changed |= !message.listed;
				(message.taken, message.listed, message.sent) = (true, true, true);
			} else if message.listed {
				changed = true;
				if complete {
					message.taken_back();
				} else {
					message.doubt();
				}
			}
		}
		if changed {
			self.save();
		}
	}

	/// What went out before a break and is not on the computer goes out again, unless it may have arrived all the same:
	/// when the computer did not tell all that came since, or when it leaves no trace to find, as a command or only
	/// images. Then the owner decides.
	fn settle(&mut self, is_all: bool) {
		// The computer also tells all of it when no connection was lost, and the answer to this one still comes then.
		let in_flight = self.in_flight().map(|(id, _)| id.to_owned());
		// Neither among what the session took nor in the conversation: it never arrived, and goes again, which a session
		// that knows its number takes once at most. A command has no number, so nothing tells whether it ran: the owner
		// decides.
		if self.status.taken.is_some() {
			for message in self.outbox.iter_mut().filter(|message| message.sent && !message.listed && Some(&message.id) != in_flight.as_ref()) {
				if message.numbered {
					(message.sent, message.taken) = (false, false);
				} else {
					message.doubt();
				}
			}
			return;
		}
		for message in self.outbox.iter_mut().filter(|message| message.sent && !message.taken && Some(&message.id) != in_flight.as_ref()) {
			if !is_all || message.text.is_empty() || message.text.starts_with('/') {
				message.doubt();
			} else {
				message.sent = false;
			}
		}
	}

	/// Sends what waits, one message after another, each written down before it goes out; unless one is on its way.
	fn deliver(&mut self) {
		if self.delivery == Delivery::Idle && self.takes_messages {
			self.next();
		}
	}

	/// The next message goes: marked as sent and written down first, so that should the app end now it does not go out
	/// again unasked. It goes out once that is on disk.
	fn next(&mut self) {
		self.delivery = Delivery::Idle;
		// Its sent mark could not be written where nothing can be read: what is sent from such a copy could go twice.
		if !self.is_current || !self.takes_messages || self.is_copy_closed {
			return;
		}
		let numbered = self.status.taken.is_some();
		let Some(message) = self.outbox.iter_mut().find(|message| message.problem.is_none() && !message.sent) else { return };
		// Whether this try can be known by its number, should its answer not come.
		(message.sent, message.numbered) = (true, numbered && !message.is_command());
		let outgoing = Outgoing { id: message.id.clone(), conversation: self.session_id.clone() };
		match self.keep() {
			Some(save) => self.delivery = Delivery::Writing { outgoing, save },
			// Nothing to keep it in yet: a session still starting.
			None => self.release(outgoing),
		}
	}

	/// It is written down: it goes out, unless the conversation changed or the message went meanwhile.
	fn release(&mut self, outgoing: Outgoing) {
		let Some(command) = self.command(&outgoing) else { return self.next() };
		self.calls += 1;
		self.delivery = Delivery::Calling { outgoing, call: self.calls };
		self.effects.push(Effect::Call { call: self.calls, command });
	}

	/// The command that sends it, unless the conversation changed or the message went meanwhile.
	fn command(&self, outgoing: &Outgoing) -> Option<PromptCommand> {
		if !self.is_current || self.session_id != outgoing.conversation {
			return None;
		}
		let message = self.outbox.iter().find(|message| message.id == outgoing.id)?;
		let images: Vec<ImageContent> = message
			.images
			.iter()
			.map(|image| ImageContent {
				r#type: Some(LitImage),
				data: Some(image.data.clone()),
				mime_type: Some(image.mime_type.clone()),
				..ImageContent::default()
			})
			.collect();
		// The terminal can show another conversation by the time it arrives.
		Some(PromptCommand {
			message: message.text.clone(),
			images: (!images.is_empty()).then_some(images),
			streaming_behavior: Some(StreamingBehavior::Steer),
			session_id: outgoing.conversation.clone(),
			// A message's number makes a repeat safe: the session takes it once. A command goes without one, as before.
			submission: (!message.is_command()).then(|| message.id.clone()),
		})
	}

	/// How the try to send went: the next one goes, unless the connection is gone.
	fn answer(&mut self, call: u64, result: Result<PromptAck, Failure>) {
		let Delivery::Calling { outgoing, call: waits } = &self.delivery else { return };
		if *waits != call {
			return;
		}
		let id = outgoing.id.clone();
		match result {
			// An interrupt or a session change reached the session first: it never takes this one, and the user decides.
			Ok(ack) if ack.cancelled == Some(true) => {
				if let Some(message) = self.outbox.iter_mut().find(|message| message.id == id) {
					message.taken_back();
				}
			}
			// A command is done with.
			Ok(ack) if ack.agent_invoked.is_some() => self.outbox.retain(|message| message.id != id),
			// A session that knows submissions listed what it took before it answered: one it does not list was in the
			// conversation already, as after a break, or is a command, done with at its answer.
			Ok(_) if self.status.taken.is_some() => {
				if let Some(at) = self.outbox.iter().position(|message| message.id == id) {
					if self.outbox[at].listed {
						self.outbox[at].taken = true;
					} else {
						self.outbox.remove(at);
					}
				}
			}
			// A message stays until the conversation shows it, or the agent answered.
			Ok(_) => {
				if let Some(message) = self.outbox.iter_mut().find(|message| message.id == id) {
					message.taken = true;
					// Its entry may come after the line on the computer showed it: its pictures wait for it.
					if !message.images.is_empty() {
						self.delivered_pictures.push((message.text.clone(), message.images.clone()));
					}
				}
			}
			Err(Failure::Refused(reason)) => {
				if let Some(message) = self.outbox.iter_mut().find(|message| message.id == id) {
					message.sent = false;
					message.problem = Some(reason);
				}
			}
			Err(Failure::Disconnected) => {
				self.delivery = Delivery::Idle;
				return;
			}
		}
		self.save();
		self.next();
	}
}

#[cfg(test)]
mod tests {
	use std::collections::{HashMap, HashSet, VecDeque};
	use std::sync::atomic::{AtomicU64, Ordering};

	use super::*;

	/// A number no other message, entry or note of the tests has.
	fn id() -> String {
		static NEXT: AtomicU64 = AtomicU64::new(1);
		format!("m{}", NEXT.fetch_add(1, Ordering::Relaxed))
	}

	/// The app as the core sees it: a disk that keeps what it is asked to, or refuses; calls that wait for the test,
	/// which answers them as the PC does.
	#[derive(Default)]
	struct App {
		disk: HashMap<String, Vec<u8>>,
		/// Writes fail with this.
		refuses: Option<String>,
		/// Copies there that cannot be read now.
		unreadable: HashSet<String>,
		/// Saves are written once the test lets them.
		holds_saves: bool,
		held: Vec<(String, u64, Vec<u8>)>,
		/// Calls sent and not answered yet, oldest first.
		calls: VecDeque<(u64, PromptCommand)>,
	}

	impl App {
		/// Does what the conversation asks, until it asks nothing more.
		fn run(&mut self, conversation: &mut Conversation) {
			loop {
				let effects = conversation.effects();
				if effects.is_empty() {
					return;
				}
				for effect in effects {
					match effect {
						Effect::Save { conversation: of, save, bytes } if self.holds_saves => self.held.push((of, save, bytes)),
						Effect::Save { conversation: of, save, bytes } => self.write(conversation, of, save, bytes),
						Effect::Open { conversation: of } => conversation.opened(&of, self.found(&of)),
						Effect::Call { call, command } => self.calls.push_back((call, command)),
					}
				}
			}
		}

		fn write(&mut self, conversation: &mut Conversation, of: String, save: u64, bytes: Vec<u8>) {
			match &self.refuses {
				Some(why) => conversation.not_saved(save, why.clone()),
				None => {
					self.disk.insert(of, bytes);
					conversation.saved(save);
				}
			}
		}

		/// Writes the saves held so far.
		fn write_held(&mut self, conversation: &mut Conversation) {
			self.holds_saves = false;
			for (of, save, bytes) in std::mem::take(&mut self.held) {
				self.write(conversation, of, save, bytes);
			}
			self.run(conversation);
		}

		fn found(&self, of: &str) -> Found {
			if self.unreadable.contains(of) {
				Found::Unreadable
			} else {
				self.disk.get(of).map_or(Found::Nothing, |bytes| Found::Bytes(bytes.clone()))
			}
		}

		fn kept(&self, of: &str) -> Option<Kept> {
			self.disk.get(of).and_then(|bytes| Kept::read(bytes))
		}

		/// The conversation as the app opens it, in a session that takes messages.
		fn open(&mut self, pid: i64, session: Option<&str>) -> Conversation {
			let found = session.map_or(Found::Nothing, |session| self.found(session));
			let mut conversation = Conversation::new(pid, session.map(str::to_owned), found);
			conversation.set_takes_messages(true);
			self.run(&mut conversation);
			conversation
		}

		/// The oldest call is answered with `result`; its command.
		fn answer(&mut self, conversation: &mut Conversation, result: Result<PromptAck, Failure>) -> PromptCommand {
			let (call, command) = self.calls.pop_front().expect("a call went out");
			conversation.answered(call, result);
			self.run(conversation);
			command
		}

		fn receive(&mut self, conversation: &mut Conversation, frame: Value) {
			conversation.receive(RpcNotification::from_value(frame).expect("a frame"));
			self.run(conversation);
		}

		/// What the computer answers after a break: what came since, or its newest page when it cannot tell.
		fn follow(&mut self, conversation: &mut Conversation, session: &str, came: &[&str], left: usize, is_all: bool) {
			let entries: Vec<Value> = came
				.iter()
				.map(|text| serde_json::json!({"type": "message", "id": id(), "message": {"role": "user", "content": [{"type": "text", "text": text, "elided": left}]}}))
				.collect();
			let frame = serde_json::json!({"type": "snapshot", "snapshot": {"entries": entries, "reset": !is_all, "hasMore": false, "status": {"sessionId": session}}});
			self.receive(conversation, frame);
		}

		fn send(&mut self, conversation: &mut Conversation, text: &str, images: Vec<Image>) -> String {
			let number = id();
			conversation.send(number.clone(), text.to_owned(), images);
			self.run(conversation);
			number
		}

		/// Each message that goes out now has its answer lost, as when a connection breaks.
		fn lose(&mut self, conversation: &mut Conversation) {
			while !self.calls.is_empty() {
				self.answer(conversation, Err(Failure::Disconnected));
			}
		}

		/// A message goes out and the connection breaks before its answer.
		fn breaks(&mut self, conversation: &mut Conversation, text: &str, images: Vec<Image>) {
			self.send(conversation, text, images);
			self.lose(conversation);
			conversation.lost_connection();
			self.run(conversation);
		}
	}

	fn texts(conversation: &Conversation) -> Vec<&str> {
		conversation.outbox().iter().map(|message| message.text.as_str()).collect()
	}

	fn ack() -> Result<PromptAck, Failure> {
		Ok(PromptAck { agent_invoked: None, cancelled: None })
	}

	/// A message sent with a picture shows the picture where it arrived, while the app has it.
	#[test]
	fn a_sent_picture_stays_with_its_message() {
		let mut app = App::default();
		let mut conversation = app.open(1, Some("a"));
		app.follow(&mut conversation, "a", &[], 0, true);
		let picture = Image { data: "iVBO".into(), mime_type: "image/png".into() };
		app.breaks(&mut conversation, "look", vec![picture.clone()]);
		let frame = serde_json::json!({"type": "entry", "entry": {"type": "message", "id": "e1", "message": {"role": "user", "content": [{"type": "text", "text": "look"}, {"type": "image", "mimeType": "image/png"}]}}});
		app.receive(&mut conversation, frame);
		assert!(conversation.outbox().is_empty());
		assert_eq!(conversation.pictures("e1"), std::slice::from_ref(&picture));
		assert!(conversation.pictures("e2").is_empty());
		// Delivered while live, its entry comes after the answer.
		app.follow(&mut conversation, "a", &[], 0, false);
		app.send(&mut conversation, "and this", vec![picture.clone()]);
		app.answer(&mut conversation, ack());
		let frame = serde_json::json!({"type": "entry", "entry": {"type": "message", "id": "e3", "message": {"role": "user", "content": [{"type": "text", "text": "and this"}]}}});
		app.receive(&mut conversation, frame);
		assert_eq!(conversation.pictures("e3"), [picture]);
	}

	/// A message that cannot be kept on disk says why, until it can.
	#[test]
	fn a_message_that_is_not_on_disk_says_so() {
		let mut app = App::default();
		let mut conversation = app.open(7, None);
		assert_eq!(conversation.unkept(), None);
		app.send(&mut conversation, "first", vec![]);
		assert!(conversation.unkept().is_some());
		app.follow(&mut conversation, "s1", &[], 0, true);
		assert_eq!(conversation.unkept(), None);
	}

	#[test]
	fn a_message_is_neither_lost_nor_sent_twice_unasked() {
		let mut app = App::default();
		let mut conversation = app.open(1, Some("a"));
		app.follow(&mut conversation, "a", &[], 0, true);

		// The computer tells all of it again while a message is on its way, and no connection was lost.
		app.holds_saves = true;
		let on_its_way = app.send(&mut conversation, "on its way", vec![]);
		app.follow(&mut conversation, "a", &[], 0, false);
		assert!(conversation.outbox()[0].sent && conversation.outbox()[0].problem.is_none());
		app.write_held(&mut conversation);
		app.answer(&mut conversation, Err(Failure::Disconnected));
		conversation.discard(&on_its_way);

		// It arrived; or it did not, and goes out again by itself.
		app.breaks(&mut conversation, "one", vec![]);
		app.follow(&mut conversation, "a", &["one"], 0, true);
		assert!(conversation.outbox().is_empty());
		app.breaks(&mut conversation, "two", vec![]);
		app.holds_saves = true;
		app.follow(&mut conversation, "a", &["something else"], 0, true);
		assert_eq!(texts(&conversation), ["two"]);
		assert!(conversation.outbox()[0].problem.is_none());
		app.write_held(&mut conversation);
		assert_eq!(app.answer(&mut conversation, Err(Failure::Disconnected)).message, "two");
		let two = conversation.outbox()[0].id.clone();
		conversation.discard(&two);

		// The start alone does not make it the same message, and where nothing is certain the owner is asked.
		let quote = "> the same code ".repeat(100);
		app.breaks(&mut conversation, &format!("{quote}second"), vec![]);
		app.follow(&mut conversation, "a", &[&format!("{quote}first")], 0, false);
		assert!(conversation.outbox().len() == 1 && conversation.outbox()[0].problem.is_some());
		let id = conversation.outbox()[0].id.clone();
		conversation.discard(&id);
		// The computer shortens a very long one, and says by how much.
		app.breaks(&mut conversation, &format!("{quote}second"), vec![]);
		app.follow(&mut conversation, "a", &[&quote], "another".encode_utf16().count(), true);
		assert_eq!(conversation.outbox().len(), 1);
		app.lose(&mut conversation);
		let id = conversation.outbox()[0].id.clone();
		conversation.discard(&id);
		for (end, kept) in [("second", ""), ("\u{2764}\u{FE0F}", "\u{2764}")] {
			app.breaks(&mut conversation, &format!("{quote}{end}"), vec![]);
			app.follow(&mut conversation, "a", &[&format!("{quote}{kept}")], end.encode_utf16().count() - kept.encode_utf16().count(), true);
			assert!(conversation.outbox().is_empty());
		}
		let image = Image { data: "AQ==".into(), mime_type: "image/png".into() };
		for (text, images) in [("/plan", vec![]), ("", vec![image])] {
			app.breaks(&mut conversation, text, images);
			app.follow(&mut conversation, "a", &[], 0, true);
			assert!(conversation.outbox().len() == 1 && conversation.outbox()[0].problem.is_some());
			let id = conversation.outbox()[0].id.clone();
			conversation.discard(&id);
		}

		// A fork goes on from the same entries, and does not get what was written for the first conversation.
		conversation.lost_connection();
		app.send(&mut conversation, "for a", vec![]);
		app.follow(&mut conversation, "b", &[], 0, true);
		assert!(conversation.outbox().is_empty() && conversation.session_id() == Some("b"));
		assert_eq!(app.kept("a").map(|kept| kept.outbox.into_iter().map(|message| message.text).collect::<Vec<_>>()), Some(vec!["for a".to_owned()]));
		app.follow(&mut conversation, "a", &[], 0, false);
		assert_eq!(texts(&conversation), ["for a"]);
		app.lose(&mut conversation);

		// A copy that cannot be read is not replaced, and comes first once it can be.
		let before = Pending { sent: true, ..Pending::new(self::id(), "before it closed".into(), vec![]) };
		app.disk.insert("c".into(), Kept { outbox: vec![before], ..Kept::default() }.bytes());
		app.unreadable.insert("c".into());
		app.follow(&mut conversation, "c", &[], 0, false);
		conversation.lost_connection();
		app.send(&mut conversation, "while closed", vec![]);
		app.unreadable.remove("c");
		assert_eq!(app.kept("c").map(|kept| kept.outbox.len()), Some(1));
		app.follow(&mut conversation, "c", &[], 0, false);
		assert_eq!(texts(&conversation)[..2], ["before it closed", "while closed"]);
		assert!(conversation.outbox()[0].problem.is_some() && conversation.outbox()[1].problem.is_none());
		assert_eq!(app.kept("c").map(|kept| kept.outbox.len()), Some(2));
	}

	/// A session can take a message long before it writes it down: it compacts first, or is slow to begin, or the message
	/// waits in line behind the turn that runs. It stays until its entry comes, or the agent answered while the line on the
	/// computer does not hold it; a command goes at once.
	#[test]
	fn a_message_stays_until_the_conversation_shows_it() {
		let mut app = App::default();
		let mut conversation = app.open(1, Some("a"));
		app.follow(&mut conversation, "a", &[], 0, true);
		let taken = |app: &mut App, conversation: &mut Conversation, text: &str, agent_invoked: Option<bool>| {
			app.send(conversation, text, vec![]);
			app.answer(conversation, Ok(PromptAck { agent_invoked, cancelled: None }));
		};
		let said = |id: &str, role: &str, text: &str| {
			serde_json::json!({"type": "entry", "entry": {"type": "message", "id": id, "message": {"role": role, "content": [{"type": "text", "text": text}]}}})
		};

		// The computer has it, and the conversation does not: it stays, waits to go no more, and is kept as taken.
		taken(&mut app, &mut conversation, "one", None);
		assert_eq!(texts(&conversation), ["one"]);
		assert!(conversation.outbox()[0].taken && !conversation.is_sending() && conversation.unkept().is_none());
		assert_eq!(app.kept("a").map(|kept| kept.outbox.iter().map(|message| message.taken).collect::<Vec<_>>()), Some(vec![true]));
		// The computer tells all anew without it: it stays, and does not go out again.
		app.follow(&mut conversation, "a", &[], 0, true);
		assert!(texts(&conversation) == ["one"] && conversation.outbox()[0].problem.is_none());
		assert!(app.calls.is_empty());
		app.receive(&mut conversation, said("u1", "user", "one"));
		assert!(conversation.outbox().is_empty());

		// In line on the computer, behind the turn that runs: the answers of that turn leave it here; its entry takes it.
		taken(&mut app, &mut conversation, "two", None);
		app.receive(&mut conversation, serde_json::json!({"type": "status", "status": {"steering": ["two"]}}));
		app.receive(&mut conversation, said("a1", "assistant", "the turn before"));
		assert_eq!(texts(&conversation), ["two"]);
		app.receive(&mut conversation, serde_json::json!({"type": "status", "status": {"steering": []}}));
		app.receive(&mut conversation, said("u2", "user", "two"));
		assert!(conversation.outbox().is_empty());

		// A message of several lines is in line by its label, its first line, as a session that knows submissions tells it.
		taken(&mut app, &mut conversation, "first line\nand more", None);
		app.receive(&mut conversation, serde_json::json!({"type": "status", "status": {"steering": ["first line"]}}));
		app.receive(&mut conversation, said("a5", "assistant", "the turn before"));
		assert_eq!(texts(&conversation), ["first line\nand more"]);
		app.receive(&mut conversation, serde_json::json!({"type": "status", "status": {"steering": []}}));
		app.receive(&mut conversation, said("u5", "user", "first line\nand more"));
		assert!(conversation.outbox().is_empty());

		// After a break, one that is in line there is taken: it stays here, and never goes out again.
		app.send(&mut conversation, "three", vec![]);
		app.lose(&mut conversation);
		conversation.lost_connection();
		let frame = serde_json::json!({"type": "snapshot", "snapshot": {"entries": [], "reset": false, "hasMore": false, "status": {"sessionId": "a", "followUp": ["three"]}}});
		app.receive(&mut conversation, frame);
		assert!(texts(&conversation) == ["three"] && conversation.outbox()[0].taken && conversation.outbox()[0].problem.is_none());
		app.receive(&mut conversation, said("u3", "user", "three"));
		assert!(conversation.outbox().is_empty());

		// In other words, as a template's: the answer tells that it is in there.
		taken(&mut app, &mut conversation, "/template four", None);
		app.receive(&mut conversation, said("u4", "user", "what the template says"));
		assert_eq!(texts(&conversation), ["/template four"]);
		app.receive(&mut conversation, said("a4", "assistant", "done"));
		assert!(conversation.outbox().is_empty());

		// A command never shows.
		taken(&mut app, &mut conversation, "/compact now", Some(false));
		assert!(conversation.outbox().is_empty());
	}

	/// A session that knows submissions (CONTRACT 3c): a message goes with its number on every try, stays, on disk too,
	/// until the entry with its number comes, and is told apart from another with the same text. One taken back at the
	/// terminal waits for the user; after a break, one the session neither took nor wrote down goes again.
	#[test]
	fn a_message_is_known_by_its_number() {
		let mut app = App::default();
		let mut conversation = app.open(1, Some("a"));
		let taken = |numbers: &[(&str, &str)]| {
			let items: Vec<Value> = numbers.iter().map(|(number, text)| serde_json::json!({"submission": number, "text": text})).collect();
			serde_json::json!({"type": "status", "status": {"taken": items}})
		};
		let entry = |id: &str, text: &str, number: &str| {
			serde_json::json!({"type": "entry", "entry": {"type": "message", "id": id, "message": {"role": "user", "submission": number, "content": [{"type": "text", "text": text}]}}})
		};
		app.receive(&mut conversation, serde_json::json!({"type": "snapshot", "snapshot": {"entries": [], "reset": false, "hasMore": false, "status": {"sessionId": "a", "taken": []}}}));
		// Out with its number; the session lists it before it answers.
		let goes = |app: &mut App, conversation: &mut Conversation, text: &str, listed: bool| -> String {
			let number = app.send(conversation, text, vec![]);
			let (_, command) = app.calls.front().expect("it goes out");
			assert_eq!(command.submission.as_deref(), Some(number.as_str()));
			if listed {
				let mut numbers: Vec<(String, String)> = conversation.outbox().iter().filter(|message| message.listed).map(|message| (message.id.clone(), message.text.clone())).collect();
				numbers.push((number.clone(), text.to_owned()));
				let numbers: Vec<(&str, &str)> = numbers.iter().map(|(number, text)| (number.as_str(), text.as_str())).collect();
				app.receive(conversation, taken(&numbers));
			}
			app.answer(conversation, ack());
			number
		};

		// Two with the same text, the second written down first: each goes by its own number. Both are kept on disk.
		let first = goes(&mut app, &mut conversation, "same", true);
		let second = goes(&mut app, &mut conversation, "same", true);
		assert!(conversation.outbox().iter().all(|message| message.taken) && !conversation.is_sending());
		assert_eq!(app.kept("a").map(|kept| kept.outbox.len()), Some(2));
		app.receive(&mut conversation, entry("u2", "same", &second));
		let on_disk = app.kept("a").expect("kept");
		assert!(on_disk.outbox.len() == 1 && on_disk.entries.iter().any(|kept| kept.id == "u2"));
		app.receive(&mut conversation, taken(&[(&first, "same")]));
		assert!(conversation.outbox().len() == 1 && conversation.outbox()[0].id == first && conversation.outbox()[0].problem.is_none());
		// Written down in other words, with the same number: the number decides, never the text.
		app.receive(&mut conversation, entry("u1", "what the template says", &first));
		app.receive(&mut conversation, taken(&[]));
		assert!(conversation.outbox().is_empty());

		// Taken back at the terminal: it waits for the user, and goes again under another number.
		let back = goes(&mut app, &mut conversation, "back", true);
		app.receive(&mut conversation, taken(&[]));
		assert_eq!(conversation.outbox()[0].problem.as_deref(), Some("Taken back at the terminal"));
		assert!(!conversation.is_sending());
		let again = id();
		conversation.retry(&back, again.clone());
		assert!(conversation.outbox()[0].id == again && conversation.is_sending());
		conversation.discard(&again);
		app.run(&mut conversation);
		assert!(app.calls.is_empty() && conversation.is_settled());

		// A command, a template or a skill, also one named within the text, goes without a number, and is done with at its
		// answer.
		for text in ["/skill:look here", "look here with /skill:review"] {
			app.send(&mut conversation, text, vec![]);
			assert_eq!(app.answer(&mut conversation, ack()).submission, None);
			assert!(conversation.outbox().is_empty());
		}

		// An interrupt reached the session first: it never takes it, and it shows as taken back.
		let late = app.send(&mut conversation, "too late", vec![]);
		app.answer(&mut conversation, Ok(PromptAck { agent_invoked: None, cancelled: Some(true) }));
		assert_eq!(conversation.outbox()[0].problem.as_deref(), Some("Taken back at the terminal"));
		assert!(!conversation.is_sending() && !conversation.outbox()[0].sent);
		conversation.discard(&late);

		// The session answers without listing it: it was in the conversation already.
		goes(&mut app, &mut conversation, "known", false);
		assert!(conversation.outbox().is_empty());

		// A break: one that never arrived goes again by itself, one the session took stays as it is, and a command may have
		// run, which nothing tells: the owner decides.
		let goes_lost = |app: &mut App, conversation: &mut Conversation, text: &str| -> String {
			let number = app.send(conversation, text, vec![]);
			app.lose(conversation);
			number
		};
		let lost = goes_lost(&mut app, &mut conversation, "lost");
		let command = goes_lost(&mut app, &mut conversation, "/compact");
		let kept = goes(&mut app, &mut conversation, "kept", true);
		conversation.lost_connection();
		let status = serde_json::json!({"sessionId": "a", "taken": [{"submission": kept, "text": "kept"}]});
		app.holds_saves = true;
		app.receive(&mut conversation, serde_json::json!({"type": "snapshot", "snapshot": {"entries": [], "reset": true, "hasMore": false, "status": status.clone()}}));
		let state = |conversation: &Conversation, number: &str| {
			conversation.outbox().iter().find(|message| message.id == number).map(|message| (message.sent, message.taken, message.problem.clone()))
		};
		assert_eq!(state(&conversation, &command), Some((false, false, Some("It may have run already.".to_owned()))));
		assert_eq!(state(&conversation, &kept), Some((true, true, None)));
		// The one that never arrived goes again: marked sent, it waits for that to be on disk.
		assert_eq!(state(&conversation, &lost), Some((true, false, None)));

		// Lost once more, and the app restarts: the session tells again what it took, and what it did not goes again.
		conversation.discard(&command);
		app.write_held(&mut conversation);
		assert_eq!(app.calls.front().map(|(_, command)| command.submission.clone()), Some(Some(lost.clone())));
		app.lose(&mut conversation);
		let mut restarted = app.open(1, Some("a"));
		app.holds_saves = true;
		app.receive(&mut restarted, serde_json::json!({"type": "snapshot", "snapshot": {"entries": [], "reset": true, "hasMore": false, "status": status}}));
		assert_eq!((state(&restarted, &lost), state(&restarted, &kept)), (Some((true, false, None)), Some((true, true, None))));
		app.write_held(&mut restarted);
		app.lose(&mut restarted);

		// A fork goes on with what the session took, under the same number; the rest stays with the conversation it was
		// written for.
		let status = serde_json::json!({"sessionId": "b", "taken": [{"submission": kept, "text": "kept"}]});
		app.receive(&mut restarted, serde_json::json!({"type": "snapshot", "snapshot": {"entries": [], "reset": true, "hasMore": false, "status": status}}));
		assert!(restarted.session_id() == Some("b") && restarted.outbox().len() == 1 && state(&restarted, &kept) == Some((true, true, None)));
		let left: Vec<String> = app.kept("a").map(|kept| kept.outbox.into_iter().map(|message| message.id).collect()).unwrap_or_default();
		assert_eq!(left, std::slice::from_ref(&lost));
	}

	/// A PC as one session tells it: one that knows numbers takes a numbered message once; an older one takes every try.
	/// What it took waits in its line until it writes it down.
	struct Pc {
		numbers: bool,
		entries: Vec<(String, Option<String>)>,
		line: Vec<(String, Option<String>)>,
	}

	impl Pc {
		fn status(&self) -> Value {
			let steering: Vec<&str> = self.line.iter().map(|(text, _)| text.as_str()).collect();
			let mut status = serde_json::json!({"sessionId": "a", "steering": steering});
			if self.numbers {
				let taken: Vec<Value> = self.line.iter().filter_map(|(text, number)| Some(serde_json::json!({"submission": number.as_ref()?, "text": text}))).collect();
				status["taken"] = Value::from(taken);
			}
			status
		}

		/// It takes the message into its line, unless it has its number already: the status that lists it comes first.
		fn take(&mut self, command: &PromptCommand) -> Value {
			let number = command.submission.clone().filter(|_| self.numbers);
			let known = number.is_some() && self.entries.iter().chain(&self.line).any(|(_, has)| *has == number);
			if !known {
				self.line.push((command.message.clone(), number));
			}
			serde_json::json!({"type": "status", "status": self.status()})
		}

		/// It writes down what waits: the entries, then the status without them.
		fn write(&mut self) -> Vec<Value> {
			let mut frames = Vec::new();
			for (text, number) in std::mem::take(&mut self.line) {
				let id = format!("e{}", self.entries.len());
				frames.push(serde_json::json!({"type": "entry", "entry": {"type": "message", "id": id, "message": {"role": "user", "submission": number, "content": [{"type": "text", "text": text}]}}}));
				self.entries.push((text, number));
			}
			frames.push(serde_json::json!({"type": "status", "status": self.status()}));
			frames
		}

		/// What a follow tells: all of the conversation, or only its newest entry, as after much was written.
		fn snapshot(&self, whole: bool) -> Value {
			let entries: Vec<Value> = self
				.entries
				.iter()
				.enumerate()
				.map(|(at, (text, number))| serde_json::json!({"type": "message", "id": format!("e{at}"), "message": {"role": "user", "submission": number, "content": [{"type": "text", "text": text}]}}))
				.collect();
			let shown = if whole { entries } else { entries.last().cloned().into_iter().collect() };
			serde_json::json!({"type": "snapshot", "snapshot": {"entries": shown, "reset": true, "hasMore": !whole, "status": self.status()}})
		}
	}

	/// What the session did with what it took while the app was away.
	#[derive(Clone, Copy, Debug, PartialEq)]
	enum Away {
		Nothing,
		Wrote,
		/// The owner took it back at the terminal.
		TookBack,
	}

	/// The app ends at each step of a message's way and opens again, with a session that knows numbers and an older one,
	/// also one updated meanwhile; the session may write down what it took, or the owner take it back at the terminal; the
	/// follow may tell the whole conversation or only its newest page. One entry, or a question to the owner, never two,
	/// never none; and nothing the owner took back.
	#[test]
	fn a_message_ends_as_one_entry_or_a_question() {
		const TEXT: &str = "the message";
		for (numbers, updated) in [(true, false), (false, false), (false, true)] {
			for step in 0..5 {
				for away in [Away::Nothing, Away::Wrote, Away::TookBack] {
					for whole in [true, false] {
						let mut app = App::default();
						let mut pc = Pc { numbers, entries: vec![("before".into(), None), ("long ago".into(), None)], line: Vec::new() };
						let mut conversation = app.open(1, Some("a"));
						app.receive(&mut conversation, pc.snapshot(true));
						// Its way, as far as `step`: kept; marked sent; taken; answered; written down. What is on disk is what
						// the app wrote before it ended.
						app.holds_saves = true;
						conversation.send(id(), TEXT.into(), vec![]);
						app.run(&mut conversation);
						let (kept, marked) = (app.held.remove(0), app.held.remove(0));
						app.held.clear();
						app.holds_saves = false;
						app.write(&mut conversation, kept.0, kept.1, kept.2);
						if step >= 1 {
							app.write(&mut conversation, marked.0, marked.1, marked.2);
							app.run(&mut conversation);
							let (call, command) = app.calls.pop_front().expect("it goes out");
							if step >= 2 {
								let status = pc.take(&command);
								app.receive(&mut conversation, status);
							}
							if step >= 3 {
								conversation.answered(call, ack());
								app.run(&mut conversation);
							}
							if step >= 4 {
								for frame in pc.write() {
									app.receive(&mut conversation, frame);
								}
							}
						}
						drop(conversation);
						app.calls.clear();
						match away {
							Away::Nothing => {}
							Away::Wrote => {
								pc.write();
								pc.entries.push(("much later".into(), None));
							}
							Away::TookBack => pc.line.clear(),
						}
						pc.numbers |= updated;
						// Opened again: the follow, then what goes out, until nothing more does.
						let mut opened = app.open(1, Some("a"));
						app.receive(&mut opened, pc.snapshot(whole));
						// What the session still holds shows at once, as it did before the app ended. An updated session cannot know
						// a try without a number: the owner decides.
						if away == Away::Nothing && (2..4).contains(&step) && !updated {
							assert!(opened.outbox().iter().any(|message| message.text == TEXT && message.taken), "not shown after the restart: numbers {numbers}, step {step}");
						}
						while let Some((call, command)) = app.calls.pop_front() {
							let status = pc.take(&command);
							app.receive(&mut opened, status);
							opened.answered(call, ack());
							app.run(&mut opened);
						}
						for frame in pc.write() {
							app.receive(&mut opened, frame);
						}
						// The session goes on: the agent answers.
						app.receive(&mut opened, serde_json::json!({"type": "entry", "entry": {"type": "message", "id": "answer", "message": {"role": "assistant", "content": [{"type": "text", "text": "done"}]}}}));
						let entries = pc.entries.iter().filter(|(text, _)| text == TEXT).count();
						let asked = opened.outbox().iter().any(|message| message.text == TEXT && message.problem.is_some());
						let said_taken_back = opened.outbox().iter().any(|message| message.problem.as_deref() == Some("Taken back at the terminal"));
						let waits = opened.outbox().iter().any(|message| message.text == TEXT && message.problem.is_none());
						let case = format!("numbers {numbers}, updated {updated}, ended after step {step}, away {away:?}, whole follow {whole}");
						assert!(entries <= 1, "two entries: {case}");
						assert!(entries == 0 || !said_taken_back, "written, yet said to be taken back: {case}");
						if away == Away::TookBack && (2..4).contains(&step) {
							// The owner's choice holds: nothing goes in again. Where numbers tell it, the owner hears of it; an older
							// session cannot tell it, and what it took shows until the agent's next answer (CONTRACT 3c).
							assert!(entries == 0 && (!numbers || asked && !waits), "{entries} entries, asked {asked}, waits {waits}: {case}");
						} else {
							assert!(!waits && (entries == 1 || asked), "{entries} entries, asked {asked}, waits {waits}: {case}");
						}
					}
				}
			}
		}
	}

	/// One message is on its way at a time: a second send, and a snapshot that comes while the first is written down,
	/// neither send it again nor doubt it.
	#[test]
	fn one_message_goes_at_a_time() {
		let mut app = App::default();
		let mut conversation = app.open(1, Some("a"));
		app.follow(&mut conversation, "a", &[], 0, true);
		app.holds_saves = true;
		app.send(&mut conversation, "first", vec![]);
		app.send(&mut conversation, "second", vec![]);
		conversation.set_takes_messages(true);
		app.follow(&mut conversation, "a", &[], 0, false);
		assert!(conversation.outbox()[0].sent && conversation.outbox()[0].problem.is_none() && !conversation.outbox()[1].sent);
		app.write_held(&mut conversation);
		assert_eq!(app.calls.len(), 1);
		assert_eq!(app.answer(&mut conversation, ack()).message, "first");
		assert_eq!(app.answer(&mut conversation, ack()).message, "second");
		assert!(app.calls.is_empty() && conversation.is_settled());
	}

	/// A message that could not be written down does not go out, and says why; once the disk takes it again, the copy is
	/// written.
	#[test]
	fn a_message_that_is_not_kept_is_not_sent() {
		let mut app = App::default();
		let mut conversation = app.open(1, Some("a"));
		app.follow(&mut conversation, "a", &[], 0, true);
		app.refuses = Some("the folder takes nothing".into());
		app.send(&mut conversation, "kept?", vec![]);
		assert!(app.calls.is_empty() && conversation.is_settled() && !conversation.outbox()[0].sent);
		assert!(conversation.outbox()[0].problem.as_deref().is_some_and(|problem| problem.contains("the folder takes nothing")));
		app.refuses = None;
		conversation.save();
		app.run(&mut conversation);
		assert_eq!(app.kept("a").map(|kept| kept.outbox.len()), Some(1));
	}

	/// A session that only reads takes no messages: they wait until it takes them, rather than be refused for good.
	#[test]
	fn a_message_waits_for_a_session_that_takes_it() {
		let mut app = App::default();
		let mut conversation = app.open(1, Some("a"));
		conversation.set_takes_messages(false);
		app.follow(&mut conversation, "a", &[], 0, true);
		app.send(&mut conversation, "later", vec![]);
		assert!(app.calls.is_empty() && conversation.is_sending());
		conversation.set_takes_messages(true);
		app.run(&mut conversation);
		assert_eq!(app.answer(&mut conversation, ack()).message, "later");
	}

	/// Frames and answers that come while the copy of another conversation is opened wait for it, in the order they came.
	#[test]
	fn what_comes_while_a_copy_opens_waits_for_it() {
		let mut app = App::default();
		app.disk.insert("b".into(), Kept { outbox: vec![Pending::new(id(), "kept for b".into(), vec![])], ..Kept::default() }.bytes());
		let mut conversation = Conversation::new(1, Some("a".into()), Found::Nothing);
		let snapshot = serde_json::json!({"type": "snapshot", "snapshot": {"entries": [], "reset": true, "hasMore": false, "status": {"sessionId": "b"}}});
		conversation.receive(RpcNotification::from_value(snapshot).expect("a snapshot"));
		let entry = serde_json::json!({"type": "entry", "entry": {"type": "message", "id": "e1", "message": {"role": "assistant", "content": [{"type": "text", "text": "hi"}]}}});
		conversation.receive(RpcNotification::from_value(entry).expect("an entry"));
		assert_eq!(conversation.effects(), [Effect::Open { conversation: "b".into() }]);
		assert!(conversation.entries().is_empty() && conversation.session_id() == Some("a"));
		conversation.opened("b", app.found("b"));
		assert_eq!(conversation.session_id(), Some("b"));
		assert_eq!(texts(&conversation), ["kept for b"]);
		assert_eq!(conversation.entries().iter().map(|entry| entry.id.as_str()).collect::<Vec<_>>(), ["e1"]);
	}

	/// A draft written for one conversation is not sent to the one the terminal goes on with.
	#[test]
	fn what_is_written_goes_only_where_it_was_written_for() {
		let mut app = App::default();
		let mut conversation = app.open(1, Some("a"));
		app.follow(&mut conversation, "a", &[], 0, true);
		let written_for = crate::drafts::key(conversation.session_id(), conversation.pid);
		app.follow(&mut conversation, "b", &[], 0, true);
		assert!(conversation.send_for(&written_for, id(), "for a".into(), vec![]).is_err());
		assert!(conversation.outbox().is_empty());
		assert!(conversation.send_for("b", id(), "for b".into(), vec![]).is_ok());
		assert_eq!(texts(&conversation), ["for b"]);
	}

	/// An app that keeps its own copy of the conversation from what changed, and nothing else.
	#[derive(Default)]
	struct Mirror {
		entries: Vec<Entry>,
		reply: Option<Reply>,
	}

	impl Mirror {
		fn block(&mut self, id: u32) -> &mut ReplyBlock {
			let reply = self.reply.as_mut().expect("a reply to write in");
			reply.blocks.iter_mut().find(|block| block.id == id).expect("the block written in")
		}

		fn take(&mut self, conversation: &mut Conversation) {
			for change in conversation.changes() {
				match change {
					Change::Entries(entries) => self.entries = entries,
					Change::Put(entries) => {
						for entry in entries {
							match self.entries.iter().rposition(|known| known.id == entry.id) {
								Some(at) => self.entries[at] = entry,
								None => self.entries.push(entry),
							}
						}
					}
					Change::Older(mut entries) => {
						entries.append(&mut self.entries);
						self.entries = entries;
					}
					Change::Reply(reply) => self.reply = reply,
					Change::Begun(block) => self.reply.as_mut().expect("a reply to begin a block in").blocks.push(block),
					Change::Appended { block, text } => self.block(block).text.push_str(&text),
					Change::Code(block) => {
						let id = block.id;
						*self.block(id) = block;
					}
				}
			}
		}
	}

	/// What changed, taken in order, keeps a copy that is the conversation, step by step: a reply that thinks, speaks,
	/// writes code and speaks again, its entry, entries told again, older ones above, an interrupt, and another page.
	#[test]
	fn what_changed_keeps_a_copy_that_is_the_conversation() {
		let mut app = App::default();
		let mut conversation = app.open(1, Some("a"));
		let mut kept = Mirror::default();
		let message = |id: &str, role: &str, text: &str| serde_json::json!({"type": "message", "id": id, "message": {"role": role, "content": [{"type": "text", "text": text}]}});
		let live = |fields: Value| {
			let mut frame = serde_json::json!({"type": "live"});
			frame.as_object_mut().expect("an object").extend(fields.as_object().expect("an object").clone());
			frame
		};
		let frames = [
			serde_json::json!({"type": "snapshot", "snapshot": {"entries": [message("e1", "user", "hi"), message("e2", "assistant", "hello")], "reset": true, "hasMore": true, "status": {"sessionId": "a"}, "reply": [{"type": "live", "phase": "start"}, {"type": "live", "thinking": "Hm"}]}}),
			live(serde_json::json!({"thinking": ", let me"})),
			live(serde_json::json!({"phase": "text", "text": "Hel"})),
			live(serde_json::json!({"text": "lo"})),
			live(serde_json::json!({"phase": "tool", "tool": "bash"})),
			live(serde_json::json!({"code": "ls -", "intent": "List", "lines": 1})),
			live(serde_json::json!({"code": "ls -la", "intent": "List", "lines": 1})),
			live(serde_json::json!({"text": "Done", "thinking": "and now"})),
			serde_json::json!({"type": "entry", "entry": message("e3", "assistant", "Hello, done")}),
			serde_json::json!({"type": "entry", "entry": message("e3", "assistant", "Hello, done.")}),
			live(serde_json::json!({"phase": "start"})),
			live(serde_json::json!({"text": "again"})),
			live(serde_json::json!({"phase": "end"})),
			live(serde_json::json!({"text": "once more"})),
			serde_json::json!({"type": "snapshot", "snapshot": {"entries": [message("e3", "assistant", "Hello, done!"), message("e4", "user", "next")], "reset": false, "hasMore": false, "status": {"sessionId": "a"}}}),
		];
		for frame in frames {
			app.receive(&mut conversation, frame);
			kept.take(&mut conversation);
			assert_eq!((kept.entries.as_slice(), kept.reply.as_ref()), (conversation.entries(), conversation.reply()));
		}
		let (_, first) = conversation.older_command().expect("older entries to load");
		let page: HistoryPage = serde_json::from_value(serde_json::json!({"entries": [message("e0", "user", "before")], "leafId": null, "hasMore": false})).expect("a page");
		conversation.older(&first, Some(page));
		app.receive(&mut conversation, live(serde_json::json!({"phase": "start", "text": "late"})));
		conversation.interrupted();
		app.run(&mut conversation);
		kept.take(&mut conversation);
		assert_eq!((kept.entries.as_slice(), kept.reply.as_ref()), (conversation.entries(), conversation.reply()));
		assert_eq!(kept.entries.iter().map(|entry| entry.id.as_str()).collect::<Vec<_>>(), ["e0", "e1", "e2", "e3", "e4"]);
		// Each word of a reply is only that word.
		app.receive(&mut conversation, serde_json::json!({"type": "snapshot", "snapshot": {"entries": [], "reset": true, "hasMore": false, "status": {"sessionId": "a"}}}));
		app.receive(&mut conversation, live(serde_json::json!({"phase": "start", "text": "a"})));
		conversation.changes();
		app.receive(&mut conversation, live(serde_json::json!({"text": " word"})));
		assert_eq!(conversation.changes(), [Change::Appended { block: 0, text: " word".into() }]);
	}

	/// The bytes of a frame are read by the core: what is no frame says why, and changes nothing.
	#[test]
	fn a_frame_is_read_from_its_bytes() {
		let mut conversation = App::default().open(1, Some("a"));
		assert!(matches!(conversation.read(b"{\"type\": \"entry\""), Err(FrameError::NotJson(_))));
		assert!(matches!(conversation.read(br#"{"type": "entry", "entry": 7}"#), Err(FrameError::Malformed(_))));
		assert!(conversation.changes().is_empty());
		conversation.read(br#"{"type": "entry", "entry": {"type": "message", "id": "e1", "message": {"role": "user", "content": []}}}"#).expect("a frame");
		assert_eq!(conversation.entries().len(), 1);
	}
}
