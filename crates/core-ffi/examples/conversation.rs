//! Writes the frames of a long conversation, to measure what crossing to the apps costs: generated, of the shape of a
//! long session (entry kinds and sizes, tables, code, thousands of agents), or, given a file of compact entries, built
//! from those. Usage: `conversation <folder> [--entries entries.jsonl] [--agents count]`.
//!
//! In the folder: `copy.json`, the app's copy of the conversation; `open.json`, the snapshot that follows it when the
//! app opens; `long.json`, the whole conversation in one snapshot, and `long-early.json` as an early follow answers it,
//! with `agentChanges`; `reply.jsonl`, a reply word by word; `entry.json`, an entry written; `status.json`, a status in
//! which one agent changed, all named, and `status-early.json` with that one alone; `field.json`, a status in which one
//! field changed.

use std::fmt::Write;
use std::fs;
use std::path::PathBuf;

use serde_json::{Value, json};

/// The newest entries of a long session, as the measure was taken: how many of each kind in 3,000, and how long their
/// parts are (the 50th and 90th percentile, and the longest).
const ENTRIES: usize = 3_000;
const ASSISTANT: u32 = 37;
const TOOL_RESULT: u32 = 45;
const NOTICE: u32 = 16;
const TEXT: [usize; 3] = [109, 379, 9_839];
const THINKING: [usize; 3] = [231, 683, 4_134];
const ARGUMENTS: [usize; 3] = [494, 814, 2_074];
/// The start and end of an output the computer keeps of a tool's result.
const OUTPUT: usize = 360;
/// The agents a status names, worst case, unless told otherwise.
const AGENTS: usize = 9_000;
/// What the app keeps, and the first page follow sends.
const KEPT: usize = 80;
const FIRST_PAGE: usize = 16;

const WORDS: [&str; 48] = [
	"the", "a", "value", "file", "test", "change", "line", "read", "write", "build", "runs", "time", "each", "order", "frame",
	"state", "next", "first", "last", "check", "list", "error", "case", "path", "step", "turn", "reply", "entry", "status",
	"agent", "model", "table", "code", "size", "count", "where", "when", "then", "with", "from", "into", "after", "before",
	"again", "now", "here", "this", "that",
];

/// The same numbers every time: xorshift64*.
struct Seeded(u64);

impl Seeded {
	const fn next(&mut self) -> u64 {
		self.0 ^= self.0 >> 12;
		self.0 ^= self.0 << 25;
		self.0 ^= self.0 >> 27;
		self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
	}

	fn below(&mut self, end: usize) -> usize {
		let end = u64::try_from(end).expect("a count fits 64 bits");
		usize::try_from(self.next() % end).expect("below a count")
	}

	fn percent(&mut self) -> u32 {
		u32::try_from(self.next() % 100).expect("below 100")
	}

	/// A length of the measured spread: half of them to the median, most to the 90th percentile, a few to the longest.
	fn length(&mut self, [median, high, longest]: [usize; 3]) -> usize {
		match self.percent() {
			0..50 => 1 + self.below(median),
			50..90 => median + self.below(high - median),
			_ => high + self.below(longest - high),
		}
	}

	fn prose(&mut self, spread: [usize; 3]) -> String {
		let length = self.length(spread);
		self.words(length)
	}

	fn words(&mut self, length: usize) -> String {
		let mut text = String::with_capacity(length + 8);
		while text.len() < length {
			if !text.is_empty() {
				text.push(' ');
			}
			text.push_str(WORDS[self.below(WORDS.len())]);
		}
		text
	}

	/// Prose of about `length` characters, with a table and code in the longer ones.
	fn markdown(&mut self, length: usize) -> String {
		if length < 600 {
			return self.words(length);
		}
		let rows: Vec<String> = (0..6).map(|_| format!("| {} | {} | {} |", self.words(12), self.below(10_000), self.words(20))).collect();
		let code: Vec<String> = (0..8).map(|line| format!("{}let {} = {}({});", "\t".repeat(line % 3), self.words(6), self.words(8), self.below(100))).collect();
		let prose = self.words(length.saturating_sub(700));
		format!("{prose}\n\n| name | count | what |\n| --- | ---: | --- |\n{}\n\n```rust\n{}\n```\n\n{}", rows.join("\n"), code.join("\n"), self.words(80))
	}
}

fn entry(seeded: &mut Seeded, number: usize) -> Value {
	let id = format!("e{number:06}");
	let timestamp = "2026-12-30T09:00:00.000Z";
	match seeded.percent() {
		percent if percent < ASSISTANT => {
			let mut content = Vec::new();
			if seeded.percent() < 76 {
				content.push(json!({"type": "thinking", "thinking": seeded.prose(THINKING)}));
			}
			if seeded.percent() < 27 {
				let length = seeded.length(TEXT);
				content.push(json!({"type": "text", "text": seeded.markdown(length)}));
			}
			for call in 0..=usize::from(seeded.percent() < 21) {
				let command = seeded.prose(ARGUMENTS);
				content.push(json!({"type": "toolCall", "id": format!("call-{number}-{call}"), "name": "bash", "arguments": {"command": command, "intent": seeded.words(30)}}));
			}
			json!({"type": "message", "id": id, "timestamp": timestamp, "message": {"role": "assistant", "content": content, "stopReason": "toolUse"}})
		}
		percent if percent < ASSISTANT + TOOL_RESULT => {
			let elided = seeded.percent() < 60;
			let mut block = json!({"type": "text", "text": seeded.words(OUTPUT / 2)});
			if elided {
				block["tail"] = Value::from(seeded.words(OUTPUT / 2));
				block["elided"] = Value::from(seeded.below(50_000));
			}
			let details = json!({"ms": seeded.below(60_000), "language": "text", "totalLines": seeded.below(2_000)});
			json!({"type": "message", "id": id, "timestamp": timestamp, "message": {"role": "toolResult", "toolCallId": format!("call-{number}-0"), "toolName": "bash", "content": [block], "details": details}})
		}
		percent if percent < ASSISTANT + TOOL_RESULT + NOTICE => {
			json!({"type": "custom_message", "id": id, "timestamp": timestamp, "customType": "notice", "content": [{"type": "text", "text": seeded.words(900)}]})
		}
		_ => json!({"type": "message", "id": id, "timestamp": timestamp, "message": {"role": "user", "content": [{"type": "text", "text": seeded.words(700)}]}}),
	}
}

fn agents(seeded: &mut Seeded, count: usize) -> Vec<Value> {
	(0..count)
		.map(|number| {
			json!({
				"id": format!("{number}-Agent{number}"),
				"name": (["expert", "scout", "reviewer"][number % 3]),
				"status": "running",
				"task": seeded.words(100),
				"doing": seeded.words(60),
				"tool": "bash",
				"call": format!("call-{number}"),
				"model": "model-a",
				"startedAt": 1_798_621_200_000_u64 + u64::try_from(number).expect("a count fits 64 bits"),
				"tools": seeded.below(400),
				"contextPercent": seeded.below(100),
			})
		})
		.collect()
}

fn status(agents: Vec<Value>) -> Value {
	json!({"sessionId": "s-bench", "title": "A long conversation", "working": true, "contextPercent": 41, "agents": agents})
}

/// A reply as it comes: thinking, then text with a table and code, a tool call whose code grows, and its end.
fn reply(seeded: &mut Seeded) -> Vec<Value> {
	let mut frames = vec![json!({"type": "live", "phase": "start"}), json!({"type": "live", "phase": "thinking"})];
	for _ in 0..120 {
		frames.push(json!({"type": "live", "thinking": format!(" {}", seeded.words(4))}));
	}
	frames.push(json!({"type": "live", "phase": "text"}));
	let text = seeded.markdown(2_400);
	let characters: Vec<char> = text.chars().collect();
	for piece in characters.chunks(6) {
		frames.push(json!({"type": "live", "text": piece.iter().collect::<String>()}));
	}
	frames.push(json!({"type": "live", "phase": "tool", "tool": "bash"}));
	let mut code = String::new();
	for line in 0..40 {
		writeln!(code, "echo {} {line}", seeded.words(12)).expect("a string takes text");
		let end: String = code.chars().rev().take(700).collect::<Vec<char>>().into_iter().rev().collect();
		frames.push(json!({"type": "live", "code": end, "intent": "Writes the list", "lines": line + 1}));
	}
	frames.push(json!({"type": "live", "phase": "end"}));
	frames
}

fn snapshot(entries: &[Value], reset: bool, has_more: bool, status: &Value, reply: Option<&[Value]>) -> Value {
	let mut snapshot = json!({"entries": entries, "reset": reset, "hasMore": has_more, "status": status});
	if let Some(reply) = reply {
		snapshot["reply"] = Value::from(reply.to_vec());
	}
	json!({"type": "snapshot", "snapshot": snapshot})
}

fn main() {
	let usage = "usage: conversation <folder> [--entries entries.jsonl] [--agents count]";
	let mut arguments = std::env::args().skip(1);
	let folder = PathBuf::from(arguments.next().expect(usage));
	let (mut from, mut count) = (None, AGENTS);
	while let Some(option) = arguments.next() {
		let value = arguments.next().expect(usage);
		match option.as_str() {
			"--entries" => from = Some(value),
			"--agents" => count = value.parse().expect("a number of agents"),
			_ => panic!("{usage}"),
		}
	}
	let mut seeded = Seeded(0x5EED_0F0A);
	let entries: Vec<Value> = match from {
		Some(file) => fs::read_to_string(&file)
			.expect("the file of entries")
			.lines()
			.filter(|line| !line.is_empty())
			.map(|line| serde_json::from_str(line).expect("an entry per line"))
			.collect(),
		None => (0..ENTRIES).map(|number| entry(&mut seeded, number)).collect(),
	};
	let reply_frames = reply(&mut seeded);
	let all = agents(&mut seeded, count);
	let whole = status(all.clone());
	let mut changed = all;
	changed[count / 2]["doing"] = Value::from("reads the next file");
	let one = changed[count / 2].clone();
	let one_changed = status(changed);
	let mut early = snapshot(&entries, true, true, &whole, None);
	early["snapshot"]["agentChanges"] = Value::from(true);
	let first = entries.len() - FIRST_PAGE;
	let kept = &entries[first - KEPT..first];
	let leaf = kept.last().and_then(|entry| entry["id"].as_str()).expect("an entry id");
	let written = json!({"type": "entry", "entry": {"type": "message", "id": "e-written", "message": {"role": "assistant", "content": [{"type": "text", "text": seeded.markdown(3_000)}]}}});
	let files = [
		("copy.json", json!({"entries": kept, "hasMore": true, "leaf": leaf, "outbox": []})),
		("open.json", snapshot(&entries[first..], false, false, &whole, Some(&reply_frames[..60]))),
		("long.json", snapshot(&entries, true, true, &whole, None)),
		("entry.json", written),
		("status.json", json!({"type": "status", "status": one_changed})),
		("long-early.json", early),
		("status-early.json", json!({"type": "status", "status": {"agents": [one]}})),
		("field.json", json!({"type": "status", "status": {"contextPercent": 42}})),
	];
	fs::create_dir_all(&folder).expect("the folder");
	for (name, value) in files {
		fs::write(folder.join(name), serde_json::to_vec(&value).expect("JSON")).expect("a file");
	}
	let lines: Vec<String> = reply_frames.iter().map(Value::to_string).collect();
	fs::write(folder.join("reply.jsonl"), lines.join("\n") + "\n").expect("a file");
}
