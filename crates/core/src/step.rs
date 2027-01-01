//! One tool call and what came of it.

use serde_json::{Map, Value};

use crate::entry::{Block, Change, Entry, Facts};
use crate::files::{Lines, Target, read_selector};
use crate::highlight::Language;
use crate::text::{first_line, without_folder, without_trailer};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Kind {
	Run,
	Code,
	Read,
	Search,
	Edit,
	Web,
	Agent,
	Message,
	Todo,
	Wait,
	Ask,
	Memory,
	Other,
}

impl Kind {
	pub fn of(tool: &str) -> Kind {
		match tool.to_lowercase().as_str() {
			"bash" | "ssh" | "bashexecution" => Kind::Run,
			"eval" | "python" | "notebook" => Kind::Code,
			"read" | "view" | "read_file" => Kind::Read,
			"grep" | "glob" | "find" | "ast_grep" | "lsp" | "search" | "tool_search" | "toolsearch" | "recipe" => Kind::Search,
			"edit" | "write" | "ast_edit" | "multiedit" | "apply_patch" | "edit_file" => Kind::Edit,
			"web_search" | "webfetch" | "websearch" | "fetch" | "browser" | "github" | "gitlab" => Kind::Web,
			"task" | "agent" => Kind::Agent,
			"sendmessage" | "irc" => Kind::Message,
			"todo" | "todowrite" | "update_steps" | "goal" => Kind::Todo,
			"wait" | "job" | "taskstop" | "monitor" | "manage_task" | "listagents" => Kind::Wait,
			"ask" | "askuserquestion" | "ask_question" => Kind::Ask,
			"learn" | "recall" | "retain" | "reflect" | "memory_edit" | "context_notes" | "new_context" | "skill" => Kind::Memory,
			_ => Kind::Other,
		}
	}
}

#[derive(Debug, Clone, PartialEq)]
pub struct Step {
	/// Some models number their calls anew in each reply, so this names the place of the call and not the call.
	pub id: String,
	/// What its result refers to.
	pub call: String,
	pub tool: String,
	pub kind: Kind,
	/// What it is for, in the model's words.
	pub intent: Option<String>,
	/// The file, address, pattern or query it is about.
	pub subject: String,
	/// The command, code or text it carries.
	pub body: Option<String>,
	/// Lines of the body, when only its start is here.
	pub body_lines: Option<i64>,
	pub arguments: Map<String, Value>,
	pub facts: Facts,
	/// The start of its output, its end if that is apart, and how much is between them.
	pub output: String,
	pub output_tail: Option<String>,
	pub elided: i64,
	pub images: usize,
	/// The entry it was called in, and the one with its whole output, once it ended.
	pub source: Option<String>,
	pub result: Option<String>,
	pub failed: bool,
	pub started_at: Option<f64>,
	pub ended_at: Option<f64>,
	/// Nothing works on it any more, with or without a result.
	pub is_over: bool,
}

fn text_of(arguments: &Map<String, Value>, keys: &[&str]) -> Option<String> {
	keys.iter().filter_map(|key| arguments.get(*key)?.as_str()).find(|text| !text.is_empty()).map(str::to_owned)
}

impl Step {
	pub fn new(call: &Block, id: String, entry: Option<String>, date: Option<f64>) -> Step {
		let tool = call.name.clone().unwrap_or_default();
		let arguments = call.arguments.clone().unwrap_or_default();
		let mut kind = Kind::of(&tool);
		// A `write` to an agent is a message.
		if kind == Kind::Edit && arguments.contains_key("to") {
			kind = Kind::Message;
		}
		let body = match kind {
			Kind::Run => text_of(&arguments, &["command"]),
			Kind::Code => text_of(&arguments, &["code", "input"]),
			Kind::Edit | Kind::Message => text_of(&arguments, &["content", "message"]),
			Kind::Agent => text_of(&arguments, &["prompt", "context"]),
			Kind::Memory => text_of(&arguments, &["memory", "text", "query"]),
			_ => None,
		};
		Step {
			id,
			call: call.id.clone().unwrap_or_default(),
			intent: text_of(&arguments, &["_i", "i", "description", "title"]),
			subject: text_of(&arguments, &["file_path", "path", "Path", "paths", "pattern", "query", "url", "to", "skill", "task", "op"]).unwrap_or_default(),
			body,
			body_lines: call.lines,
			facts: Facts { changes: call.changes.clone(), ..Facts::default() },
			arguments,
			tool,
			kind,
			output: String::new(),
			output_tail: None,
			elided: 0,
			images: 0,
			source: entry,
			result: None,
			failed: false,
			started_at: date,
			ended_at: None,
			is_over: false,
		}
	}

	pub fn end(&mut self, entry: &Entry) {
		self.result = Some(entry.id.clone());
		self.ended_at = entry.date();
		let message = entry.message.as_ref();
		self.failed = message.and_then(|message| message.is_error).unwrap_or(false);
		let changes = self.facts.changes.take();
		self.facts = message.and_then(|message| message.details.clone()).unwrap_or_default();
		if self.facts.changes.is_none() {
			self.facts.changes = changes;
		}
		let texts: Vec<&Block> = entry.blocks().iter().filter(|block| block.kind == "text").collect();
		self.output = without_trailer(&texts.iter().filter_map(|block| block.text.as_deref()).collect::<Vec<_>>().join("\n"));
		self.output_tail = texts.last().and_then(|block| block.tail.as_deref()).map(without_trailer);
		self.elided = texts.iter().map(|block| block.elided.unwrap_or(0)).sum();
		self.images = entry.blocks().iter().filter(|block| block.kind == "image").count();
		if let Some(diff) = self.facts.diff.clone() {
			self.facts.changes = Some(vec![Change {
				path: Some(self.subject.clone()),
				diff,
				added: self.facts.added.unwrap_or(0),
				removed: self.facts.removed.unwrap_or(0),
			}]);
		}
		if self.kind == Kind::Edit {
			for change in self.facts.changes.iter_mut().flatten() {
				if change.path.is_none() {
					change.path = Some(self.subject.clone());
				}
			}
			// A new file has no diff: its text is the change.
			if self.facts.changes.is_none() && !self.failed
				&& let Some(body) = &self.body {
					let lines: Vec<&str> = body.split('\n').collect();
					let diff = lines.iter().enumerate().map(|(index, line)| format!("+{}|{line}", index + 1)).collect::<Vec<_>>().join("\n");
					self.facts.changes = Some(vec![Change {
						path: Some(self.subject.clone()),
						diff,
						added: self.body_lines.unwrap_or(lines.len() as i64),
						removed: 0,
					}]);
				}
		}
	}

	/// The questions it asks, if it asks any.
	pub fn questions(&self) -> Vec<String> {
		let asked = self.arguments.get("questions").and_then(Value::as_array).into_iter().flatten();
		asked.filter_map(|question| Some(question.get("question")?.as_str()?.to_owned())).collect()
	}

	pub fn is_running(&self) -> bool {
		self.result.is_none() && !self.is_over
	}

	/// Seconds it took, by its own clock or by when its entries were saved.
	pub fn seconds(&self) -> Option<f64> {
		if let Some(ms) = self.facts.ms {
			return Some(ms / 1000.0);
		}
		Some(self.ended_at? - self.started_at?)
	}

	pub fn last_output(&self) -> &str {
		self.output_tail.as_deref().unwrap_or(&self.output)
	}

	/// The last part of the path it is about, without a line range.
	pub fn file(&self) -> String {
		file_name(&self.subject)
	}

	/// The files it changed, by name.
	pub fn files(&self) -> Vec<String> {
		let paths: Vec<&str> = self.facts.changes.iter().flatten().filter_map(|change| change.path.as_deref()).collect();
		let paths = if paths.is_empty() { vec![self.subject.as_str()] } else { paths };
		let mut names: Vec<String> = Vec::new();
		for name in paths.into_iter().map(file_name).filter(|name| !name.is_empty()) {
			if !names.contains(&name) {
				names.push(name);
			}
		}
		names
	}

	/// The files it read, wrote or edited, where a click opens them: a read at the lines it read, a change at its first
	/// changed line.
	pub fn targets(&self) -> Vec<Target> {
		let mut targets: Vec<Target> = Vec::new();
		let mut add = |target: Target| {
			if !target.path.is_empty() && !targets.iter().any(|known| known.path == target.path) {
				targets.push(target);
			}
		};
		match self.kind {
			Kind::Read => {
				let (path, lines) = read_selector(&self.subject);
				// A reader that pages by line: `offset` is the first line, `limit` how many.
				let number = |key: &str| self.arguments.get(key).and_then(Value::as_u64).and_then(|number| u32::try_from(number).ok());
				let paged = number("offset").map(|first| Lines { first: first.max(1), last: first.max(1) + number("limit").unwrap_or(1).max(1) - 1 });
				add(Target { path: path.to_owned(), lines: lines.or(paged) });
			}
			Kind::Edit => {
				for change in self.facts.changes.iter().flatten() {
					let first = change.diff.lines().find_map(|line| {
						let (number, _) = line.strip_prefix(['+', '-'])?.split_once('|')?;
						number.parse::<u32>().ok().filter(|number| *number > 0)
					});
					add(Target { path: change.path.clone().unwrap_or_else(|| self.subject.clone()), lines: first.map(|first| Lines { first, last: first }) });
				}
				add(Target { path: self.subject.clone(), lines: None });
			}
			_ => {}
		}
		targets
	}

	/// Lines added and removed by its changes.
	pub fn delta(&self) -> Option<(i64, i64)> {
		let changes = self.facts.changes.as_ref().filter(|changes| !changes.is_empty())?;
		Some(changes.iter().fold((0, 0), |(added, removed), change| (added + change.added, removed + change.removed)))
	}

	/// The part that counts of a command that does not say what it is for.
	pub fn command(&self) -> Option<String> {
		if self.kind != Kind::Run || self.intent.is_some() {
			return None;
		}
		let body = without_folder(self.body.as_deref()?);
		let parts = split_command(body);
		let first = parts.first()?;
		// These only prepare the one that does the work.
		const PREPARING: [&str; 6] = ["set ", "export ", "echo ", "cd ", "source ", "#"];
		let chosen = parts.iter().find(|part| !PREPARING.iter().any(|prefix| part.starts_with(prefix))).unwrap_or(first);
		Some(chosen.trim().to_owned())
	}

	/// What a line says: what the step is for in the model's words, or what it does.
	pub fn title(&self) -> String {
		if let Some(intent) = &self.intent {
			return intent.clone();
		}
		match self.kind {
			Kind::Run => self.command().unwrap_or_else(|| "Command".into()),
			Kind::Code => format!("Ran {}", self.language_name()),
			Kind::Edit => {
				let files = self.files();
				format!("Edited {}", if files.is_empty() { "a file".to_owned() } else { files.iter().take(3).cloned().collect::<Vec<_>>().join(", ") })
			}
			Kind::Read => format!("Read {}", self.file()),
			Kind::Search => if self.subject.is_empty() { self.tool.clone() } else { format!("Searched {}", self.subject) },
			Kind::Web => if self.subject.is_empty() { "Looked something up".into() } else { self.subject.clone() },
			Kind::Agent => {
				let names: Vec<&str> = self.facts.agents.iter().flatten().filter_map(|agent| agent.id.as_deref()).collect();
				format!("Started {}", names.join(", "))
			}
			Kind::Wait => "Waiting".into(),
			Kind::Memory => match self.tool.as_str() {
				tool if tool.eq_ignore_ascii_case("skill") => format!("Loaded {}", self.subject),
				"recall" | "reflect" => "Remembered".into(),
				_ => "Noted".into(),
			},
			Kind::Ask => "Asked you".into(),
			Kind::Todo => format!(
				"Todos: {}",
				self.arguments.get("task").and_then(Value::as_str).or_else(|| self.arguments.get("op").and_then(Value::as_str)).unwrap_or("updated")
			),
			Kind::Message => format!("To {}: {}", self.facts.to.as_deref().unwrap_or(&self.subject), first_line(self.body.as_deref().unwrap_or(""))),
			Kind::Other => if self.subject.is_empty() { self.tool.clone() } else { format!("{} {}", self.tool, self.subject) },
		}
	}

	pub fn language_name(&self) -> String {
		match self.facts.language.as_deref().or(self.arguments.get("language").and_then(Value::as_str)) {
			Some("py" | "python") => "Python".into(),
			Some("js" | "javascript" | "ts") => "JavaScript".into(),
			Some(name) => name.into(),
			None => "code".into(),
		}
	}

	pub fn language(&self) -> Language {
		if self.kind == Kind::Run {
			return Language::Shell;
		}
		Language::of(self.facts.language.as_deref().or(self.arguments.get("language").and_then(Value::as_str)).unwrap_or("ts"))
	}
}

/// Splits at new lines, `;` and `&&`, as `\n|\s*;\s+|\s+&&\s+` does.
fn split_command(command: &str) -> Vec<&str> {
	let mut parts = Vec::new();
	let mut start = 0;
	let bytes = command.as_bytes();
	let mut index = 0;
	while index < bytes.len() {
		let cut = if bytes[index] == b'\n' {
			Some((index, index + 1))
		} else if bytes[index] == b';' && bytes.get(index + 1).is_some_and(u8::is_ascii_whitespace) {
			let before = command[..index].trim_end().len();
			let after = index + 1 + (command[index + 1..].len() - command[index + 1..].trim_start().len());
			Some((before, after))
		} else if bytes[index..].starts_with(b"&&") && index > 0 && bytes[index - 1].is_ascii_whitespace() && bytes.get(index + 2).is_some_and(u8::is_ascii_whitespace) {
			let before = command[..index].trim_end().len();
			let after = index + 2 + (command[index + 2..].len() - command[index + 2..].trim_start().len());
			Some((before, after))
		} else {
			None
		};
		if let Some((end, next)) = cut {
			if end > start {
				parts.push(&command[start..end]);
			}
			start = next;
			index = next;
		} else {
			index += 1;
		}
	}
	if start < command.len() {
		parts.push(&command[start..]);
	}
	parts
}

/// The last part of a path, without a line range such as `:12-30`.
pub fn file_name(path: &str) -> String {
	// The last piece with something in it: `src/` is `src`.
	let last = path.split('/').rfind(|piece| !piece.is_empty()).unwrap_or(path);
	match last.rfind(':') {
		Some(colon) if colon + 1 < last.len() && last[colon + 1..].chars().all(|c| c.is_ascii_digit() || ",-+".contains(c)) => last[..colon].to_owned(),
		_ => last.to_owned(),
	}
}
