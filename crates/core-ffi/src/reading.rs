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

/// Where a color goes in code, in bytes of the text: `start` up to `end`, and its ink as the apps name it.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct CodeSpan {
	pub start: u32,
	pub end: u32,
	pub ink: String,
}

/// Where which color goes when `code` is in the language named so: a code block's, or a file's name.
#[uniffi::export]
pub fn code_spans(code: String, language: String) -> Vec<CodeSpan> {
	omoi_core::highlight::spans(&code, omoi_core::highlight::Language::of(&language))
		.into_iter()
		.map(|span| CodeSpan { start: small(span.range.start), end: small(span.range.end), ink: format!("{:?}", span.ink).to_lowercase() })
		.collect()
}
