//! An open conversation: the core's rules, fed by the computer's frames, sending one message after another and
//! telling the views what changed.

use std::cell::{Cell, RefCell};
use std::rc::{Rc, Weak};

use futures_channel::oneshot;
use gtk::glib;
use gtk::glib::ControlFlow;
use omoi_core::conversation::{Conversation, Effect, Failure};
use omoi_core::copy::Image;
use omoi_core::entry::Entry;
use omp_rpc::{AbortCommand, FollowSnapshot, GetEntryCommand, RpcNotification};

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
}

pub struct Chat {
	computer: Weak<Computer>,
	pub conversation: RefCell<Conversation>,
	/// Where its copy is kept.
	copy: LocalCopy,
	changed: Observers<ChatChange>,
	/// How many views show it.
	on_screen: Cell<i32>,
	/// A `follow` is on its way; another would only ask the same again.
	following: Cell<bool>,
}

impl Chat {
	pub fn new(computer: Weak<Computer>, pid: i64, session_id: Option<String>, copy: LocalCopy) -> Rc<Chat> {
		let found = session_id.as_deref().map_or(omoi_core::copy::Found::Nothing, |id| copy.conversation(id));
		let conversation = RefCell::new(Conversation::new(pid, session_id, found));
		Rc::new(Chat { computer, conversation, copy, changed: Observers::default(), on_screen: Cell::new(0), following: Cell::new(false) })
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
		self.conversation.borrow().is_current
	}

	pub fn is_sending(&self) -> bool {
		self.conversation.borrow().is_sending()
	}

	pub fn has_ended(&self) -> bool {
		self.conversation.borrow().has_ended
	}

	pub fn is_on_screen(&self) -> bool {
		self.on_screen.get() > 0
	}

	pub(crate) fn shown(&self, by: i32) {
		self.on_screen.set((self.on_screen.get() + by).max(0));
	}

	pub(crate) fn set_ended(&self, ended: bool) {
		self.conversation.borrow_mut().has_ended = ended;
		self.emit(ChatChange::State);
	}

	pub(crate) fn moved_to(&self, pid: i64) {
		let mut conversation = self.conversation.borrow_mut();
		conversation.pid = pid;
		conversation.has_ended = false;
		drop(conversation);
		self.emit(ChatChange::State);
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
	pub fn unkept(&self) -> Option<&'static str> {
		self.conversation.borrow().unkept()
	}

	pub(crate) fn lost_connection(self: &Rc<Self>) {
		self.conversation.borrow_mut().lost_connection();
		self.pump();
		self.emit(ChatChange::State);
	}

	pub(crate) fn interrupted(self: &Rc<Self>) {
		self.conversation.borrow_mut().interrupted();
		self.pump();
		self.emit(ChatChange::State);
		self.emit(ChatChange::Live);
	}

	/// Opens the session, or continues after a lost connection with what is new since then. The answer is put in
	/// place as it is read, so what the session says after it lands after it.
	pub async fn follow(self: &Rc<Self>) -> Result<(), Failure> {
		if self.following.replace(true) {
			return Ok(());
		}
		let Some(computer) = self.computer() else {
			self.following.set(false);
			return Err(Failure::Disconnected);
		};
		let (pid, command) = {
			let conversation = self.conversation.borrow();
			(conversation.pid, conversation.follow_command())
		};
		let (done, answer) = oneshot::channel();
		let chat = Rc::downgrade(self);
		computer.call_in_order(pid, &command, true, move |snapshot| {
			let applied = snapshot.map(|snapshot| {
				if let Some(chat) = chat.upgrade() {
					chat.followed(snapshot);
				}
			});
			let _ = done.send(applied);
		});
		drop(computer);
		let result = answer.await.unwrap_or(Err(Failure::Disconnected));
		self.following.set(false);
		result
	}

	fn followed(self: &Rc<Self>, snapshot: FollowSnapshot) {
		self.conversation.borrow_mut().apply(snapshot);
		self.deliver();
		self.emit(ChatChange::State);
		self.emit(ChatChange::Rows);
		self.emit(ChatChange::Live);
	}

	pub(crate) fn receive(self: &Rc<Self>, frame: RpcNotification) {
		let change = match &frame {
			RpcNotification::Snapshot(_) | RpcNotification::Entry(_) => Some(ChatChange::Rows),
			RpcNotification::Status(_) | RpcNotification::Live(_) | RpcNotification::Tool(_) | RpcNotification::RpcAgentEvent(_) => Some(ChatChange::Live),
			_ => None,
		};
		let is_snapshot = matches!(frame, RpcNotification::Snapshot(_));
		let was_working = self.conversation.borrow().is_working();
		self.conversation.borrow_mut().receive(frame);
		if is_snapshot {
			self.deliver();
		} else {
			self.pump();
		}
		match change {
			Some(ChatChange::Rows) => {
				self.emit(ChatChange::Rows);
				self.emit(ChatChange::Live);
			}
			Some(change) => {
				// Whether it works decides which steps run and which turns fold.
				if self.conversation.borrow().is_working() != was_working {
					self.emit(ChatChange::Rows);
				}
				self.emit(change);
			}
			None => {}
		}
	}

	// MARK: Acting

	/// Sends what was written for the conversation named `written_for`, unless this is another conversation by now.
	pub fn send_for(self: &Rc<Self>, written_for: &str, text: String, images: Vec<Image>) -> Result<(), String> {
		self.conversation.borrow_mut().send_for(written_for, glib::uuid_string_random().into(), text, images)?;
		self.deliver();
		self.emit(ChatChange::Live);
		Ok(())
	}

	/// Sends a message, now or as soon as the computer can be reached. While the session works, it steers it.
	pub fn send(self: &Rc<Self>, text: String, images: Vec<Image>) {
		self.conversation.borrow_mut().send(glib::uuid_string_random().into(), text, images);
		self.deliver();
		self.emit(ChatChange::Live);
	}

	pub fn discard(self: &Rc<Self>, message: &str) {
		self.conversation.borrow_mut().discard(message);
		self.pump();
		self.emit(ChatChange::Live);
		if let Some(computer) = self.computer() {
			computer.let_go(self);
		}
	}

	pub fn retry(self: &Rc<Self>, message: &str) {
		self.conversation.borrow_mut().retry(message, glib::uuid_string_random().into());
		self.deliver();
		self.emit(ChatChange::Live);
	}

	/// What waits goes out, one message after another, each written down before it goes; unless the session is only
	/// read, which would refuse them for good: they wait until it takes them.
	pub(crate) fn deliver(self: &Rc<Self>) {
		let takes = self.computer().is_some_and(|computer| computer.session_info(self.pid()).is_some_and(|session| session.controllable));
		self.conversation.borrow_mut().set_takes_messages(takes);
		self.pump();
	}

	/// Does what the conversation asks: keeps its copy, opens another's, sends a message and hands it the answer in
	/// the order it is read among the frames. A chat that has sent all it had is let go, unless a view shows it.
	fn pump(self: &Rc<Self>) {
		let was_settled = self.conversation.borrow().is_settled();
		// The views here read the conversation whole; what changed is for apps that keep a copy of their own.
		self.conversation.borrow_mut().changes();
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
							chat.emit(ChatChange::Live);
						});
					}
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
						computer.call_in_order(self.pid(), &command, false, move |result| {
							let Some(chat) = chat.upgrade() else { return };
							chat.conversation.borrow_mut().answered(call, result);
							chat.pump();
							chat.emit(ChatChange::Live);
						});
					}
				}
			}
		}
		if !was_settled
			&& self.conversation.borrow().is_settled()
			&& let Some(computer) = self.computer()
		{
			computer.let_go(self);
		}
	}

	/// Stops what it does now.
	pub async fn stop(&self) -> Result<(), Failure> {
		let Some(computer) = self.computer() else { return Err(Failure::Disconnected) };
		computer.call(self.pid(), &AbortCommand {}, false).await
	}

	/// Loads the page above the first entry.
	pub fn load_older(self: &Rc<Self>) {
		let Some((command, first)) = self.conversation.borrow_mut().older_command() else { return };
		let Some(computer) = self.computer() else { return };
		let call = computer.call(self.pid(), &command, false);
		let chat = self.clone();
		glib::spawn_future_local(async move {
			let page = call.await.ok();
			chat.conversation.borrow_mut().older(&first, page);
			chat.emit(ChatChange::Rows);
		});
	}

	/// One entry with everything a page leaves out.
	pub async fn whole(&self, entry: &str) -> Result<Entry, Failure> {
		let Some(computer) = self.computer() else { return Err(Failure::Disconnected) };
		let json = computer.call(self.pid(), &GetEntryCommand { entry_id: entry.to_owned() }, false).await?;
		Entry::from_json(&json).ok_or_else(|| Failure::Refused("This entry could not be read.".into()))
	}
}
