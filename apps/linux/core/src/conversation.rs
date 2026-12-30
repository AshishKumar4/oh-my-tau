//! One open session: its conversation, what it does now, and what waits to be sent to it. It does no I/O itself: the
//! connection feeds it frames and runs the commands it hands out, so the rules of sending hold the same in tests.

use std::collections::{HashMap, HashSet};

use omp_rpc::{
	FollowCommand, FollowSnapshot, FollowStatus, GetHistoryPageCommand, HistoryPage, ImageContent, LitImage, LiveFrame, NotifyType,
	PromptAck, PromptCommand, ReplyPhase, RpcAgentEvent, RpcNotification, StreamingBehavior,
};
use serde_json::{Map, Value};

use crate::copy::{ENTRIES, Image, Kept, LocalCopy, Pending};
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
	pub id: usize,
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
		self.blocks.push(ReplyBlock { id: self.blocks.len(), kind, text: String::new(), tool: None, intent: None, lines: 0 });
	}

	fn current(&mut self, kind: BlockKind) -> &mut ReplyBlock {
		if self.blocks.last().map(|block| block.kind) != Some(kind) {
			self.begin(kind);
		}
		self.blocks.last_mut().expect("a block was begun")
	}

	fn add(&mut self, frame: &LiveFrame) {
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
	pub is_problem: bool,
	pub text: String,
}

/// A message on its way out: written down first, then sent once that is on disk.
#[derive(Debug, Clone, PartialEq)]
pub struct Outgoing {
	pub id: String,
	/// The conversation it was written for.
	conversation: Option<String>,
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
	pub reply: Option<Reply>,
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
	/// One task sends the outbox at a time; this one has it.
	delivering: bool,
	/// The message being sent now; until it is out it is only being written down.
	in_flight: Option<(String, bool)>,
	/// The app keeps a copy, which an empty conversation has to replace.
	is_kept: bool,
	/// The copy could not be read, so it must not be replaced by what is known without it.
	is_copy_closed: bool,
	copy: LocalCopy,
	/// The pictures of messages sent from here, by their entry, and of those delivered whose entry has not come yet.
	pictures: HashMap<String, Vec<Image>>,
	delivered_pictures: Vec<(String, Vec<Image>)>,
}

fn empty_status() -> FollowStatus {
	serde_json::from_value(Value::Object(Map::new())).expect("every field of a status is optional")
}

impl Conversation {
	pub fn new(pid: i64, session_id: Option<String>, copy: LocalCopy) -> Conversation {
		let kept = session_id.as_deref().and_then(|id| copy.conversation(id));
		let is_copy_closed = kept.is_none() && session_id.as_deref().is_some_and(|id| copy.is_closed(id));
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
			delivering: false,
			in_flight: None,
			is_kept,
			is_copy_closed,
			copy,
			pictures: HashMap::new(),
			delivered_pictures: Vec::new(),
		}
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

	pub fn copy(&self) -> &LocalCopy {
		&self.copy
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
		self.is_current = false;
		self.save();
	}

	/// The computer stopped telling of it: it ended, or its own connection broke.
	pub fn interrupted(&mut self) {
		self.is_current = false;
		self.reply = None;
		self.save();
	}

	pub fn save(&mut self) {
		let Some(session_id) = self.session_id.clone() else { return };
		if self.is_copy_closed || !(self.is_kept || !self.entries.is_empty() || !self.outbox.is_empty()) {
			return;
		}
		self.is_kept = true;
		let start = self.entries.len().saturating_sub(ENTRIES);
		let kept = Kept { entries: self.entries[start..].to_vec(), has_more: self.has_more || start > 0, leaf: self.leaf.clone(), outbox: self.outbox.clone() };
		self.copy.save_conversation(kept, &session_id);
	}

	pub fn receive(&mut self, frame: RpcNotification) {
		match frame {
			RpcNotification::Snapshot(frame) => self.apply(frame.snapshot),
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

	/// Where the session stands, as `follow` or a `snapshot` frame tells it.
	pub fn apply(&mut self, snapshot: FollowSnapshot) {
		let received: Vec<Entry> = snapshot.entries.iter().filter_map(Entry::from_json).collect();
		self.fields = Map::new();
		let status = serde_json::to_value(&snapshot.status).ok().and_then(|value| if let Value::Object(map) = value { Some(map) } else { None });
		self.merge(status.unwrap_or_default());
		// A fork goes on from the same entries, and is another conversation all the same.
		if let Some(now) = self.status.session_id.clone().filter(|now| Some(now) != self.session_id.as_ref()) {
			self.change_to(now);
		}
		if self.is_copy_closed {
			self.open_copy();
		}
		let known: HashSet<&str> = self.entries.iter().map(|entry| entry.id.as_str()).collect();
		let new: Vec<Entry> = received.iter().filter(|entry| !known.contains(entry.id.as_str())).cloned().collect();
		let last = received.last().map(|entry| entry.id.clone());
		if snapshot.reset {
			self.has_more = snapshot.has_more;
			self.tools.clear();
			self.set_entries(received);
		} else {
			self.append(received);
		}
		self.reply = snapshot.reply.map(|frames| {
			let mut reply = Reply::default();
			for frame in &frames {
				reply.add(frame);
			}
			reply
		});
		self.leaf = snapshot.leaf.or(last).or(self.leaf.take());
		let queued = self.queued();
		self.arrived(&new, &queued);
		// All that came since, or the whole conversation, tells whether a listed message was written; a page of the newest
		// alone does not.
		self.took(!snapshot.reset || !snapshot.has_more);
		self.settle(!snapshot.reset);
		self.is_current = true;
		self.save();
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
		let Some(session_id) = self.session_id.clone() else { return };
		let kept = self.copy.conversation(&session_id);
		self.is_kept = kept.is_some();
		self.is_copy_closed = kept.is_none() && self.copy.is_closed(&session_id);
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
		let mut next = std::mem::take(&mut self.entries);
		for entry in received {
			if entry.role() == Some("assistant") {
				self.reply = None;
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
			self.reply = None;
			return;
		}
		let mut next = if frame.phase == Some(ReplyPhase::Start) { Reply::default() } else { self.reply.take().unwrap_or_default() };
		next.add(frame);
		self.reply = Some(next);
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
		entries.append(&mut self.entries);
		self.has_more = page.has_more;
		self.set_entries(entries);
	}

	// MARK: Sending

	/// Keeps a message to send, now or as soon as the computer can be reached. While the session works, it steers it.
	pub fn send(&mut self, text: String, images: Vec<Image>) {
		self.outbox.push(Pending::new(text, images));
		self.save();
	}

	/// Keeps a message written for the conversation named `written_for` (its draft's key); refused when this one is
	/// another conversation by now, so that it never goes where it was not written for.
	pub fn send_for(&mut self, written_for: &str, text: String, images: Vec<Image>) -> Result<(), String> {
		let now = crate::drafts::key(self.session_id.as_deref(), self.pid);
		if now != written_for {
			return Err("This is another conversation now. Your text stays with the one you wrote it for.".into());
		}
		self.send(text, images);
		Ok(())
	}

	pub fn discard(&mut self, message: &str) {
		self.outbox.retain(|pending| pending.id != message);
		self.save();
	}

	/// Sends it again, under a number of its own: one taken back at the terminal is taken anew.
	pub fn retry(&mut self, message: &str) {
		if let Some(pending) = self.outbox.iter_mut().find(|pending| pending.id == message) {
			(pending.id, pending.problem) = (crate::copy::new_id(), None);
		}
		self.save();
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
		let in_flight = self.in_flight.clone();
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
		let in_flight = self.in_flight.as_ref().map(|(id, _)| id.clone());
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

	/// Takes the outbox for the task that calls it, unless another task has it: one message goes at a time, in order.
	pub fn start_delivery(&mut self) -> bool {
		!std::mem::replace(&mut self.delivering, true)
	}

	/// The next message to send, marked as sent and written down, for the task that has the outbox. It goes out once
	/// that is on disk.
	pub fn next_message(&mut self) -> Option<Outgoing> {
		// Its sent mark could not be written where nothing can be read: what is sent from such a copy could go twice.
		if !self.is_current || !self.delivering || self.is_copy_closed {
			return None;
		}
		let message = self.outbox.iter_mut().find(|message| message.problem.is_none() && !message.sent)?;
		// Whether this try can be known by its number, should its answer not come.
		(message.sent, message.numbered) = (true, self.status.taken.is_some() && !message.is_command());
		let outgoing = Outgoing { id: message.id.clone(), conversation: self.session_id.clone() };
		self.in_flight = Some((outgoing.id.clone(), false));
		// Written down first: should the app end now, it does not go out again unasked.
		self.save();
		Some(outgoing)
	}

	/// The command that sends it, unless the conversation changed or the message went meanwhile.
	pub fn release(&mut self, outgoing: &Outgoing) -> Option<PromptCommand> {
		if !self.is_current || self.session_id != outgoing.conversation {
			return None;
		}
		let message = self.outbox.iter().find(|message| message.id == outgoing.id)?;
		self.in_flight = Some((outgoing.id.clone(), true));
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

	/// How the try to send went; false once nothing more can go out now.
	pub fn delivered(&mut self, outgoing: &Outgoing, result: Result<PromptAck, Failure>) -> bool {
		match result {
			// An interrupt or a session change reached the session first: it never takes this one, and the user decides.
			Ok(ack) if ack.cancelled == Some(true) => {
				if let Some(message) = self.outbox.iter_mut().find(|message| message.id == outgoing.id) {
					message.taken_back();
				}
			}
			// A command is done with.
			Ok(ack) if ack.agent_invoked.is_some() => self.outbox.retain(|message| message.id != outgoing.id),
			// A session that knows submissions listed what it took before it answered: one it does not list was in the
			// conversation already, as after a break, or is a command, done with at its answer.
			Ok(_) if self.status.taken.is_some() => {
				if let Some(at) = self.outbox.iter().position(|message| message.id == outgoing.id) {
					if self.outbox[at].listed {
						self.outbox[at].taken = true;
					} else {
						self.outbox.remove(at);
					}
				}
			}
			// A message stays until the conversation shows it, or the agent answered.
			Ok(_) => {
				if let Some(message) = self.outbox.iter_mut().find(|message| message.id == outgoing.id) {
					message.taken = true;
					// Its entry may come after the line on the computer showed it: its pictures wait for it.
					if !message.images.is_empty() {
						self.delivered_pictures.push((message.text.clone(), message.images.clone()));
					}
				}
			}
			Err(Failure::Refused(reason)) => {
				if let Some(message) = self.outbox.iter_mut().find(|message| message.id == outgoing.id) {
					message.sent = false;
					message.problem = Some(reason);
				}
			}
			Err(Failure::Disconnected) => return false,
		}
		self.save();
		true
	}

	/// It could not be written down, so it does not go out: should the app end now, it would go out again.
	pub fn not_saved(&mut self, outgoing: &Outgoing, why: String) {
		if let Some(message) = self.outbox.iter_mut().find(|message| message.id == outgoing.id) {
			message.sent = false;
			message.problem = Some(format!("Not sent: it could not be saved on this computer ({why})."));
		}
		self.in_flight = None;
	}

	/// The task that had the outbox lets it go; true when nothing waits to be sent any more.
	pub fn finish_sending(&mut self) -> bool {
		self.delivering = false;
		self.in_flight = None;
		!self.is_sending()
	}
}

#[cfg(test)]
mod tests {
	use futures_executor::block_on;

	use super::*;

	fn folder() -> std::path::PathBuf {
		std::env::temp_dir().join(format!("omoi-test-{}", crate::copy::new_id()))
	}

	/// What the computer answers after a break: what came since, or its newest page when it cannot tell.
	fn answer(conversation: &mut Conversation, session: &str, came: &[&str], left: usize, is_all: bool) {
		let entries: Vec<Value> = came
			.iter()
			.map(|text| {
				serde_json::json!({"type": "message", "id": crate::copy::new_id(), "message": {"role": "user", "content": [{"type": "text", "text": text, "elided": left}]}})
			})
			.collect();
		let frame = serde_json::json!({"type": "snapshot", "snapshot": {"entries": entries, "reset": !is_all, "hasMore": false, "status": {"sessionId": session}}});
		conversation.receive(RpcNotification::from_value(frame).expect("a snapshot frame"));
	}

	/// The computer is never reached here: each message goes out and its answer is lost, as when a connection breaks.
	fn send_and_lose(conversation: &mut Conversation, copy: &LocalCopy) {
		assert!(conversation.start_delivery());
		while let Some(outgoing) = conversation.next_message() {
			block_on(copy.flush()).expect("on disk");
			if conversation.release(&outgoing).is_some() && !conversation.delivered(&outgoing, Err(Failure::Disconnected)) {
				break;
			}
		}
		conversation.finish_sending();
	}

	fn breaks(conversation: &mut Conversation, copy: &LocalCopy, text: &str, images: Vec<Image>) {
		conversation.send(text.to_owned(), images);
		send_and_lose(conversation, copy);
		conversation.lost_connection();
	}

	fn texts(conversation: &Conversation) -> Vec<&str> {
		conversation.outbox().iter().map(|message| message.text.as_str()).collect()
	}

	/// A message sent with a picture shows the picture where it arrived, while the app has it.
	#[test]
	fn a_sent_picture_stays_with_its_message() {
		let root = folder();
		let copy = LocalCopy::new(root.clone());
		let mut conversation = Conversation::new(1, Some("a".into()), copy.clone());
		answer(&mut conversation, "a", &[], 0, true);
		let picture = Image { data: "iVBO".into(), mime_type: "image/png".into() };
		breaks(&mut conversation, &copy, "look", vec![picture.clone()]);
		let frame = serde_json::json!({"type": "entry", "entry": {"type": "message", "id": "e1", "message": {"role": "user", "content": [{"type": "text", "text": "look"}, {"type": "image", "mimeType": "image/png"}]}}});
		conversation.receive(RpcNotification::from_value(frame).expect("an entry frame"));
		assert!(conversation.outbox().is_empty());
		assert_eq!(conversation.pictures("e1"), std::slice::from_ref(&picture));
		assert!(conversation.pictures("e2").is_empty());
		// Delivered while live, its entry comes after the answer.
		answer(&mut conversation, "a", &[], 0, false);
		conversation.send("and this".into(), vec![picture.clone()]);
		assert!(conversation.start_delivery());
		let outgoing = conversation.next_message().expect("it goes out");
		block_on(copy.flush()).expect("on disk");
		conversation.release(&outgoing);
		assert!(conversation.delivered(&outgoing, Ok(PromptAck { agent_invoked: None, cancelled: None })));
		conversation.finish_sending();
		let frame = serde_json::json!({"type": "entry", "entry": {"type": "message", "id": "e3", "message": {"role": "user", "content": [{"type": "text", "text": "and this"}]}}});
		conversation.receive(RpcNotification::from_value(frame).expect("an entry frame"));
		assert_eq!(conversation.pictures("e3"), [picture]);
		let _ = std::fs::remove_dir_all(root);
	}

	/// A message that cannot be kept on disk says why, until it can.
	#[test]
	fn a_message_that_is_not_on_disk_says_so() {
		let root = folder();
		let copy = LocalCopy::new(root.clone());
		let mut conversation = Conversation::new(7, None, copy.clone());
		assert_eq!(conversation.unkept(), None);
		conversation.send("first".into(), vec![]);
		assert!(conversation.unkept().is_some());
		answer(&mut conversation, "s1", &[], 0, true);
		assert_eq!(conversation.unkept(), None);
		let _ = std::fs::remove_dir_all(root);
	}

	#[test]
	fn a_message_is_neither_lost_nor_sent_twice_unasked() {
		let root = folder();
		let copy = LocalCopy::new(root.clone());
		let mut conversation = Conversation::new(1, Some("a".into()), copy.clone());
		answer(&mut conversation, "a", &[], 0, true);

		// The computer tells all of it again while a message is on its way, and no connection was lost.
		conversation.send("on its way".into(), vec![]);
		assert!(conversation.start_delivery());
		let outgoing = conversation.next_message().expect("it goes out");
		answer(&mut conversation, "a", &[], 0, false);
		assert!(conversation.outbox()[0].sent && conversation.outbox()[0].problem.is_none());
		conversation.release(&outgoing);
		conversation.delivered(&outgoing, Err(Failure::Disconnected));
		conversation.finish_sending();
		let id = conversation.outbox()[0].id.clone();
		conversation.discard(&id);

		// It arrived; or it did not, and goes out again by itself.
		breaks(&mut conversation, &copy, "one", vec![]);
		answer(&mut conversation, "a", &["one"], 0, true);
		assert!(conversation.outbox().is_empty());
		breaks(&mut conversation, &copy, "two", vec![]);
		answer(&mut conversation, "a", &["something else"], 0, true);
		assert_eq!(texts(&conversation), ["two"]);
		assert!(conversation.outbox()[0].problem.is_none() && !conversation.outbox()[0].sent);
		let id = conversation.outbox()[0].id.clone();
		conversation.discard(&id);

		// The start alone does not make it the same message, and where nothing is certain the owner is asked.
		let quote = "> the same code ".repeat(100);
		breaks(&mut conversation, &copy, &format!("{quote}second"), vec![]);
		answer(&mut conversation, "a", &[&format!("{quote}first")], 0, false);
		assert!(conversation.outbox().len() == 1 && conversation.outbox()[0].problem.is_some());
		let id = conversation.outbox()[0].id.clone();
		conversation.discard(&id);
		// The computer shortens a very long one, and says by how much.
		breaks(&mut conversation, &copy, &format!("{quote}second"), vec![]);
		answer(&mut conversation, "a", &[&quote], "another".encode_utf16().count(), true);
		assert_eq!(conversation.outbox().len(), 1);
		let id = conversation.outbox()[0].id.clone();
		conversation.discard(&id);
		for (end, kept) in [("second", ""), ("\u{2764}\u{FE0F}", "\u{2764}")] {
			breaks(&mut conversation, &copy, &format!("{quote}{end}"), vec![]);
			answer(&mut conversation, "a", &[&format!("{quote}{kept}")], end.encode_utf16().count() - kept.encode_utf16().count(), true);
			assert!(conversation.outbox().is_empty());
		}
		let image = Image { data: "AQ==".into(), mime_type: "image/png".into() };
		for (text, images) in [("/plan", vec![]), ("", vec![image])] {
			breaks(&mut conversation, &copy, text, images);
			answer(&mut conversation, "a", &[], 0, true);
			assert!(conversation.outbox().len() == 1 && conversation.outbox()[0].problem.is_some());
			let id = conversation.outbox()[0].id.clone();
			conversation.discard(&id);
		}

		// A fork goes on from the same entries, and does not get what was written for the first conversation.
		conversation.lost_connection();
		conversation.send("for a".into(), vec![]);
		answer(&mut conversation, "b", &[], 0, true);
		assert!(conversation.outbox().is_empty() && conversation.session_id() == Some("b"));
		assert_eq!(copy.conversation("a").map(|kept| kept.outbox.into_iter().map(|message| message.text).collect::<Vec<_>>()), Some(vec!["for a".to_owned()]));
		answer(&mut conversation, "a", &[], 0, false);
		assert_eq!(texts(&conversation), ["for a"]);

		// A copy that cannot be read is not replaced, and comes first once it can be.
		let mut before = Pending::new("before it closed".into(), vec![]);
		before.sent = true;
		copy.save_conversation(Kept { outbox: vec![before], ..Kept::default() }, "c");
		block_on(copy.flush()).expect("on disk");
		let file = root.join("c-c.json");
		set_mode(&file, 0);
		answer(&mut conversation, "c", &[], 0, false);
		conversation.lost_connection();
		conversation.send("while closed".into(), vec![]);
		block_on(copy.flush()).expect("on disk");
		set_mode(&file, 0o600);
		assert_eq!(copy.conversation("c").map(|kept| kept.outbox.len()), Some(1));
		answer(&mut conversation, "c", &[], 0, false);
		assert_eq!(texts(&conversation), ["before it closed", "while closed"]);
		assert!(conversation.outbox()[0].problem.is_some() && conversation.outbox()[1].problem.is_none());
		block_on(copy.flush()).expect("on disk");
		assert_eq!(copy.conversation("c").map(|kept| kept.outbox.len()), Some(2));
		let _ = std::fs::remove_dir_all(root);
	}

	fn set_mode(file: &std::path::Path, mode: u32) {
		use std::os::unix::fs::PermissionsExt;
		std::fs::set_permissions(file, std::fs::Permissions::from_mode(mode)).expect("the copy's file");
	}

	#[test]
	fn the_copy_opens_what_was_saved_and_keeps_what_was_not_sent() {
		let root = folder();
		let copy = LocalCopy::new(root.clone());
		let list: Vec<crate::hub::HubSession> = serde_json::from_str(
			r#"[{"pid":7,"sessionId":"s","project":"/a/b","status":"idle","line":"Done.","since":1798420925405,"runningAgents":0,"controllable":true}]"#,
		)
		.expect("a list");
		copy.save_sessions(&list);
		let entry: Entry = serde_json::from_str(
			r#"{"type":"message","id":"1","message":{"role":"assistant","content":[{"type":"thinking","thinking":"Hm","elided":3},{"type":"toolCall","id":"c","name":"bash","arguments":{"command":"ls"}}]}}"#,
		)
		.expect("an entry");
		copy.save_conversation(Kept { entries: vec![entry.clone()], has_more: true, leaf: None, outbox: vec![Pending::new("later".into(), vec![])] }, "s");
		block_on(copy.flush()).expect("on disk");
		assert_eq!(copy.sessions(), list);
		assert_eq!(copy.conversation("s").map(|kept| kept.entries), Some(vec![entry]));

		copy.save_conversation(Kept { outbox: vec![Pending::new("still here".into(), vec![])], ..Kept::default() }, "waits");
		copy.save_conversation(Kept::default(), "old");
		// Read at once, it is what was saved, written or not.
		assert_eq!(copy.conversation("waits").map(|kept| kept.outbox[0].text.clone()).as_deref(), Some("still here"));
		for number in 0..40 {
			std::thread::sleep(std::time::Duration::from_millis(2));
			copy.save_conversation(Kept::default(), &format!("later-{number}"));
		}
		block_on(copy.flush()).expect("on disk");
		assert!(copy.conversation("old").is_none() && copy.conversation("later-39").is_some());
		assert_eq!(copy.conversation("waits").map(|kept| kept.outbox[0].text.clone()).as_deref(), Some("still here"));
		let _ = std::fs::remove_dir_all(root);
	}

	/// A session can take a message long before it writes it down: it compacts first, or is slow to begin, or the message
	/// waits in line behind the turn that runs. It stays until its entry comes, or the agent answered while the line on the
	/// computer does not hold it; a command goes at once.
	#[test]
	fn a_message_stays_until_the_conversation_shows_it() {
		let root = folder();
		let copy = LocalCopy::new(root.clone());
		let mut conversation = Conversation::new(1, Some("a".into()), copy.clone());
		answer(&mut conversation, "a", &[], 0, true);
		let taken = |conversation: &mut Conversation, text: &str, agent_invoked: Option<bool>| {
			conversation.send(text.into(), vec![]);
			assert!(conversation.start_delivery());
			let outgoing = conversation.next_message().expect("it goes out");
			block_on(copy.flush()).expect("on disk");
			conversation.release(&outgoing);
			assert!(conversation.delivered(&outgoing, Ok(PromptAck { agent_invoked, cancelled: None })));
			conversation.finish_sending();
		};
		let receive = |conversation: &mut Conversation, frame: Value| conversation.receive(RpcNotification::from_value(frame).expect("a frame"));
		let said = |id: &str, role: &str, text: &str| {
			serde_json::json!({"type": "entry", "entry": {"type": "message", "id": id, "message": {"role": role, "content": [{"type": "text", "text": text}]}}})
		};

		// The computer has it, and the conversation does not: it stays, waits to go no more, and is kept as taken.
		taken(&mut conversation, "one", None);
		assert_eq!(texts(&conversation), ["one"]);
		assert!(conversation.outbox()[0].taken && !conversation.is_sending() && conversation.unkept().is_none());
		block_on(copy.flush()).expect("on disk");
		assert_eq!(copy.conversation("a").map(|kept| kept.outbox.iter().map(|message| message.taken).collect::<Vec<_>>()), Some(vec![true]));
		// The computer tells all anew without it: it stays, and does not go out again.
		answer(&mut conversation, "a", &[], 0, true);
		assert!(texts(&conversation) == ["one"] && conversation.outbox()[0].problem.is_none());
		assert!(conversation.start_delivery() && conversation.next_message().is_none());
		conversation.finish_sending();
		receive(&mut conversation, said("u1", "user", "one"));
		assert!(conversation.outbox().is_empty());

		// In line on the computer, behind the turn that runs: the answers of that turn leave it here; its entry takes it.
		taken(&mut conversation, "two", None);
		receive(&mut conversation, serde_json::json!({"type": "status", "status": {"steering": ["two"]}}));
		receive(&mut conversation, said("a1", "assistant", "the turn before"));
		assert_eq!(texts(&conversation), ["two"]);
		receive(&mut conversation, serde_json::json!({"type": "status", "status": {"steering": []}}));
		receive(&mut conversation, said("u2", "user", "two"));
		assert!(conversation.outbox().is_empty());

		// A message of several lines is in line by its label, its first line, as a session that knows submissions tells it.
		taken(&mut conversation, "first line\nand more", None);
		receive(&mut conversation, serde_json::json!({"type": "status", "status": {"steering": ["first line"]}}));
		receive(&mut conversation, said("a5", "assistant", "the turn before"));
		assert_eq!(texts(&conversation), ["first line\nand more"]);
		receive(&mut conversation, serde_json::json!({"type": "status", "status": {"steering": []}}));
		receive(&mut conversation, said("u5", "user", "first line\nand more"));
		assert!(conversation.outbox().is_empty());

		// After a break, one that is in line there is taken: it stays here, and never goes out again.
		conversation.send("three".into(), vec![]);
		send_and_lose(&mut conversation, &copy);
		conversation.lost_connection();
		let frame = serde_json::json!({"type": "snapshot", "snapshot": {"entries": [], "reset": false, "hasMore": false, "status": {"sessionId": "a", "followUp": ["three"]}}});
		receive(&mut conversation, frame);
		assert!(texts(&conversation) == ["three"] && conversation.outbox()[0].taken && conversation.outbox()[0].problem.is_none());
		receive(&mut conversation, said("u3", "user", "three"));
		assert!(conversation.outbox().is_empty());

		// In other words, as a template's: the answer tells that it is in there.
		taken(&mut conversation, "/template four", None);
		receive(&mut conversation, said("u4", "user", "what the template says"));
		assert_eq!(texts(&conversation), ["/template four"]);
		receive(&mut conversation, said("a4", "assistant", "done"));
		assert!(conversation.outbox().is_empty());

		// A command never shows.
		taken(&mut conversation, "/compact now", Some(false));
		assert!(conversation.outbox().is_empty());
		let _ = std::fs::remove_dir_all(root);
	}

	/// A session that knows submissions (CONTRACT 3c): a message goes with its number on every try, stays, on disk too,
	/// until the entry with its number comes, and is told apart from another with the same text. One taken back at the
	/// terminal waits for the user; after a break, one the session neither took nor wrote down goes again.
	#[test]
	fn a_message_is_known_by_its_number() {
		let root = folder();
		let copy = LocalCopy::new(root.clone());
		let mut conversation = Conversation::new(1, Some("a".into()), copy.clone());
		let receive = |conversation: &mut Conversation, frame: Value| conversation.receive(RpcNotification::from_value(frame).expect("a frame"));
		let taken = |numbers: &[(&str, &str)]| {
			let items: Vec<Value> = numbers.iter().map(|(number, text)| serde_json::json!({"submission": number, "text": text})).collect();
			serde_json::json!({"type": "status", "status": {"taken": items}})
		};
		let entry = |id: &str, text: &str, number: &str| {
			serde_json::json!({"type": "entry", "entry": {"type": "message", "id": id, "message": {"role": "user", "submission": number, "content": [{"type": "text", "text": text}]}}})
		};
		receive(&mut conversation, serde_json::json!({"type": "snapshot", "snapshot": {"entries": [], "reset": false, "hasMore": false, "status": {"sessionId": "a", "taken": []}}}));
		// Out with its number; the session lists it before it answers.
		let goes = |conversation: &mut Conversation, text: &str, listed: bool| -> String {
			conversation.send(text.into(), vec![]);
			assert!(conversation.start_delivery());
			let outgoing = conversation.next_message().expect("it goes out");
			block_on(copy.flush()).expect("on disk");
			let command = conversation.release(&outgoing).expect("the command");
			assert_eq!(command.submission.as_deref(), Some(outgoing.id.as_str()));
			if listed {
				let mut numbers: Vec<(String, String)> = conversation.outbox().iter().filter(|message| message.listed).map(|message| (message.id.clone(), message.text.clone())).collect();
				numbers.push((outgoing.id.clone(), text.to_owned()));
				let numbers: Vec<(&str, &str)> = numbers.iter().map(|(number, text)| (number.as_str(), text.as_str())).collect();
				receive(conversation, taken(&numbers));
			}
			assert!(conversation.delivered(&outgoing, Ok(PromptAck { agent_invoked: None, cancelled: None })));
			conversation.finish_sending();
			outgoing.id
		};

		// Two with the same text, the second written down first: each goes by its own number. Both are kept on disk.
		let first = goes(&mut conversation, "same", true);
		let second = goes(&mut conversation, "same", true);
		assert!(conversation.outbox().iter().all(|message| message.taken) && !conversation.is_sending());
		block_on(copy.flush()).expect("on disk");
		assert_eq!(copy.conversation("a").map(|kept| kept.outbox.len()), Some(2));
		receive(&mut conversation, entry("u2", "same", &second));
		block_on(copy.flush()).expect("on disk");
		let on_disk = copy.conversation("a").expect("kept");
		assert!(on_disk.outbox.len() == 1 && on_disk.entries.iter().any(|kept| kept.id == "u2"));
		receive(&mut conversation, taken(&[(&first, "same")]));
		assert!(conversation.outbox().len() == 1 && conversation.outbox()[0].id == first && conversation.outbox()[0].problem.is_none());
		// Written down in other words, with the same number: the number decides, never the text.
		receive(&mut conversation, entry("u1", "what the template says", &first));
		receive(&mut conversation, taken(&[]));
		assert!(conversation.outbox().is_empty());

		// Taken back at the terminal: it waits for the user, and goes again under another number.
		let back = goes(&mut conversation, "back", true);
		receive(&mut conversation, taken(&[]));
		assert_eq!(conversation.outbox()[0].problem.as_deref(), Some("Taken back at the terminal"));
		assert!(!conversation.is_sending());
		conversation.retry(&back);
		assert!(conversation.outbox()[0].id != back && conversation.is_sending());
		let again = conversation.outbox()[0].id.clone();
		conversation.discard(&again);

		// A command, a template or a skill, also one named within the text, goes without a number, and is done with at its
		// answer.
		for text in ["/skill:look here", "look here with /skill:review"] {
			conversation.send(text.into(), vec![]);
			assert!(conversation.start_delivery());
			let outgoing = conversation.next_message().expect("it goes out");
			block_on(copy.flush()).expect("on disk");
			assert_eq!(conversation.release(&outgoing).expect("the command").submission, None);
			assert!(conversation.delivered(&outgoing, Ok(PromptAck { agent_invoked: None, cancelled: None })));
			conversation.finish_sending();
			assert!(conversation.outbox().is_empty());
		}

		// An interrupt reached the session first: it never takes it, and it shows as taken back.
		conversation.send("too late".into(), vec![]);
		assert!(conversation.start_delivery());
		let outgoing = conversation.next_message().expect("it goes out");
		block_on(copy.flush()).expect("on disk");
		conversation.release(&outgoing);
		assert!(conversation.delivered(&outgoing, Ok(PromptAck { agent_invoked: None, cancelled: Some(true) })));
		conversation.finish_sending();
		assert_eq!(conversation.outbox()[0].problem.as_deref(), Some("Taken back at the terminal"));
		assert!(!conversation.is_sending() && !conversation.outbox()[0].sent);
		conversation.discard(&outgoing.id);

		// The session answers without listing it: it was in the conversation already.
		goes(&mut conversation, "known", false);
		assert!(conversation.outbox().is_empty());

		// A break: one that never arrived goes again by itself, one the session took stays as it is, and a command may have
		// run, which nothing tells: the owner decides.
		let lose_next = |conversation: &mut Conversation| -> String {
			assert!(conversation.start_delivery());
			let outgoing = conversation.next_message().expect("it goes out");
			block_on(copy.flush()).expect("on disk");
			conversation.release(&outgoing);
			assert!(!conversation.delivered(&outgoing, Err(Failure::Disconnected)));
			conversation.finish_sending();
			outgoing.id
		};
		let goes_lost = |conversation: &mut Conversation, text: &str| -> String {
			conversation.send(text.into(), vec![]);
			lose_next(conversation)
		};
		let lost = goes_lost(&mut conversation, "lost");
		let command = goes_lost(&mut conversation, "/compact");
		let kept = goes(&mut conversation, "kept", true);
		conversation.lost_connection();
		let status = serde_json::json!({"sessionId": "a", "taken": [{"submission": kept, "text": "kept"}]});
		receive(&mut conversation, serde_json::json!({"type": "snapshot", "snapshot": {"entries": [], "reset": true, "hasMore": false, "status": status.clone()}}));
		let state = |conversation: &Conversation, number: &str| conversation.outbox().iter().find(|message| message.id == number).map(|message| (message.sent, message.taken, message.problem.clone()));
		assert_eq!(state(&conversation, &lost), Some((false, false, None)));
		assert_eq!(state(&conversation, &command), Some((false, false, Some("It may have run already.".to_owned()))));
		assert_eq!(state(&conversation, &kept), Some((true, true, None)));

		// Lost once more, and the app restarts: the session tells again what it took, and what it did not goes again.
		conversation.discard(&command);
		assert_eq!(lose_next(&mut conversation), lost);
		block_on(copy.flush()).expect("on disk");
		let mut restarted = Conversation::new(1, Some("a".into()), copy.clone());
		receive(&mut restarted, serde_json::json!({"type": "snapshot", "snapshot": {"entries": [], "reset": true, "hasMore": false, "status": status}}));
		assert_eq!((state(&restarted, &lost), state(&restarted, &kept)), (Some((false, false, None)), Some((true, true, None))));

		// A fork goes on with what the session took, under the same number; the rest stays with the conversation it was
		// written for.
		let status = serde_json::json!({"sessionId": "b", "taken": [{"submission": kept, "text": "kept"}]});
		receive(&mut restarted, serde_json::json!({"type": "snapshot", "snapshot": {"entries": [], "reset": true, "hasMore": false, "status": status}}));
		assert!(restarted.session_id() == Some("b") && restarted.outbox().len() == 1 && state(&restarted, &kept) == Some((true, true, None)));
		block_on(copy.flush()).expect("on disk");
		let left: Vec<String> = copy.conversation("a").map(|kept| kept.outbox.into_iter().map(|message| message.id).collect()).unwrap_or_default();
		assert_eq!(left, std::slice::from_ref(&lost));
		let _ = std::fs::remove_dir_all(root);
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
			let entries: Vec<Value> = self.entries.iter().enumerate().map(|(at, (text, number))| {
				serde_json::json!({"type": "message", "id": format!("e{at}"), "message": {"role": "user", "submission": number, "content": [{"type": "text", "text": text}]}})
			}).collect();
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
						let root = folder();
						let copy = LocalCopy::new(root.clone());
						let mut pc = Pc { numbers, entries: vec![("before".into(), None), ("long ago".into(), None)], line: Vec::new() };
						let receive = |conversation: &mut Conversation, frame: Value| conversation.receive(RpcNotification::from_value(frame).expect("a frame"));
						let mut conversation = Conversation::new(1, Some("a".into()), copy.clone());
						receive(&mut conversation, pc.snapshot(true));
						// Its way, as far as `step`: kept; marked sent; taken; answered; written down.
						conversation.send(TEXT.into(), vec![]);
						if step >= 1 {
							assert!(conversation.start_delivery());
							let outgoing = conversation.next_message().expect("it goes out");
							block_on(copy.flush()).expect("on disk");
							let command = conversation.release(&outgoing).expect("the command");
							if step >= 2 {
								let status = pc.take(&command);
								receive(&mut conversation, status);
							}
							if step >= 3 {
								conversation.delivered(&outgoing, Ok(PromptAck { agent_invoked: None, cancelled: None }));
							}
							if step >= 4 {
								for frame in pc.write() {
									receive(&mut conversation, frame);
								}
							}
						}
						block_on(copy.flush()).expect("on disk");
						drop(conversation);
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
						let mut opened = Conversation::new(1, Some("a".into()), copy.clone());
						receive(&mut opened, pc.snapshot(whole));
						// What the session still holds shows at once, as it did before the app ended. An updated session cannot know
						// a try without a number: the owner decides.
						if away == Away::Nothing && (2..4).contains(&step) && !updated {
							assert!(opened.outbox().iter().any(|message| message.text == TEXT && message.taken), "not shown after the restart: numbers {numbers}, step {step}");
						}
						assert!(opened.start_delivery());
						while let Some(outgoing) = opened.next_message() {
							block_on(copy.flush()).expect("on disk");
							let Some(command) = opened.release(&outgoing) else { continue };
							let status = pc.take(&command);
							receive(&mut opened, status);
							opened.delivered(&outgoing, Ok(PromptAck { agent_invoked: None, cancelled: None }));
						}
						opened.finish_sending();
						for frame in pc.write() {
							receive(&mut opened, frame);
						}
						// The session goes on: the agent answers.
						receive(&mut opened, serde_json::json!({"type": "entry", "entry": {"type": "message", "id": "answer", "message": {"role": "assistant", "content": [{"type": "text", "text": "done"}]}}}));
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
						let _ = std::fs::remove_dir_all(root);
					}
				}
			}
		}
	}

	/// Two calls to send before either task runs: the second finds the outbox taken, so a snapshot that comes while the
	/// first message is written down neither sends it again nor doubts it.
	#[test]
	fn one_task_sends_at_a_time() {
		let root = folder();
		let copy = LocalCopy::new(root.clone());
		let mut conversation = Conversation::new(1, Some("a".into()), copy.clone());
		answer(&mut conversation, "a", &[], 0, true);
		conversation.send("first".into(), vec![]);
		assert!(conversation.start_delivery());
		assert!(!conversation.start_delivery());
		let outgoing = conversation.next_message().expect("it goes out");
		answer(&mut conversation, "a", &[], 0, false);
		assert!(conversation.outbox()[0].sent && conversation.outbox()[0].problem.is_none());
		assert!(conversation.release(&outgoing).is_some());
		assert!(conversation.delivered(&outgoing, Ok(PromptAck { agent_invoked: None, cancelled: None })));
		assert!(conversation.finish_sending());
		assert!(conversation.start_delivery());
		let _ = std::fs::remove_dir_all(root);
	}

	/// A message that could not be written down does not go out, and says why; once the disk takes it again, it is
	/// written and can be sent.
	#[test]
	fn a_message_that_is_not_kept_is_not_sent() {
		let root = folder();
		std::fs::create_dir_all(&root).expect("a folder");
		let copy = LocalCopy::new(root.clone());
		let mut conversation = Conversation::new(1, Some("a".into()), copy.clone());
		answer(&mut conversation, "a", &[], 0, true);
		set_mode(&root, 0o500);
		conversation.send("kept?".into(), vec![]);
		assert!(conversation.start_delivery());
		let outgoing = conversation.next_message().expect("it would go out");
		let why = block_on(copy.flush()).expect_err("the folder takes nothing");
		conversation.not_saved(&outgoing, why);
		assert!(conversation.finish_sending() && !conversation.outbox()[0].sent);
		assert!(conversation.outbox()[0].problem.is_some());
		assert_eq!(block_on(copy.pending()), ["a"]);
		set_mode(&root, 0o700);
		block_on(copy.flush()).expect("written now");
		assert!(root.join("c-a.json").exists());
		let _ = std::fs::remove_dir_all(root);
	}

	/// A draft written for one conversation is not sent to the one the terminal goes on with.
	#[test]
	fn what_is_written_goes_only_where_it_was_written_for() {
		let root = folder();
		let copy = LocalCopy::new(root.clone());
		let mut conversation = Conversation::new(1, Some("a".into()), copy);
		answer(&mut conversation, "a", &[], 0, true);
		let written_for = crate::drafts::key(conversation.session_id(), conversation.pid);
		answer(&mut conversation, "b", &[], 0, true);
		assert!(conversation.send_for(&written_for, "for a".into(), vec![]).is_err());
		assert!(conversation.outbox().is_empty());
		assert!(conversation.send_for("b", "for b".into(), vec![]).is_ok());
		assert_eq!(texts(&conversation), ["for b"]);
		let _ = std::fs::remove_dir_all(root);
	}
}
