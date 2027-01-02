//! The apps' reading of a conversation, as the Mac read it before it moved here: the turns, the rows while a turn runs
//! and after, the Markdown blocks of every text and the colors of every code block of a made-up conversation
//! (`fixtures/reading`, written by its `make.py`) are what the Mac's Swift made of it, line for line. Where the rule was
//! decided otherwise since, the fixture says so in its README.

use omoi_core::entry::{Entry, Facts};
use omoi_core::highlight::{Language, spans};
use omoi_core::markdown::{MarkdownBlock, blocks};
use omoi_core::rows::Row;
use omoi_core::tally::Tally;
use omoi_core::turn::{Turn, Work};
use serde_json::{Value, json};

fn fixture(name: &str) -> String {
	std::fs::read_to_string(format!("{}/tests/fixtures/reading/{name}", env!("CARGO_MANIFEST_DIR"))).expect("a fixture")
}

fn lines(name: &str) -> Vec<Value> {
	fixture(name).lines().map(|line| serde_json::from_str(line).expect("a line of JSON")).collect()
}

fn when(date: Option<f64>) -> Value {
	date.map_or(Value::Null, |seconds| json!((seconds * 1000.0).round() as i64))
}

fn facts(facts: &Facts) -> Value {
	// Whole milliseconds are written as Swift's JSON writes them: without a fraction.
	let ms = facts.ms.map(|ms| if ms.fract() == 0.0 { json!(ms as i64) } else { json!(ms) });
	json!([ms, facts.exit_code, facts.timed_out, facts.language, facts.total_lines, facts.match_count])
}

fn turn_lines(turns: &[Turn]) -> Vec<Value> {
	let mut out = Vec::new();
	for turn in turns {
		out.push(json!(["T", turn.id, turn.prompt.as_ref().map(|prompt| &prompt.text), turn.prompt.as_ref().map(|prompt| prompt.images), when(turn.started_at), when(turn.ended_at), (turn.cost * 1e6).round() as i64]));
		for item in &turn.work {
			out.push(match item {
				Work::Thought { id, text, elided } => json!(["th", id, text, elided]),
				Work::Said { id, text } => json!(["sa", id, text]),
				Work::Kept(stretch) => json!(["ke", stretch.from, stretch.to, stretch.tally.words()]),
				Work::Event(event) => json!(["ev", event.id, format!("{:?}", event.kind).split(['(', ' ', '{']).next().unwrap_or("").to_lowercase()]),
				Work::Step(step) => json!([
					"st", step.id, step.call, step.tool, format!("{:?}", step.kind).to_lowercase(), step.intent, step.subject, step.body, step.body_lines,
					facts(&step.facts), step.output, step.output_tail, step.elided, step.images, step.source, step.result, step.failed,
					when(step.started_at), when(step.ended_at)
				]),
			});
		}
	}
	out
}

fn row_lines(rows: &[Row]) -> Vec<Value> {
	rows.iter()
		.map(|row| match row {
			Row::Prompt { id, prompt } => json!(["P", id, prompt.text, prompt.images]),
			Row::Thoughts { id, texts, is_newest } => json!(["Th", id, texts, is_newest]),
			Row::Text { id, text } => json!(["Tx", id, text]),
			Row::Work { id, items } => json!(["W", id, items.iter().map(Work::id).collect::<Vec<_>>(), Tally::of(items).words()]),
			Row::Past { .. } => unreachable!("the apps' rows fold nothing"),
		})
		.collect()
}

fn shown(block: &MarkdownBlock) -> String {
	match block {
		MarkdownBlock::Paragraph(text) => format!("P|{text}"),
		MarkdownBlock::Heading(level, text) => format!("H{level}|{text}"),
		MarkdownBlock::Code { language, code, is_nested } => format!("C|{language}|{is_nested}|{code}"),
		MarkdownBlock::Item { depth, marker, text } => format!("I|{depth}|{marker}|{text}"),
		MarkdownBlock::Quote(text) => format!("Q|{text}"),
		MarkdownBlock::Table { rows, trailing } => {
			let mut trailing = trailing.clone();
			trailing.sort_unstable();
			format!("T|{}|{trailing:?}", rows.iter().map(|row| row.join("¦")).collect::<Vec<_>>().join("⏎"))
		}
		MarkdownBlock::Picture { path, text } => format!("I:{path}:{text}"),
		MarkdownBlock::Rule => "R".to_owned(),
		MarkdownBlock::Math { tex, .. } => format!("M|{tex}"),
	}
}

fn conversation() -> Vec<Turn> {
	let entries: Vec<Entry> = serde_json::from_str(&fixture("conversation.json")).expect("entries");
	Turn::turns(&entries)
}

fn same(name: &str, made: Vec<Value>) {
	let expected = lines(name);
	for (at, (made, expected)) in made.iter().zip(&expected).enumerate() {
		assert_eq!(made, expected, "{name}, line {}", at + 1);
	}
	assert_eq!(made.len(), expected.len(), "{name}: lines");
}

#[test]
fn turns_are_the_macs() {
	same("turns.jsonl", turn_lines(&conversation()));
}

/// What a step's line says, as the Mac's views made it: title, command, language, file, files, seconds.
#[test]
fn step_lines_are_the_macs() {
	let made: Vec<Value> = conversation()
		.iter()
		.flat_map(|turn| turn.work.iter())
		.filter_map(|item| if let Work::Step(step) = item { Some(step) } else { None })
		.map(|step| json!([step.id, step.title(), step.command(), step.language_name(), format!("{:?}", step.language()).to_lowercase(), step.file(), step.files(), step.seconds().map(|seconds| (seconds * 1000.0).round() as i64)]))
		.collect();
	same("steps.jsonl", made);
}

#[test]
fn rows_are_the_macs() {
	let turns = conversation();
	same("rows.jsonl", row_lines(&Row::phases(&turns, false)));
	same("rows-working.jsonl", row_lines(&Row::phases(&turns, true)));
}

#[test]
fn markdown_and_colors_are_the_macs() {
	let texts: Vec<String> = conversation()
		.iter()
		.flat_map(|turn| {
			turn.prompt.iter().map(|prompt| prompt.text.clone()).chain(turn.work.iter().filter_map(|item| match item {
				Work::Said { text, .. } | Work::Thought { text, .. } => Some(text.clone()),
				_ => None,
			}))
		})
		.collect();
	let (mut markdown, mut colors) = (Vec::new(), Vec::new());
	for text in &texts {
		let made = blocks(text);
		markdown.push(json!(made.iter().map(shown).collect::<Vec<_>>()));
		for block in &made {
			if let MarkdownBlock::Code { language, code, .. } = block {
				let inks: Vec<String> = spans(code, Language::of(language)).iter().map(|span| format!("{}-{}:{}", span.range.start, span.range.end, format!("{:?}", span.ink).to_lowercase())).collect();
				colors.push(json!([language, inks]));
			}
		}
	}
	same("markdown.jsonl", markdown);
	same("colors.jsonl", colors);
}
