//! A saved piece of a conversation, in the compact form `follow` sends. Kept as it is in the app's own copy.

use omp_rpc::TodoStatus;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::tally::Tally;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
	#[serde(rename = "type")]
	pub kind: String,
	pub id: String,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub timestamp: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub message: Option<Message>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub custom_type: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub content: Option<Vec<Block>>,
	/// What another agent, a job or the harness told the session.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub notice: Option<Notice>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub summary: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub model: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub thinking_level: Option<String>,
	/// Of `steps`: a stretch of work the computer keeps back, from the entry of this `id` to this one, and what it adds
	/// up to. The entries come when the reader opens it.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub to: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub tally: Option<Tally>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
	pub role: String,
	/// The number the app gave the message it came of (CONTRACT 3c).
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub submission: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub content: Option<Vec<Block>>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub stop_reason: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub error_message: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub tool_call_id: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub tool_name: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub is_error: Option<bool>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub details: Option<Facts>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub command: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub code: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub exit_code: Option<i64>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub custom_type: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub display: Option<bool>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub summary: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub cost: Option<f64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Block {
	#[serde(rename = "type")]
	pub kind: String,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub text: Option<String>,
	/// The end of a long output; `text` is its start.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub tail: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub thinking: Option<String>,
	/// Characters the computer left out; `get_entry` has them.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub elided: Option<i64>,
	/// Of a tool call.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub id: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub name: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub arguments: Option<Map<String, Value>>,
	/// Lines of its code, when only the start of that is here.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub lines: Option<i64>,
	/// What it changes, when its result does not say.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub changes: Option<Vec<Change>>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub mime_type: Option<String>,
	/// Of an image, once the whole entry was asked for: Base64.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub data: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Notice {
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub jobs: Option<Vec<Job>>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub notes: Option<Vec<NoticeNote>>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub files: Option<Vec<NoticeFile>>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub from: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub to: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NoticeNote {
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub note: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub severity: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NoticeFile {
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub path: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub summary: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub errored: Option<bool>,
}

/// The change made to one file: lines such as `+32|text`, ` 33|text` and `-34|text`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Change {
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub path: Option<String>,
	pub diff: String,
	pub added: i64,
	pub removed: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub id: Option<String>,
	#[serde(rename = "type", default, skip_serializing_if = "Option::is_none")]
	pub kind: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub status: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub label: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub intent: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub exit_code: Option<i64>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub ms: Option<f64>,
	/// The end of what it put out, or the start of what an agent wrote.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub output: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AgentRun {
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub id: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub agent: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub task: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub status: Option<String>,
	/// How many tools it called, how long it took, and what it cost.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub tools: Option<i64>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub ms: Option<f64>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub cost: Option<f64>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub output: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Source {
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub title: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Answer {
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub question: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub answer: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TodoTask {
	pub content: String,
	pub status: TodoStatus,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Phase {
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub name: Option<String>,
	pub tasks: Vec<TodoTask>,
}

/// What the result of a tool call keeps beside its output.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Facts {
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub ms: Option<f64>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub exit_code: Option<i64>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub timed_out: Option<bool>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub language: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub total_lines: Option<i64>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub match_count: Option<i64>,
	/// The job a command became, in the background.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub job: Option<Job>,
	/// The agent a message went to.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub to: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub changes: Option<Vec<Change>>,
	/// The one change of a call, as sessions started on an older omp send it.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub diff: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub added: Option<i64>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub removed: Option<i64>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub todos: Option<Vec<Phase>>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub agents: Option<Vec<AgentRun>>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub jobs: Option<Vec<Job>>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub sources: Option<Vec<Source>>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub answers: Option<Vec<Answer>>,
}

impl Entry {
	/// An entry with nothing in it yet.
	pub fn new(kind: &str, id: &str, timestamp: Option<String>) -> Entry {
		Entry {
			kind: kind.to_owned(),
			id: id.to_owned(),
			timestamp,
			message: None,
			custom_type: None,
			content: None,
			notice: None,
			summary: None,
			model: None,
			thinking_level: None,
			to: None,
			tally: None,
		}
	}

	pub fn from_json(json: &Map<String, Value>) -> Option<Entry> {
		serde_json::from_value(Value::Object(json.clone())).ok()
	}

	pub fn blocks(&self) -> &[Block] {
		self.message.as_ref().and_then(|message| message.content.as_deref()).or(self.content.as_deref()).unwrap_or(&[])
	}

	pub fn text(&self) -> String {
		let texts: Vec<&str> = self.blocks().iter().filter(|block| block.kind == "text").filter_map(|block| block.text.as_deref()).collect();
		texts.join("\n\n")
	}

	pub fn role(&self) -> Option<&str> {
		self.message.as_ref().map(|message| message.role.as_str())
	}

	/// Epoch seconds of when it was written.
	pub fn date(&self) -> Option<f64> {
		self.timestamp.as_deref().and_then(epoch_seconds)
	}
}

/// Seconds since 1970 of an ISO 8601 time in UTC, such as `2026-12-28T05:00:00.000Z`.
pub fn epoch_seconds(text: &str) -> Option<f64> {
	let (date, time) = text.split_once('T')?;
	let mut parts = date.splitn(3, '-').map(str::parse::<i64>);
	let (year, month, day) = (parts.next()?.ok()?, parts.next()?.ok()?, parts.next()?.ok()?);
	let time = time.strip_suffix('Z')?;
	let mut clock = time.splitn(3, ':');
	let hours: i64 = clock.next()?.parse().ok()?;
	let minutes: i64 = clock.next()?.parse().ok()?;
	let seconds: f64 = clock.next()?.parse().ok()?;
	// Days from the civil date, after Howard Hinnant's algorithm.
	let shifted = if month <= 2 { year - 1 } else { year };
	let era = shifted.div_euclid(400);
	let of_era = shifted - era * 400;
	let of_year = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
	let of_cycle = of_era * 365 + of_era / 4 - of_era / 100 + of_year;
	let days = era * 146_097 + of_cycle - 719_468;
	Some((days * 86_400 + hours * 3_600 + minutes * 60) as f64 + seconds)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn reads_the_times_the_computer_writes() {
		assert_eq!(epoch_seconds("1970-01-01T00:00:00.000Z"), Some(0.0));
		assert_eq!(epoch_seconds("2026-12-28T05:00:12.500Z"), Some(1_798_434_012.5));
		assert_eq!(epoch_seconds("2024-02-29T23:59:59Z"), Some(1_709_251_199.0));
		assert_eq!(epoch_seconds("yesterday"), None);
	}
}
