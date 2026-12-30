//! The core of the omoi apps as Swift sees it, made by `UniFFI`. A conversation takes the bytes of frames, answers and
//! what the user did, and gives back what changed and what to do: only owned values cross, and of a conversation that
//! is open only what changed.

use std::sync::{Mutex, MutexGuard};

use omoi_core::conversation::{self, BlockKind, Change, Failure, FrameError, Reply, ReplyBlock};
use omoi_core::copy::{Found, Image};
use omoi_core::entry::{AgentRun, Block, Entry, Facts, Job, Message, NoticeFile, NoticeNote, Phase, Source, TodoTask};
use omp_rpc::PromptAck;
use serde_json::{Map, Value};

uniffi::setup_scaffolding!();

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
type FileChange = omoi_core::entry::Change;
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
	pub changes: Option<Vec<FileChange>>,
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
pub struct FileChange {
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
	pub status: String,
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
	pub changes: Option<Vec<FileChange>>,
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
}

#[uniffi::remote(Record)]
pub struct Reply {
	pub blocks: Vec<ReplyBlock>,
}

#[uniffi::remote(Enum)]
pub enum Change {
	Entries(Vec<Entry>),
	Put(Vec<Entry>),
	Older(Vec<Entry>),
	Reply(Option<Reply>),
	Begun(ReplyBlock),
	Appended { block: u32, text: String },
	Code(ReplyBlock),
}

#[uniffi::remote(Record)]
pub struct Image {
	pub data: String,
	pub mime_type: String,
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

// MARK: What the app sees of the core's own state

/// A message the conversation does not show yet, as the app shows it.
#[derive(uniffi::Record)]
pub struct Waiting {
	pub id: String,
	pub text: String,
	pub images: Vec<Image>,
	/// It went out, and its answer did not come.
	pub sent: bool,
	/// The computer took it, and has not written it down yet.
	pub taken: bool,
	/// Why it waits for the user.
	pub problem: Option<String>,
}

/// The conversation as it is, once: what an app shows before what changes comes.
#[derive(uniffi::Record)]
pub struct View {
	pub session_id: Option<String>,
	pub entries: Vec<Entry>,
	/// Older entries precede the first one.
	pub has_more: bool,
	pub reply: Option<Reply>,
	pub outbox: Vec<Waiting>,
	/// Shows the conversation as it is now, not only as the app last saw it.
	pub is_current: bool,
	pub is_working: bool,
}

/// What the conversation asks the app to do, in the order given.
#[derive(Debug, PartialEq, Eq, uniffi::Enum)]
pub enum Effect {
	/// Keep `bytes` as the copy of `conversation`, and answer with `saved` or `not_saved`.
	Save { conversation: String, save: u64, bytes: Vec<u8> },
	/// Read the copy of `conversation` and hand it to `opened`.
	Open { conversation: String },
	/// Send the `prompt` command, its JSON here, and hand its answer to `answered` in the order it is read among the
	/// frames.
	Call { call: u64, command: String },
}

/// The answer to a `prompt`.
#[derive(uniffi::Enum)]
pub enum PromptAnswer {
	/// The session took it.
	Taken { agent_invoked: Option<bool>, cancelled: Option<bool> },
	/// The computer said no, in its own words.
	Refused { reason: String },
	/// The connection was lost before the answer came.
	Disconnected,
}

/// What one thing the app handed in changed, and what the app is to do now.
#[derive(Debug, PartialEq, uniffi::Record)]
pub struct Update {
	pub changes: Vec<Change>,
	pub effects: Vec<Effect>,
}

// MARK: The conversation

/// One open session. Calls from any thread take their turn.
#[derive(uniffi::Object)]
pub struct Conversation(Mutex<conversation::Conversation>);

impl Conversation {
	fn core(&self) -> MutexGuard<'_, conversation::Conversation> {
		// A panic inside surfaces in the app as the error of its call; what it left half done is not used again.
		self.0.lock().expect("a conversation no call panicked in")
	}

	fn update(&self, act: impl FnOnce(&mut conversation::Conversation)) -> Update {
		let mut core = self.core();
		act(&mut core);
		let effects = core.effects().into_iter().map(effect).collect();
		Update { changes: core.changes(), effects }
	}
}

fn effect(effect: conversation::Effect) -> Effect {
	match effect {
		conversation::Effect::Save { conversation, save, bytes } => Effect::Save { conversation, save, bytes },
		conversation::Effect::Open { conversation } => Effect::Open { conversation },
		conversation::Effect::Call { call, command } => {
			let command = serde_json::to_string(&command).expect("a command is JSON");
			Effect::Call { call, command }
		}
	}
}

#[uniffi::export]
impl Conversation {
	/// `found` is what the app has of the copy of `session_id`.
	#[uniffi::constructor]
	pub fn new(pid: i64, session_id: Option<String>, found: Found) -> Self {
		Self(Mutex::new(conversation::Conversation::new(pid, session_id, found)))
	}

	/// A frame as the connection read it: the bytes of its JSON.
	pub fn read(&self, frame: Vec<u8>) -> Result<Update, FrameError> {
		let mut read = Ok(());
		let update = self.update(|core| read = core.read(&frame));
		read.map(|()| update)
	}

	pub fn view(&self) -> View {
		let core = self.core();
		let outbox = core
			.outbox()
			.iter()
			.map(|message| Waiting {
				id: message.id.clone(),
				text: message.text.clone(),
				images: message.images.clone(),
				sent: message.sent,
				taken: message.taken,
				problem: message.problem.clone(),
			})
			.collect();
		View {
			session_id: core.session_id().map(str::to_owned),
			entries: core.entries().to_vec(),
			has_more: core.has_more,
			reply: core.reply().cloned(),
			outbox,
			is_current: core.is_current,
			is_working: core.is_working(),
		}
	}

	/// Keeps a message to send; `id` is its number on every try, made once by the app, as a UUID.
	pub fn send(&self, id: String, text: String, images: Vec<Image>) -> Update {
		self.update(|core| core.send(id, text, images))
	}

	pub fn saved(&self, save: u64) -> Update {
		self.update(|core| core.saved(save))
	}

	pub fn not_saved(&self, save: u64, why: String) -> Update {
		self.update(|core| core.not_saved(save, why))
	}

	pub fn opened(&self, conversation: String, found: Found) -> Update {
		self.update(|core| core.opened(&conversation, found))
	}

	pub fn answered(&self, call: u64, answer: PromptAnswer) -> Update {
		let result = match answer {
			PromptAnswer::Taken { agent_invoked, cancelled } => Ok(PromptAck { agent_invoked, cancelled }),
			PromptAnswer::Refused { reason } => Err(Failure::Refused(reason)),
			PromptAnswer::Disconnected => Err(Failure::Disconnected),
		};
		self.update(|core| core.answered(call, result))
	}

	/// Whether the session takes messages now: one that is only read would refuse them for good.
	pub fn set_takes_messages(&self, takes: bool) -> Update {
		self.update(|core| core.set_takes_messages(takes))
	}

	pub fn lost_connection(&self) -> Update {
		self.update(conversation::Conversation::lost_connection)
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	/// What crosses is what the core holds: the first snapshot in the view, then a word as only that word; bytes that are
	/// no frame come back as an error. A message goes once its copy is saved, and its answer settles it.
	#[test]
	fn the_border_gives_what_the_core_holds() {
		let conversation = Conversation::new(1, Some("a".into()), Found::Nothing);
		let snapshot = br#"{"type":"snapshot","snapshot":{"entries":[{"type":"message","id":"e1","message":{"role":"user","content":[{"type":"text","text":"hi"}]}}],"reset":true,"hasMore":false,"status":{"sessionId":"a"},"reply":[{"type":"live","phase":"start"},{"type":"live","text":"Hel"}]}}"#;
		conversation.read(snapshot.to_vec()).expect("a snapshot");
		let view = conversation.view();
		assert_eq!(view.entries.iter().map(|entry| entry.id.as_str()).collect::<Vec<_>>(), ["e1"]);
		assert_eq!(view.reply.map(|reply| reply.blocks.into_iter().map(|block| block.text).collect::<Vec<_>>()), Some(vec!["Hel".to_owned()]));
		let word = conversation.read(br#"{"type":"live","text":"lo"}"#.to_vec()).expect("a word");
		assert_eq!(word, Update { changes: vec![Change::Appended { block: 0, text: "lo".into() }], effects: vec![] });
		assert!(matches!(conversation.read(b"{".to_vec()), Err(FrameError::NotJson(_))));

		conversation.set_takes_messages(true);
		let kept = conversation.send("m1".into(), "hello".into(), vec![]);
		let Some(Effect::Save { save, .. }) = kept.effects.last() else { panic!("the message is kept first: {kept:?}") };
		let sent = conversation.saved(*save);
		let [Effect::Call { call, command }] = sent.effects.as_slice() else { panic!("then it goes: {sent:?}") };
		let command: Value = serde_json::from_str(command).expect("the command is JSON");
		assert_eq!((command["message"].as_str(), command["submission"].as_str()), (Some("hello"), Some("m1")));
		conversation.answered(*call, PromptAnswer::Taken { agent_invoked: None, cancelled: None });
		let waiting = conversation.view().outbox;
		assert!(waiting.len() == 1 && waiting[0].taken && waiting[0].problem.is_none());
	}
}
