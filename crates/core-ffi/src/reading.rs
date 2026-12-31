//! Reading: what a model's Markdown is made of, ready for the apps to draw.

use omoi_core::markdown::{self, MarkdownBlock};

/// A block of a model's Markdown.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum TextBlock {
	Paragraph { text: String },
	Heading { level: u32, text: String },
	/// In a list, as deep as the item it belongs to.
	Code { language: String, code: String, is_nested: bool },
	Item { depth: u32, marker: String, text: String },
	Quote { text: String },
	/// The first row is the head; `trailing` are the columns set to the right.
	Table { rows: Vec<Vec<String>>, trailing: Vec<u32> },
	Rule,
}

fn small(count: usize) -> u32 {
	u32::try_from(count).expect("fewer than u32 holds")
}

impl From<MarkdownBlock> for TextBlock {
	fn from(block: MarkdownBlock) -> Self {
		match block {
			MarkdownBlock::Paragraph(text) => Self::Paragraph { text },
			MarkdownBlock::Heading(level, text) => Self::Heading { level: small(level), text },
			MarkdownBlock::Code { language, code, is_nested } => Self::Code { language, code, is_nested },
			MarkdownBlock::Item { depth, marker, text } => Self::Item { depth: small(depth), marker, text },
			MarkdownBlock::Quote(text) => Self::Quote { text },
			MarkdownBlock::Table { rows, trailing } => Self::Table { rows, trailing: trailing.into_iter().map(small).collect() },
			MarkdownBlock::Rule => Self::Rule,
		}
	}
}

/// The blocks of `text`, a model's Markdown, also while it is still being written.
#[uniffi::export]
pub fn text_blocks(text: String) -> Vec<TextBlock> {
	markdown::blocks(&text).into_iter().map(TextBlock::from).collect()
}

/// A color of code, commands and their output.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, uniffi::Enum)]
pub enum CodeInk {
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

impl From<omoi_core::highlight::Ink> for CodeInk {
	fn from(ink: omoi_core::highlight::Ink) -> Self {
		use omoi_core::highlight::Ink;
		match ink {
			Ink::Keyword => Self::Keyword,
			Ink::String => Self::String,
			Ink::Number => Self::Number,
			Ink::Type => Self::Type,
			Ink::Function => Self::Function,
			Ink::Property => Self::Property,
			Ink::Comment => Self::Comment,
			Ink::Punctuation => Self::Punctuation,
			Ink::Command => Self::Command,
			Ink::Flag => Self::Flag,
			Ink::Variable => Self::Variable,
			Ink::Path => Self::Path,
			Ink::Good => Self::Good,
			Ink::Bad => Self::Bad,
			Ink::Warning => Self::Warning,
			Ink::Faint => Self::Faint,
		}
	}
}

/// Where a color goes, in bytes of the text: `start` up to `end`.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct CodeSpan {
	pub start: u32,
	pub end: u32,
	pub ink: CodeInk,
}

fn code_spans_of(spans: Vec<omoi_core::highlight::Span>) -> Vec<CodeSpan> {
	spans.into_iter().map(|span| CodeSpan { start: small(span.range.start), end: small(span.range.end), ink: span.ink.into() }).collect()
}

/// Where which color goes when `code` is in the language named so: a code block's, or a file's name.
#[uniffi::export]
pub fn code_spans(code: String, language: String) -> Vec<CodeSpan> {
	code_spans_of(omoi_core::highlight::spans(&code, Language::of(&language)))
}

/// Where which color goes when `code` is of this family of languages.
#[uniffi::export]
pub fn code_spans_as(code: String, language: CodeLanguage) -> Vec<CodeSpan> {
	code_spans_of(omoi_core::highlight::spans(&code, language.into()))
}

/// Where which color goes when `text` is what a command put out.
#[uniffi::export]
pub fn output_spans(text: String) -> Vec<CodeSpan> {
	code_spans_of(omoi_core::highlight::output_spans(&text))
}

/// The family of languages a code block's name, or a file's, says.
#[uniffi::export]
pub fn code_language(name: String) -> CodeLanguage {
	Language::of(&name).into()
}

// MARK: Turns and rows, ready to draw

use omoi_core::entry::{Facts, Job, NoticeFile, NoticeNote};
use omoi_core::highlight::Language;
use omoi_core::rows::{Row, summary};
use omoi_core::step::{Kind, Step};
use omoi_core::turn::{Event, EventKind, Prompt, Turn, Work};

use crate::JsonObject;

/// What a step does, by its tool.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, uniffi::Enum)]
pub enum StepKind {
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

impl From<Kind> for StepKind {
	fn from(kind: Kind) -> Self {
		match kind {
			Kind::Run => Self::Run,
			Kind::Code => Self::Code,
			Kind::Read => Self::Read,
			Kind::Search => Self::Search,
			Kind::Edit => Self::Edit,
			Kind::Web => Self::Web,
			Kind::Agent => Self::Agent,
			Kind::Message => Self::Message,
			Kind::Todo => Self::Todo,
			Kind::Wait => Self::Wait,
			Kind::Ask => Self::Ask,
			Kind::Memory => Self::Memory,
			Kind::Other => Self::Other,
		}
	}
}

/// How code is colored: by its language's family.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, uniffi::Enum)]
pub enum CodeLanguage {
	Shell,
	Script,
	Python,
	C,
	Data,
	Markup,
	Prose,
}

impl From<CodeLanguage> for Language {
	fn from(language: CodeLanguage) -> Self {
		match language {
			CodeLanguage::Shell => Self::Shell,
			CodeLanguage::Script => Self::Script,
			CodeLanguage::Python => Self::Python,
			CodeLanguage::C => Self::C,
			CodeLanguage::Data => Self::Data,
			CodeLanguage::Markup => Self::Markup,
			CodeLanguage::Prose => Self::Prose,
		}
	}
}

impl From<Language> for CodeLanguage {
	fn from(language: Language) -> Self {
		match language {
			Language::Shell => Self::Shell,
			Language::Script => Self::Script,
			Language::Python => Self::Python,
			Language::C => Self::C,
			Language::Data => Self::Data,
			Language::Markup => Self::Markup,
			Language::Prose => Self::Prose,
		}
	}
}

/// One tool call and what came of it, with what its line says.
#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct ReadStep {
	pub id: String,
	/// What its result refers to.
	pub call: String,
	pub tool: String,
	pub kind: StepKind,
	/// What it is for, in the model's words.
	pub intent: Option<String>,
	/// The file, address, pattern or query it is about.
	pub subject: String,
	/// The command, code or text it carries.
	pub body: Option<String>,
	pub body_lines: Option<i64>,
	pub arguments: JsonObject,
	pub facts: Facts,
	/// The start of its output, its end if that is apart, and how much is between them.
	pub output: String,
	pub output_tail: Option<String>,
	pub elided: i64,
	pub images: u32,
	/// The entry it was called in, and the one with its whole output, once it ended.
	pub source: Option<String>,
	pub result: Option<String>,
	pub failed: bool,
	/// Seconds since 1970.
	pub started_at: Option<f64>,
	pub ended_at: Option<f64>,
	/// Nothing works on it any more, with or without a result.
	pub is_over: bool,
	pub is_running: bool,
	/// What its line says: what it is for in the model's words, or what it does.
	pub title: String,
	/// The part that counts of a command that does not say what it is for.
	pub command: Option<String>,
	pub language_name: String,
	pub language: CodeLanguage,
	/// The last part of the path it is about, without a line range.
	pub file: String,
	/// The files it changed, by name.
	pub files: Vec<String>,
	/// Seconds it took, by its own clock or by when its entries were saved.
	pub seconds: Option<f64>,
}

impl From<&Step> for ReadStep {
	fn from(step: &Step) -> Self {
		Self {
			id: step.id.clone(),
			call: step.call.clone(),
			tool: step.tool.clone(),
			kind: step.kind.into(),
			intent: step.intent.clone(),
			subject: step.subject.clone(),
			body: step.body.clone(),
			body_lines: step.body_lines,
			arguments: step.arguments.clone(),
			facts: step.facts.clone(),
			output: step.output.clone(),
			output_tail: step.output_tail.clone(),
			elided: step.elided,
			images: small(step.images),
			source: step.source.clone(),
			result: step.result.clone(),
			failed: step.failed,
			started_at: step.started_at,
			ended_at: step.ended_at,
			is_over: step.is_over,
			is_running: step.is_running(),
			title: step.title(),
			command: step.command(),
			language_name: step.language_name(),
			language: step.language().into(),
			file: step.file(),
			files: step.files(),
			seconds: step.seconds(),
		}
	}
}

/// What happened beside the model's own work.
#[derive(Debug, Clone, PartialEq, uniffi::Enum)]
pub enum TurnEventKind {
	Jobs { jobs: Vec<Job> },
	/// An agent is done, and what it wrote.
	Report { job: Job },
	Message { from: String, text: String },
	Advice { notes: Vec<NoticeNote> },
	Files { files: Vec<NoticeFile> },
	Compacted { summary: String },
	Model { name: String },
	Thinking { level: String },
	Command { command: String, output: String, failed: bool },
	Stopped,
	/// And how many times in a row it failed that way.
	Failure { text: String, times: u32 },
	Note { text: String },
}

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct TurnEvent {
	pub id: String,
	pub kind: TurnEventKind,
}

impl From<&Event> for TurnEvent {
	fn from(event: &Event) -> Self {
		let kind = match &event.kind {
			EventKind::Jobs(jobs) => TurnEventKind::Jobs { jobs: jobs.clone() },
			EventKind::Report(job) => TurnEventKind::Report { job: job.clone() },
			EventKind::Message { from, text } => TurnEventKind::Message { from: from.clone(), text: text.clone() },
			EventKind::Advice(notes) => TurnEventKind::Advice { notes: notes.clone() },
			EventKind::Files(files) => TurnEventKind::Files { files: files.clone() },
			EventKind::Compacted { summary } => TurnEventKind::Compacted { summary: summary.clone() },
			EventKind::Model(name) => TurnEventKind::Model { name: name.clone() },
			EventKind::Thinking(level) => TurnEventKind::Thinking { level: level.clone() },
			EventKind::Command { command, output, failed } => TurnEventKind::Command { command: command.clone(), output: output.clone(), failed: *failed },
			EventKind::Stopped => TurnEventKind::Stopped,
			EventKind::Failure { text, times } => TurnEventKind::Failure { text: text.clone(), times: small(*times) },
			EventKind::Note(text) => TurnEventKind::Note { text: text.clone() },
		};
		Self { id: event.id.clone(), kind }
	}
}

/// A piece of a turn's work, in the order it came.
#[derive(Debug, Clone, PartialEq, uniffi::Enum)]
#[allow(clippy::large_enum_variant, reason = "UniFFI hands enums across by value, and most of a turn's work is steps")]
pub enum TurnWork {
	/// What the model thought, and how much of it is left out here.
	Thought { id: String, text: String, elided: i64 },
	Step { step: ReadStep },
	/// Something the model said along the way.
	Said { id: String, text: String },
	Event { event: TurnEvent },
}

impl From<&Work> for TurnWork {
	fn from(work: &Work) -> Self {
		match work {
			Work::Thought { id, text, elided } => Self::Thought { id: id.clone(), text: text.clone(), elided: *elided },
			Work::Step(step) => Self::Step { step: step.into() },
			Work::Said { id, text } => Self::Said { id: id.clone(), text: text.clone() },
			Work::Event(event) => Self::Event { event: event.into() },
		}
	}
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct TurnPrompt {
	pub text: String,
	pub images: u32,
}

impl From<&Prompt> for TurnPrompt {
	fn from(prompt: &Prompt) -> Self {
		Self { text: prompt.text.clone(), images: small(prompt.images) }
	}
}

/// One request and everything that came of it, in the order it came.
#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct ReadTurn {
	pub id: String,
	pub prompt: Option<TurnPrompt>,
	pub work: Vec<TurnWork>,
	pub started_at: Option<f64>,
	pub ended_at: Option<f64>,
	pub cost: f64,
}

impl From<&Turn> for ReadTurn {
	fn from(turn: &Turn) -> Self {
		Self { id: turn.id.clone(), prompt: turn.prompt.as_ref().map(TurnPrompt::from), work: turn.work.iter().map(TurnWork::from).collect(), started_at: turn.started_at, ended_at: turn.ended_at, cost: turn.cost }
	}
}

/// A text ready to draw: its Markdown blocks, and the colors of each of its code blocks, by the block's place.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct ReadText {
	pub text: String,
	pub blocks: Vec<TextBlock>,
	pub colors: Vec<BlockColors>,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct BlockColors {
	pub block: u32,
	pub spans: Vec<CodeSpan>,
}

fn read_text(text: &str) -> ReadText {
	let made = markdown::blocks(text);
	let colors = made
		.iter()
		.enumerate()
		.filter_map(|(at, block)| match block {
			MarkdownBlock::Code { language, code, .. } => Some(BlockColors { block: small(at), spans: code_spans(code.clone(), language.clone()) }),
			_ => None,
		})
		.collect();
	ReadText { text: text.to_owned(), blocks: made.into_iter().map(TextBlock::from).collect(), colors }
}

/// A piece of the conversation as the list shows it, ready to draw.
#[derive(Debug, Clone, PartialEq, uniffi::Enum)]
pub enum ReadRow {
	Prompt { id: String, prompt: TurnPrompt },
	/// Thoughts that no step came of, or not yet: the newest ones are what it works on now.
	Thoughts { id: String, texts: Vec<String>, is_newest: bool },
	/// What the model said, wherever in its turn.
	Text { id: String, text: ReadText },
	/// A phase: everything done and thought between two pieces of text, in order, and what it adds up to.
	Work { id: String, items: Vec<TurnWork>, summary: String },
}

impl From<&Row> for ReadRow {
	fn from(row: &Row) -> Self {
		match row {
			Row::Prompt { id, prompt } => Self::Prompt { id: id.clone(), prompt: prompt.into() },
			Row::Thoughts { id, texts, is_newest } => Self::Thoughts { id: id.clone(), texts: texts.clone(), is_newest: *is_newest },
			Row::Text { id, text } => Self::Text { id: id.clone(), text: read_text(text) },
			Row::Work { id, items } => Self::Work { id: id.clone(), items: items.iter().map(TurnWork::from).collect(), summary: summary(items) },
			Row::Past { .. } => unreachable!("the apps' rows fold no turn"),
		}
	}
}

/// The turns and the rows of entries the app read itself, such as an agent's transcript; `is_working` while its last
/// turn runs.
#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct Read {
	pub turns: Vec<ReadTurn>,
	pub rows: Vec<ReadRow>,
}

#[uniffi::export]
pub fn read_entries(entries: Vec<crate::Entry>, is_working: bool) -> Read {
	let turns = Turn::turns(&entries);
	Read { rows: Row::phases(&turns, is_working).iter().map(ReadRow::from).collect(), turns: turns.iter().map(ReadTurn::from).collect() }
}

impl From<StepKind> for Kind {
	fn from(kind: StepKind) -> Self {
		match kind {
			StepKind::Run => Self::Run,
			StepKind::Code => Self::Code,
			StepKind::Read => Self::Read,
			StepKind::Search => Self::Search,
			StepKind::Edit => Self::Edit,
			StepKind::Web => Self::Web,
			StepKind::Agent => Self::Agent,
			StepKind::Message => Self::Message,
			StepKind::Todo => Self::Todo,
			StepKind::Wait => Self::Wait,
			StepKind::Ask => Self::Ask,
			StepKind::Memory => Self::Memory,
			StepKind::Other => Self::Other,
		}
	}
}

impl From<ReadStep> for Step {
	fn from(step: ReadStep) -> Self {
		Self {
			id: step.id,
			call: step.call,
			tool: step.tool,
			kind: step.kind.into(),
			intent: step.intent,
			subject: step.subject,
			body: step.body,
			body_lines: step.body_lines,
			arguments: step.arguments,
			facts: step.facts,
			output: step.output,
			output_tail: step.output_tail,
			elided: step.elided,
			images: step.images as usize,
			source: step.source,
			result: step.result,
			failed: step.failed,
			started_at: step.started_at,
			ended_at: step.ended_at,
			is_over: step.is_over,
		}
	}
}

/// What a tool's name says the step does.
#[uniffi::export]
pub fn step_kind(tool: String) -> StepKind {
	Kind::of(&tool).into()
}

/// A step shown cut, whole: as its call is written in `called`, the entry it was called in, ended by `ended`, the
/// entry with its whole result.
#[uniffi::export]
pub fn whole_step(shown: ReadStep, called: crate::Entry, ended: crate::Entry) -> ReadStep {
	let call = called.blocks().iter().find(|block| block.id.as_deref() == Some(shown.call.as_str()));
	let mut step = match call {
		Some(call) => Step::new(call, shown.id.clone(), Some(called.id.clone()), shown.started_at),
		None => shown.into(),
	};
	step.end(&ended);
	(&step).into()
}
