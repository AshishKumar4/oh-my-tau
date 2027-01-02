//! An open conversation: the core's rules, fed by the computer's frames, sending one message after another and
//! telling the views what changed.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::{Rc, Weak};
use std::time::{Duration, Instant};

use futures_channel::oneshot;
use gtk::glib;
use gtk::glib::ControlFlow;
use omoi_core::conversation::{Change, Conversation, Effect, Failure, Outcome};
use omoi_core::copy::{Image, Note};
use omoi_core::drafts;
use omoi_core::entry::Entry;
use omp_rpc::{AbortCommand, FollowPin, GetAvailableCommandsCommand, GetEntryCommand, RpcNotification};

use crate::computer::Computer;
use crate::copy::LocalCopy;
use crate::observers::Observers;

/// What changed, so a view redraws only that.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChatChange {
	/// The entries, and with them the rows.
	Rows,
	/// The reply being written, running tools, notices, the status or what waits to be sent.
	Live,
	/// It moved to another process, ended, or is current or not any more.
	State,
	/// Words came back into its message field.
	Draft,
}

pub struct Chat {
	computer: Weak<Computer>,
	pub conversation: RefCell<Conversation>,
	/// Where its copy is kept.
	copy: LocalCopy,
	changed: Observers<ChatChange>,
	/// How many views show it.
	on_screen: Cell<i32>,
	shown_at: Cell<Option<Instant>>,
	/// Nothing was on its way after what it was told last.
	was_settled: Cell<bool>,
	/// Whether it worked when the views were last told: it decides which steps run and which turns fold.
	working: Cell<bool>,
	/// Who waits for the answer to the follow on its way.
	follow_answered: RefCell<Vec<oneshot::Sender<()>>>,
	/// Changes and take backs asked for here, by their request, until they are answered.
	requests: RefCell<HashMap<String, oneshot::Sender<Outcome>>>,
	/// The names of the session's own commands, once it told them; asked once while it is current.
	commands: RefCell<Option<Vec<String>>>,
	asks_commands: Cell<bool>,
}

impl Chat {
	pub fn new(computer: Weak<Computer>, pid: i64, session_id: Option<String>, copy: LocalCopy) -> Rc<Chat> {
		let found = session_id.as_deref().map_or(omoi_core::copy::Found::Nothing, |id| copy.conversation(id));
		let conversation = RefCell::new(Conversation::new(pid, session_id, found));
		Rc::new(Chat { computer, conversation, copy, changed: Observers::default(), on_screen: Cell::new(0), shown_at: Cell::default(), was_settled: Cell::new(true), working: Cell::new(false), follow_answered: RefCell::default(), requests: RefCell::default(), commands: RefCell::default(), asks_commands: Cell::new(false) })
	}

	pub fn listen(&self, listener: impl Fn(&ChatChange) -> ControlFlow + 'static) {
		self.changed.listen(listener);
	}

	fn emit(&self, change: ChatChange) {
		self.changed.emit(&change);
	}

	pub fn computer(&self) -> Option<Rc<Computer>> {
		self.computer.upgrade()
	}

	pub fn pid(&self) -> i64 {
		self.conversation.borrow().pid
	}

	pub fn session_id(&self) -> Option<String> {
		self.conversation.borrow().session_id().map(str::to_owned)
	}

	pub fn is_current(&self) -> bool {
		self.conversation.borrow().is_current()
	}

	pub fn is_sending(&self) -> bool {
		self.conversation.borrow().is_sending()
	}

	pub fn is_settled(&self) -> bool {
		self.conversation.borrow().is_settled()
	}

	pub fn has_ended(&self) -> bool {
		self.conversation.borrow().has_ended()
	}

	pub fn is_on_screen(&self) -> bool {
		self.on_screen.get() > 0
	}

	/// When a view of it opened or closed last.
	pub(crate) fn shown_at(&self) -> Option<Instant> {
		self.shown_at.get()
	}

	pub(crate) fn shown(&self, by: i32) {
		self.on_screen.set((self.on_screen.get() + by).max(0));
		self.shown_at.set(Some(Instant::now()));
	}

	pub(crate) fn set_ended(self: &Rc<Self>, ended: bool) {
		self.conversation.borrow_mut().set_ended(ended);
		self.pump();
	}

	pub(crate) fn moved_to(self: &Rc<Self>, pid: i64) {
		self.conversation.borrow_mut().pid = pid;
		// Another process may be of another omp.
		self.commands.replace(None);
		self.set_ended(false);
	}

	/// Asks the session for its commands, once, while it is current: they say what it can do beside messages.
	pub fn learn_commands(self: &Rc<Self>) {
		if self.commands.borrow().is_some() || self.asks_commands.get() || !self.is_current() {
			return;
		}
		let Some(computer) = self.computer() else { return };
		self.asks_commands.set(true);
		let asked = computer.call(self.pid(), &GetAvailableCommandsCommand {}, false);
		let chat = Rc::downgrade(self);
		glib::spawn_future_local(async move {
			let listed = asked.await;
			let Some(chat) = chat.upgrade() else { return };
			chat.asks_commands.set(false);
			if let Ok(listed) = listed {
				chat.commands.replace(Some(listed.into_iter().map(|command| command.name).collect()));
				chat.emit(ChatChange::State);
			}
		});
	}

	/// The session pins texts for its agents (`/keep`): an omp that has the command, running.
	pub fn can_pin(&self) -> bool {
		!self.has_ended() && self.commands.borrow().as_ref().is_some_and(|names| names.iter().any(|name| name == "keep"))
	}

	/// What the user pinned for the agents, in order.
	pub fn pins(&self) -> Vec<FollowPin> {
		self.conversation.borrow().pins().to_vec()
	}

	/// Pins a text word for word for the agent and all its subagents, as the command typed in the message field goes.
	pub fn pin(self: &Rc<Self>, text: &str) {
		self.conversation.borrow_mut().pin(glib::uuid_string_random().into(), text);
		self.deliver();
	}

	/// Drops a pin through the computer, by when it was pinned: two devices that drop the same one drop that one. Where
	/// the computer has the feature `pins`; the next pins tell it went.
	pub fn unpin(self: &Rc<Self>, pin: &FollowPin) -> Option<impl Future<Output = Result<(), String>> + use<>> {
		let computer = self.computer().filter(|computer| computer.has("pins"))?;
		let asked = computer.unpin(self.pid(), pin.at);
		Some(async move { asked.await.map(|_| ()).map_err(|failure| failure.to_string()) })
	}

	pub(crate) fn save(self: &Rc<Self>) {
		self.conversation.borrow_mut().save();
		self.pump();
	}

	/// The pictures of a message sent from here, while the app has them.
	pub fn pictures(&self, entry: &str) -> Vec<Image> {
		self.conversation.borrow().pictures(entry).to_vec()
	}

	/// Why what waits to go out is not on disk, when it is not.
	pub fn unkept(&self) -> Option<String> {
		self.conversation.borrow().unkept()
	}

	pub(crate) fn lost_connection(self: &Rc<Self>) {
		self.conversation.borrow_mut().lost_connection();
		self.pump();
	}

	pub(crate) fn interrupted(self: &Rc<Self>) {
		self.conversation.borrow_mut().interrupted();
		self.pump();
	}

	/// Opens the session, or continues after a lost connection with what is new since then. The answer is put in
	/// place as it is read, so what the session says after it lands after it; a follow refused waits, as the
	/// conversation says.
	pub fn follow(self: &Rc<Self>) -> impl Future<Output = ()> + use<> {
		self.conversation.borrow_mut().follow();
		self.pump();
		let (done, answered) = oneshot::channel();
		if self.conversation.borrow().is_following() {
			self.follow_answered.borrow_mut().push(done);
		} else {
			let _ = done.send(());
		}
		async move {
			let _ = answered.await;
		}
	}

	pub(crate) fn receive(self: &Rc<Self>, frame: RpcNotification) {
		let is_snapshot = matches!(frame, RpcNotification::Snapshot(_));
		self.conversation.borrow_mut().receive(frame);
		if is_snapshot {
			self.deliver();
		} else {
			self.pump();
		}
	}

	// MARK: Acting

	/// Sends what was written for the conversation named `written_for`, unless this is another conversation by now.
	/// `composed`: it is what the message field holds.
	pub fn send_for(self: &Rc<Self>, written_for: &str, text: String, images: Vec<Image>, composed: bool) -> Result<(), String> {
		self.conversation.borrow_mut().send_for(written_for, glib::uuid_string_random().into(), text, images, composed)?;
		self.deliver();
		Ok(())
	}

	/// Sends a message, now or as soon as the computer can be reached. While the session works, it steers it.
	pub fn send(self: &Rc<Self>, text: String, images: Vec<Image>) {
		self.conversation.borrow_mut().send(glib::uuid_string_random().into(), text, images, false);
		self.deliver();
	}

	pub fn discard(self: &Rc<Self>, message: &str) {
		self.conversation.borrow_mut().discard(message);
		self.pump();
		if let Some(computer) = self.computer() {
			computer.let_go();
		}
	}

	pub fn retry(self: &Rc<Self>, message: &str) {
		self.conversation.borrow_mut().retry(message);
		self.deliver();
	}

	/// New words for a message that waits in the computer's line, where it stands: how that went.
	pub async fn edit(self: &Rc<Self>, message: &str, text: String) -> Outcome {
		self.request(|conversation, request| conversation.edit(request, message, text, None)).await
	}

	/// Takes a waiting message out of the computer's line; its words come back into the message field.
	pub async fn take_back(self: &Rc<Self>, message: &str) -> Outcome {
		self.request(|conversation, request| conversation.take_back(request, message)).await
	}

	async fn request(self: &Rc<Self>, ask: impl FnOnce(&mut Conversation, &str)) -> Outcome {
		let request = glib::uuid_string_random().to_string();
		let (done, answered) = oneshot::channel();
		self.requests.borrow_mut().insert(request.clone(), done);
		ask(&mut self.conversation.borrow_mut(), &request);
		self.pump();
		answered.await.unwrap_or_else(|_| Outcome::Failed("The conversation was closed.".into()))
	}

	/// What was written here before a restart is a draft again: into the message field where `shows` says so.
	pub(crate) fn restore(self: &Rc<Self>, note: Note, shows: bool) {
		let draft = {
			let mut conversation = self.conversation.borrow_mut();
			conversation.restore(note);
			conversation.take_draft()
		};
		if let Some((text, images)) = draft.filter(|_| shows) {
			self.put_in_field(&text, images);
		}
		self.pump();
	}

	/// The user emptied the message field: a draft of before a restart in it was let go.
	pub fn emptied(self: &Rc<Self>) {
		self.conversation.borrow_mut().settle_draft();
		self.pump();
	}

	/// Words of changes that did not take, and of messages taken back, go into the message field, each once.
	pub(crate) fn give_back(self: &Rc<Self>) {
		loop {
			let Some(change) = self.conversation.borrow().edits_not_taken().first().cloned() else { return };
			self.put_in_field(&change.edit.text, change.edit.images.unwrap_or_default());
			self.conversation.borrow_mut().gave_back(&change.submission);
			self.pump();
		}
	}

	/// Behind what the user is writing there.
	pub fn put_in_field(&self, text: &str, images: Vec<Image>) {
		let Some(computer) = self.computer() else { return };
		let key = drafts::key(self.session_id().as_deref(), self.pid());
		computer.drafts.borrow_mut().add(&key, text, images);
		self.emit(ChatChange::Draft);
	}

	/// What waits goes out, one message after another, each written down before it goes.
	pub(crate) fn deliver(self: &Rc<Self>) {
		self.pump();
	}

	/// Does what the conversation asks: keeps its copy and its note, opens another's, sends a command and hands it the
	/// answer in the order it is read among the frames, wakes it after a while; then tells the views what changed. A chat
	/// that has sent all it had is let go, unless a view shows it.
	fn pump(self: &Rc<Self>) {
		// Unless the session is only read, which would refuse messages for good: they wait until it takes them.
		let takes = self.computer().is_some_and(|computer| computer.takes_messages(self.pid()));
		self.conversation.borrow_mut().set_takes_messages(takes);
		loop {
			let effects = self.conversation.borrow_mut().effects();
			if effects.is_empty() {
				break;
			}
			for effect in effects {
				match effect {
					Effect::Save { conversation, save, bytes } => {
						let written = self.copy.save_conversation(&conversation, bytes);
						let chat = Rc::downgrade(self);
						glib::spawn_future_local(async move {
							let result = written.await;
							let Some(chat) = chat.upgrade() else { return };
							match result {
								Ok(()) => chat.conversation.borrow_mut().saved(save),
								Err(why) => chat.conversation.borrow_mut().not_saved(save, why),
							}
							chat.pump();
						});
					}
					Effect::Note { pid, bytes } => self.copy.save_note(pid, bytes),
					Effect::ForgetNote { pid } => self.copy.remove_note(pid),
					Effect::Open { conversation } => {
						let found = self.copy.conversation(&conversation);
						self.conversation.borrow_mut().opened(&conversation, found);
					}
					Effect::Call { call, command } => {
						let Some(computer) = self.computer() else {
							self.conversation.borrow_mut().answered(call, Err(Failure::Disconnected));
							continue;
						};
						// The answer counts as it is read, among the frames around it: a status that came after it, as of a
						// message taken back at once, comes after it here too (CONTRACT 3c).
						let chat = Rc::downgrade(self);
						computer.run_in_order(self.pid(), &command, move |outcome| {
							let Some(chat) = chat.upgrade() else { return };
							chat.conversation.borrow_mut().answered(call, outcome);
							chat.pump();
						});
					}
					Effect::Wake { wake, after_ms } => {
						let chat = Rc::downgrade(self);
						glib::timeout_add_local_once(Duration::from_millis(after_ms), move || {
							let Some(chat) = chat.upgrade() else { return };
							chat.conversation.borrow_mut().woke(wake);
							chat.pump();
						});
					}
				}
			}
		}
		self.tell();
		if !self.conversation.borrow().is_following() {
			for done in self.follow_answered.take() {
				let _ = done.send(());
			}
		}
		let is_settled = self.conversation.borrow().is_settled();
		if is_settled
			&& !self.was_settled.replace(is_settled)
			&& let Some(computer) = self.computer()
		{
			computer.let_go();
		}
		self.was_settled.set(is_settled);
	}

	/// Tells the views what changed, as they take it: the rows, what lives around them, where it stands.
	fn tell(self: &Rc<Self>) {
		let changes = self.conversation.borrow_mut().changes();
		let (mut rows, mut live, mut state, mut words) = (false, false, false, false);
		for change in changes {
			match change {
				Change::Entries(_) | Change::Put(_) | Change::Older(_) | Change::Rows { .. } | Change::Items { .. } => rows = true,
				Change::State(_) => state = true,
				Change::NotTaken(changes) => words |= !changes.is_empty(),
				Change::Answered { request, outcome } => {
					if let Some(done) = self.requests.borrow_mut().remove(&request) {
						let _ = done.send(outcome);
					}
				}
				_ => live = true,
			}
		}
		let working = self.conversation.borrow().is_working();
		rows |= self.working.replace(working) != working;
		if state {
			self.emit(ChatChange::State);
		}
		if rows {
			self.emit(ChatChange::Rows);
		}
		if rows || live {
			self.emit(ChatChange::Live);
		}
		if words {
			self.give_back();
		}
	}

	/// Stops what it does now.
	pub async fn stop(&self) -> Result<(), Failure> {
		let Some(computer) = self.computer() else { return Err(Failure::Disconnected) };
		computer.call(self.pid(), &AbortCommand {}, false).await
	}

	/// Loads the page above the first entry.
	pub fn load_older(self: &Rc<Self>) {
		self.conversation.borrow_mut().load_older(None);
		self.pump();
	}

	/// Loads the steps the computer keeps back from entry `from` on into their row.
	pub fn unfold(self: &Rc<Self>, from: &str) {
		self.conversation.borrow_mut().unfold(from, String::new());
		self.pump();
	}

	/// One entry with everything a page leaves out.
	pub async fn whole(&self, entry: &str) -> Result<Entry, Failure> {
		let Some(computer) = self.computer() else { return Err(Failure::Disconnected) };
		let json = computer.call(self.pid(), &GetEntryCommand { entry_id: entry.to_owned(), pictures: None }, false).await?;
		Entry::from_json(&json).ok_or_else(|| Failure::Refused("This entry could not be read.".into()))
	}
}
