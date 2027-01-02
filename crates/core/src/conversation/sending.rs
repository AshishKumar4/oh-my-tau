//! The way of a message: kept, written down, sent, answered, taken, written into the conversation, or taken back; the
//! computer's line, and changes of a message that waits there (CONTRACT 3c to 3e).

use std::collections::HashSet;

use omp_rpc::{EditQueuedMessageCommand, FollowWaitingKind, ImageContent, LitImage, PromptAck, PromptCommand, RemoveWaitingMessageCommand, StreamingBehavior};

use super::{Command, Conversation, Delivery, Failure, Outcome, Outgoing, Purpose};
use crate::copy::{self, Edit, Image, Note, NotTaken, Pending, Unsettled, Waits, Why};
use crate::entry::Entry;

/// What a message that went out before a break and was not answered is, in an older session: the owner decides.
const MAY_HAVE_ARRIVED: &str = "The connection broke off while it was sent. It may have arrived.";

/// A message that waits in the computer's line, as a view shows it: ours with all its words, the others by a label.
#[derive(Debug, Clone, PartialEq)]
pub struct InLine {
	pub text: String,
	pub kind: FollowWaitingKind,
	/// Ours: its number, by which the outbox knows it.
	pub message: Option<String>,
	/// It can be changed where it stands (CONTRACT 3e).
	pub editable: bool,
	/// It can be taken back, out of the line, into the message field.
	pub can_take_back: bool,
}

/// A message of ours the conversation does not show yet, and what can be done with it now.
#[derive(Debug, Clone, PartialEq)]
pub struct Ours {
	pub message: Pending,
	/// It can be changed where it stands (CONTRACT 3e).
	pub editable: bool,
	/// It can be taken back, out of the computer's line, into the message field.
	pub can_take_back: bool,
}

/// Why a change of a waiting message, new words or taking it back, cannot go now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EditError {
	/// The session is not followed now, or the computer still asks it.
	NotFollowed,
	/// Not ours, not waiting, a change of it still open, or a session that does not take changes.
	NotEditable,
}

impl std::fmt::Display for EditError {
	fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		formatter.write_str(match self {
			EditError::NotFollowed => "The session is not followed now.",
			EditError::NotEditable => "This message cannot be changed here.",
		})
	}
}

impl std::error::Error for EditError {}

fn content(images: &[Image]) -> Vec<ImageContent> {
	images
		.iter()
		.map(|image| ImageContent { r#type: Some(LitImage), data: Some(image.base64()), mime_type: Some(image.mime_type.clone()), ..ImageContent::default() })
		.collect()
}

impl Conversation {
	// MARK: What the user does

	/// Keeps a message to send, now or as soon as the computer can be reached; while the session works, it steers it.
	/// `id` is its number on every try, made by the app once, as it makes a UUID. `composed`: the composer's own message,
	/// which holds the draft of before a restart if it took one.
	pub fn send(&mut self, id: String, text: String, images: Vec<Image>, composed: bool) {
		self.input(|this| {
			this.outbox.push(Pending::new(id, text, images));
			// The draft goes out in this message: its note goes once the message is noted in its place.
			if composed && this.held.take().is_some() {
				this.noted = true;
			}
			this.save();
			this.deliver();
		});
	}

	/// Keeps a message written for the conversation named `written_for` (its draft's key); refused when this one is
	/// another conversation by now, so that it never goes where it was not written for.
	pub fn send_for(&mut self, written_for: &str, id: String, text: String, images: Vec<Image>, composed: bool) -> Result<(), String> {
		let now = crate::drafts::key(self.session_id.as_deref(), self.pid);
		if now != written_for {
			return Err("This is another conversation now. Your text stays with the one you wrote it for.".into());
		}
		self.send(id, text, images, composed);
		Ok(())
	}

	pub fn discard(&mut self, message: &str) {
		self.input(|this| {
			this.outbox.retain(|pending| pending.id != message);
			this.save();
		});
	}

	/// Sends it again, under its number: one taken back at the terminal is taken anew.
	pub fn retry(&mut self, message: &str) {
		self.input(|this| {
			if let Some(pending) = this.outbox.iter_mut().find(|pending| pending.id == message) {
				pending.retry();
			}
			this.save();
			this.deliver();
		});
	}

	/// Whether the session takes messages now; what waited for it goes once it does.
	pub fn set_takes_messages(&mut self, takes: bool) {
		self.input(|this| {
			this.takes_messages = takes;
			this.deliver();
		});
	}

	/// The list says the session ended, or that it is there again.
	pub fn set_ended(&mut self, ended: bool) {
		self.input(|this| this.has_ended = ended);
	}

	/// Opened again after the app let it go, with all it holds, in process `pid`, which has its conversation now: what
	/// the last one refused is over, and the next follow goes at once, from where it was left.
	pub fn goes_on(&mut self, pid: i64) {
		self.input(|this| {
			this.pid = pid;
			(this.has_ended, this.refusals, this.backoff, this.wants_follow) = (false, 0, None, false);
		});
	}

	/// This message of ours, waiting in the computer's line, can be changed here: the session's own `ready` says it takes
	/// changes, the computer does not ask it still, and no change of it is open.
	pub fn can_edit(&self, id: &str) -> bool {
		self.edits_allowed && self.is_current && !self.is_asking() && self.is_ours_unchanging(id)
	}

	/// This message of ours, which the computer took, can be taken back out of its line by its number: the session's own
	/// `ready` says it takes that, the computer does not ask it still, and no change of it is open.
	pub fn can_take_back(&self, id: &str) -> bool {
		self.removes_allowed && self.is_current && !self.is_asking() && self.is_ours_unchanging(id) && self.outbox.iter().any(|message| message.id == id && message.listed)
	}

	/// Ours, in the computer's line, and neither being changed nor taken back. The line is the one a session that changes
	/// or takes back by number tells whole (`waiting`, absent when nothing waits): one the agent has already is out of it,
	/// though it may not be written down yet.
	fn is_ours_unchanging(&self, id: &str) -> bool {
		self.status.waiting.iter().flatten().any(|item| item.submission.as_deref() == Some(id))
			&& !self.taking_back.contains(id)
			&& self.outbox.iter().any(|message| message.id == id && message.editing.is_none())
	}

	/// Takes a message of ours out of the computer's line by its number (CONTRACT 3e): its whole words and pictures come
	/// back for the message field, from the same place as a change that did not take. The agent may have it already;
	/// then its entry comes. `request`, the app's, is answered `Done(true)` once it is out, `Done(false)` when the agent
	/// had it, and at once, with why, when it cannot go now.
	pub fn take_back(&mut self, request: &str, id: &str) {
		self.input(|this| {
			if let Err(error) = this.changeable(id, Self::can_take_back) {
				return this.answer_request(request.to_owned(), Outcome::Failed(error.to_string()));
			}
			this.taking_back.insert(id.to_owned());
			let command = RemoveWaitingMessageCommand { submission: id.to_owned() };
			this.call(Purpose::Remove { submission: id.to_owned(), request: request.to_owned() }, Command::Remove(command));
		});
	}

	/// Whether our message `id` can be changed or taken back now, as `can` tells, and why not.
	fn changeable(&self, id: &str, can: fn(&Self, &str) -> bool) -> Result<(), EditError> {
		if !self.is_current || self.is_asking() {
			return Err(EditError::NotFollowed);
		}
		if can(self, id) { Ok(()) } else { Err(EditError::NotEditable) }
	}

	/// Changes a message of ours that waits in the computer's line, where it stands: the same number, the same place
	/// (CONTRACT 3e). The change is on disk before it goes, and stays there until its outcome is known: its answer, the
	/// message's own entry, or the message taken back at the terminal, whichever tells first, once. One that does not
	/// take gives its words back ([`Conversation::edits_not_taken`]), never sent by themselves. `change` names it, made by
	/// the app as a UUID, and is the request its answer is told under: `Done(true)` when it took, `Done(false)` when the
	/// agent had the message already, and at once, with why, when it cannot go now. `images`: none keeps the pictures, an
	/// empty list takes them away, a list puts these in their place.
	pub fn edit(&mut self, change: &str, id: &str, text: String, images: Option<Vec<Image>>) {
		self.input(|this| {
			if let Err(error) = this.changeable(id, Self::can_edit) {
				return this.answer_request(change.to_owned(), Outcome::Failed(error.to_string()));
			}
			let edit = Edit { id: change.to_owned(), text, images };
			if let Some(message) = this.outbox.iter_mut().find(|message| message.id == id) {
				message.editing = Some(edit);
			}
			match this.keep() {
				Some(save) => {
					this.edits_saving.insert(save, (id.to_owned(), change.to_owned()));
				}
				// Not written down: it does not go, and the words are still in the field they were changed in.
				None => this.unwritten_edit(id, change, "the file of this conversation here cannot be read"),
			}
		});
	}

	/// The words of a change that did not take were given back to the user: they are not offered again.
	pub fn gave_back(&mut self, submission: &str) {
		self.input(|this| {
			this.edits_not_taken.retain(|change| change.submission != submission);
			this.changes.push(super::Change::NotTaken(this.edits_not_taken.clone()));
			this.save();
		});
	}

	// MARK: What was written before a restart

	/// What was written in this process and folder before a restart, while it did not know its conversation: a draft
	/// for the composer, never a message that goes out by itself.
	pub fn restore(&mut self, note: Note) {
		self.input(|this| this.draft = Some(note));
	}

	/// The draft of before a restart, for the composer, once. Its note stays on disk until [`Conversation::settle_draft`]
	/// or a message that holds it is kept: until then, a quit does not lose it.
	pub fn take_draft(&mut self) -> Option<(String, Vec<Image>)> {
		self.input(|this| {
			let draft = this.draft.take()?;
			this.held = Some((draft.pid, draft.messages.len()));
			let images = draft.messages.iter().flat_map(|message| message.images.iter().cloned()).collect();
			Some((draft.text(), images))
		})
	}

	/// The draft of before a restart was let go: the user emptied it.
	pub fn settle_draft(&mut self) {
		self.input(|this| {
			if let Some((pid, _)) = this.held.take() {
				this.effects.push(super::Effect::ForgetNote { pid });
			}
		});
	}

	/// Messages of before a restart that are a draft now, or still to be one: not sent.
	pub fn held_messages(&self) -> usize {
		self.held.map_or(0, |(_, count)| count) + self.draft.as_ref().map_or(0, |draft| draft.messages.len())
	}

	// MARK: The line

	/// The computer's line, each message once, in the order the agent takes them: ours with all their words and their
	/// number, the others by a label. One the conversation has already is not in it: the computer tells that it waits
	/// no more a moment after its entry. Before `waiting` (an older computer), the line is its whole texts.
	pub fn line(&self) -> Vec<InLine> {
		let ours = |number: &str| self.outbox.iter().find(|message| message.id == number);
		let shown = |message: &Pending| message.editing.as_ref().map_or_else(|| message.text.clone(), |edit| edit.text.clone());
		if let Some(waiting) = &self.status.waiting {
			let had = self.numbers_had();
			return waiting
				.iter()
				.filter(|item| item.submission.as_ref().is_none_or(|number| !had.contains(number)))
				.map(|item| {
					let message = item.submission.as_deref().and_then(ours);
					InLine {
						text: message.map_or_else(|| item.text.clone(), shown),
						kind: item.kind,
						message: message.map(|message| message.id.clone()),
						editable: message.is_some_and(|message| self.can_edit(&message.id)),
						can_take_back: message.is_some_and(|message| self.can_take_back(&message.id)),
					}
				})
				.collect();
		}
		// In a session that knows numbers, what we sent and it took shows in its line, each once, by its whole text.
		let mut taken: Vec<&Pending> = if self.knows_numbers() { self.outbox.iter().filter(|message| message.taken).collect() } else { Vec::new() };
		let steering = self.status.steering.iter().flatten().map(|text| (text, FollowWaitingKind::Steering));
		let follow_up = self.status.follow_up.iter().flatten().map(|text| (text, FollowWaitingKind::FollowUp));
		steering
			.chain(follow_up)
			.map(|(text, kind)| {
				let message = taken.iter().position(|message| message.text == *text).map(|at| taken.remove(at));
				InLine {
					text: text.clone(),
					kind,
					message: message.map(|message| message.id.clone()),
					editable: message.is_some_and(|message| self.can_edit(&message.id)),
					can_take_back: message.is_some_and(|message| self.can_take_back(&message.id)),
				}
			})
			.collect()
	}

	/// The numbers of the messages the conversation has, among its last entries, where one the computer still names as
	/// waiting comes: it tells that one waits no more a moment after its entry.
	pub fn numbers_had(&self) -> Vec<String> {
		/// As many entries as a turn's worth of work can take after a message, and few enough to read at every frame.
		const RECENT: usize = 60;
		self.entries.iter().rev().take(RECENT).filter_map(|entry| entry.message.as_ref()?.submission.clone()).collect()
	}

	/// Every message of ours the conversation does not show yet, oldest first, with what can be done with it now; those
	/// the computer's line shows are named there too, by their number.
	pub fn ours(&self) -> Vec<Ours> {
		// The file's page can show one already; that it came is concluded once the session answered.
		let shown: HashSet<&str> = match &self.known {
			Some(_) => self.entries.iter().filter_map(|entry| entry.message.as_ref()?.submission.as_deref()).collect(),
			None => HashSet::new(),
		};
		self.outbox
			.iter()
			.filter(|message| !shown.contains(message.id.as_str()))
			.map(|message| Ours { message: message.clone(), editable: self.can_edit(&message.id), can_take_back: self.can_take_back(&message.id) })
			.collect()
	}

	// MARK: Going out

	/// The next message goes: marked as sent and written down first, so that should the app end now it does not go out
	/// again unasked. It goes out once that is on disk. Nothing goes while the computer asks the session, nor what could
	/// not be noted under its conversation first.
	pub(super) fn deliver(&mut self) {
		if self.delivery != Delivery::Idle || !self.is_current || self.is_asking() || !self.takes_messages || self.is_copy_closed {
			return;
		}
		let unsent = |message: &Pending| message.problem.is_none() && !message.sent;
		let Some(index) = self.outbox.iter().position(unsent) else { return };
		if self.session_id.is_none() {
			for message in self.outbox.iter_mut().filter(|message| unsent(message)) {
				message.waits = Some(Waits::Starting);
			}
			self.save();
			return;
		}
		let numbered = self.knows_numbers();
		let message = &mut self.outbox[index];
		// Whether this try carries a number the session knows is kept with it: only then may it go again by itself.
		(message.sent, message.numbered, message.waits) = (true, numbered && !message.is_command(), None);
		let outgoing = Outgoing { id: message.id.clone(), conversation: self.session_id.clone() };
		let save = self.keep().expect("a conversation with a message and a readable copy keeps it");
		self.delivery = Delivery::Writing { outgoing, save };
	}

	/// Saves are on disk: the message they marked sent goes out, and changes that waited for them.
	pub(super) fn written(&mut self) {
		if let Delivery::Writing { outgoing, save } = &self.delivery
			&& !self.unsaved.contains_key(save)
		{
			let outgoing = outgoing.clone();
			self.release(outgoing);
		}
		let ready: Vec<(u64, (String, String))> = self.edits_saving.iter().filter(|(save, _)| !self.unsaved.contains_key(save)).map(|(save, edit)| (*save, edit.clone())).collect();
		for (save, (id, change)) in ready {
			self.edits_saving.remove(&save);
			let Some(edit) = self.open_change(&id, &change) else {
				// Its entry came meanwhile: it never went, and what the entry could not tell is known now.
				self.finish(&change, true);
				self.save();
				self.answer_request(change, Outcome::Done(false));
				continue;
			};
			// The computer stopped following the session while the change was saved, or asks it again: it would not hear it
			// now. The change never went, and does not wait for an answer that cannot come: its words come back, and the
			// app hears why.
			if !self.is_current || self.is_asking() {
				self.settle_edit(&id, edit, false);
				self.answer_request(change, Outcome::Failed(Failure::Disconnected.to_string()));
				continue;
			}
			let command = EditQueuedMessageCommand { submission: id.clone(), message: edit.text.clone(), images: edit.images.as_deref().map(content) };
			self.call(Purpose::Edit { submission: id, edit }, Command::Edit(command));
		}
	}

	/// The change `change` of our message `id`, while it is still open.
	fn open_change(&self, id: &str, change: &str) -> Option<Edit> {
		self.outbox.iter().find(|message| message.id == id).and_then(|message| message.editing.clone()).filter(|edit| edit.id == change)
	}

	/// Save `save` failed: the message it marked sent does not go out and is tried again in a while, and a change of a
	/// message does not go.
	pub(super) fn unwritten(&mut self, save: u64, why: &str) {
		if let Delivery::Writing { outgoing, save: waits } = &self.delivery
			&& !self.unsaved.contains_key(waits)
			&& *waits <= save
		{
			let id = outgoing.id.clone();
			if let Some(message) = self.outbox.iter_mut().find(|message| message.id == id) {
				(message.sent, message.waits) = (false, Some(Waits::Unwritten(why.to_owned())));
			}
			self.delivery = Delivery::Idle;
			self.retry = Some(self.wake(5_000));
		}
		let failed: Vec<(u64, (String, String))> = self.edits_saving.iter().filter(|(save, _)| !self.unsaved.contains_key(save)).map(|(save, edit)| (*save, edit.clone())).collect();
		for (save, (id, change)) in failed {
			self.edits_saving.remove(&save);
			self.unwritten_edit(&id, &change, why);
		}
	}

	/// A change could not be written down: it does not go, and its words are still in the field they were changed in.
	fn unwritten_edit(&mut self, id: &str, change: &str, why: &str) {
		if let Some(message) = self.outbox.iter_mut().find(|message| message.id == id && message.editing.as_ref().is_some_and(|edit| edit.id == change)) {
			message.editing = None;
		}
		self.save();
		self.answer_request(change.to_owned(), Outcome::Failed(format!("It could not be saved ({why}).")));
	}

	/// It is written down: it goes out, unless the conversation changed or the message went meanwhile.
	fn release(&mut self, outgoing: Outgoing) {
		let Some(command) = self.command(&outgoing) else {
			self.delivery = Delivery::Idle;
			if self.did_not_go(&outgoing.id) {
				self.save();
			}
			return self.deliver();
		};
		let call = self.call(Purpose::Prompt, Command::Prompt(command));
		self.delivery = Delivery::Calling { outgoing, call, seen: None };
	}

	/// A message marked sent to be written down so, which did not go after all: the session stopped being followed, or
	/// the conversation changed, before it was on disk. It goes as one never sent, and is not doubted; false when it is
	/// not here.
	pub(super) fn did_not_go(&mut self, id: &str) -> bool {
		let Some(message) = self.outbox.iter_mut().find(|message| message.id == id && message.sent && !message.taken) else { return false };
		(message.sent, message.numbered) = (false, false);
		true
	}

	/// The command that sends it, unless the conversation changed, the message went, or the computer asks the session
	/// again meanwhile.
	fn command(&self, outgoing: &Outgoing) -> Option<PromptCommand> {
		if !self.is_current || self.is_asking() || self.session_id != outgoing.conversation {
			return None;
		}
		let message = self.outbox.iter().find(|message| message.id == outgoing.id)?;
		let images = content(&message.images);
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

	/// The answer to the message on its way, in its place among the frames. A command that makes no entry is done with,
	/// and so is any command, which nothing could tell of later. The computer lists what it took before it answers: a
	/// numbered message it does not list is in the conversation already. In an older session, its words may have come.
	pub(super) fn answered_prompt(&mut self, call: u64, result: Result<PromptAck, Failure>) {
		let Delivery::Calling { outgoing, call: waits, seen } = &self.delivery else { return };
		if *waits != call {
			return;
		}
		let (id, seen) = (outgoing.id.clone(), seen.clone());
		// Answered: from here on a status that drops it tells of it, also before the next one goes.
		self.delivery = Delivery::Idle;
		match result {
			Ok(ack) => {
				let numbered = self.knows_numbers();
				let taken: HashSet<&str> = self.status.taken.iter().flatten().map(|item| item.submission.as_str()).collect();
				let Some(at) = self.outbox.iter().position(|message| message.id == id) else { return self.deliver() };
				let message = &self.outbox[at];
				let is_there = if numbered { message.is_command() || !taken.contains(message.id.as_str()) } else { seen.is_some() };
				if ack.cancelled == Some(true) {
					// An interrupt or a change of conversation reached the session first: it never takes this one.
					self.outbox[at].taken_back();
				} else if ack.agent_invoked.is_some() || is_there {
					let message = self.outbox.remove(at);
					if let Some(entry) = seen.filter(|_| !message.images.is_empty()) {
						self.pictures.insert(entry, message.images);
					}
				} else {
					(self.outbox[at].taken, self.outbox[at].listed) = (true, numbered);
				}
				self.save();
			}
			Err(Failure::Refused(reason)) => {
				if let Some(message) = self.outbox.iter_mut().find(|message| message.id == id) {
					(message.sent, message.problem) = (false, Some(reason));
				}
				self.save();
			}
			// What came of it, the next follow tells.
			Err(Failure::Disconnected) => return,
		}
		self.deliver();
	}

	// MARK: What the computer tells of it

	/// What came into the conversation, in its order. A message with its number is there. In an older session its words
	/// tell, once the computer took it; or, in other words as a template is or as pictures only, a user message that came
	/// after it was taken and the agent's answer after that.
	pub(super) fn arrived(&mut self, received: &[Entry]) {
		let waiting = self.outbox.len();
		for entry in received {
			if let Some(number) = entry.message.as_ref().and_then(|message| message.submission.clone()) {
				if let Some(at) = self.outbox.iter().position(|message| message.id == number) {
					let message = self.outbox.remove(at);
					self.settle_by(&message, entry);
					if !message.images.is_empty() {
						self.pictures.insert(entry.id.clone(), message.images);
					}
				}
				continue;
			}
			if self.knows_numbers() {
				continue;
			}
			match entry.role() {
				Some("user") => self.said(entry),
				Some("assistant") => self.outbox.retain(|message| !message.followed),
				_ => {}
			}
		}
		// A message the conversation shows now is kept on disk no longer, and its entry is; what its entry settled is
		// written down with it, at once.
		if self.outbox.len() < waiting {
			self.save();
			self.resolve_unsettled();
		}
	}

	/// A message with a change whose answer has not come is in the conversation, taken out of what waits by the caller,
	/// who writes both down together: its entry tells whether the change took, unless it came so cut that the old words
	/// would come the same; then the answer tells, or the whole entry.
	fn settle_by(&mut self, message: &Pending, entry: &Entry) {
		let Some(change) = &message.editing else { return };
		match message.outcome(change, entry) {
			copy::Outcome::Took => {}
			copy::Outcome::NotTaken => self.not_taken(&message.id, change.clone(), Why::Late),
			copy::Outcome::Unknown => {
				if !self.edits_unsettled.iter().any(|open| open.edit.id == change.id) {
					self.edits_unsettled.push(Unsettled { submission: message.id.clone(), edit: change.clone(), entry: entry.id.clone() });
				}
			}
		}
	}

	/// The whole entries of changes their cut ones could not tell of, asked for once each while the session is followed
	/// and the computer does not ask it; one not had now is asked for after the next follow.
	pub(super) fn resolve_unsettled(&mut self) {
		if !self.is_current || self.is_asking() {
			return;
		}
		let asked: Vec<(String, String)> =
			self.edits_unsettled.iter().filter(|open| !self.resolving.contains(&open.edit.id)).map(|open| (open.edit.id.clone(), open.entry.clone())).collect();
		for (change, entry) in asked {
			self.resolving.insert(change.clone());
			self.call(Purpose::Whole { change }, Command::Entry(omp_rpc::GetEntryCommand { entry_id: entry, pictures: None }));
		}
	}

	/// The whole entry of the open change `change` came: it tells.
	pub(super) fn resolved(&mut self, change: &str, whole: &serde_json::Map<String, serde_json::Value>) {
		let Some(entry) = Entry::from_json(whole) else { return };
		let took = self.edits_unsettled.iter().find(|open| open.edit.id == change).is_some_and(|open| entry.text() == open.edit.text);
		self.finish(change, !took);
		self.save();
	}

	/// The outcome of a change its entry could not tell of is known now; the caller writes it down.
	pub(super) fn finish(&mut self, change: &str, gives_back: bool) {
		let Some(at) = self.edits_unsettled.iter().position(|open| open.edit.id == change) else { return };
		let open = self.edits_unsettled.remove(at);
		if gives_back {
			self.not_taken(&open.submission, open.edit, Why::Late);
		}
	}

	/// A user message in an older session: the oldest one taken, or sent with its answer lost, with these words and
	/// pictures is in the conversation. One that matches none may be one taken in other words. The one on its way is not
	/// done with before its answer, which can still be a refusal; that it came is kept for then.
	fn said(&mut self, entry: &Entry) {
		let words = entry.text();
		let left: i64 = entry.blocks().iter().filter(|block| block.kind == "text").map(|block| block.elided.unwrap_or(0)).sum();
		let pictures = entry.blocks().iter().filter(|block| block.kind == "image").count();
		let flight = self.in_flight().map(|(id, _)| id.to_owned());
		let done = self.outbox.iter().position(|message| (message.taken || message.sent && Some(&message.id) != flight.as_ref()) && message.matches(&words, left, pictures));
		if let Some(at) = done {
			let message = self.outbox.remove(at);
			if !message.images.is_empty() {
				self.pictures.insert(entry.id.clone(), message.images);
			}
			return;
		}
		if let Delivery::Calling { outgoing, seen: seen @ None, .. } = &mut self.delivery
			&& self.outbox.iter().any(|message| message.id == outgoing.id && message.matches(&words, left, pictures))
		{
			*seen = Some(entry.id.clone());
			return;
		}
		if let Some(message) = self.outbox.iter_mut().find(|message| message.taken && !message.followed) {
			message.followed = true;
		}
	}

	/// The computer's line in an older session: each text that came into it since the last status is one message taken,
	/// the oldest with those words, and shows there. One that was there before tells of none: it may be another's.
	pub(super) fn in_line(&mut self) {
		let now: Vec<String> = self.status.steering.iter().chain(&self.status.follow_up).flatten().cloned().collect();
		let mut new = now.clone();
		for text in &self.line {
			if let Some(at) = new.iter().position(|item| item == text) {
				new.remove(at);
			}
		}
		self.line = now;
		for text in new.iter().filter(|text| !text.is_empty()) {
			if let Some(at) = self.outbox.iter().position(|message| message.taken && message.text == *text) {
				self.outbox.remove(at);
			}
		}
	}

	/// What the computer took and has not written down yet, as its status tells it whole (CONTRACT 3c), kept on disk at
	/// once. A follow tells it after what came since. Only a message the computer never had goes again by itself, and
	/// only one that went with its number; one it had and has no more, and is not in the conversation, was taken back.
	/// Until what came during a break is all here, nothing is decided of what went out before it.
	pub(super) fn listed(&mut self, after_follow: bool) {
		let taken: HashSet<String> = self.status.taken.iter().flatten().map(|item| item.submission.clone()).collect();
		let flight = self.in_flight().map(|(id, _)| id.to_owned());
		let gap = self.gap.is_some();
		let mut changed = false;
		for message in &mut self.outbox {
			if taken.contains(&message.id) {
				if message.listed && message.taken && message.problem.is_none() {
					continue;
				}
				(message.sent, message.taken, message.listed) = (true, true, true);
				(message.problem, message.taken_back, message.in_doubt) = (None, false, false);
				changed = true;
			} else if Some(&message.id) == flight.as_ref() || gap && message.before_gap || self.taking_back.contains(&message.id) {
				// On its way, being taken back, or out before a break whose history is not all read: a status without it
				// tells nothing yet.
			} else if message.listed || after_follow && message.numbered && message.taken {
				// Its entry comes before the status that drops it: without one, it was taken back at the terminal.
				message.taken_back();
				changed = true;
			} else if after_follow && (message.sent || message.taken) {
				// Never had: it goes again under its number. Without one, nothing tells whether it arrived.
				if message.numbered {
					message.again();
				} else {
					message.doubt(if message.is_command() { "It may have run already." } else { "It may have arrived already." });
				}
				changed = true;
			}
		}
		if changed {
			self.save();
		}
	}

	/// What went out before a break and was not answered may have arrived, and an older session cannot tell: the owner
	/// decides. The one on its way is answered all the same.
	pub(super) fn settle(&mut self) {
		let flight = self.in_flight().map(|(id, _)| id.to_owned());
		for message in self.outbox.iter_mut().filter(|message| message.sent && !message.taken && Some(&message.id) != flight.as_ref()) {
			message.doubt(MAY_HAVE_ARRIVED);
		}
	}

	/// What went out of a copy just read, against what the computer tells now, as after a follow.
	pub(super) fn reconcile(&mut self) {
		if self.knows_numbers() {
			// The last entry of each number tells of its message's open change, as when it came.
			let there: std::collections::HashMap<String, Entry> =
				self.entries.iter().filter_map(|entry| Some((entry.message.as_ref()?.submission.clone()?, entry.clone()))).collect();
			let (arrived, waiting): (Vec<Pending>, Vec<Pending>) = std::mem::take(&mut self.outbox).into_iter().partition(|message| there.contains_key(&message.id));
			self.outbox = waiting;
			for message in &arrived {
				self.settle_by(message, &there[&message.id]);
			}
			self.listed(true);
			self.save();
			self.resolve_unsettled();
		} else {
			self.settle();
		}
	}

	// MARK: Changes of a waiting message

	/// The answer to taking back our message `submission`: `Done(true)` once it is out of the line and its words are given
	/// back, `Done(false)` when the agent had it or its entry came meanwhile.
	pub(super) fn answered_take_back(&mut self, submission: &str, result: Result<bool, Failure>) -> Outcome {
		self.taking_back.remove(submission);
		if result == Ok(true)
			&& let Some(at) = self.outbox.iter().position(|message| message.id == submission)
		{
			// Out of the line: its words and pictures go back to the user, from the one place they come from. Words of a
			// change of it that came back before are its own words now.
			let message = self.outbox.remove(at);
			self.edits_not_taken.retain(|words| words.submission != submission);
			self.not_taken(submission, Edit { id: String::new(), text: message.text, images: Some(message.images) }, Why::TakenBack);
			self.save();
			return Outcome::Done(true);
		}
		// Still here: a status that dropped it meanwhile, while the computer still had it, is read now.
		self.listed(false);
		match result {
			Ok(_) => Outcome::Done(false),
			Err(failure) => Outcome::Failed(failure.to_string()),
		}
	}

	/// The answer to a change: it settles that change, unless the message's entry or its withdrawal at the terminal did
	/// first. A lost answer leaves it to those.
	pub(super) fn answered_edit(&mut self, submission: &str, edit: Edit, result: Result<bool, Failure>) {
		let change = edit.id.clone();
		let outcome = match result {
			Ok(edited) => {
				self.settle_edit(submission, edit, edited);
				Outcome::Done(edited)
			}
			// The computer said no: nothing changed.
			Err(Failure::Refused(reason)) => {
				self.settle_edit(submission, edit, false);
				Outcome::Failed(reason)
			}
			// The answer was lost: the message's entry tells whether it took.
			Err(Failure::Disconnected) => Outcome::Failed(Failure::Disconnected.to_string()),
		};
		self.answer_request(change, outcome);
	}

	/// The answer tells how the change ended: the message takes its words where it took, and a change that did not take
	/// gives its words back. Only while this change is still open, in whatever conversation its message is now: one
	/// settled already is not settled again, and a later change of the same message, after Send Again, is not this one's.
	fn settle_edit(&mut self, submission: &str, edit: Edit, edited: bool) {
		match self.outbox.iter_mut().find(|message| message.id == submission && message.editing.as_ref().is_some_and(|open| open.id == edit.id)) {
			Some(message) => {
				message.editing = None;
				if edited {
					message.text = edit.text;
					if let Some(images) = edit.images {
						message.images = images;
					}
				} else {
					self.not_taken(submission, edit, Why::Late);
				}
			}
			// Its cut entry could not tell: the answer does.
			None => self.finish(&edit.id, !edited),
		}
		self.save();
	}

	/// The words of a change that did not take, by its message's number, on disk with the conversation once the caller
	/// writes it down: the one place a view takes them from, once.
	fn not_taken(&mut self, submission: &str, edit: Edit, why: Why) {
		if !self.edits_not_taken.iter().any(|change| change.submission == submission) {
			self.edits_not_taken.push(NotTaken { submission: submission.to_owned(), edit, why });
			self.changes.push(super::Change::NotTaken(self.edits_not_taken.clone()));
		}
	}
}
