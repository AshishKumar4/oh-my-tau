//! The rules of a conversation, driven from outside: an app that does what the core asks, and a computer that answers in
//! the contract's order. Each rule of the Swift twin's reviews is a test here that fails when the rule is taken out.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};

use omp_rpc::PromptCommand;
use serde_json::{Value, json};

use super::*;
use crate::copy::{Waits, Why};

/// A number no other message, entry or note of the tests has.
fn id() -> String {
	static NEXT: AtomicU64 = AtomicU64::new(1);
	format!("m{}", NEXT.fetch_add(1, Ordering::Relaxed))
}

fn user(id: &str, text: &str, number: Option<&str>) -> Value {
	json!({"type": "message", "id": id, "message": {"role": "user", "submission": number, "content": [{"type": "text", "text": text}]}})
}

fn said(id: &str) -> Value {
	json!({"type": "message", "id": id, "message": {"role": "assistant", "content": [{"type": "text", "text": id}]}})
}

fn entry(entry: Value) -> Value {
	json!({"type": "entry", "entry": entry})
}

fn status(status: Value) -> Value {
	json!({"type": "status", "status": status})
}

fn snapshot(entries: Vec<Value>, reset: bool, has_more: bool, status: Value) -> Value {
	json!({"type": "snapshot", "snapshot": {"entries": entries, "reset": reset, "hasMore": has_more, "status": status}})
}

/// The app as the core sees it: a disk that keeps what it is asked to, or refuses, or holds saves until the test lets
/// them; notes by process; calls that wait for the test, which answers them as the computer does.
#[derive(Default)]
struct App {
	disk: HashMap<String, Vec<u8>>,
	notes: HashMap<i64, Vec<u8>>,
	refuses: Option<String>,
	unreadable: HashSet<String>,
	holds_saves: bool,
	held: Vec<(String, u64, Vec<u8>)>,
	calls: VecDeque<(u64, Command)>,
	/// Calls whose answer was lost: answered `Disconnected` when the connection breaks.
	lost: Vec<u64>,
	wakes: Vec<(u64, u64)>,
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
					Effect::Note { pid, bytes } => {
						self.notes.insert(pid, bytes);
					}
					Effect::ForgetNote { pid } => {
						self.notes.remove(&pid);
					}
					Effect::Open { conversation: of } => conversation.opened(&of, self.found(&of)),
					Effect::Call { call, command } => self.calls.push_back((call, command)),
					Effect::Wake { wake, after_ms } => self.wakes.push((wake, after_ms)),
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

	fn receive(&mut self, conversation: &mut Conversation, frame: Value) {
		conversation.receive(RpcNotification::from_value(frame).expect("a frame"));
		self.run(conversation);
	}

	fn send(&mut self, conversation: &mut Conversation, text: &str) -> String {
		let number = id();
		conversation.send(number.clone(), text.to_owned(), vec![], false);
		self.run(conversation);
		number
	}

	/// The oldest call is answered with `data`; its command.
	fn answer(&mut self, conversation: &mut Conversation, data: Result<Value, Failure>) -> Command {
		let (call, command) = self.calls.pop_front().expect("a call went out");
		conversation.answered(call, data.map(Some));
		self.run(conversation);
		command
	}

	/// The computer takes each call there is, and whatever comes of it comes.
	fn exchange(&mut self, conversation: &mut Conversation, pc: &mut Pc) {
		while let Some((call, command)) = self.calls.pop_front() {
			let (frames, answer) = pc.take(&command);
			for frame in frames {
				self.receive(conversation, frame);
			}
			match answer {
				Some(answer) => conversation.answered(call, answer.map(Some)),
				None => self.lost.push(call),
			}
			self.run(conversation);
		}
	}

	/// The connection breaks: what was not answered never will be.
	fn breaks(&mut self, conversation: &mut Conversation) {
		for call in std::mem::take(&mut self.lost).into_iter().chain(self.calls.drain(..).map(|(call, _)| call)) {
			conversation.answered(call, Err(Failure::Disconnected));
		}
		conversation.lost_connection();
		self.run(conversation);
	}

	/// Follows the session, and the computer answers.
	fn follow(&mut self, conversation: &mut Conversation, pc: &mut Pc) {
		conversation.follow();
		self.run(conversation);
		self.exchange(conversation, pc);
	}

	fn prompts(&self) -> Vec<&PromptCommand> {
		self.calls.iter().filter_map(|(_, command)| if let Command::Prompt(prompt) = command { Some(prompt) } else { None }).collect()
	}
}

/// What the break before the answer takes away.
#[derive(Clone, Copy, PartialEq, Default)]
enum Lost {
	#[default]
	Nothing,
	Message,
	Answer,
}

/// A computer as one session tells it, in the contract's order: the status that lists what it took comes before the
/// answer to its prompt, an entry before the status that drops it. One that knows numbers takes a numbered message once;
/// an older one takes every try and shows its line instead.
#[derive(Default)]
struct Pc {
	numbers: bool,
	edits: bool,
	entries: Vec<Value>,
	/// Taken and not written down: its number where the session knows numbers, and its text.
	line: Vec<(Option<String>, String)>,
	written: HashSet<String>,
	prompts: Vec<PromptCommand>,
	lost: Lost,
	/// What the agent began to read: still taken, out of the line, and changed or taken back no more.
	reading: HashSet<String>,
	/// Entries as they are whole, by their ids.
	whole: HashMap<String, Value>,
	/// Asked for a whole entry, it does not answer.
	withholds_whole: bool,
}

impl Pc {
	fn knowing_numbers() -> Pc {
		Pc { numbers: true, ..Pc::default() }
	}

	fn status(&self) -> Value {
		let mut status = json!({"sessionId": "a", "steering": self.line.iter().map(|(_, text)| text).collect::<Vec<_>>()});
		if self.numbers {
			let taken: Vec<Value> = self.line.iter().filter_map(|(number, text)| Some(json!({"submission": number.as_ref()?, "text": text}))).collect();
			status["taken"] = Value::from(taken.clone());
			let waiting: Vec<Value> = self
				.line
				.iter()
				.filter(|(number, _)| number.as_ref().is_none_or(|number| !self.reading.contains(number)))
				.map(|(number, text)| json!({"text": text, "kind": "steering", "submission": number}))
				.collect();
			// Absent when nothing waits.
			status["waiting"] = if waiting.is_empty() { Value::Null } else { Value::from(waiting) };
		}
		status
	}

	fn take(&mut self, command: &Command) -> (Vec<Value>, Option<Result<Value, Failure>>) {
		match command {
			Command::Follow(_) => (vec![], Some(Ok(json!({"entries": self.entries, "reset": true, "hasMore": false, "status": self.status()})))),
			Command::Prompt(prompt) => {
				self.prompts.push(prompt.clone());
				if self.lost == Lost::Message {
					return (vec![], None);
				}
				let number = prompt.submission.clone().filter(|_| self.numbers);
				let known = number.as_ref().is_some_and(|number| self.written.contains(number) || self.line.iter().any(|(has, _)| has.as_ref() == Some(number)));
				let command = prompt.message.starts_with('/');
				let frames = if known || command {
					vec![]
				} else {
					self.line.push((number, prompt.message.clone()));
					vec![status(self.status())]
				};
				let answer = if prompt.message.starts_with("/compact") { json!({"agentInvoked": false}) } else { json!({}) };
				(frames, (self.lost == Lost::Nothing).then_some(Ok(answer)))
			}
			Command::Edit(edit) => match self.line.iter_mut().find(|(number, _)| number.as_ref() == Some(&edit.submission)) {
				Some((_, text)) if self.edits && !self.reading.contains(&edit.submission) => {
					*text = edit.message.clone();
					(vec![status(self.status())], Some(Ok(json!({"edited": true}))))
				}
				_ => (vec![], Some(Ok(json!({"edited": false})))),
			},
			Command::Remove(remove) => match self.line.iter().position(|(number, _)| number.as_ref() == Some(&remove.submission) && !self.reading.contains(&remove.submission)) {
				// Out of the line: the status that drops it comes before the answer.
				Some(at) => {
					self.line.remove(at);
					(vec![status(self.status())], Some(Ok(json!({"removed": true}))))
				}
				None => (vec![], Some(Ok(json!({"removed": false})))),
			},
			Command::History(_) => (vec![], Some(Ok(json!({"entries": [], "leafId": null, "hasMore": false})))),
			Command::Entry(asked) => match self.whole.get(&asked.entry_id).filter(|_| !self.withholds_whole) {
				Some(whole) => (vec![], Some(Ok(json!({"entry": whole})))),
				None => (vec![], None),
			},
		}
	}

	/// The session writes down what it took with these words: its entry first, then the status without it.
	fn writes(&mut self, at: usize, words: &str, id: &str) -> Vec<Value> {
		self.writes_cut(at, words, id, None)
	}

	/// The same, for a long message that comes cut after `cut` UTF-16 units, with how much was left out, as the computer
	/// sends it; its whole entry is there to be asked for.
	fn writes_cut(&mut self, at: usize, words: &str, id: &str, cut: Option<usize>) -> Vec<Value> {
		let (number, _) = self.line.remove(at);
		let mut written = user(id, words, number.as_deref());
		self.whole.insert(id.to_owned(), written.clone());
		if let Some(cut) = cut {
			let units: Vec<u16> = words.encode_utf16().collect();
			written["message"]["content"][0] = json!({"type": "text", "text": String::from_utf16_lossy(&units[..cut]), "elided": units.len() - cut});
		}
		if let Some(number) = number {
			self.written.insert(number);
		}
		self.entries.push(written.clone());
		vec![entry(written), status(self.status())]
	}

	/// The user took it back at the terminal: it leaves what was taken without an entry.
	fn takes_back(&mut self, at: usize) -> Vec<Value> {
		self.line.remove(at);
		vec![status(self.status())]
	}
}

fn texts(conversation: &Conversation) -> Vec<&str> {
	conversation.outbox().iter().map(|message| message.text.as_str()).collect()
}

fn ack() -> Result<Value, Failure> {
	Ok(json!({}))
}

/// How the app's requests ended, as told since this was asked last.
fn answers(conversation: &mut Conversation) -> Vec<(String, Outcome)> {
	conversation.changes().into_iter().filter_map(|change| if let Change::Answered { request, outcome } = change { Some((request, outcome)) } else { None }).collect()
}

// MARK: What crosses to the views

/// An app that keeps its own copy of the conversation from what changed, and nothing else.
#[derive(Default)]
struct Mirror {
	entries: Vec<Entry>,
	reply: Option<Reply>,
	turns: Vec<crate::turn::TurnBounds>,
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
				Change::Turns { from, turns } => {
					self.turns.truncate(from);
					self.turns.extend(turns);
				}
				_ => {}
			}
		}
	}

	/// It is the conversation: its entries, its reply, and its turns, which are those the core builds.
	fn is(&self, conversation: &Conversation) {
		assert_eq!((self.entries.as_slice(), self.reply.as_ref(), self.turns.as_slice()), (conversation.entries(), conversation.reply(), conversation.turn_bounds()));
		// The turns the core keeps entry by entry are those of all its entries at once.
		assert_eq!(conversation.turn_bounds(), crate::turn::Turns::of(conversation.entries()).bounds());
		let ids = |turns: &[Turn]| turns.iter().map(|turn| turn.id.clone()).collect::<Vec<_>>();
		assert_eq!(self.turns.iter().map(|turn| turn.id.clone()).collect::<Vec<_>>(), ids(conversation.turns()));
	}
}

/// What changed, taken in order, keeps a copy that is the conversation, step by step: a reply that thinks, speaks,
/// writes code and speaks again, its entry, entries told again, older ones above, an interrupt, and another page.
#[test]
fn what_changed_keeps_a_copy_that_is_the_conversation() {
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	let mut kept = Mirror::default();
	let message = |id: &str, role: &str, text: &str| json!({"type": "message", "id": id, "message": {"role": role, "content": [{"type": "text", "text": text}]}});
	let live = |fields: Value| {
		let mut frame = json!({"type": "live"});
		frame.as_object_mut().expect("an object").extend(fields.as_object().expect("an object").clone());
		frame
	};
	let frames = [
		json!({"type": "snapshot", "snapshot": {"entries": [message("e1", "user", "hi"), message("e2", "assistant", "hello")], "reset": true, "hasMore": true, "status": {"sessionId": "a"}, "reply": [{"type": "live", "phase": "start"}, {"type": "live", "thinking": "Hm"}]}}),
		live(json!({"thinking": ", let me"})),
		live(json!({"phase": "text", "text": "Hel"})),
		live(json!({"text": "lo"})),
		live(json!({"phase": "tool", "tool": "bash"})),
		live(json!({"code": "ls -", "intent": "List", "lines": 1})),
		live(json!({"code": "ls -la", "intent": "List", "lines": 1})),
		live(json!({"text": "Done", "thinking": "and now"})),
		entry(message("e3", "assistant", "Hello, done")),
		entry(message("e3", "assistant", "Hello, done.")),
		live(json!({"phase": "start"})),
		live(json!({"text": "again"})),
		live(json!({"phase": "end"})),
		live(json!({"text": "once more"})),
		snapshot(vec![message("e3", "assistant", "Hello, done!"), message("e4", "user", "next")], false, false, json!({"sessionId": "a"})),
	];
	for frame in frames {
		app.receive(&mut conversation, frame);
		kept.take(&mut conversation);
		kept.is(&conversation);
	}
	conversation.load_older(None);
	app.run(&mut conversation);
	app.answer(&mut conversation, Ok(json!({"entries": [message("e0", "user", "before")], "leafId": null, "hasMore": false})));
	app.receive(&mut conversation, live(json!({"phase": "start", "text": "late"})));
	conversation.interrupted();
	app.run(&mut conversation);
	kept.take(&mut conversation);
	kept.is(&conversation);
	assert_eq!(kept.entries.iter().map(|entry| entry.id.as_str()).collect::<Vec<_>>(), ["e0", "e1", "e2", "e3", "e4"]);
	// Each word of a reply is only that word.
	app.receive(&mut conversation, snapshot(vec![], true, false, json!({"sessionId": "a"})));
	app.receive(&mut conversation, live(json!({"phase": "start", "text": "a"})));
	conversation.changes();
	app.receive(&mut conversation, live(json!({"text": " word"})));
	assert_eq!(conversation.changes(), [Change::Appended { block: 0, text: " word".into() }]);
}

/// Hours of work in one reply, as agy writes it: all the agent said shows while it goes on, and what it did long ago
/// between its words is counted, for a view that followed all along and for one that comes to it.
#[test]
fn a_reply_of_hours_shows_all_the_agent_said() {
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	let mut kept = Mirror::default();
	let mut frames = vec![json!({"type": "live", "phase": "start"})];
	for round in 0..60 {
		frames.push(json!({"type": "live", "phase": "text", "text": format!("Found {round}")}));
		for _ in 0..4 {
			frames.push(json!({"type": "live", "phase": "tool", "tool": "bash"}));
			frames.push(json!({"type": "live", "code": "ls", "intent": "List", "lines": 1}));
			frames.push(json!({"type": "live", "phase": "thinking", "thinking": "Hm"}));
		}
	}
	app.receive(&mut conversation, snapshot(vec![], true, false, json!({"sessionId": "a"})));
	for frame in &frames {
		app.receive(&mut conversation, frame.clone());
		kept.take(&mut conversation);
		kept.is(&conversation);
	}
	let followed = conversation.reply().expect("a reply").clone();
	app.receive(&mut conversation, json!({"type": "snapshot", "snapshot": {"entries": [], "reset": true, "hasMore": false, "status": {"sessionId": "a"}, "reply": frames}}));
	for reply in [&followed, conversation.reply().expect("a reply")] {
		let said: Vec<&str> = reply.blocks.iter().filter(|block| block.kind == BlockKind::Text).map(|block| block.text.as_str()).collect();
		assert_eq!(said, (0..60).map(|round| format!("Found {round}")).collect::<Vec<_>>());
		assert_eq!(reply.blocks.iter().map(|block| block.steps).sum::<u32>(), 240);
		assert!(reply.blocks.len() < 160, "{} blocks for 60 rounds", reply.blocks.len());
	}
	assert_eq!(followed.blocks.last(), conversation.reply().and_then(|reply| reply.blocks.last()));
}

/// A turn is told again only when it changed: an entry at the end tells the last turn; a result that ends a call of
/// an earlier turn, after a new message, tells that turn and those after it; each as the turns the core builds.
#[test]
fn a_turn_is_told_again_only_when_it_changed() {
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	let call = json!({"type": "message", "id": "a1", "message": {"role": "assistant", "content": [{"type": "toolCall", "id": "c1", "name": "bash", "arguments": {}}]}});
	let first = vec![user("u1", "one", None), said("a0"), user("u2", "two", None), call];
	app.receive(&mut conversation, snapshot(first, true, false, json!({"sessionId": "a"})));
	conversation.changes();
	app.receive(&mut conversation, entry(said("a2")));
	let turns = |conversation: &mut Conversation| conversation.changes().into_iter().find_map(|change| if let Change::Turns { from, turns } = change { Some((from, turns)) } else { None });
	assert!(matches!(turns(&mut conversation), Some((1, told)) if told.len() == 1 && told[0].count == 3));
	app.receive(&mut conversation, entry(user("u3", "three", None)));
	assert!(matches!(turns(&mut conversation), Some((2, told)) if told.len() == 1 && told[0].id == "u3"));
	let result = json!({"type": "message", "id": "r1", "message": {"role": "toolResult", "toolCallId": "c1", "toolName": "bash", "content": [{"type": "text", "text": "done"}]}});
	app.receive(&mut conversation, entry(result));
	let (from, told) = turns(&mut conversation).expect("the turns told");
	assert_eq!((from, told[0].results.as_slice()), (1, &[6][..]));
	let ids: Vec<&str> = conversation.turns().iter().map(|turn| turn.id.as_str()).collect();
	assert_eq!(ids, ["u1", "u2", "u3"]);
	// The same entry again, written anew: its turn is told, though where it stands did not change.
	let mut again = said("a0");
	again["message"]["content"][0]["text"] = json!("a0, all of it");
	app.receive(&mut conversation, entry(again));
	assert!(matches!(turns(&mut conversation), Some((0, told)) if told.len() == 3));
	// And a result of a call written anew: the turn of the call is told.
	let result = json!({"type": "message", "id": "r1", "message": {"role": "toolResult", "toolCallId": "c1", "toolName": "bash", "content": [{"type": "text", "text": "done, again"}]}});
	app.receive(&mut conversation, entry(result));
	assert!(matches!(turns(&mut conversation), Some((1, told)) if told.len() == 2));
	let whole = |conversation: &Conversation| assert_eq!(conversation.turn_bounds(), crate::turn::Turns::of(conversation.entries()).bounds());
	whole(&conversation);
	// And the call written anew without its call: its result, after it, ends nothing.
	app.receive(&mut conversation, entry(said("a1")));
	assert!(matches!(turns(&mut conversation), Some((1, told)) if told[0].results.is_empty()));
	whole(&conversation);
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

/// What a command sent from here answered is a quiet notice, as the terminal shows it; what is pinned for the agents
/// is in the status, whole, until the computer says none is.
#[test]
fn a_command_answers_quietly_and_the_pins_are_the_computers() {
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	app.receive(&mut conversation, snapshot(vec![], true, false, json!({"sessionId": "a"})));
	app.receive(&mut conversation, json!({"type": "command_output", "text": "Kept: Never push.\nIt stays word for word through every compaction.\n"}));
	let notice = conversation.notices().last().expect("a notice");
	assert!(!notice.is_problem && notice.text == "Kept: Never push.\nIt stays word for word through every compaction.");
	app.receive(&mut conversation, status(json!({"pins": [{"text": "Never push.\nAsk first.", "at": 1.0}, {"text": "Tests first.", "at": 2.0}]})));
	let texts = |conversation: &Conversation| conversation.status().pins.iter().flatten().map(|pin| pin.text.clone()).collect::<Vec<_>>();
	assert_eq!(texts(&conversation), ["Never push.\nAsk first.", "Tests first."]);
	app.receive(&mut conversation, status(json!({"working": true})));
	assert_eq!(texts(&conversation).len(), 2);
	// A pin goes as the command typed in the message field goes, and the session answers a command that asks no agent.
	let command = || Ok(json!({"agentInvoked": false}));
	let sent = |app: &App| app.prompts().iter().map(|prompt| prompt.message.clone()).collect::<Vec<_>>();
	conversation.pin(id(), "Tests first.\nAlways.");
	app.run(&mut conversation);
	assert_eq!(sent(&app), ["/keep Tests first.\nAlways."]);
	app.answer(&mut conversation, command());
	// An unpin goes by place: a second one waits for the pins it changes, as places move.
	conversation.unpin(id(), 0);
	app.run(&mut conversation);
	assert!(conversation.state().is_unpinning);
	conversation.unpin(id(), 0);
	app.run(&mut conversation);
	let unpins = |conversation: &Conversation| conversation.outbox().iter().filter(|message| message.text.starts_with("/kept")).count();
	assert!(sent(&app) == ["/kept drop 1"] && unpins(&conversation) == 1);
	app.receive(&mut conversation, status(json!({"pins": [{"text": "Tests first.", "at": 2.0}]})));
	assert!(!conversation.state().is_unpinning);
	app.answer(&mut conversation, command());
	// Answered without a change, as when the place was gone: the others can go again.
	conversation.unpin(id(), 0);
	app.run(&mut conversation);
	assert!(conversation.state().is_unpinning);
	app.answer(&mut conversation, command());
	assert!(!conversation.state().is_unpinning);
	// No pin is at a place past the end.
	conversation.unpin(id(), 5);
	app.run(&mut conversation);
	assert!(sent(&app).is_empty() && !conversation.state().is_unpinning);
	app.receive(&mut conversation, status(json!({"pins": null})));
	assert!(conversation.status().pins.is_none() && conversation.pins().is_empty());
}

/// The status is told whole only when it changed, and the agents are the computer's: whole in a snapshot and without
/// `agentChanges`, else by id, with those that left named.
#[test]
fn the_agents_are_the_computers_with_or_without_early() {
	let agent = |id: &str, status: &str| json!({"id": id, "name": "task", "status": status});
	let ids = |conversation: &Conversation| conversation.status().agents.iter().flatten().map(|agent| agent.id.clone()).collect::<Vec<_>>();
	let statuses = |conversation: &mut Conversation| conversation.changes().into_iter().filter(|change| matches!(change, Change::Status(_))).count();
	let mut app = App::default();
	let mut early = app.open(1, Some("a"));
	let changes = json!({"type": "snapshot", "snapshot": {"entries": [], "reset": true, "hasMore": false, "agentChanges": true, "status": {"sessionId": "a", "agents": [agent("A", "running"), agent("B", "running"), agent("C", "running")]}}});
	app.receive(&mut early, changes);
	app.receive(&mut early, status(json!({"agents": [agent("B", "completed"), agent("D", "running")], "agentsGone": ["C"]})));
	assert_eq!(ids(&early), ["A", "B", "D"]);
	early.changes();
	app.receive(&mut early, status(json!({"working": true})));
	assert!(ids(&early) == ["A", "B", "D"] && early.is_working() && statuses(&mut early) == 1);
	app.receive(&mut early, status(json!({"agents": [agent("A", "running")]})));
	assert_eq!(statuses(&mut early), 0);
	app.receive(&mut early, snapshot(vec![], false, false, json!({"sessionId": "a", "agents": [agent("D", "running")]})));
	assert_eq!(ids(&early), ["D"]);
	let mut older = app.open(2, Some("b"));
	app.receive(&mut older, snapshot(vec![], true, false, json!({"sessionId": "b", "agents": [agent("A", "running"), agent("B", "running")]})));
	app.receive(&mut older, status(json!({"agents": [agent("B", "completed")]})));
	assert_eq!(ids(&older), ["B"]);
}

/// What changed keeps a copy of the status, its agents by id: one agent changed crosses as that one, never the
/// whole list nor the status; a whole relay's status without agents keeps them; an order changed otherwise crosses the
/// list anew.
#[test]
fn one_agent_changed_crosses_as_one() {
	let agent = |id: &str, status: &str| json!({"id": id, "name": "task", "status": status});
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	let mut kept: Option<FollowStatus> = None;
	let mut take = |conversation: &mut Conversation| -> Vec<Change> {
		let changes = conversation.changes();
		for change in &changes {
			match change {
				Change::Status(status) => {
					assert!(status.agents.is_none(), "a status crosses without its agents");
					let agents = kept.take().and_then(|kept| kept.agents);
					kept = Some(FollowStatus { agents, ..(**status).clone() });
				}
				Change::Agents { put, gone } => {
					let status = kept.as_mut().expect("a status before its agents");
					let list = status.agents.get_or_insert_default();
					for agent in put {
						match list.iter_mut().find(|known| known.id == agent.id) {
							Some(known) => *known = agent.clone(),
							None => list.push(agent.clone()),
						}
					}
					list.retain(|agent| !gone.contains(&agent.id));
				}
				Change::AllAgents(all) => kept.as_mut().expect("a status before its agents").agents = Some(all.clone()),
				_ => {}
			}
		}
		assert_eq!(kept.as_ref(), Some(conversation.status()));
		changes.into_iter().filter(|change| matches!(change, Change::Status(_) | Change::Agents { .. } | Change::AllAgents(_))).collect()
	};
	let early = json!({"type": "snapshot", "snapshot": {"entries": [], "reset": true, "hasMore": false, "agentChanges": true, "status": {"sessionId": "a", "agents": [agent("A", "running"), agent("B", "running"), agent("C", "running")]}}});
	app.receive(&mut conversation, early);
	take(&mut conversation);
	app.receive(&mut conversation, status(json!({"agents": [agent("B", "completed")]})));
	let changes = take(&mut conversation);
	assert!(matches!(changes.as_slice(), [Change::Agents { put, gone }] if put.len() == 1 && put[0].id == "B" && gone.is_empty()), "{changes:?}");
	app.receive(&mut conversation, status(json!({"agentsGone": ["A"], "working": true})));
	let changes = take(&mut conversation);
	assert!(matches!(changes.as_slice(), [Change::Status(_), Change::Agents { put, gone }] if put.is_empty() && gone == &["A"]), "{changes:?}");

	// A relay that tells them whole: one changed crosses as one; a status without them keeps them; another order whole.
	let whole = snapshot(vec![], true, false, json!({"sessionId": "a", "agents": [agent("A", "running"), agent("B", "running")]}));
	app.receive(&mut conversation, whole);
	take(&mut conversation);
	app.receive(&mut conversation, status(json!({"agents": [agent("A", "running"), agent("B", "failed")]})));
	assert!(matches!(take(&mut conversation).as_slice(), [Change::Agents { put, .. }] if put.len() == 1));
	app.receive(&mut conversation, status(json!({"title": "Still two"})));
	assert!(matches!(take(&mut conversation).as_slice(), [Change::Status(_)]) && conversation.status().agents.as_ref().is_some_and(|agents| agents.len() == 2));
	app.receive(&mut conversation, status(json!({"agents": [agent("B", "failed"), agent("A", "running")]})));
	assert!(matches!(take(&mut conversation).as_slice(), [Change::AllAgents(all)] if all.len() == 2));
}

/// Frames and answers that come while the copy of another conversation is opened wait for it, in the order they came.
#[test]
fn what_comes_while_a_copy_opens_waits_for_it() {
	let mut app = App::default();
	let mut waiting = Pending::new(id(), "kept for b".into(), vec![]);
	waiting.taken = true;
	app.disk.insert("b".into(), Kept { outbox: vec![waiting], ..Kept::default() }.bytes());
	let mut conversation = Conversation::new(1, Some("a".into()), Found::Nothing);
	conversation.receive(RpcNotification::from_value(snapshot(vec![], true, false, json!({"sessionId": "b"}))).expect("a snapshot"));
	conversation.receive(RpcNotification::from_value(entry(said("e1"))).expect("an entry"));
	assert_eq!(conversation.effects(), [Effect::Open { conversation: "b".into() }]);
	assert!(conversation.entries().is_empty() && conversation.session_id() == Some("a"));
	conversation.opened("b", app.found("b"));
	assert_eq!(conversation.session_id(), Some("b"));
	assert_eq!(texts(&conversation), ["kept for b"]);
	assert_eq!(conversation.entries().iter().map(|entry| entry.id.as_str()).collect::<Vec<_>>(), ["e1"]);
}

// MARK: Numbers (CONTRACT 3c)

/// A message stays, on disk too, until an entry has its number, in whatever words: also when the app ends and opens
/// again before the session writes it down. One already in the conversation is not kept by its repeat. A command goes
/// without a number, and is done with at its answer.
#[test]
fn a_numbered_message_stays_until_its_entry_comes() {
	let (mut app, mut pc) = (App::default(), Pc::knowing_numbers());
	let mut conversation = app.open(7, Some("a"));
	app.follow(&mut conversation, &mut pc);
	let number = app.send(&mut conversation, "fix it");
	app.exchange(&mut conversation, &mut pc);
	assert!(conversation.outbox()[0].taken && pc.prompts[0].submission.as_deref() == Some(number.as_str()));
	assert_eq!(app.kept("a").map(|kept| kept.outbox.iter().map(|message| message.taken).collect::<Vec<_>>()), Some(vec![true]));

	// Opened again: it is still there, waits for the agent, and does not go again.
	let mut conversation = app.open(7, Some("a"));
	app.follow(&mut conversation, &mut pc);
	assert!(conversation.outbox().iter().all(|message| message.taken) && conversation.outbox().len() == 1 && pc.prompts.len() == 1);

	// Written in other words, or shortened: its number tells.
	for frame in pc.writes(0, "Fix it, and run the tests.", "u1") {
		app.receive(&mut conversation, frame);
	}
	assert!(conversation.outbox().is_empty() && conversation.entries().last().is_some_and(|entry| entry.id == "u1"));

	// A repeat of one there already is answered as taken, and not listed: it is not kept.
	pc.written.insert(number.clone());
	conversation.send(number.clone(), "fix it".into(), vec![], false);
	app.run(&mut conversation);
	app.exchange(&mut conversation, &mut pc);
	assert!(conversation.outbox().is_empty());

	app.send(&mut conversation, "/plan");
	app.exchange(&mut conversation, &mut pc);
	assert!(conversation.outbox().is_empty() && pc.prompts.last().is_some_and(|prompt| prompt.submission.is_none()));
}

/// Gone from what the computer took without an entry, a message was taken back at the terminal: it says so, and goes
/// again only when the user says, under the same number.
#[test]
fn a_message_taken_back_at_the_terminal_waits_for_the_user() {
	let (mut app, mut pc) = (App::default(), Pc::knowing_numbers());
	let mut conversation = app.open(7, Some("a"));
	app.follow(&mut conversation, &mut pc);
	let number = app.send(&mut conversation, "look at the logs");
	app.exchange(&mut conversation, &mut pc);
	for frame in pc.takes_back(0) {
		app.receive(&mut conversation, frame);
	}
	let message = &conversation.outbox()[0];
	assert!(message.taken_back && message.problem.as_deref() == Some("Taken back at the terminal.") && !conversation.is_sending());
	assert!(app.kept("a").is_some_and(|kept| kept.outbox[0].taken_back));
	conversation.retry(&number);
	app.run(&mut conversation);
	app.exchange(&mut conversation, &mut pc);
	assert!(pc.prompts.len() == 2 && pc.prompts[1].submission.as_deref() == Some(number.as_str()) && conversation.outbox()[0].taken);
}

/// A withdrawal right after the answer counts: the answer ends the message's way out, so a status that drops it then
/// tells that it was taken back (review of the Swift twin, P1).
#[test]
fn a_withdrawal_right_after_its_answer_counts() {
	let (mut app, mut pc) = (App::default(), Pc::knowing_numbers());
	let mut conversation = app.open(7, Some("a"));
	app.follow(&mut conversation, &mut pc);
	app.send(&mut conversation, "now");
	app.exchange(&mut conversation, &mut pc);
	assert!(app.calls.is_empty() && conversation.is_settled());
	for frame in pc.takes_back(0) {
		app.receive(&mut conversation, frame);
	}
	assert!(conversation.outbox()[0].taken_back);
}

/// After a break, a message neither taken nor in the conversation never arrived: it goes again by itself, under its
/// number, so the computer takes it once. One the computer lists is taken, and does not go again. A command has no
/// number, and the owner decides.
#[test]
fn after_a_break_what_never_arrived_goes_again() {
	let (mut app, mut pc) = (App::default(), Pc::knowing_numbers());
	let mut conversation = app.open(7, Some("a"));
	app.follow(&mut conversation, &mut pc);
	pc.lost = Lost::Message;
	let two = app.send(&mut conversation, "two");
	app.exchange(&mut conversation, &mut pc);
	pc.lost = Lost::Nothing;
	app.breaks(&mut conversation);
	app.follow(&mut conversation, &mut pc);
	assert!(pc.prompts.len() == 2 && pc.prompts[1].submission.as_deref() == Some(two.as_str()));

	pc.lost = Lost::Answer;
	app.send(&mut conversation, "three");
	app.exchange(&mut conversation, &mut pc);
	let mut command = Pending::new(id(), "/compact now".into(), vec![]);
	command.sent = true;
	conversation.outbox.push(command);
	pc.lost = Lost::Nothing;
	app.breaks(&mut conversation);
	app.follow(&mut conversation, &mut pc);
	let three = conversation.outbox().iter().find(|message| message.text == "three").expect("three waits");
	assert!(three.taken && pc.prompts.iter().filter(|prompt| prompt.message == "three").count() == 1);
	let command = conversation.outbox().iter().find(|message| message.text == "/compact now").expect("the command");
	assert!(command.in_doubt && command.problem.as_deref() == Some("It may have run already."));
}

/// What begins with "/" or asks for a skill anywhere goes without a number. A numbered message that an interrupt
/// reached first is answered as cancelled: taken back. A fork keeps what was taken, numbers and all; a new conversation
/// at the terminal leaves it out: taken back.
#[test]
fn cancelled_commands_and_forks() {
	assert!(Pending::new(id(), "/plan".into(), vec![]).is_command() && Pending::new(id(), "use /skill:review".into(), vec![]).is_command());
	assert!(!Pending::new(id(), "a / b".into(), vec![]).is_command());
	let mut app = App::default();
	let mut conversation = app.open(7, Some("a"));
	app.receive(&mut conversation, snapshot(vec![], true, false, json!({"sessionId": "a", "taken": []})));
	let late = app.send(&mut conversation, "too late");
	app.answer(&mut conversation, Ok(json!({"cancelled": true})));
	assert!(conversation.outbox()[0].taken_back);
	conversation.discard(&late);
	let taken = app.send(&mut conversation, "keep going");
	app.receive(&mut conversation, status(json!({"taken": [{"submission": taken, "text": "keep going"}]})));
	app.answer(&mut conversation, ack());
	conversation.send(id(), "not sent yet".into(), vec![], false);
	conversation.set_takes_messages(false);
	app.run(&mut conversation);
	app.receive(&mut conversation, status(json!({"sessionId": "b"})));
	assert!(conversation.session_id() == Some("b") && texts(&conversation) == ["keep going"] && conversation.outbox()[0].taken);
	assert_eq!(app.kept("a").map(|kept| kept.outbox.into_iter().map(|message| message.text).collect::<Vec<_>>()), Some(vec!["not sent yet".to_owned()]));
	app.receive(&mut conversation, status(json!({"sessionId": "c", "taken": []})));
	assert!(conversation.outbox()[0].taken_back);
}

// MARK: An older session

/// In an older session the text decides: the agent's last answer of the turn before does not end a message just taken,
/// one text in the computer's line ends one message only, and pictures count.
#[test]
fn an_older_session_goes_by_the_text() {
	let mut app = App::default();
	let mut conversation = app.open(7, Some("a"));
	app.receive(&mut conversation, snapshot(vec![], true, false, json!({"sessionId": "a"})));
	let taken = |text: &str, pictures: usize| {
		let images = (0..pictures).map(|_| Image { data: vec![1].into(), mime_type: "image/jpeg".into() }).collect();
		let mut message = Pending::new(id(), text.into(), images);
		(message.sent, message.taken) = (true, true);
		message
	};
	conversation.outbox = vec![taken("/template go", 0)];
	app.receive(&mut conversation, entry(said("a0")));
	assert_eq!(conversation.outbox().len(), 1);
	app.receive(&mut conversation, entry(user("u1", "Go, and run the tests.", None)));
	app.receive(&mut conversation, entry(said("a1")));
	assert!(conversation.outbox().is_empty());

	conversation.outbox = vec![taken("continue", 0), taken("continue", 0)];
	app.receive(&mut conversation, status(json!({"steering": ["continue"]})));
	assert_eq!(conversation.outbox().len(), 1);
	app.receive(&mut conversation, status(json!({"steering": ["continue"], "working": true})));
	assert_eq!(conversation.outbox().len(), 1);

	conversation.outbox = vec![taken("see", 1)];
	app.receive(&mut conversation, entry(user("u2", "see", None)));
	assert_eq!(conversation.outbox().len(), 1);
	let with_picture = json!({"type": "message", "id": "u3", "message": {"role": "user", "content": [{"type": "text", "text": "see"}, {"type": "image", "mimeType": "image/jpeg"}]}});
	app.receive(&mut conversation, entry(with_picture));
	assert!(conversation.outbox().is_empty() && conversation.pictures("u3").len() == 1);
}

/// What the computer answers after a break: what came since, or its newest page when it cannot tell; or, asking, from
/// the session's file. A message sent into an older session and lost is found, or the owner decides; never sent twice
/// unasked; nothing is concluded while the computer asks.
#[test]
fn a_message_is_neither_lost_nor_sent_twice_unasked() {
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	let answer = |app: &mut App, conversation: &mut Conversation, session: &str, came: &[&str], left: usize, is_all: bool, asking: bool| {
		let entries: Vec<Value> = came.iter().map(|text| json!({"type": "message", "id": id(), "message": {"role": "user", "content": [{"type": "text", "text": text, "elided": left}]}})).collect();
		let status = if asking { json!({"sessionId": session, "asking": true}) } else { json!({"sessionId": session}) };
		app.receive(conversation, snapshot(entries, !is_all, false, status));
	};
	let breaks = |app: &mut App, conversation: &mut Conversation, text: &str| {
		app.send(conversation, text);
		app.breaks(conversation);
	};
	answer(&mut app, &mut conversation, "a", &[], 0, true, false);
	// The computer tells all of it again while a message is on its way, and no connection was lost.
	app.holds_saves = true;
	let on_its_way = app.send(&mut conversation, "on its way");
	answer(&mut app, &mut conversation, "a", &[], 0, false, false);
	assert!(conversation.outbox()[0].sent && conversation.outbox()[0].problem.is_none());
	app.write_held(&mut conversation);
	app.answer(&mut conversation, Err(Failure::Disconnected));
	conversation.discard(&on_its_way);
	// It arrived; or nothing tells, since this computer may have taken it and write it down later: the owner decides.
	breaks(&mut app, &mut conversation, "one");
	answer(&mut app, &mut conversation, "a", &["one"], 0, true, false);
	assert!(conversation.outbox().is_empty());
	breaks(&mut app, &mut conversation, "two");
	answer(&mut app, &mut conversation, "a", &["something else"], 0, true, false);
	assert!(texts(&conversation) == ["two"] && conversation.outbox()[0].in_doubt && !conversation.outbox()[0].sent);
	let two = conversation.outbox()[0].id.clone();
	conversation.discard(&two);
	// Asking: nothing is concluded until the session answers itself; found in its page then, it arrived.
	breaks(&mut app, &mut conversation, "three");
	answer(&mut app, &mut conversation, "a", &["three"], 0, true, true);
	assert!(conversation.is_asking() && texts(&conversation) == ["three"] && conversation.outbox()[0].sent && conversation.outbox()[0].problem.is_none());
	answer(&mut app, &mut conversation, "a", &[], 0, true, false);
	assert!(!conversation.is_asking() && conversation.outbox().is_empty());
	breaks(&mut app, &mut conversation, "four");
	answer(&mut app, &mut conversation, "a", &[], 0, true, true);
	assert!(conversation.outbox()[0].sent && conversation.outbox()[0].problem.is_none());
	answer(&mut app, &mut conversation, "a", &[], 0, true, false);
	assert!(conversation.outbox()[0].in_doubt);
	let four = conversation.outbox()[0].id.clone();
	conversation.discard(&four);
	// The start alone does not make it the same message; the computer shortens a very long one, and says by how much.
	let quote = "> the same code ".repeat(100);
	breaks(&mut app, &mut conversation, &format!("{quote}second"));
	answer(&mut app, &mut conversation, "a", &[&format!("{quote}first")], 0, false, false);
	assert!(conversation.outbox().len() == 1 && conversation.outbox()[0].in_doubt);
	let first = conversation.outbox()[0].id.clone();
	conversation.discard(&first);
	for (end, kept) in [("second", ""), ("\u{2764}\u{FE0F}", "\u{2764}")] {
		breaks(&mut app, &mut conversation, &format!("{quote}{end}"));
		answer(&mut app, &mut conversation, "a", &[&format!("{quote}{kept}")], end.encode_utf16().count() - kept.encode_utf16().count(), true, false);
		assert!(conversation.outbox().is_empty());
	}
	breaks(&mut app, &mut conversation, "/plan");
	answer(&mut app, &mut conversation, "a", &[], 0, true, false);
	assert!(conversation.outbox().len() == 1 && conversation.outbox()[0].in_doubt);
	let plan = conversation.outbox()[0].id.clone();
	conversation.discard(&plan);
	// A fork goes on from the same entries, and does not get what was written for the first conversation.
	conversation.lost_connection();
	app.send(&mut conversation, "for a");
	answer(&mut app, &mut conversation, "b", &[], 0, true, false);
	assert!(conversation.outbox().is_empty() && conversation.session_id() == Some("b"));
	assert_eq!(app.kept("a").map(|kept| kept.outbox.into_iter().map(|message| message.text).collect::<Vec<_>>()), Some(vec!["for a".to_owned()]));
	answer(&mut app, &mut conversation, "a", &[], 0, false, false);
	assert_eq!(texts(&conversation), ["for a"]);
	app.breaks(&mut conversation);
	// A copy that cannot be read while the phone is locked is not replaced, and comes first once it can be.
	let mut before = Pending::new(id(), "before the lock".into(), vec![]);
	before.sent = true;
	app.disk.insert("c".into(), Kept { outbox: vec![before], ..Kept::default() }.bytes());
	app.unreadable.insert("c".into());
	answer(&mut app, &mut conversation, "c", &[], 0, false, false);
	conversation.lost_connection();
	app.send(&mut conversation, "while locked");
	assert_eq!(app.kept("c").map(|kept| kept.outbox.len()), Some(1));
	app.unreadable.remove("c");
	conversation.unlocked();
	app.run(&mut conversation);
	assert_eq!(texts(&conversation), ["before the lock", "while locked"]);
	assert!(conversation.outbox()[0].sent && conversation.outbox()[0].problem.is_none());
	answer(&mut app, &mut conversation, "c", &[], 0, false, false);
	assert!(conversation.outbox()[0].in_doubt && conversation.outbox()[1].problem.is_none());
	assert_eq!(app.kept("c").map(|kept| kept.outbox.len()), Some(2));
}

// MARK: Asking (CONTRACT 3d) and the gap of a break

/// A busy session answers late: until then its file's page shows, for the eye alone. Nothing is concluded of it, and
/// nothing of it is on disk; once the session answered, everything is as if only that answer had come. So it is also
/// when the connection broke meanwhile, and when the page took the place of what the app had.
#[test]
fn a_busy_sessions_page_shows_before_it_answers() {
	let ids = |conversation: &Conversation| conversation.entries().iter().map(|entry| entry.id.clone()).collect::<Vec<_>>();
	let numbered = |id: &str, number: &str| {
		let mut entry = said(id);
		entry["message"]["submission"] = json!(number);
		entry
	};
	let told = |entries: Vec<Value>, reset: bool, more: bool, status: Value| json!({"type": "snapshot", "snapshot": {"entries": entries, "reset": reset, "hasMore": more, "leaf": "e8", "status": status}});
	for (reset, more) in [(false, false), (true, true)] {
		// One is told at once by the session, one first from the file, and one from the file twice, with a break between.
		let mut ends = Vec::new();
		for way in 0..3 {
			let mut app = App::default();
			let mut conversation = app.open(1, Some("a"));
			app.receive(&mut conversation, snapshot(vec![said("e1"), said("e2")], true, true, json!({"sessionId": "a", "taken": []})));
			let number = app.send(&mut conversation, "waits in line");
			app.receive(&mut conversation, status(json!({"taken": [{"submission": number, "text": "waits in line"}]})));
			app.answer(&mut conversation, ack());
			let copy = app.disk.get("a").cloned();
			// Half a reply was heard: the page has it whole.
			app.receive(&mut conversation, json!({"type": "live", "phase": "start", "text": "half of e"}));
			assert!(conversation.reply().is_some());
			let mut page = vec![said("e5"), said("e6")];
			let page_shown: Vec<&str> = if reset { vec!["e5", "e6"] } else { vec!["e1", "e2", "e5", "e6"] };
			for _ in 0..way {
				app.receive(&mut conversation, snapshot(page.clone(), reset, more, json!({"sessionId": "a", "asking": true, "title": "Busy", "taken": []})));
				assert_eq!(ids(&conversation), page_shown);
				assert!(!conversation.rows().is_empty() && conversation.is_asking() && conversation.reply().is_none());
				// A message of ours the file has shows once; that it came is not concluded, and nothing is on disk.
				app.receive(&mut conversation, entry(numbered("e7", &number)));
				assert!(ids(&conversation).last().map(String::as_str) == Some("e7") && conversation.ours().is_empty());
				app.run(&mut conversation);
				assert!(conversation.outbox().len() == 1 && conversation.outbox()[0].taken && app.disk.get("a") == copy.as_ref());
				if way == 2 {
					conversation.interrupted();
					app.run(&mut conversation);
					assert_eq!(ids(&conversation).last().map(String::as_str), Some("e7"), "it stays in sight");
					assert!(app.disk.get("a") == copy.as_ref());
					conversation.follow();
					app.run(&mut conversation);
					let (call, Command::Follow(follow)) = app.calls.pop_back().expect("a follow") else { panic!("a follow") };
					assert_eq!(follow.after.as_deref(), Some("e2"), "what it knows, not what it shows");
					conversation.answered(call, Ok(Some(json!({"entries": page, "reset": reset, "hasMore": more, "status": {"sessionId": "a", "asking": true}}))));
				}
			}
			// Read with the page where the file told one, else whole: the same in the end.
			let live = json!({"sessionId": "a", "taken": []});
			if way == 0 {
				page.extend([numbered("e7", &number), said("e8")]);
				app.receive(&mut conversation, told(page, reset, more, live));
			} else {
				if way == 2 {
					app.receive(&mut conversation, entry(numbered("e7", &number)));
				}
				app.receive(&mut conversation, told(vec![said("e8")], false, false, live));
			}
			app.run(&mut conversation);
			assert!(conversation.outbox().is_empty(), "its entry came: {:?}", conversation.outbox());
			assert!(conversation.reply().is_none());
			let kept = app.kept("a").expect("a copy");
			let asked: Vec<Command> = app.calls.iter().map(|(_, command)| command.clone()).collect();
			assert_eq!(conversation.rows(), Row::phases(conversation.turns(), false).as_slice());
			assert_eq!(kept.entries, conversation.entries());
			ends.push((ids(&conversation), conversation.has_more(), kept.has_more, kept.leaf, kept.gap, asked));
		}
		assert_eq!(ends[0], ends[1], "reset {reset}");
		assert_eq!(ends[0], ends[2], "reset {reset}, with a break");
	}
}

/// Which conversation the session is in is not known yet: its file's page does not show, so that nothing is written for
/// one and goes to another. And what a save held back does not go out while the computer asks the session again.
#[test]
fn nothing_is_written_for_a_page_or_sent_past_the_question() {
	let mut app = App::default();
	let mut conversation = app.open(1, None);
	app.receive(&mut conversation, snapshot(vec![said("e1")], true, false, json!({"sessionId": "a", "asking": true})));
	assert!(conversation.entries().is_empty() && conversation.session_id().is_none());
	app.receive(&mut conversation, snapshot(vec![said("e1")], true, false, json!({"sessionId": "a", "taken": []})));
	assert!(conversation.entries().len() == 1 && conversation.session_id() == Some("a"));

	app.holds_saves = true;
	app.send(&mut conversation, "held back by its save");
	conversation.interrupted();
	app.run(&mut conversation);
	app.receive(&mut conversation, snapshot(vec![said("e2")], false, false, json!({"sessionId": "a", "asking": true})));
	app.write_held(&mut conversation);
	assert!(app.prompts().is_empty() && conversation.is_asking());
	app.receive(&mut conversation, snapshot(vec![], false, false, json!({"sessionId": "a", "taken": []})));
	app.run(&mut conversation);
	assert_eq!(app.prompts().iter().map(|prompt| prompt.message.as_str()).collect::<Vec<_>>(), ["held back by its save"]);
}

/// While the computer asks the session (an early follow), a page of another conversation is kept unseen: the copy shows, a
/// fork it tells of takes nothing away, nothing is on disk, nothing goes out and no older page is read. The session's own
/// snapshot is read together with that page, once (reviews of the Swift twin, P0 and P1).
#[test]
fn while_the_computer_asks_another_conversation_is_kept_unseen() {
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	app.receive(&mut conversation, snapshot(vec![said("e1")], true, true, json!({"sessionId": "a", "taken": []})));
	let number = app.send(&mut conversation, "waits in line");
	app.receive(&mut conversation, status(json!({"taken": [{"submission": number, "text": "waits in line"}]})));
	app.answer(&mut conversation, ack());
	assert!(conversation.outbox()[0].taken);
	let copy_of_a = app.disk.get("a").cloned();

	// The file's page tells of a fork and of newer entries: kept unseen.
	app.receive(&mut conversation, snapshot(vec![said("e1"), said("e2")], true, false, json!({"sessionId": "b", "asking": true, "title": "Busy"})));
	assert!(conversation.is_asking() && conversation.status().title.as_deref() == Some("Busy"));
	assert!(conversation.is_current() && !conversation.state().shows_now, "the copy shows, not what is now");
	assert!(conversation.entries().iter().map(|entry| entry.id.as_str()).eq(["e1"]) && conversation.session_id() == Some("a"));
	assert!(conversation.outbox()[0].taken && app.disk.get("a") == copy_of_a.as_ref() && !app.disk.contains_key("b"));
	// Meanwhile the file tells more, and a status from it names the fork and a line without our message: kept unseen, and
	// nothing concluded; the title and state show.
	app.receive(&mut conversation, entry(said("e2b")));
	app.receive(&mut conversation, status(json!({"sessionId": "b", "title": "From the file", "asking": true, "taken": []})));
	assert!(conversation.entries().iter().map(|entry| entry.id.as_str()).eq(["e1"]) && conversation.session_id() == Some("a"));
	assert!(conversation.status().title.as_deref() == Some("From the file") && conversation.outbox()[0].taken && !conversation.outbox()[0].taken_back);
	// What is written meanwhile waits; no older page is read.
	app.send(&mut conversation, "written while it asks");
	conversation.load_older(None);
	app.run(&mut conversation);
	assert!(app.calls.is_empty());

	// The session's own snapshot, an increment on that page: the fork keeps the line, number and all.
	app.receive(&mut conversation, snapshot(vec![said("e3")], false, false, json!({"sessionId": "b", "taken": [{"submission": number, "text": "waits in line"}]})));
	assert_eq!(conversation.entries().iter().map(|entry| entry.id.as_str()).collect::<Vec<_>>(), ["e1", "e2", "e2b", "e3"]);
	assert!(conversation.session_id() == Some("b") && conversation.outbox()[0].taken);
	assert!(app.kept("b").is_some_and(|kept| kept.entries.iter().any(|entry| entry.id == "e3")));
	// What waited to be sent stays with the conversation it was written for.
	let kept_a = app.kept("a").expect("a's copy");
	assert!(kept_a.entries.iter().all(|entry| entry.id == "e1") && kept_a.outbox.iter().any(|message| message.text == "written while it asks"));
	assert!(app.prompts().is_empty());
}

/// What shows is what is now once the file told of it while the session is asked: its newer entries, or that there are
/// none. A file that could not be read tells nothing, though it is the same conversation.
#[test]
fn what_shows_is_now_only_where_the_computer_told_it() {
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	app.receive(&mut conversation, snapshot(vec![said("e1")], true, false, json!({"sessionId": "a"})));
	assert!(conversation.state().shows_now);
	for (page, reset, is_now) in [(vec![said("e2")], false, true), (vec![], false, true), (vec![], true, false)] {
		app.breaks(&mut conversation);
		assert!(!conversation.state().shows_now);
		app.receive(&mut conversation, snapshot(page, reset, false, json!({"sessionId": "a", "asking": true})));
		assert_eq!(conversation.state().shows_now, is_now);
	}
	app.receive(&mut conversation, snapshot(vec![], false, false, json!({"sessionId": "a"})));
	assert!(conversation.state().shows_now);
}

/// A break whose history is not read yet holds back only what went out before it: a message sent after it, and taken
/// back at the terminal, is told as taken back at once (review of the Swift twin, P1).
#[test]
fn a_gap_holds_back_only_what_went_out_before_it() {
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	app.receive(&mut conversation, snapshot(vec![said("e1")], true, false, json!({"sessionId": "a", "taken": []})));
	app.receive(&mut conversation, snapshot(vec![said("e9")], true, true, json!({"sessionId": "a", "taken": []})));
	let number = app.send(&mut conversation, "after the break");
	app.receive(&mut conversation, status(json!({"taken": [{"submission": number, "text": "after the break"}]})));
	app.answer(&mut conversation, ack());
	app.receive(&mut conversation, status(json!({"taken": []})));
	assert!(conversation.outbox()[0].taken_back);
}

/// A message listed before a break is written meanwhile, and much work after it, so that the newest page does not
/// reach it: it is not taken back. The pages above are read, by the core, until the entry known before the break; its
/// number is found there. The early page's reset counts for the live increment (reviews of the Swift twin).
#[test]
fn a_gap_is_read_before_anything_is_concluded() {
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	app.receive(&mut conversation, snapshot(vec![said("e1")], true, false, json!({"sessionId": "a", "taken": []})));
	let number = app.send(&mut conversation, "listed");
	app.receive(&mut conversation, status(json!({"taken": [{"submission": number, "text": "listed"}]})));
	app.answer(&mut conversation, ack());
	app.breaks(&mut conversation);
	// Asking: the newest page from the file, reset; then the session's increment.
	app.receive(&mut conversation, snapshot(vec![said("e8")], true, true, json!({"sessionId": "a", "asking": true})));
	app.receive(&mut conversation, snapshot(vec![said("e9")], false, false, json!({"sessionId": "a", "taken": []})));
	assert!(conversation.outbox()[0].taken && conversation.outbox()[0].problem.is_none());
	assert!(app.kept("a").is_some_and(|kept| kept.gap.as_deref() == Some("e1")));
	// The core reads the page above, which has the message's entry and the end of the gap.
	let page = json!({"entries": [said("e1"), user("u1", "listed", Some(&number)), said("e7")], "leafId": null, "hasMore": true});
	let Command::History(_) = app.answer(&mut conversation, Ok(page)) else { panic!("the page above") };
	assert!(conversation.outbox().is_empty() && app.kept("a").is_some_and(|kept| kept.gap.is_none()));
	assert!(app.calls.is_empty());
}

/// A message went out as the line broke and never arrived, and much was written meanwhile: once the pages above tell
/// that it is nowhere, it goes again under its number by itself.
#[test]
fn what_never_arrived_goes_again_once_the_gap_is_read() {
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	app.receive(&mut conversation, snapshot(vec![said("e1")], true, false, json!({"sessionId": "a", "taken": []})));
	let number = app.send(&mut conversation, "lost on the way");
	assert_eq!(app.prompts().len(), 1);
	app.breaks(&mut conversation);
	app.receive(&mut conversation, snapshot(vec![said("e9")], true, true, json!({"sessionId": "a", "taken": []})));
	app.run(&mut conversation);
	assert!(app.prompts().is_empty());
	let page = json!({"entries": [said("e1"), said("e5")], "leafId": null, "hasMore": true});
	let Command::History(_) = app.answer(&mut conversation, Ok(page)) else { panic!("the page above") };
	app.run(&mut conversation);
	assert_eq!(app.prompts().iter().map(|prompt| (prompt.message.as_str(), prompt.submission.as_deref())).collect::<Vec<_>>(), [("lost on the way", Some(number.as_str()))]);
}

// MARK: Changes of a waiting message (CONTRACT 3e)

/// Editing is offered where the session's own `ready` says it takes it: not before, not where it leaves it out, and
/// again only after the next follow's; only our messages, and not while a change of it is open.
#[test]
fn editing_is_offered_where_the_session_says_so() {
	let (mut app, mut pc) = (App::default(), Pc::knowing_numbers());
	let mut conversation = app.open(1, Some("a"));
	app.follow(&mut conversation, &mut pc);
	let ours = app.send(&mut conversation, "ours");
	app.exchange(&mut conversation, &mut pc);
	assert!(!conversation.can_edit(&ours));
	app.receive(&mut conversation, json!({"type": "ready", "supportsEditQueuedMessage": true}));
	assert!(conversation.can_edit(&ours) && !conversation.can_edit("another"));
	assert!(conversation.line().iter().any(|item| item.message.as_deref() == Some(ours.as_str()) && item.editable));
	assert!(conversation.ours().iter().all(|message| message.message.id == ours && message.editable));
	// Only while it stands in the computer's line: one the agent has is out of it, though not written down yet.
	app.receive(&mut conversation, status(json!({"waiting": null})));
	assert!(!conversation.can_edit(&ours) && !conversation.ours()[0].editable);
	app.receive(&mut conversation, status(pc.status()));
	assert!(conversation.can_edit(&ours));
	// Followed again after a break: the session tells anew whether it takes changes.
	conversation.lost_connection();
	conversation.follow();
	app.run(&mut conversation);
	assert!(!conversation.can_edit(&ours));
	app.exchange(&mut conversation, &mut pc);
	app.receive(&mut conversation, json!({"type": "ready"}));
	assert!(!conversation.can_edit(&ours));
}

/// A change is on disk before it goes and stays until its outcome is known. Taken: the message has the new words. The
/// agent had it already, or the computer refused: the words come back, once, from one place, on disk with the number.
/// No answer, and the entry in the old words: it did not take (reviews of the Swift twin, P1).
#[test]
fn a_change_is_kept_until_its_outcome_is_known() {
	let (mut app, mut pc) = (App::default(), Pc { edits: true, ..Pc::knowing_numbers() });
	let mut conversation = app.open(1, Some("a"));
	app.follow(&mut conversation, &mut pc);
	app.receive(&mut conversation, json!({"type": "ready", "supportsEditQueuedMessage": true}));
	conversation.edit("c0", "not ours", "x".into(), None);
	assert_eq!(answers(&mut conversation), [("c0".to_owned(), Outcome::Failed(EditError::NotEditable.to_string()))]);
	let number = app.send(&mut conversation, "old words");
	app.exchange(&mut conversation, &mut pc);

	// Taken: the new words, where it stands.
	app.holds_saves = true;
	conversation.edit(&id(), &number, "new words".into(), None);
	app.run(&mut conversation);
	assert!(app.calls.is_empty() && !conversation.can_edit(&number));
	assert!(Kept::read(&app.held[0].2).is_some_and(|kept| kept.outbox[0].editing.as_ref().is_some_and(|edit| edit.text == "new words")));
	app.write_held(&mut conversation);
	app.exchange(&mut conversation, &mut pc);
	assert!(conversation.outbox()[0].text == "new words" && conversation.outbox()[0].editing.is_none());
	assert_eq!(conversation.line()[0].text, "new words");

	// The agent had it already: the words come back.
	pc.edits = false;
	conversation.edit(&id(), &number, "too late".into(), None);
	app.run(&mut conversation);
	app.exchange(&mut conversation, &mut pc);
	assert_eq!(conversation.edits_not_taken().iter().map(|change| (change.edit.text.as_str(), change.why)).collect::<Vec<_>>(), [("too late", Why::Late)]);
	assert!(app.kept("a").is_some_and(|kept| kept.edits_not_taken[0].submission == number));
	conversation.gave_back(&number);
	app.run(&mut conversation);
	assert!(conversation.edits_not_taken().is_empty() && app.kept("a").is_some_and(|kept| kept.edits_not_taken.is_empty()));

	// Refused: nothing changed, the change ends, and the words come back.
	conversation.edit(&id(), &number, "refused".into(), None);
	app.run(&mut conversation);
	app.answer(&mut conversation, Err(Failure::Refused("no".into())));
	assert!(conversation.outbox()[0].editing.is_none() && conversation.edits_not_taken().len() == 1);
	conversation.gave_back(&number);

	// No answer, and its entry in the old words: it did not take.
	conversation.edit(&id(), &number, "lost".into(), None);
	app.run(&mut conversation);
	pc.lost = Lost::Answer;
	app.breaks(&mut conversation);
	app.receive(&mut conversation, entry(user("u1", "new words", Some(&number))));
	assert!(conversation.outbox().is_empty() && conversation.edits_not_taken()[0].edit.text == "lost");
}

/// A message of ours that waits in line is taken back by its number, never by its words: offered where the session's
/// own `ready` says so; a status that drops it before the answer does not count; taken out, its whole words and
/// pictures come back from the one place words come back from, on disk. The agent had it: its entry comes. The answer
/// lost and the app ended: opened again, it shows as taken back, its words with it.
#[test]
fn a_message_taken_back_by_its_number_goes_back_to_the_field() {
	let (mut app, mut pc) = (App::default(), Pc::knowing_numbers());
	let mut conversation = app.open(1, Some("a"));
	app.follow(&mut conversation, &mut pc);
	let picture = Image { data: vec![7].into(), mime_type: "image/png".into() };
	let number = id();
	conversation.send(number.clone(), "take me back".into(), vec![picture.clone()], false);
	app.run(&mut conversation);
	app.exchange(&mut conversation, &mut pc);
	conversation.take_back("t0", &number);
	assert_eq!(answers(&mut conversation), [("t0".to_owned(), Outcome::Failed(EditError::NotEditable.to_string()))]);
	app.receive(&mut conversation, json!({"type": "ready", "supportsRemoveWaitingMessage": true}));
	assert!(conversation.can_take_back(&number) && conversation.line()[0].can_take_back && !conversation.can_take_back("another"));
	conversation.take_back(&id(), &number);
	app.run(&mut conversation);
	assert!(!conversation.can_take_back(&number) && !conversation.can_edit(&number));
	let (call, command) = app.calls.pop_front().expect("the take back");
	let (frames, answer) = pc.take(&command);
	for frame in frames {
		app.receive(&mut conversation, frame);
	}
	assert!(conversation.outbox()[0].problem.is_none() && !conversation.outbox()[0].taken_back, "a status before the answer tells nothing");
	conversation.answered(call, answer.expect("an answer").map(Some));
	app.run(&mut conversation);
	assert!(conversation.outbox().is_empty());
	let words = &conversation.edits_not_taken()[0];
	assert!(words.submission == number && words.edit.text == "take me back" && words.edit.images.as_deref() == Some(std::slice::from_ref(&picture)));
	assert_eq!(words.why, Why::TakenBack);
	assert!(app.kept("a").is_some_and(|kept| kept.edits_not_taken.len() == 1 && kept.outbox.is_empty()));
	conversation.gave_back(&number);

	// The agent has it already: nothing changes, and its entry comes.
	let late = app.send(&mut conversation, "too late");
	app.exchange(&mut conversation, &mut pc);
	let written = pc.writes(0, "too late", "u1");
	conversation.take_back(&id(), &late);
	app.run(&mut conversation);
	app.exchange(&mut conversation, &mut pc);
	assert!(conversation.outbox()[0].problem.is_none() && conversation.edits_not_taken().is_empty());
	for frame in written {
		app.receive(&mut conversation, frame);
	}
	assert!(conversation.outbox().is_empty());

	// The answer is lost, and the app ends: opened again, the message shows as taken back, its words with it.
	let lost = app.send(&mut conversation, "lost on the way");
	app.exchange(&mut conversation, &mut pc);
	conversation.take_back(&id(), &lost);
	app.run(&mut conversation);
	app.calls.clear();
	pc.line.clear();
	let mut opened = app.open(1, Some("a"));
	app.follow(&mut opened, &mut pc);
	assert!(opened.outbox()[0].taken_back && opened.outbox()[0].text == "lost on the way");
}

/// The line tells each waiting message once, in the agent's order: ours with all their words and their number, the
/// others by a label.
#[test]
fn the_line_shows_each_message_once() {
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	app.receive(&mut conversation, snapshot(vec![], true, false, json!({"sessionId": "a", "taken": []})));
	let long = format!("first line\n{}", "more ".repeat(100));
	let ours = app.send(&mut conversation, &long);
	let waiting = json!([{"text": "from the terminal", "kind": "steering"}, {"text": "first line", "kind": "followUp", "submission": ours}]);
	app.receive(&mut conversation, status(json!({"taken": [{"submission": ours, "text": "first line"}], "waiting": waiting})));
	app.answer(&mut conversation, ack());
	let other = app.send(&mut conversation, "not yet taken");
	let line = conversation.line();
	assert_eq!(line.iter().map(|item| (item.text.as_str(), item.message.as_deref())).collect::<Vec<_>>(), [("from the terminal", None), (long.as_str(), Some(ours.as_str()))]);
	assert_eq!(conversation.ours().iter().map(|ours| ours.message.id.as_str()).collect::<Vec<_>>(), [ours.as_str(), other.as_str()]);
}

/// A session whose own `ready` takes changes and taking back, followed, with a message of ours in its line.
fn changing(pc: &mut Pc, text: &str) -> (App, Conversation, String) {
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	app.follow(&mut conversation, pc);
	app.receive(&mut conversation, json!({"type": "ready", "supportsEditQueuedMessage": true, "supportsRemoveWaitingMessage": true}));
	let number = app.send(&mut conversation, text);
	app.exchange(&mut conversation, pc);
	assert!(conversation.outbox()[0].taken && conversation.can_edit(&number));
	conversation.changes();
	(app, conversation, number)
}

/// Asks for a change and holds its call: the computer makes the change, or not, and its answer waits for the test.
fn held_change(app: &mut App, conversation: &mut Conversation, pc: &mut Pc, number: &str, text: &str) -> (String, u64, Result<Value, Failure>) {
	let change = id();
	conversation.edit(&change, number, text.into(), None);
	app.run(conversation);
	let (call, command) = app.calls.pop_front().expect("the change goes out");
	let (_, answer) = pc.take(&command);
	(change, call, answer.expect("an answer"))
}

/// A change whose answer is lost, of a message then taken back at the terminal: the message shows the new words, and
/// Send Again sends those; the answer that comes after settles nothing again (review of the Swift twin, P0).
#[test]
fn a_changed_message_taken_back_at_the_terminal_goes_again_as_shown() {
	let mut pc = Pc { edits: true, ..Pc::knowing_numbers() };
	let (mut app, mut conversation, number) = changing(&mut pc, "old words");
	let (change, call, answer) = held_change(&mut app, &mut conversation, &mut pc, &number, "new words");
	for frame in pc.takes_back(0) {
		app.receive(&mut conversation, frame);
	}
	let message = &conversation.outbox()[0];
	assert!(message.taken_back && message.text == "new words" && message.editing.is_none() && conversation.edits_not_taken().is_empty());
	conversation.retry(&number);
	app.run(&mut conversation);
	assert!(app.prompts().last().is_some_and(|prompt| prompt.message == "new words" && prompt.submission.as_deref() == Some(number.as_str())));
	conversation.answered(call, answer.map(Some));
	app.run(&mut conversation);
	assert!(conversation.outbox()[0].text == "new words" && conversation.edits_not_taken().is_empty());
	assert!(answers(&mut conversation).contains(&(change, Outcome::Done(true))));
}

/// The entry tells first that a change did not take, and the words are given back; the answer that comes after does not
/// give them again (review of the Swift twin, P0).
#[test]
fn a_change_is_settled_once() {
	let mut pc = Pc::knowing_numbers();
	let (mut app, mut conversation, number) = changing(&mut pc, "old words");
	let (change, call, answer) = held_change(&mut app, &mut conversation, &mut pc, &number, "new words");
	for frame in pc.writes(0, "old words", "u1") {
		app.receive(&mut conversation, frame);
	}
	assert!(conversation.outbox().is_empty() && conversation.edits_not_taken().iter().map(|words| words.submission.as_str()).eq([number.as_str()]));
	conversation.gave_back(&number);
	conversation.answered(call, answer.map(Some));
	app.run(&mut conversation);
	assert!(conversation.edits_not_taken().is_empty());
	assert!(answers(&mut conversation).contains(&(change, Outcome::Done(false))));
}

/// A long message comes into the conversation cut, as the computer sends it: its start and how much was left out. A
/// change that took is not taken for one that did not (review of the Swift twin, P1).
#[test]
fn a_long_change_that_took_is_not_given_back() {
	let mut pc = Pc { edits: true, ..Pc::knowing_numbers() };
	let (mut app, mut conversation, number) = changing(&mut pc, "old words");
	let long = "new words, many of them ".repeat(40);
	let (_, call, answer) = held_change(&mut app, &mut conversation, &mut pc, &number, &long);
	for frame in pc.writes_cut(0, &long, "u1", Some(100)) {
		app.receive(&mut conversation, frame);
	}
	assert!(conversation.outbox().is_empty() && conversation.edits_not_taken().is_empty());
	assert!(app.calls.is_empty(), "nothing to ask: the cut entry tells");
	conversation.answered(call, answer.map(Some));
	assert!(conversation.edits_not_taken().is_empty());
}

/// A long message whose change alters only its last letter comes in cut, where old and new words look the same: the
/// entry tells nothing, and the change is kept, on disk together with the message gone, until its answer tells: here,
/// that the agent had it (review of the Swift twin, P0).
#[test]
fn a_cut_entry_that_cannot_tell_leaves_the_change_to_its_answer() {
	let mut pc = Pc { edits: true, withholds_whole: true, ..Pc::knowing_numbers() };
	let old = format!("{}A", "words of a long message ".repeat(20));
	let new = format!("{}B", &old[..old.len() - 1]);
	let (mut app, mut conversation, number) = changing(&mut pc, &old);
	pc.reading.insert(number.clone());
	let (change, call, answer) = held_change(&mut app, &mut conversation, &mut pc, &number, &new);
	for frame in pc.writes_cut(0, &old, "u1", Some(100)) {
		app.receive(&mut conversation, frame);
	}
	assert!(conversation.outbox().is_empty() && conversation.edits_not_taken().is_empty());
	let kept = app.kept("a").expect("the copy");
	assert!(kept.outbox.is_empty() && kept.edits_unsettled.iter().map(|open| open.edit.text.as_str()).eq([new.as_str()]));
	conversation.answered(call, answer.map(Some));
	app.run(&mut conversation);
	assert!(conversation.edits_not_taken().iter().map(|words| words.edit.text.as_str()).eq([new.as_str()]));
	assert!(app.kept("a").is_some_and(|kept| kept.edits_unsettled.is_empty() && kept.edits_not_taken.len() == 1));
	assert!(answers(&mut conversation).contains(&(change, Outcome::Done(false))));
}

/// The same, with the answer lost: the whole entry tells.
#[test]
fn a_cut_entry_that_cannot_tell_is_asked_for_whole() {
	let mut pc = Pc { edits: true, ..Pc::knowing_numbers() };
	let old = format!("{}A", "words of a long message ".repeat(20));
	let new = format!("{}B", &old[..old.len() - 1]);
	let (mut app, mut conversation, number) = changing(&mut pc, &old);
	pc.reading.insert(number.clone());
	// Its answer is lost.
	let _lost = held_change(&mut app, &mut conversation, &mut pc, &number, &new);
	for frame in pc.writes_cut(0, &old, "u1", Some(100)) {
		app.receive(&mut conversation, frame);
	}
	app.exchange(&mut conversation, &mut pc);
	assert!(conversation.edits_not_taken().iter().map(|words| words.edit.text.as_str()).eq([new.as_str()]));
	assert!(app.kept("a").is_some_and(|kept| kept.edits_unsettled.is_empty()));
}

/// After Send Again under the same number, a newer change is open: the first change's late answer does not settle it
/// (review of the Swift twin, P1).
#[test]
fn a_late_answer_settles_its_own_change_only() {
	let mut pc = Pc { edits: true, ..Pc::knowing_numbers() };
	let (mut app, mut conversation, number) = changing(&mut pc, "old words");
	let (first, first_call, first_answer) = held_change(&mut app, &mut conversation, &mut pc, &number, "first change");
	for frame in pc.takes_back(0) {
		app.receive(&mut conversation, frame);
	}
	conversation.retry(&number);
	app.run(&mut conversation);
	app.exchange(&mut conversation, &mut pc);
	assert!(conversation.outbox()[0].taken);
	let (second, second_call, second_answer) = held_change(&mut app, &mut conversation, &mut pc, &number, "second change");
	conversation.answered(first_call, first_answer.map(Some));
	assert_eq!(conversation.outbox()[0].editing.as_ref().map(|edit| edit.text.as_str()), Some("second change"));
	conversation.answered(second_call, second_answer.map(Some));
	let message = &conversation.outbox()[0];
	assert!(message.text == "second change" && message.editing.is_none() && conversation.edits_not_taken().is_empty());
	assert_eq!(answers(&mut conversation), [(first, Outcome::Done(true)), (second, Outcome::Done(true))]);
}

/// A change whose outcome is still open when the app ends is asked for again once the session answers a follow after
/// the restart, also one that brings nothing new (review of the Swift twin, P0).
#[test]
fn an_open_change_is_asked_for_after_a_restart() {
	let mut pc = Pc { edits: true, withholds_whole: true, ..Pc::knowing_numbers() };
	let old = format!("{}A", "words of a long message ".repeat(20));
	let new = format!("{}B", &old[..old.len() - 1]);
	let (mut app, mut conversation, number) = changing(&mut pc, &old);
	pc.reading.insert(number.clone());
	let _lost = held_change(&mut app, &mut conversation, &mut pc, &number, &new);
	for frame in pc.writes_cut(0, &old, "u1", Some(100)) {
		app.receive(&mut conversation, frame);
	}
	app.exchange(&mut conversation, &mut pc);
	assert!(conversation.edits_not_taken().is_empty());
	drop(conversation);
	app.calls.clear();
	app.lost.clear();
	// The next start: the computer gives whole entries again.
	pc.withholds_whole = false;
	let mut opened = app.open(1, Some("a"));
	app.follow(&mut opened, &mut pc);
	assert!(opened.edits_not_taken().iter().map(|words| words.edit.text.as_str()).eq([new.as_str()]));
}

/// Edit and Take Back each answer the request they were asked under once: at once when they cannot go, and a change
/// that could not be written down neither goes nor gives its words back.
#[test]
fn a_change_that_cannot_go_says_why() {
	let mut pc = Pc { edits: true, ..Pc::knowing_numbers() };
	let (mut app, mut conversation, number) = changing(&mut pc, "old words");
	app.refuses = Some("the disk is full".into());
	let change = id();
	conversation.edit(&change, &number, "new words".into(), None);
	app.run(&mut conversation);
	assert!(app.calls.is_empty() && conversation.outbox()[0].editing.is_none() && conversation.edits_not_taken().is_empty());
	assert!(matches!(answers(&mut conversation).as_slice(), [(request, Outcome::Failed(why))] if *request == change && why.contains("the disk is full")));
	app.refuses = None;
	pc.reading.insert(number.clone());
	app.receive(&mut conversation, status(pc.status()));
	conversation.take_back("t1", &number);
	assert_eq!(answers(&mut conversation), [("t1".to_owned(), Outcome::Failed(EditError::NotEditable.to_string()))]);
}

/// A page above answers every request that came while it was on its way, once; with none to load, a request is
/// answered at once.
#[test]
fn a_page_above_answers_every_request_once() {
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	app.receive(&mut conversation, snapshot(vec![said("e1")], true, true, json!({"sessionId": "a"})));
	conversation.changes();
	conversation.load_older(Some("one".into()));
	conversation.load_older(Some("two".into()));
	app.run(&mut conversation);
	assert_eq!(app.calls.len(), 1);
	app.answer(&mut conversation, Ok(json!({"entries": [said("e0")], "leafId": null, "hasMore": false})));
	assert_eq!(answers(&mut conversation), [("one".to_owned(), Outcome::Done(true)), ("two".to_owned(), Outcome::Done(true))]);
	conversation.load_older(Some("three".into()));
	assert_eq!(answers(&mut conversation), [("three".to_owned(), Outcome::Done(false))]);
}

// MARK: Keeping

/// A session that does not know its conversation yet sends nothing: what is written is noted by its process and
/// folder, and goes once the conversation is known, noted under it; the note goes once that is on disk.
#[test]
fn a_message_to_a_starting_session_waits_until_it_can_be_noted() {
	let mut app = App::default();
	let mut conversation = app.open(9, None);
	conversation.folder = Some("/work".into());
	app.receive(&mut conversation, snapshot(vec![], true, false, json!({})));
	app.send(&mut conversation, "early words");
	assert!(app.calls.is_empty() && conversation.outbox()[0].waits == Some(Waits::Starting));
	let note = app.notes.get(&9).and_then(|bytes| Note::read(bytes)).expect("a note");
	assert!(note.folder.as_deref() == Some("/work") && note.text() == "early words");
	app.receive(&mut conversation, status(json!({"sessionId": "s"})));
	assert!(app.kept("s").is_some_and(|kept| kept.outbox.len() == 1) && !app.notes.contains_key(&9));
	assert_eq!(app.prompts().iter().map(|prompt| prompt.message.as_str()).collect::<Vec<_>>(), ["early words"]);
}

/// What was written before a restart in a session that did not know its conversation comes back as a draft, never
/// sent by itself; its note stays until the draft is sent or let go.
#[test]
fn what_was_written_before_a_restart_is_a_draft() {
	let mut app = App::default();
	let mut conversation = app.open(9, Some("s"));
	let note = Note { pid: 9, folder: Some("/work".into()), messages: vec![Pending::new(id(), "draft".into(), vec![])] };
	app.notes.insert(9, note.bytes());
	conversation.restore(note);
	assert_eq!(conversation.held_messages(), 1);
	assert_eq!(conversation.take_draft().map(|(text, _)| text), Some("draft".to_owned()));
	app.receive(&mut conversation, snapshot(vec![], true, false, json!({"sessionId": "s"})));
	assert!(app.calls.is_empty() && app.notes.contains_key(&9));
	conversation.send(id(), "draft, and more".into(), vec![], true);
	app.run(&mut conversation);
	assert!(!app.notes.contains_key(&9) && conversation.held_messages() == 0);
	let mut other = app.open(8, Some("t"));
	other.restore(Note { pid: 8, folder: None, messages: vec![Pending::new(id(), "let go".into(), vec![])] });
	app.notes.insert(8, vec![]);
	other.take_draft();
	other.settle_draft();
	app.run(&mut other);
	assert!(!app.notes.contains_key(&8));
}

/// A message that could not be written down does not go out, and says why; it is tried again in a while.
#[test]
fn what_cannot_be_written_down_is_not_sent() {
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	app.receive(&mut conversation, snapshot(vec![], true, false, json!({"sessionId": "a"})));
	app.refuses = Some("the folder takes nothing".into());
	app.send(&mut conversation, "kept?");
	assert!(app.calls.is_empty() && !conversation.outbox()[0].sent);
	assert!(conversation.unkept().is_some_and(|why| why.contains("the folder takes nothing")));
	let (wake, after_ms) = *app.wakes.last().expect("a try later");
	assert_eq!(after_ms, 5_000);
	app.refuses = None;
	conversation.woke(wake);
	app.run(&mut conversation);
	assert_eq!(app.prompts().len(), 1);
}

// MARK: Following

/// A follow refused, or answered and closed, is not asked for again at once: each next one waits twice as long, up to
/// half a minute, until the session tells something of itself; its `ready` tells nothing. One the connection could not
/// send ("not now") sets no wait: the next goes at once.
#[test]
fn a_follow_that_keeps_closing_waits() {
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	conversation.follow();
	app.run(&mut conversation);
	app.answer(&mut conversation, Err(Failure::Disconnected));
	assert!(app.wakes.is_empty());
	conversation.follow();
	app.run(&mut conversation);
	app.answer(&mut conversation, Err(Failure::Refused("not now".into())));
	assert_eq!(app.wakes.last().map(|(_, after)| *after), Some(2_000));
	conversation.follow();
	app.run(&mut conversation);
	assert!(app.calls.is_empty());
	let (wake, _) = *app.wakes.last().expect("a wake");
	conversation.woke(wake);
	app.run(&mut conversation);
	let Command::Follow(follow) = app.answer(&mut conversation, Ok(json!({"entries": [], "reset": true, "hasMore": false, "status": {"sessionId": "a"}}))) else { panic!("a follow") };
	assert_eq!(follow.early, Some(true));
	// The computer closes it right after answering, as the hub tells.
	conversation.interrupted();
	conversation.refused();
	app.run(&mut conversation);
	assert_eq!(app.wakes.last().map(|(_, after)| *after), Some(4_000));
	// Followed again once the wait is over. Its `ready` comes with every answer, and tells nothing: closed again, the
	// next waits longer still.
	let answered_and_closed = |app: &mut App, conversation: &mut Conversation, told: Option<Value>| {
		let (wake, _) = *app.wakes.last().expect("a wake");
		conversation.woke(wake);
		app.run(conversation);
		app.answer(conversation, Ok(json!({"entries": [], "reset": true, "hasMore": false, "status": {"sessionId": "a"}})));
		app.receive(conversation, json!({"type": "ready", "supportsEditQueuedMessage": true}));
		if let Some(told) = told {
			app.receive(conversation, told);
		}
		conversation.interrupted();
		conversation.refused();
		app.run(conversation);
		app.wakes.last().map(|(_, after)| *after)
	};
	assert_eq!(answered_and_closed(&mut app, &mut conversation, None), Some(8_000));
	// The session tells something of itself after the answer: the follow took, and the wait starts over.
	assert_eq!(answered_and_closed(&mut app, &mut conversation, Some(status(json!({"working": true})))), Some(2_000));
}

/// The app may close a session that is settled: never while a request of its own waits for an answer, which would then
/// never come. A change of a message the computer took holds it open, from its save to its answer (review, P0).
#[test]
fn a_change_on_its_way_keeps_the_session_open() {
	let mut pc = Pc { edits: true, ..Pc::knowing_numbers() };
	let (mut app, mut conversation, number) = changing(&mut pc, "old words");
	assert!(conversation.is_settled(), "a message the computer took is settled");
	app.holds_saves = true;
	conversation.edit(&id(), &number, "new words".into(), None);
	app.run(&mut conversation);
	assert!(!conversation.is_settled(), "the change waits for its save");
	app.write_held(&mut conversation);
	assert!(!conversation.is_settled(), "the change waits for its answer");
	app.exchange(&mut conversation, &mut pc);
	assert!(conversation.is_settled() && conversation.outbox()[0].text == "new words");
	app.receive(&mut conversation, snapshot(vec![said("e1")], true, true, pc.status()));
	conversation.load_older(Some("page".into()));
	app.run(&mut conversation);
	assert!(!conversation.is_settled(), "a page on its way");
}

/// A change saved after the computer stopped following its session does not go, where nothing would answer it: it is
/// answered once, as lost, and its words come back (review, P1).
#[test]
fn a_change_saved_after_the_session_closed_does_not_go() {
	let mut pc = Pc { edits: true, ..Pc::knowing_numbers() };
	let (mut app, mut conversation, number) = changing(&mut pc, "old words");
	app.holds_saves = true;
	let change = id();
	conversation.edit(&change, &number, "new words".into(), None);
	app.run(&mut conversation);
	conversation.interrupted();
	app.write_held(&mut conversation);
	assert!(app.calls.is_empty(), "nothing goes to a session not followed");
	assert_eq!(answers(&mut conversation), [(change, Outcome::Failed("The connection was lost.".into()))]);
	assert!(conversation.outbox()[0].editing.is_none() && conversation.outbox()[0].text == "old words");
	assert_eq!(conversation.edits_not_taken().iter().map(|change| change.edit.text.as_str()).collect::<Vec<_>>(), ["new words"]);
	assert!(conversation.is_settled());
}

/// What the agent thinks about stands before its thinking: a message it has, though the conversation does not show it yet,
/// and not one that waits in the line until it is done.
#[test]
fn the_agent_thinks_about_the_messages_it_has() {
	let mut pc = Pc { edits: true, entries: vec![user("u1", "how are you", None), said("e1")], ..Pc::knowing_numbers() };
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	app.follow(&mut conversation, &mut pc);
	app.receive(&mut conversation, json!({"type": "ready", "supportsEditQueuedMessage": true, "supportsRemoveWaitingMessage": true}));
	let thinks = |conversation: &Conversation| (conversation.state().is_thinking, conversation.state().with_agent);
	assert_eq!(thinks(&conversation), (false, vec![]));

	// The last answer is whole, so an agent that starts to work does so for the message on its way.
	let first = app.send(&mut conversation, "testing 123");
	app.receive(&mut conversation, status(json!({"working": true})));
	assert_eq!(thinks(&conversation), (true, vec![first.clone()]));
	app.exchange(&mut conversation, &mut pc);
	assert_eq!(thinks(&conversation), (true, vec![]), "it stands in the line");
	pc.reading.insert(first.clone());
	app.receive(&mut conversation, status(pc.status()));
	assert_eq!(thinks(&conversation), (true, vec![first.clone()]), "the agent has it");

	// Another waits behind it, and the first gets its place in the conversation.
	let second = app.send(&mut conversation, "and then this");
	app.exchange(&mut conversation, &mut pc);
	assert_eq!(thinks(&conversation), (true, vec![first.clone()]));
	app.receive(&mut conversation, entry(user("u2", "testing 123", Some(&first))));
	assert_eq!(thinks(&conversation), (true, vec![]), "only {second} is on its way, and it waits");

	// A step runs: it does that, and thinks again once its result is there.
	app.receive(&mut conversation, entry(json!({"type": "message", "id": "a1", "message": {"role": "assistant", "content": [{"type": "toolCall", "id": "c1", "name": "bash", "arguments": {}}]}})));
	assert!(!thinks(&conversation).0);
	app.receive(&mut conversation, entry(json!({"type": "message", "id": "r1", "message": {"role": "toolResult", "toolCallId": "c1", "toolName": "bash", "content": [{"type": "text", "text": "done"}]}})));
	assert_eq!(thinks(&conversation), (true, vec![]));
}

/// A message in the computer's line that the conversation has already is not in the line: the computer tells that it
/// waits no more a moment after its entry, and the views know it for one that is shown.
#[test]
fn the_line_leaves_out_what_the_conversation_has() {
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	let waiting = json!({"waiting": [{"submission": "n1", "text": "from the terminal", "kind": "steering"}, {"submission": "n2", "text": "after it", "kind": "followUp"}]});
	app.receive(&mut conversation, snapshot(vec![said("e1")], true, false, json!({"sessionId": "a"})));
	app.receive(&mut conversation, status(waiting));
	assert_eq!(conversation.line().len(), 2);
	conversation.changes();
	app.receive(&mut conversation, entry(user("u1", "from the terminal", Some("n1"))));
	assert_eq!(conversation.line().iter().map(|item| item.text.as_str()).collect::<Vec<_>>(), ["after it"]);
	let changes = conversation.changes();
	assert!(changes.iter().any(|change| matches!(change, Change::Waiting { line, had, .. } if line.len() == 1 && had == &["n1".to_owned()])));
}

/// A message marked sent to be written down so did not go when the session stopped being followed before it was on
/// disk: followed again, it goes as one never sent, and is not doubted as one that may have arrived.
#[test]
fn a_message_written_down_as_its_session_is_let_go_did_not_go() {
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	app.receive(&mut conversation, snapshot(vec![said("e1")], true, false, json!({"sessionId": "a"})));
	conversation.set_takes_messages(true);
	app.holds_saves = true;
	app.send(&mut conversation, "one");
	conversation.lost_connection();
	app.write_held(&mut conversation);
	assert!(app.calls.is_empty(), "nothing goes to a session not followed");
	assert!(!conversation.outbox()[0].sent && conversation.outbox()[0].problem.is_none());
	app.receive(&mut conversation, snapshot(vec![said("e1")], true, false, json!({"sessionId": "a"})));
	assert!(conversation.outbox()[0].problem.is_none(), "not doubted: {:?}", conversation.outbox()[0].problem);
	let (_, command) = app.calls.pop_front().expect("it goes once followed again");
	assert!(matches!(command, Command::Prompt(prompt) if prompt.message == "one"));
}

/// The app lets go of a session while the answer to its follow is on its way to the core: nobody hears the session any
/// more, so the answer does not make it current. Opened again, it is followed.
#[test]
fn an_answer_that_comes_after_the_session_was_let_go_makes_it_not_current() {
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	conversation.follow();
	app.run(&mut conversation);
	let (late, _) = app.calls.pop_front().expect("a follow");
	conversation.lost_connection();
	conversation.goes_on(1);
	conversation.follow();
	app.run(&mut conversation);
	let page = |text: &str| json!({"entries": [said(text)], "reset": true, "hasMore": false, "status": {"sessionId": "a"}});
	conversation.answered(late, Ok(Some(page("old"))));
	app.run(&mut conversation);
	assert!(!conversation.is_current() && conversation.is_following());
	app.answer(&mut conversation, Ok(page("new")));
	assert!(conversation.is_current() && conversation.entries().last().is_some_and(|entry| entry.id == "new"));
}

/// A follow is asked of a session only when it is not current: the app asks whenever its list or its connection may
/// have changed that, also before the loss of a connection reached the core, which decides in its turn (review, P1).
#[test]
fn a_follow_is_asked_only_of_a_session_not_current() {
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	app.receive(&mut conversation, snapshot(vec![said("e1")], true, false, json!({"sessionId": "a"})));
	conversation.follow();
	app.run(&mut conversation);
	assert!(app.calls.is_empty(), "current: nothing is asked");
	conversation.lost_connection();
	conversation.follow();
	app.run(&mut conversation);
	assert!(matches!(app.calls.pop_front(), Some((_, Command::Follow(_)))));
}

/// While the computer asks the session, a copy unlocked meanwhile concludes nothing of what went out: the session's
/// own snapshot does (review, P1).
#[test]
fn a_copy_unlocked_while_the_computer_asks_concludes_nothing() {
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	app.receive(&mut conversation, snapshot(vec![said("e1")], true, false, json!({"sessionId": "a", "taken": []})));
	let number = app.send(&mut conversation, "waits in line");
	app.receive(&mut conversation, status(json!({"taken": [{"submission": number, "text": "waits in line"}]})));
	app.answer(&mut conversation, ack());
	// The phone locks; the copy cannot be read when the session opens again, early, from its file.
	app.unreadable.insert("a".into());
	let mut opened = app.open(1, Some("a"));
	app.receive(&mut opened, snapshot(vec![said("e1")], true, false, json!({"sessionId": "a", "asking": true, "taken": []})));
	app.unreadable.clear();
	opened.unlocked();
	app.run(&mut opened);
	assert!(opened.outbox()[0].taken && !opened.outbox()[0].taken_back, "nothing concluded while asking");
	// The session's own snapshot tells: still taken.
	app.receive(&mut opened, snapshot(vec![], false, false, json!({"sessionId": "a", "taken": [{"submission": number, "text": "waits in line"}]})));
	assert!(opened.outbox()[0].taken && !opened.outbox()[0].taken_back);
}

/// A tool's output shows while it runs; its result's entry, or a new page of the conversation, takes it away, and that
/// is told (review, P1).
#[test]
fn a_tool_that_ended_is_told_gone() {
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	app.receive(&mut conversation, snapshot(vec![], true, false, json!({"sessionId": "a"})));
	app.receive(&mut conversation, json!({"type": "tool", "toolCallId": "c1", "output": "half"}));
	app.receive(&mut conversation, json!({"type": "tool", "toolCallId": "c2", "output": "more"}));
	conversation.changes();
	let result = json!({"type": "message", "id": "r1", "message": {"role": "toolResult", "toolCallId": "c1", "toolName": "bash", "content": [{"type": "text", "text": "done"}]}});
	app.receive(&mut conversation, entry(result));
	assert!(conversation.changes().contains(&Change::ToolsGone(vec!["c1".into()])));
	app.receive(&mut conversation, snapshot(vec![], true, false, json!({"sessionId": "a"})));
	assert!(conversation.changes().contains(&Change::ToolsGone(vec!["c2".into()])) && conversation.tools().is_empty());
}

/// A session the app let go and opens again goes on as it was left: in its new process, and followed at once, whatever
/// the last follows were refused.
#[test]
fn a_session_opened_again_goes_on_at_once() {
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	app.receive(&mut conversation, snapshot(vec![said("e1")], true, false, json!({"sessionId": "a"})));
	conversation.interrupted();
	conversation.follow();
	app.run(&mut conversation);
	app.answer(&mut conversation, Err(Failure::Refused("busy".into())));
	conversation.set_ended(true);
	conversation.lost_connection();
	conversation.goes_on(9);
	conversation.follow();
	app.run(&mut conversation);
	let Some((_, Command::Follow(follow))) = app.calls.front() else { panic!("a follow at once") };
	assert!(conversation.pid == 9 && !conversation.has_ended() && follow.after.as_deref() == Some("e1"));
}

// MARK: The app ends at each step

/// What the session did with what it took while the app was away.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Away {
	Nothing,
	Wrote,
	/// The owner took it back at the terminal.
	TookBack,
}

/// The app ends at each step of a message's way and opens again, with a session that knows numbers and an older one;
/// the session may write down what it took, or the owner take it back at the terminal. One entry, or a question to the
/// owner, never two, never none; and nothing the owner took back.
#[test]
fn a_message_ends_as_one_entry_or_a_question() {
	const TEXT: &str = "the message";
	for numbers in [true, false] {
		for step in 0..5 {
			for away in [Away::Nothing, Away::Wrote, Away::TookBack] {
				let mut app = App::default();
				let mut pc = Pc { numbers, ..Pc::default() };
				pc.entries = vec![said("before")];
				let mut conversation = app.open(1, Some("a"));
				app.follow(&mut conversation, &mut pc);
				// Its way, as far as `step`: kept; marked sent; taken; answered; written down. What is on disk is what the
				// app wrote before it ended.
				app.holds_saves = true;
				conversation.send(id(), TEXT.into(), vec![], false);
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
						let (frames, answer) = pc.take(&command);
						for frame in frames {
							app.receive(&mut conversation, frame);
						}
						if step >= 3 {
							conversation.answered(call, answer.expect("answered").map(Some));
							app.run(&mut conversation);
						}
						if step >= 4 {
							for frame in pc.writes(0, TEXT, "u1") {
								app.receive(&mut conversation, frame);
							}
						}
					}
				}
				drop(conversation);
				app.calls.clear();
				match away {
					Away::Nothing => {}
					Away::Wrote if !pc.line.is_empty() => {
						pc.writes(0, TEXT, "u1");
					}
					Away::Wrote => {}
					Away::TookBack => pc.line.clear(),
				}
				pc.entries.push(said("much later"));
				// Opened again: the follow, then what goes out, until nothing more does; the session goes on.
				let mut opened = app.open(1, Some("a"));
				app.follow(&mut opened, &mut pc);
				app.exchange(&mut opened, &mut pc);
				while !pc.line.is_empty() {
					for frame in pc.writes(0, TEXT, &id()) {
						app.receive(&mut opened, frame);
					}
				}
				app.receive(&mut opened, entry(said("answer")));
				let entries = pc.entries.iter().filter(|entry| entry["message"]["content"][0]["text"] == TEXT).count();
				let asked = opened.outbox().iter().any(|message| message.text == TEXT && message.asks());
				let waits = opened.outbox().iter().any(|message| message.text == TEXT && !message.asks());
				let case = format!("numbers {numbers}, ended after step {step}, away {away:?}");
				assert!(entries <= 1, "two entries: {case}");
				if away == Away::TookBack && (2..4).contains(&step) {
					// The owner's choice holds: nothing goes in again. Where numbers tell it, the owner hears of it; an older
					// session cannot tell, and what it took stays shown as taken (CONTRACT 3c).
					assert!(entries == 0 && (asked || !numbers && waits), "{entries} entries, asked {asked}, waits {waits}: {case}");
				} else {
					assert!(!waits && (entries == 1 || asked), "{entries} entries, asked {asked}, waits {waits}: {case}");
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
	app.receive(&mut conversation, snapshot(vec![], true, false, json!({"sessionId": "a"})));
	app.holds_saves = true;
	app.send(&mut conversation, "first");
	app.send(&mut conversation, "second");
	app.receive(&mut conversation, snapshot(vec![], false, false, json!({"sessionId": "a"})));
	assert!(conversation.outbox()[0].sent && conversation.outbox()[0].problem.is_none() && !conversation.outbox()[1].sent);
	app.write_held(&mut conversation);
	assert_eq!(app.calls.len(), 1);
	let Command::Prompt(first) = app.answer(&mut conversation, ack()) else { panic!("a prompt") };
	let Command::Prompt(second) = app.answer(&mut conversation, ack()) else { panic!("a prompt") };
	assert_eq!((first.message.as_str(), second.message.as_str()), ("first", "second"));
}

/// A session that only reads takes no messages: they wait until it takes them, rather than be refused for good.
#[test]
fn a_message_waits_for_a_session_that_takes_it() {
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	conversation.set_takes_messages(false);
	app.receive(&mut conversation, snapshot(vec![], true, false, json!({"sessionId": "a"})));
	app.send(&mut conversation, "later");
	assert!(app.calls.is_empty() && conversation.is_sending());
	conversation.set_takes_messages(true);
	app.run(&mut conversation);
	assert_eq!(app.prompts().len(), 1);
}

/// A draft written for one conversation is not sent to the one the terminal goes on with.
#[test]
fn what_is_written_goes_only_where_it_was_written_for() {
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	app.receive(&mut conversation, snapshot(vec![], true, false, json!({"sessionId": "a"})));
	let written_for = crate::drafts::key(conversation.session_id(), conversation.pid);
	app.receive(&mut conversation, snapshot(vec![], true, false, json!({"sessionId": "b"})));
	assert!(conversation.send_for(&written_for, id(), "for a".into(), vec![], false).is_err());
	assert!(conversation.outbox().is_empty());
	assert!(conversation.send_for("b", id(), "for b".into(), vec![], false).is_ok());
	assert_eq!(texts(&conversation), ["for b"]);
}

// MARK: Rows

/// The rows the apps show are the Mac's rule over the turns, whatever came how: a snapshot, entries one by one, an entry
/// written again, the work starting and stopping, a page above. Each change of them is told from the first row that is
/// not as it was, a phase that is the same phase still from its first item that changed: the rows above it are those
/// there were, and the app that puts the told rows and items in place has the rows.
#[test]
fn the_rows_are_told_from_the_first_that_changed() {
	let all: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/reading/conversation.json")).expect("the fixture")).expect("entries");
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	let mut shown: Vec<Row> = Vec::new();
	let mut items_told = 0;
	let mut check = |conversation: &mut Conversation, working: bool| {
		for change in conversation.changes() {
			match &change {
				Change::Rows { from, .. } => {
					let above = (*from).min(shown.len());
					assert!(shown[..above] == conversation.rows()[..above], "a row above {from} changed");
				}
				Change::Items { row, from, items, .. } => {
					assert!(shown[..*row] == conversation.rows()[..*row], "a row above {row} changed");
					let Row::Work { items: all, .. } = &shown[*row] else { panic!("items of a phase, at {row}") };
					assert!(*from > 0 || all.is_empty() || items.first() != all.first(), "told from the first item that changed");
					items_told += 1;
				}
				_ => {}
			}
			let tally = if let Change::Items { row, tally, .. } = &change { Some((*row, tally.clone())) } else { None };
			take_rows(&mut shown, vec![change]);
			if let Some((row, tally)) = tally {
				let Row::Work { items, .. } = &shown[row] else { panic!("items of a phase, at {row}") };
				assert_eq!(tally, Tally::of(items));
			}
		}
		let entries: Vec<Entry> = conversation.entries().to_vec();
		assert_eq!(conversation.rows(), Row::phases(&Turn::turns(&entries), working).as_slice());
		assert_eq!(shown, conversation.rows());
	};
	// A page of the later half first, then the earlier half above it.
	let half = all.len() / 2;
	app.receive(&mut conversation, snapshot(all[half..half + 4].to_vec(), true, true, json!({"sessionId": "a"})));
	check(&mut conversation, false);
	for entry_json in &all[half + 4..] {
		app.receive(&mut conversation, entry(entry_json.clone()));
		check(&mut conversation, false);
	}
	// It works: the last turn's thoughts are the newest, and all it says shows; then it stops.
	app.receive(&mut conversation, status(json!({"working": true})));
	check(&mut conversation, true);
	app.receive(&mut conversation, status(json!({"working": false})));
	check(&mut conversation, false);
	// An entry written again, in place.
	let mut again = all[all.len() - 2].clone();
	again["message"]["content"] = json!([{"type": "text", "text": "Said otherwise."}]);
	app.receive(&mut conversation, entry(again));
	check(&mut conversation, false);
	let page = json!({"entries": all[..half].to_vec(), "hasMore": false, "leafId": null});
	conversation.load_older(Some("page".into()));
	app.run(&mut conversation);
	app.answer(&mut conversation, Ok(page));
	check(&mut conversation, false);
	assert_eq!(conversation.entries().len(), all.len(), "the page above came");
	assert!(items_told > 0, "a phase that grew was told by its items");
}

/// What the app holds of the rows after it took the told changes in, as the apps do: rows from the first told on, a
/// phase from its first told item on.
fn take_rows(shown: &mut Vec<Row>, changes: Vec<Change>) {
	for change in changes {
		match change {
			Change::Rows { from, rows } => {
				shown.truncate(from);
				shown.extend(rows);
			}
			Change::Items { row, from, items, .. } => {
				let Row::Work { items: all, .. } = &mut shown[row] else { panic!("items of a phase, at {row}") };
				all.truncate(from);
				all.extend(items);
			}
			_ => {}
		}
	}
}

/// The last turn's rows are those of a running turn while the session works. A message sent while it works begins a
/// turn after it: the turn that was last is listed as one that ran, at once and after the work stops.
#[test]
fn the_turn_that_was_last_is_listed_again() {
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	let thought = |id: &str| json!({"type": "message", "id": id, "message": {"role": "assistant", "content": [{"type": "thinking", "thinking": "weighing it"}, {"type": "toolCall", "id": format!("c{id}"), "name": "bash", "arguments": {"command": "ls"}}]}});
	let mut shown = Vec::new();
	let mut check = |conversation: &mut Conversation, working: bool, what: &str| {
		take_rows(&mut shown, conversation.changes());
		let fresh = Row::phases(&Turn::turns(conversation.entries()), working);
		assert_eq!(conversation.rows(), fresh.as_slice(), "{what}: the rows");
		assert_eq!(shown, fresh, "{what}: the rows as told");
	};
	app.receive(&mut conversation, snapshot(vec![user("u1", "one", None), thought("a1")], true, false, json!({"sessionId": "a", "working": true})));
	check(&mut conversation, true, "running");
	app.receive(&mut conversation, entry(user("u2", "and this", None)));
	check(&mut conversation, true, "a message while it works");
	app.receive(&mut conversation, entry(thought("a2")));
	check(&mut conversation, true, "the next turn runs");
	app.receive(&mut conversation, status(json!({"sessionId": "a", "working": false})));
	check(&mut conversation, false, "stopped");
}

/// Turns told several times before the app is told are told once, as they are now: a snapshot of two turns, a third,
/// then a snapshot of one.
#[test]
fn turns_are_told_once_as_they_are_now() {
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	app.receive(&mut conversation, snapshot(vec![user("u1", "one", None), said("a1"), user("u2", "two", None)], true, false, json!({"sessionId": "a"})));
	app.receive(&mut conversation, entry(user("u3", "three", None)));
	app.receive(&mut conversation, snapshot(vec![user("u1", "one", None)], true, false, json!({"sessionId": "a"})));
	let told: Vec<(usize, usize)> = conversation.changes().into_iter().filter_map(|change| if let Change::Turns { from, turns } = change { Some((from, turns.len())) } else { None }).collect();
	assert_eq!(told, [(0, 1)]);
}

/// Opened from its kept copy, a conversation has the turns and rows of what it kept at once, and tells them anew only
/// from where they change.
#[test]
fn a_kept_copy_opens_with_its_rows() {
	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	app.receive(&mut conversation, snapshot(vec![user("u1", "hello", None), said("e1"), said("e2")], true, false, json!({"sessionId": "a"})));
	app.run(&mut conversation);
	let mut again = app.open(1, Some("a"));
	assert_eq!(again.entries().len(), 3, "kept");
	assert_eq!(again.rows(), Row::phases(&Turn::turns(again.entries()), false).as_slice());
	assert_eq!(again.turns().len(), 1);
	assert!(again.changes().iter().all(|change| !matches!(change, Change::Rows { .. } | Change::Turns { .. })), "read at once, not told");
	app.receive(&mut again, entry(said("e3")));
	let told: Vec<usize> = again.changes().into_iter().filter_map(|change| if let Change::Rows { from, .. } = change { Some(from) } else { None }).collect();
	assert_eq!(told, [3], "only the new row");
}

/// Hours of steps between two words come as one entry each: the list shows them as it shows the steps themselves, and
/// opening one puts the steps in its place, the last of them first where there are many.
#[test]
fn steps_kept_back_read_as_the_steps_do_and_open_to_them() {
	let call = |n: usize, tool: &str, arguments: Value| {
		json!({"type": "message", "id": format!("c{n}"), "timestamp": format!("2026-12-31T05:{:02}:{:02}.000Z", n / 60, n % 60), "message": {"role": "assistant", "cost": 0.25,
			"content": [{"type": "thinking", "thinking": "Next"}, {"type": "toolCall", "id": format!("k{n}"), "name": tool, "arguments": arguments}]}})
	};
	let result = |n: usize, failed: bool, details: Value| {
		json!({"type": "message", "id": format!("r{n}"), "timestamp": format!("2026-12-31T05:{:02}:{:02}.500Z", n / 60, n % 60),
			"message": {"role": "toolResult", "toolCallId": format!("k{n}"), "toolName": "x", "isError": failed, "content": [], "details": details}})
	};
	let steps = |range: std::ops::Range<usize>| {
		range.flat_map(|n| match n % 5 {
			0 => [call(n, "edit", json!({"path": format!("/x/{}.rs", n % 3)})), result(n, false, json!({"changes": [{"path": format!("/x/{}.rs", n % 3), "diff": "+1|a", "added": 1, "removed": 2}]}))],
			1 => [call(n, "wait", json!({})), result(n, false, json!({}))],
			_ => [call(n, "bash", json!({"command": "ls"})), result(n, n % 7 == 0, json!({"ms": 400}))],
		})
	};
	let prompt = |id: &str| json!({"type": "message", "id": id, "timestamp": "2026-12-31T05:00:00.000Z", "message": {"role": "user", "content": [{"type": "text", "text": "Go on"}]}});
	let text = |id: &str| json!({"type": "message", "id": id, "timestamp": "2026-12-31T05:59:00.000Z", "message": {"role": "assistant", "content": [{"type": "text", "text": "Here is what I found."}]}});
	let question = [call(900, "ask", json!({"question": "Which?"})), result(900, false, json!({}))];
	let stopped = json!({"type": "message", "id": "stopped", "message": {"role": "assistant", "content": [], "stopReason": "aborted"}});
	let mut whole = vec![prompt("u1")];
	whole.extend(steps(0..40));
	whole.push(text("t1"));
	whole.extend(steps(40..43));
	whole.push(text("t2"));
	whole.extend(steps(43..60));
	whole.extend(question);
	whole.extend(steps(60..80));
	whole.push(stopped);
	whole.push(prompt("u2"));
	whole.extend(steps(80..95));
	let entries: Vec<Entry> = whole.iter().map(|entry| serde_json::from_value(entry.clone()).expect("an entry")).collect();
	let folded = |entries: &[Entry]| {
		let mut page = entries.to_vec();
		for stretch in crate::tally::stretches(entries).into_iter().rev() {
			page.splice(stretch.first..stretch.first + stretch.count, [stretch.entry]);
		}
		page
	};
	let page = folded(&entries);
	assert_eq!(page.iter().filter(|entry| entry.tally.is_some()).count(), 4, "each long stretch, and not the short one: {page:?}");
	/// What a reader sees of the list while its phases are closed.
	fn seen(rows: &[Row]) -> Vec<(String, Option<Tally>)> {
		rows.iter().map(|row| (row.id(), if let Row::Work { items, .. } = row { Some(Tally { cost: 0.0, ..Tally::of(items) }) } else { None })).collect()
	}
	let turns = Turn::turns(&page);
	assert_eq!(seen(&Row::phases(&turns, false)), seen(&Row::phases(&Turn::turns(&entries), false)));
	assert_eq!(turns.iter().map(|turn| turn.cost).collect::<Vec<_>>(), Turn::turns(&entries).iter().map(|turn| turn.cost).collect::<Vec<_>>());

	let mut app = App::default();
	let mut conversation = app.open(1, Some("a"));
	let json_of = |entries: &[Entry]| entries.iter().map(|entry| serde_json::to_value(entry).expect("JSON")).collect::<Vec<_>>();
	app.receive(&mut conversation, snapshot(json_of(&page), true, false, json!({"sessionId": "a"})));
	assert_eq!(conversation.entries(), page, "it comes over the wire as it was made");
	let mut opened = 0;
	while let Some(kept) = conversation.entries().iter().rev().find(|entry| entry.tally.is_some()).cloned() {
		let place = |id: &str| entries.iter().position(|entry| entry.id == id).expect("in the conversation");
		conversation.unfold(&kept.id, "open".into());
		app.run(&mut conversation);
		let (_, Command::History(asked)) = app.calls.back().expect("a call") else { panic!("a page of steps") };
		assert_eq!((asked.from.as_deref(), asked.to.as_ref()), (Some(kept.id.as_str()), kept.to.as_ref()));
		// The results of its last message follow the entry it ends with.
		let mut end = place(kept.to.as_deref().expect("where it ends")) + 1;
		while entries.get(end).is_some_and(|entry| entry.role() == Some("toolResult")) {
			end += 1;
		}
		let range = &entries[place(&kept.id)..end];
		// As many as a page has: the rest stays a stretch.
		let late = range.len().saturating_sub(20);
		let answer: Vec<Entry> = folded(&range[..late]).into_iter().chain(range[late..].iter().cloned()).collect();
		app.answer(&mut conversation, Ok(json!({"entries": json_of(&answer), "leafId": null, "hasMore": false})));
		assert!(conversation.changes().contains(&Change::Answered { request: "open".into(), outcome: Outcome::Done(true) }));
		assert_eq!(seen(conversation.rows()), seen(&Row::phases(&Turn::turns(&entries), false)));
		opened += 1;
	}
	assert!(opened > 4);
	assert_eq!(conversation.entries(), entries);

	// Asked for twice, they come once; and what is no answer to it, as an older computer's newest page, changes nothing.
	app.receive(&mut conversation, snapshot(json_of(&page), true, false, json!({"sessionId": "a"})));
	let kept = page.iter().find(|entry| entry.tally.is_some()).expect("a stretch");
	conversation.unfold(&kept.id, "one".into());
	conversation.unfold(&kept.id, "two".into());
	app.run(&mut conversation);
	assert_eq!(app.calls.len(), 1);
	conversation.changes();
	app.answer(&mut conversation, Ok(json!({"entries": json_of(&entries[1..]), "leafId": null, "hasMore": false})));
	let told = conversation.changes();
	assert!(["one", "two"].iter().all(|request| told.contains(&Change::Answered { request: (*request).into(), outcome: Outcome::Done(false) })), "{told:?}");
	assert_eq!(conversation.entries(), page);
	conversation.unfold("c1", "again".into());
	assert!(conversation.changes().contains(&Change::Answered { request: "again".into(), outcome: Outcome::Done(false) }));

	// A call that still runs stays, for its result to come, as do the thoughts after the last step; and a number of a call
	// that comes again is another call.
	let thought = |n: usize| json!({"type": "message", "id": format!("h{n}"), "message": {"role": "assistant", "content": [{"type": "thinking", "thinking": "Hm"}]}});
	let mut live = vec![json!({"type": "message", "id": "w", "message": {"role": "assistant", "content": [{"type": "text", "text": "Look"}, {"type": "toolCall", "id": "k1", "name": "bash", "arguments": {}}]}}), result(1, false, json!({}))];
	live.extend(steps(0..6));
	live.push(call(6, "bash", json!({})));
	live.extend(steps(7..12));
	live.extend((0..2).map(thought));
	live.extend([call(50, "wait", json!({})), json!({"type": "message", "id": "r50", "message": {"role": "toolResult", "toolCallId": "k50", "toolName": "wait", "content": []}}), thought(2)]);
	let live: Vec<Entry> = live.into_iter().map(|entry| serde_json::from_value(entry).expect("an entry")).collect();
	let ids: Vec<String> = folded(&live).into_iter().map(|entry| entry.to.map_or(entry.id.clone(), |to| format!("{}-{to}", entry.id))).collect();
	assert_eq!(ids, ["w", "r1", "c0-c5", "c6", "c7-c11", "h0", "h1", "c50", "r50", "h2"]);
}
