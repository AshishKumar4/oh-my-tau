//! Colors for code, commands and their output, found in one pass without knowing the whole grammar of a language.

use std::collections::HashSet;
use std::ops::Range;
use std::sync::LazyLock;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Ink {
	Keyword,
	String,
	Number,
	Type,
	Function,
	Property,
	Comment,
	Punctuation,
	/// Of a shell: the program, an option, a variable.
	Command,
	Flag,
	Variable,
	/// Of an output: a path, and words that say how it went.
	Path,
	Good,
	Bad,
	Warning,
	Faint,
}

/// Where a color goes, in bytes of the text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Span {
	pub range: Range<usize>,
	pub ink: Ink,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Language {
	Shell,
	Script,
	Python,
	C,
	Data,
	Markup,
	Prose,
}

impl Language {
	/// By the name in a code block, or the end of a file's name.
	pub fn of(name: &str) -> Language {
		let name = name.to_lowercase();
		// The last piece with something in it: `e.` is `e`.
		let last = name.split('.').rfind(|piece| !piece.is_empty()).unwrap_or(&name);
		match last {
			"sh" | "bash" | "zsh" | "shell" | "console" | "fish" => Language::Shell,
			"py" | "python" | "pyi" | "ipynb" | "rb" | "ruby" => Language::Python,
			"json" | "jsonl" | "yaml" | "yml" | "toml" | "ini" | "conf" | "env" | "service" => Language::Data,
			"html" | "xml" | "svg" | "vue" | "plist" => Language::Markup,
			"md" | "markdown" | "txt" | "text" | "log" | "" => Language::Prose,
			"c" | "h" | "cpp" | "cc" | "hpp" | "cu" | "rs" | "rust" | "go" | "java" | "kt" | "swift" | "cs" | "zig" | "metal" => Language::C,
			_ => Language::Script,
		}
	}
}

/// Where which color goes when `text` is code.
pub fn spans(text: &str, language: Language) -> Vec<Span> {
	let mut lexer = Lexer::new(text, language);
	match language {
		Language::Prose => Vec::new(),
		Language::Shell => lexer.shell(),
		_ => lexer.code(),
	}
}

/// Where which color goes when `text` is what a command put out.
pub fn output_spans(text: &str) -> Vec<Span> {
	if text.contains("\n@@ ") || text.starts_with("diff --git") {
		return diff_spans(text);
	}
	Lexer::new(text, Language::Prose).output()
}

fn diff_spans(text: &str) -> Vec<Span> {
	let mut spans = Vec::new();
	let mut start = 0;
	for line in text.split('\n') {
		let ink = if line.starts_with("@@") || line.starts_with("diff ") || line.starts_with("+++") || line.starts_with("---") {
			Some(Ink::Path)
		} else if line.starts_with('+') {
			Some(Ink::Good)
		} else if line.starts_with('-') {
			Some(Ink::Bad)
		} else {
			None
		};
		if let Some(ink) = ink {
			spans.push(Span { range: start..start + line.len(), ink });
		}
		start += line.len() + 1;
	}
	spans
}

struct Lexer<'a> {
	text: &'a str,
	language: Language,
	at: usize,
	spans: Vec<Span>,
}

const KEYWORD_LIST: &str = "abstract actor any as assert async await break case catch class const continue crate def default defer del do elif else enum except export extends \
extension extern final finally fn for from func function global go guard if impl implements import in inline init inout interface internal is lambda let \
loop match mod module move mut namespace new nonisolated not of operator or and override package pass private protocol pub public raise readonly ref \
return satisfies self sizeof some static struct super switch template then this throw throws trait try type typealias typedef typeof union unless unsafe \
until use using var virtual void where while with yield chan select range map end begin elsif echo print";
static KEYWORDS: LazyLock<HashSet<&str>> = LazyLock::new(|| KEYWORD_LIST.split(' ').collect());
const CONSTANTS: [&str; 9] = ["true", "false", "nil", "null", "None", "True", "False", "undefined", "NaN"];
const GOOD: [&str; 15] = ["ok", "pass", "passed", "passes", "success", "successful", "succeeded", "done", "ready", "active", "green", "completed", "installed", "built", "up"];
const BAD: [&str; 17] = ["error", "errors", "fail", "failed", "fails", "failure", "failures", "fatal", "panic", "exception", "denied", "refused", "killed", "traceback", "invalid", "missing", "crashed"];
const WARNING: [&str; 9] = ["warn", "warning", "warnings", "deprecated", "skipped", "timeout", "retry", "retrying", "pending"];

fn is_word(c: char) -> bool {
	c.is_alphanumeric() || c == '_'
}

impl<'a> Lexer<'a> {
	fn new(text: &'a str, language: Language) -> Self {
		Lexer { text, language, at: 0, spans: Vec::new() }
	}

	fn is_done(&self) -> bool {
		self.at >= self.text.len()
	}

	fn now(&self) -> char {
		self.text[self.at..].chars().next().unwrap_or('\0')
	}

	fn peek(&self, offset: usize) -> Option<char> {
		self.text[self.at..].chars().nth(offset)
	}

	fn starts(&self, prefix: &str) -> bool {
		self.text[self.at..].starts_with(prefix)
	}

	fn step(&mut self, count: usize) {
		for _ in 0..count {
			if self.is_done() {
				return;
			}
			self.at += self.now().len_utf8();
		}
	}

	fn skip(&mut self, test: impl Fn(char) -> bool) {
		while !self.is_done() && test(self.now()) {
			self.step(1);
		}
	}

	fn paint(&mut self, ink: Ink, body: impl FnOnce(&mut Self)) {
		let start = self.at;
		body(self);
		if self.at > start {
			self.spans.push(Span { range: start..self.at, ink });
		}
	}

	fn before(&self) -> Option<char> {
		self.text[..self.at].chars().next_back()
	}

	fn string(&mut self, quote: char, spans_lines: bool) {
		self.paint(Ink::String, |lexer| {
			let triple: String = std::iter::repeat_n(quote, 3).collect();
			let is_triple = lexer.starts(&triple);
			lexer.step(if is_triple { 3 } else { 1 });
			while !lexer.is_done() {
				let now = lexer.now();
				if now == '\\' {
					lexer.step(2);
					continue;
				}
				if now == '\n' && !spans_lines && !is_triple {
					return;
				}
				if if is_triple { lexer.starts(&triple) } else { now == quote } {
					lexer.step(if is_triple { 3 } else { 1 });
					return;
				}
				lexer.step(1);
			}
		});
	}

	fn code(&mut self) -> Vec<Span> {
		while !self.is_done() {
			let c = self.now();
			if c.is_whitespace() {
				self.step(1);
				continue;
			}
			let hashes = matches!(self.language, Language::Python | Language::Data);
			if self.starts("//") && !hashes || c == '#' && hashes || self.starts("--") && self.language == Language::Data {
				self.paint(Ink::Comment, |lexer| lexer.skip(|c| c != '\n'));
			} else if self.starts("/*") {
				self.paint(Ink::Comment, |lexer| {
					while !lexer.is_done() && !lexer.starts("*/") {
						lexer.step(1);
					}
					lexer.step(2);
				});
			} else if c == '"' || c == '`' {
				self.string(c, c == '`');
				self.key_before();
			} else if c == '\'' {
				// Not a Rust lifetime.
				if self.language == Language::C && self.peek(2).is_some_and(|next| next != '\'') && self.peek(1) != Some('\\') {
					self.step(1);
				} else {
					self.string('\'', false);
				}
			} else if c.is_numeric() {
				self.paint(Ink::Number, |lexer| lexer.skip(|c| is_word(c) || c == '.'));
			} else if c == '@' || c == '#' {
				self.paint(Ink::Keyword, |lexer| {
					lexer.step(1);
					lexer.skip(is_word);
				});
			} else if c == '<' && self.language == Language::Markup {
				self.paint(Ink::Keyword, |lexer| lexer.skip(|c| !c.is_whitespace() && c != '>'));
			} else if c.is_alphabetic() || c == '_' || c == '$' {
				let start = self.at;
				self.step(1);
				self.skip(is_word);
				self.word(start..self.at);
			} else {
				self.paint(Ink::Punctuation, |lexer| lexer.skip(|c| !is_word(c) && !c.is_whitespace() && !"\"'`@#$/<".contains(c)));
				if !self.is_done() && self.now() == c {
					self.step(1);
				}
			}
		}
		std::mem::take(&mut self.spans)
	}

	fn word(&mut self, range: Range<usize>) {
		let word = &self.text[range.clone()];
		let is_member = range.start > 0 && self.text[..range.start].ends_with('.');
		let next = if self.is_done() { None } else { Some(self.now()) };
		let ink = if CONSTANTS.contains(&word) {
			Some(Ink::Number)
		} else if !is_member && KEYWORDS.contains(word) {
			Some(Ink::Keyword)
		} else if next == Some('(') {
			Some(Ink::Function)
		} else if word.starts_with(char::is_uppercase) {
			Some(Ink::Type)
		} else if next == Some(':') && self.language == Language::Data || is_member {
			Some(Ink::Property)
		} else {
			None
		};
		if let Some(ink) = ink {
			self.spans.push(Span { range, ink });
		}
	}

	/// A string that names a field, as in JSON.
	fn key_before(&mut self) {
		if matches!(self.language, Language::Data | Language::Script) && !self.is_done() && self.now() == ':'
			&& let Some(last) = self.spans.last_mut() {
				last.ink = Ink::Property;
			}
	}

	fn shell(&mut self) -> Vec<Span> {
		// The next word is a program.
		let mut is_start = true;
		while !self.is_done() {
			let c = self.now();
			if c == '\n' {
				is_start = true;
				self.step(1);
			} else if c.is_whitespace() {
				self.step(1);
			} else if c == '\\' {
				self.step(2);
			} else if c == '#' && self.before().is_none_or(char::is_whitespace) {
				self.paint(Ink::Comment, |lexer| lexer.skip(|c| c != '\n'));
			} else if c == '\'' || c == '"' {
				self.string(c, true);
				is_start = false;
			} else if c == '$' {
				if self.peek(1) == Some('(') {
					self.paint(Ink::Punctuation, |lexer| lexer.step(2));
					is_start = true;
				} else {
					self.paint(Ink::Variable, |lexer| {
						lexer.step(1);
						if !lexer.is_done() && lexer.now() == '{' {
							lexer.skip(|c| c != '}');
							lexer.step(1);
						} else {
							lexer.skip(is_word);
						}
					});
				}
			} else if "|&;(){}<>".contains(c) {
				self.paint(Ink::Punctuation, |lexer| lexer.skip(|c| "|&;(){}<>".contains(c)));
				if c != '<' && c != '>' {
					is_start = true;
				}
			} else {
				let start = self.at;
				self.skip(|c| !c.is_whitespace() && !"|&;(){}<>'\"$\\".contains(c));
				if self.at == start {
					self.step(1);
					continue;
				}
				let word = &self.text[start..self.at];
				if is_start
					&& let Some(equals) = word.find('=').filter(|equals| *equals > 0) {
						self.spans.push(Span { range: start..start + equals, ink: Ink::Variable });
						continue;
					}
				let ink = if ["do", "then", "else", "if", "while", "for", "in", "done", "fi", "case", "esac", "until", "elif"].contains(&word) {
					is_start = !["for", "in", "done", "fi", "case", "esac"].contains(&word);
					Some(Ink::Keyword)
				} else if is_start {
					is_start = ["sudo", "time", "exec", "nohup", "env", "timeout", "xargs", "nice"].contains(&word);
					Some(Ink::Command)
				} else if word.starts_with('-') {
					Some(Ink::Flag)
				} else if word.contains('/') {
					Some(Ink::Path)
				} else if word.chars().all(|c| c.is_ascii_digit()) {
					Some(Ink::Number)
				} else {
					None
				};
				if let Some(ink) = ink {
					self.spans.push(Span { range: start..self.at, ink });
				}
			}
		}
		std::mem::take(&mut self.spans)
	}

	fn output(&mut self) -> Vec<Span> {
		while !self.is_done() {
			let c = self.now();
			if "✓✔✅●".contains(c) {
				self.paint(Ink::Good, |lexer| lexer.step(1));
			} else if "✗✘❌✖".contains(c) {
				self.paint(Ink::Bad, |lexer| lexer.step(1));
			} else if c == '"' {
				self.string('"', false);
				if !self.is_done() && self.now() == ':'
					&& let Some(last) = self.spans.last_mut() {
						last.ink = Ink::Property;
					}
			} else if is_word(c) || c == '/' || c == '~' {
				let start = self.at;
				self.skip(|c| is_word(c) || "/.-_~@+%:".contains(c));
				let word = &self.text[start..self.at];
				let plain = word.trim_matches([':', '.', '-']).to_lowercase();
				let ink = if GOOD.contains(&plain.as_str()) {
					Some(Ink::Good)
				} else if BAD.contains(&plain.as_str()) {
					Some(Ink::Bad)
				} else if WARNING.contains(&plain.as_str()) {
					Some(Ink::Warning)
				} else if word.contains('/') && word.chars().count() > 2 {
					Some(Ink::Path)
				} else if c.is_numeric() {
					Some(Ink::Number)
				} else if word.ends_with(':') && word.chars().count() > 2 {
					Some(Ink::Property)
				} else if word[word.chars().next().map_or(0, char::len_utf8)..].contains('.')
					&& word.chars().next_back().is_some_and(char::is_alphabetic)
					&& word.chars().next().is_some_and(char::is_alphabetic)
				{
					Some(Ink::Path)
				} else {
					None
				};
				if let Some(ink) = ink {
					self.spans.push(Span { range: start..self.at, ink });
				}
			} else if "│├└─┌┐┘┤┬┴┼|=".contains(c) {
				self.paint(Ink::Faint, |lexer| lexer.step(1));
			} else {
				self.step(1);
			}
		}
		std::mem::take(&mut self.spans)
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn inks(text: &str, spans: &[Span]) -> Vec<String> {
		spans.iter().filter(|span| span.ink != Ink::Punctuation).map(|span| format!("{}={:?}", &text[span.range.clone()], span.ink)).collect()
	}

	#[test]
	fn colors_code_commands_and_output() {
		let code = "const pool = await shared(8); // once";
		assert_eq!(inks(code, &spans(code, Language::of("a.ts"))), ["const=Keyword", "await=Keyword", "shared=Function", "8=Number", "// once=Comment"]);
		// A name's last piece with something in it, as the apps read it.
		assert_eq!((Language::of("e."), Language::of(""), Language::of("."), Language::of("x.PY")), (Language::Script, Language::Prose, Language::Script, Language::Python));
		let shell = "cd ~/x && FOO=1 rg -n \"a b\" $DIR | head -5";
		assert_eq!(
			inks(shell, &spans(shell, Language::Shell)),
			["cd=Command", "~/x=Path", "FOO=Variable", "rg=Command", "-n=Flag", "\"a b\"=String", "$DIR=Variable", "head=Command", "-5=Flag"]
		);
		let output = "✓ 24 pass\nsrc/a.ts:12: error: bad";
		assert_eq!(inks(output, &output_spans(output)), ["✓=Good", "24=Number", "pass=Good", "src/a.ts:12:=Path", "error:=Bad"]);
		// Unfinished code, as it is while it is being written, must end too.
		for text in ["\"open", "/* open", "'", "$", "${", "a\\", "🧪 `", "<div", "@", "#"] {
			for language in [Language::Shell, Language::Script, Language::Python, Language::C, Language::Data, Language::Markup] {
				spans(text, language);
			}
			output_spans(text);
		}
	}
}
