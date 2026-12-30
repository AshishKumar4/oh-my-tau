//! What was asked of a computer and waits for its answer. An answer is handed over the moment it is read, before
//! anything the computer sent after it, so that what it says lands in the order the computer said it.

use std::collections::HashMap;

use serde_json::Value;

use crate::conversation::Failure;

pub type Outcome = Result<Option<Value>, Failure>;

struct Waiting {
	/// The session asked, whose end answers it.
	pid: Option<i64>,
	done: Box<dyn FnOnce(Outcome)>,
}

#[derive(Default)]
pub struct Calls {
	waiting: HashMap<String, Waiting>,
	count: u64,
}

impl Calls {
	/// A name for the next question, unique on this connection.
	pub fn next_id(&mut self) -> String {
		self.count += 1;
		format!("c{}", self.count)
	}

	/// How many questions went out on this connection.
	pub fn count(&self) -> u64 {
		self.count
	}

	/// The place of a question among those asked, from its id.
	pub fn number(id: &str) -> Option<u64> {
		id.strip_prefix('c')?.parse().ok()
	}

	/// `done` gets the answer to `id` as soon as it is read.
	pub fn wait(&mut self, id: String, pid: Option<i64>, done: Box<dyn FnOnce(Outcome)>) {
		self.waiting.insert(id, Waiting { pid, done });
	}

	/// The answer to `id`, for whoever asked; the caller hands it over with the lock of the calls let go.
	pub fn take(&mut self, id: &str) -> Option<Box<dyn FnOnce(Outcome)>> {
		self.waiting.remove(id).map(|waiting| waiting.done)
	}

	/// Everything a session was asked, which nobody is there to answer any more.
	pub fn of_session(&mut self, pid: i64) -> Vec<Box<dyn FnOnce(Outcome)>> {
		let ids: Vec<String> = self.waiting.iter().filter(|(_, waiting)| waiting.pid == Some(pid)).map(|(id, _)| id.clone()).collect();
		ids.iter().filter_map(|id| self.take(id)).collect()
	}

	/// Everything asked on a connection that is gone.
	pub fn all(&mut self) -> Vec<Box<dyn FnOnce(Outcome)>> {
		self.waiting.drain().map(|(_, waiting)| waiting.done).collect()
	}
}

#[cfg(test)]
mod tests {
	use std::cell::RefCell;
	use std::rc::Rc;

	use omp_rpc::RpcNotification;
	use serde_json::json;

	use super::*;
	use crate::conversation::{Conversation, Effect};
	use crate::copy::Found;

	/// A follow is answered, and an entry the computer sent after that answer comes in the same read. The entry
	/// stays: the answer was applied first, as it came first.
	#[test]
	fn an_answer_lands_before_what_came_after_it() {
		let conversation = Rc::new(RefCell::new(Conversation::new(7, Some("s".into()), Found::Nothing)));
		conversation.borrow_mut().follow();
		let effects = conversation.borrow_mut().effects();
		let follow = effects.iter().find_map(|effect| if let Effect::Call { call, .. } = effect { Some(*call) } else { None }).expect("a follow");
		let mut calls = Calls::default();
		let id = calls.next_id();
		let target = conversation.clone();
		calls.wait(
			id.clone(),
			Some(7),
			Box::new(move |outcome| target.borrow_mut().answered(follow, outcome)),
		);
		let old = json!({"type": "message", "id": "a", "message": {"role": "user", "content": [{"type": "text", "text": "old"}]}});
		let answer = json!({"entries": [old], "reset": true, "hasMore": false, "status": {"sessionId": "s"}});
		let newer = json!({"type": "entry", "entry": {"type": "message", "id": "b", "message": {"role": "assistant", "content": [{"type": "text", "text": "newer"}]}}});
		// The order of the connection: the answer, then the entry.
		let done = calls.take(&id).expect("the follow waits");
		done(Ok(Some(answer)));
		conversation.borrow_mut().receive(RpcNotification::from_value(newer).expect("an entry frame"));
		let ids: Vec<String> = conversation.borrow().entries().iter().map(|entry| entry.id.clone()).collect();
		assert_eq!(ids, ["a", "b"]);
	}
}
