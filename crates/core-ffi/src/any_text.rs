//! Whatever someone writes, a conversation opens: a panic in here ends the app, and again each time it opens the copy it
//! kept. Texts are made of what the readers look for, with letters of one to four bytes between, and stand in every
//! place of a conversation that is read.

use omoi_core::copy::Found;
use serde_json::{Value, json};

use crate::{Core, look, notes, questions, reading, terminal, usage};

const PIECES: &[&str] = &[
	"a", "Zoë", "—", "…", "日本語", "🏎️", "👩‍👩‍👧", "\u{301}", "\u{a0}", "\u{2028}", " ", "  ", "\t", "\n", "\r\n", "\\", "&&", " && ", ";", "; ", "|", "cd ", "cd /tmp && ", "/", "src/", ":12-30", ":", ".", ",", "-", "- ", "* ", "+ ", "1. ", "12345. ",
	"#", "## ", "> ", "`", "``", "```", "```ts\n", "~~~", "*", "**", "_", "__", "~~", "[", "]", "(", ")", "](", "![", "<", ">", "</", "<br>", "<b", "<irc>", "|a|b|\n|-|:-:|\n", "http://", "https://example.com/ä?q=—", "$", "$(", "${x", "'", "\"", "/*", "*/", "//", "--", "0x1F", "1e9",
	"[Output truncated", "Full output: ", "@@ -1,2 +1,3 @@\n", "+added\n", "-gone\n", "*** Begin Patch\n", "fn ", "const ", "=> ", "\u{0}", "\u{1b}[31m",
];

/// The same texts in every run.
struct Dice(u64);

impl Dice {
	fn roll(&mut self, sides: usize) -> usize {
		self.0 ^= self.0 << 13;
		self.0 ^= self.0 >> 7;
		self.0 ^= self.0 << 17;
		(self.0 % sides as u64) as usize
	}

	fn text(&mut self) -> String {
		(0..self.roll(14)).map(|_| PIECES[self.roll(PIECES.len())]).collect()
	}

	/// A tool's call, its arguments and details as the PC sends them, and its result.
	fn step(&mut self, id: usize) -> [Value; 2] {
		const TOOLS: &[&str] = &["bash", "eval", "edit", "write", "read", "grep", "glob", "web_search", "fetch", "task", "wait", "retain", "recall", "skill", "ask", "todo", "irc", "mcp__some_tool", "lsp"];
		const ARGUMENTS: &[&str] = &["command", "code", "input", "path", "file_path", "pattern", "query", "url", "i", "intent", "description", "language", "op", "task", "to", "message", "name", "prompt", "content", "patch"];
		let tool = TOOLS[self.roll(TOOLS.len())];
		let mut arguments = serde_json::Map::new();
		for _ in 0..self.roll(6) {
			arguments.insert(ARGUMENTS[self.roll(ARGUMENTS.len())].into(), Value::String(self.text()));
		}
		let call = json!({"type": "toolCall", "id": format!("c{id}"), "name": tool, "arguments": arguments, "intent": if self.roll(3) == 0 { Value::String(self.text()) } else { Value::Null }});
		let result = json!({"role": "toolResult", "toolCallId": format!("c{id}"), "toolName": tool, "isError": self.roll(5) == 0, "content": [{"type": "text", "text": self.text()}]});
		[call, result]
	}

	fn messages(&mut self) -> Vec<Value> {
		let mut messages = vec![json!({"role": "user", "content": [{"type": "text", "text": self.text()}]})];
		for id in 0..3 {
			let [call, result] = self.step(id);
			messages.push(json!({"role": "assistant", "stopReason": "toolUse", "content": [{"type": "thinking", "thinking": self.text()}, {"type": "text", "text": self.text()}, call]}));
			messages.push(result);
		}
		messages.push(json!({"role": "assistant", "stopReason": "stop", "content": [{"type": "text", "text": self.text()}]}));
		messages
	}
}

#[test]
fn a_conversation_opens_whatever_is_written_in_it() {
	let mut dice = Dice(0x9E37_79B9_7F4A_7C15);
	for _ in 0..20_000 {
		let entries: Vec<Value> = dice.messages().into_iter().enumerate().map(|(at, message)| json!({"type": "message", "id": format!("e{at}"), "message": message})).collect();
		let snapshot = json!({"type": "snapshot", "snapshot": {"entries": entries, "reset": true, "hasMore": false, "status": {"sessionId": "a", "title": dice.text()}, "reply": [{"type": "live", "phase": "start"}, {"type": "live", "text": dice.text()}]}});
		let conversation = Core::new(1, Some("a".into()), Found::Nothing);
		let opened = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
			conversation.read(snapshot.to_string().into_bytes()).expect("a snapshot");
			conversation.at_open().rows.len()
		}));
		assert!(opened.is_ok(), "this conversation does not open: {snapshot}");
	}
}

#[test]
fn every_reader_takes_any_text() {
	const LANGUAGES: &[&str] = &["ts", "js", "py", "rust", "go", "swift", "sh", "json", "yaml", "css", "html", "sql", "diff", "c", "cpp", "java", "toml", "md", "nothing"];
	let mut dice = Dice(0xD1B5_4A32_D192_ED03);
	for _ in 0..200_000 {
		let text = dice.text();
		let read = std::panic::catch_unwind(|| {
			reading::code_spans(text.clone(), LANGUAGES[text.len() % LANGUAGES.len()].into());
			reading::output_spans(text.clone());
			reading::text_blocks(text.clone());
			crate::title_parts(Some(text.clone()), Some(text.clone()), text.clone());
			look::own_tint(text.clone());
			notes::note_on(text.clone(), None);
			notes::passage_source(text.clone(), text.clone());
			terminal::key_action(text.clone());
			terminal::key_question(text.clone());
			terminal::key_words(text.clone());
			terminal::tmux_layout(text.clone());
			terminal::pane_number(text.clone());
			usage::provider_name(text.clone());
			questions::question_of(json!({"type": "extension_ui_request", "id": "q", "method": "select", "title": text, "options": [text, "b"]}).to_string());
		});
		assert!(read.is_ok(), "a reader fails on {text:?}");
	}
}
