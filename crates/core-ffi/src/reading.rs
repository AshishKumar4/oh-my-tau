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
	/// A picture in a file of the computer, and what it is said to show.
	Picture { path: String, text: String },
	Rule,
	/// A formula on lines of its own: its TeX, and all of it as written, which is what is copied of it.
	Math { tex: String, source: String },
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
			MarkdownBlock::Picture { path, text } => Self::Picture { path, text },
			MarkdownBlock::Rule => Self::Rule,
			MarkdownBlock::Math { tex, source } => Self::Math { tex, source },
		}
	}
}

/// The blocks of `text`, a model's Markdown, also while it is still being written.
#[uniffi::export]
pub fn text_blocks(text: String) -> Vec<TextBlock> {
	markdown::blocks(&text).into_iter().map(TextBlock::from).collect()
}

/// A run of a line of Markdown, set as one.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct InlineRun {
	/// What is shown; of a formula, all of it as written, marks and all.
	pub text: String,
	pub strong: bool,
	pub emphasis: bool,
	pub code: bool,
	pub strike: bool,
	/// Where it leads: a web or mail address.
	pub link: Option<String>,
	/// The file it names on the computer: for sure where a link names it, else code written as a file's name, which
	/// may name none.
	pub file: Option<crate::files::FileTarget>,
	pub file_is_link: bool,
	/// A formula's TeX, as written between its marks.
	pub tex: Option<String>,
	/// A formula written to stand on a line of its own, which stands in a line here: in a list, a quote or a table.
	pub is_display: bool,
}

/// The runs of one line of Markdown, as every app sets them: emphasis, code, links, addresses written as they are,
/// and formulas, which keep what is written between their marks.
#[uniffi::export]
pub fn inline_runs(text: String) -> Vec<InlineRun> {
	markdown::inline(&text)
		.into_iter()
		.map(|run| {
			let style = run.style;
			InlineRun {
				text: run.text,
				strong: style.strong,
				emphasis: style.emphasis,
				code: style.code,
				strike: style.strike,
				link: style.link,
				file_is_link: style.file.as_ref().is_some_and(|file| file.is_link),
				file: style.file.map(|file| file.target.into()),
				is_display: style.math.as_ref().is_some_and(|formula| formula.display),
				tex: style.math.map(|formula| formula.tex),
			}
		})
		.collect()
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

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use omoi_core::entry::{Facts, Job, NoticeFile, NoticeNote};
use omoi_core::highlight::Language;
use omoi_core::rows::Row;
use omoi_core::step::{Kind, Step};
use omoi_core::tally::{ChangedFile, Tally};
use omoi_core::turn::{Event, EventKind, Prompt, Turn, Work};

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
	/// The questions it asks, if it asks any.
	pub questions: Vec<String>,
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
	pub started_at: Option<SystemTime>,
	pub ended_at: Option<SystemTime>,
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
	/// The files it read, wrote or edited, where a click opens them.
	pub targets: Vec<crate::files::FileTarget>,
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
			questions: step.questions(),
			facts: step.facts.clone(),
			output: step.output.clone(),
			output_tail: step.output_tail.clone(),
			elided: step.elided,
			images: small(step.images),
			source: step.source.clone(),
			result: step.result.clone(),
			failed: step.failed,
			started_at: step.started_at.map(time),
			ended_at: step.ended_at.map(time),
			is_over: step.is_over,
			is_running: step.is_running(),
			title: step.title(),
			command: step.command(),
			language_name: step.language_name(),
			language: step.language().into(),
			file: step.file(),
			files: step.files(),
			targets: step.targets().into_iter().map(crate::files::FileTarget::from).collect(),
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
	/// Work the computer keeps back until the reader opens it, and what it adds up to: `Core::unfold` with `from` brings
	/// its steps.
	Kept { from: String, tally: WorkTally },
}

/// What a stretch of work adds up to: its one closed line.
#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct WorkTally {
	/// "Ran 4 commands, edited 2 files".
	pub words: String,
	pub failed: i64,
	/// The files that changed, each once.
	pub changes: Vec<ChangedFile>,
	/// What its last step was.
	pub last: Option<StepKind>,
	/// How long it took, once that is worth telling.
	pub seconds: Option<f64>,
}

impl From<&Tally> for WorkTally {
	fn from(tally: &Tally) -> Self {
		Self {
			words: tally.words(),
			failed: tally.failed,
			changes: tally.changes.clone(),
			last: tally.kind().map(StepKind::from),
			seconds: tally.seconds(),
		}
	}
}

impl From<&Work> for TurnWork {
	fn from(work: &Work) -> Self {
		match work {
			Work::Thought { id, text, elided } => Self::Thought { id: id.clone(), text: text.clone(), elided: *elided },
			Work::Step(step) => Self::Step { step: step.into() },
			Work::Said { id, text } => Self::Said { id: id.clone(), text: text.clone() },
			Work::Event(event) => Self::Event { event: event.into() },
			Work::Kept(stretch) => Self::Kept { from: stretch.from.clone(), tally: (&stretch.tally).into() },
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
	/// The files its steps changed, each once, counted. Its work, with each change whole, is in the rows that show it:
	/// a turn crosses again with each step, and a busy one has changed many files.
	pub changes: Vec<ChangedFile>,
	/// Its last step has no result yet.
	pub awaits_result: bool,
	pub started_at: Option<SystemTime>,
	pub ended_at: Option<SystemTime>,
	pub cost: f64,
}

impl From<&Turn> for ReadTurn {
	fn from(turn: &Turn) -> Self {
		let steps = || turn.work.iter().filter_map(|work| if let Work::Step(step) = work { Some(step) } else { None });
		Self {
			id: turn.id.clone(),
			prompt: turn.prompt.as_ref().map(TurnPrompt::from),
			changes: Tally::of(&turn.work).changes,
			awaits_result: steps().next_back().is_some_and(|step| step.result.is_none()),
			started_at: turn.started_at.map(time),
			ended_at: turn.ended_at.map(time),
			cost: turn.cost,
		}
	}
}

/// When, from seconds since 1970.
fn time(seconds: f64) -> SystemTime {
	let since = Duration::from_secs_f64(seconds.abs());
	if seconds < 0.0 { UNIX_EPOCH - since } else { UNIX_EPOCH + since }
}

fn seconds(time: SystemTime) -> f64 {
	match time.duration_since(UNIX_EPOCH) {
		Ok(since) => since.as_secs_f64(),
		Err(before) => -before.duration().as_secs_f64(),
	}
}

/// A piece of the conversation as the list shows it, ready to draw.
#[derive(Debug, Clone, PartialEq, uniffi::Enum)]
pub enum ReadRow {
	Prompt { id: String, prompt: TurnPrompt },
	/// Thoughts that no step came of, or not yet: the newest ones are what it works on now.
	Thoughts { id: String, texts: Vec<String>, is_newest: bool },
	/// What the model said, wherever in its turn: its Markdown is read where it shows (`text_blocks`).
	Text { id: String, text: String },
	/// A phase: everything done and thought between two pieces of text, in order, and what it adds up to.
	Work { id: String, items: Vec<TurnWork>, tally: WorkTally },
}

impl From<&Row> for ReadRow {
	fn from(row: &Row) -> Self {
		match row {
			Row::Prompt { id, prompt } => Self::Prompt { id: id.clone(), prompt: prompt.into() },
			Row::Thoughts { id, texts, is_newest } => Self::Thoughts { id: id.clone(), texts: texts.clone(), is_newest: *is_newest },
			Row::Text { id, text } => Self::Text { id: id.clone(), text: text.clone() },
			Row::Work { id, items } => Self::Work { id: id.clone(), items: items.iter().map(TurnWork::from).collect(), tally: (&Tally::of(items)).into() },
			Row::Past { .. } => unreachable!("the apps' rows fold no turn"),
		}
	}
}

/// The rows of entries the app read itself, such as an agent's transcript; `is_working` while its last turn runs.
#[uniffi::export]
pub fn read_entries(entries: Vec<crate::Entry>, is_working: bool) -> Vec<ReadRow> {
	Row::phases(&Turn::turns(&entries), is_working).iter().map(ReadRow::from).collect()
}

/// What a tool's name says the step does.
#[uniffi::export]
pub fn step_kind(tool: String) -> StepKind {
	Kind::of(&tool).into()
}

/// A step shown cut, whole: as its call is written in `called`, the entry it was called in, ended by `ended`, the
/// entry with its whole result; none where `called` has no such call.
#[uniffi::export]
pub fn whole_step(shown: ReadStep, called: crate::Entry, ended: crate::Entry) -> Option<ReadStep> {
	let call = called.blocks().iter().find(|block| block.id.as_deref() == Some(shown.call.as_str()))?;
	let mut step = Step::new(call, shown.id, Some(called.id.clone()), shown.started_at.map(seconds));
	step.end(&ended);
	Some((&step).into())
}
