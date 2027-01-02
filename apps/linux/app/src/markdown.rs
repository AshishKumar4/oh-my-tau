//! Markdown, code, output and changes as GTK widgets, in the colors omp's terminal gives them.

use gtk::glib;
use gtk::prelude::*;
use omoi_core::entry::Change;
use omoi_core::highlight::{Ink, Language, Span, output_spans, spans};
use omoi_core::markdown::{MarkdownBlock, blocks, inline};
use omoi_core::math::drawing;
use omoi_core::text::last_lines;
use omoi_core::theme::Tint;

use crate::formula::{self, Placed, Words};
use crate::look::color;

pub fn escape(text: &str) -> String {
	glib::markup_escape_text(text).to_string()
}

pub(crate) fn ink_tint(ink: Ink) -> Tint {
	match ink {
		Ink::Keyword => Tint::Keyword,
		Ink::String => Tint::String,
		Ink::Number => Tint::Number,
		Ink::Type => Tint::Type,
		Ink::Function => Tint::Function,
		Ink::Property => Tint::Variable,
		Ink::Comment => Tint::Comment,
		Ink::Punctuation => Tint::Punctuation,
		Ink::Command => Tint::Green,
		Ink::Flag => Tint::Yellow,
		Ink::Variable => Tint::Magenta,
		Ink::Path => Tint::Blue2,
		Ink::Good => Tint::Good,
		Ink::Bad => Tint::Bad,
		Ink::Warning => Tint::Warning,
		Ink::Faint => Tint::Faint,
	}
}

/// Pango markup of `text` with its spans in color.
pub fn painted(text: &str, spans: &[Span]) -> String {
	let mut out = String::with_capacity(text.len() * 2);
	let mut at = 0;
	for span in spans {
		if span.range.start < at || span.range.end > text.len() || !text.is_char_boundary(span.range.start) || !text.is_char_boundary(span.range.end) {
			continue;
		}
		out.push_str(&escape(&text[at..span.range.start]));
		let weight = if matches!(span.ink, Ink::Command | Ink::Bad) { " weight=\"bold\"" } else { "" };
		out.push_str(&format!("<span foreground=\"{}\"{weight}>{}</span>", color(ink_tint(span.ink)), escape(&text[span.range.clone()])));
		at = span.range.end;
	}
	out.push_str(&escape(&text[at..]));
	out
}

pub fn code_markup(text: &str, language: Language) -> String {
	painted(text, &spans(text, language))
}

pub fn output_markup(text: &str) -> String {
	painted(text, &output_spans(text))
}

/// What a link to a file of the computer is to a label: `omoi-file:open:12:20:src/a.rs`, the lines 0 where none.
/// A click on it asks the part it is in to open it (`files.open`), or, where code may name no file, to find it first
/// (`files.find`).
const FILE_LINK: &str = "omoi-file:";

/// The markup of one line of Markdown (emphasis, code, links), and where its formulas stand in its text with their
/// drawings: each is there as written, to keep the room of its drawing (`formula::Words`). One the core cannot lay
/// out shows as written, as code.
pub fn inline_words(text: &str) -> (String, Vec<Placed>) {
	let (mut out, mut formulas, mut length) = (String::new(), Vec::new(), 0);
	for run in inline(text) {
		let at = length;
		length += run.text.len();
		let mut open = String::new();
		let mut close = String::new();
		let style = &run.style;
		if let Some(link) = &style.link {
			open.push_str(&format!("<a href=\"{}\">", escape(link)));
			close.insert_str(0, "</a>");
		} else if let Some(file) = &style.file {
			let (first, last) = file.target.lines.map_or((0, 0), |lines| (lines.first, lines.last));
			let how = if file.is_link { "open" } else { "find" };
			open.push_str(&format!("<a href=\"{}\">", escape(&format!("{FILE_LINK}{how}:{first}:{last}:{}", file.target.path))));
			close.insert_str(0, "</a>");
		}
		// Drawn over the room its source keeps, in a link's words leading where they lead.
		let drawing = style.math.as_ref().and_then(|formula| drawing(&formula.tex, false));
		if let (Some(drawing), Ok(at), Ok(length)) = (drawing, u32::try_from(at), u32::try_from(run.text.len())) {
			formulas.push(Placed { at, length, drawing });
			out.push_str(&format!("{open}{}{close}", escape(&run.text)));
			continue;
		}
		// The words of a link to a file read as code, as a file's name written as code does.
		if style.code || style.math.is_some() || style.file.as_ref().is_some_and(|file| file.is_link) {
			open.push_str(&format!("<span font_family=\"monospace\" size=\"92%\" foreground=\"{}\">", color(Tint::Green)));
			close.insert_str(0, "</span>");
		} else if style.strong || style.emphasis {
			let weight = if style.strong { " weight=\"bold\"" } else { "" };
			let slant = if style.emphasis { " style=\"italic\"" } else { "" };
			open.push_str(&format!("<span foreground=\"{}\"{weight}{slant}>", color(Tint::Magenta)));
			close.insert_str(0, "</span>");
		}
		if style.strike {
			open.push_str("<s>");
			close.insert_str(0, "</s>");
		}
		out.push_str(&open);
		out.push_str(&escape(&run.text));
		out.push_str(&close);
	}
	(out, formulas)
}

/// One line of Markdown as a label that wraps, can be selected and opens its links, with its formulas drawn in it.
pub fn words(text: &str, classes: &[&str]) -> gtk::Widget {
	let (markup, formulas) = inline_words(text);
	Words::around(text_label(&markup, classes), formulas)
}

/// A label that wraps, can be selected, and opens its links.
pub fn text_label(markup: &str, classes: &[&str]) -> gtk::Label {
	let label = gtk::Label::builder()
		.use_markup(true)
		.wrap(true)
		.wrap_mode(gtk::pango::WrapMode::WordChar)
		.xalign(0.0)
		.selectable(true)
		.hexpand(true)
		.halign(gtk::Align::Fill)
		.css_classes(classes.iter().map(|class| (*class).to_owned()).collect::<Vec<_>>())
		.build();
	label.set_markup(markup);
	// A selectable label takes the focus on a click, and would select all of it then.
	label.set_focus_on_click(false);
	label.connect_activate_link(|label, uri| {
		let Some((how, rest)) = uri.strip_prefix(FILE_LINK).and_then(|rest| rest.split_once(':')) else { return glib::Propagation::Proceed };
		let mut parts = rest.splitn(3, ':');
		let (Some(first), Some(last), Some(path)) = (parts.next(), parts.next(), parts.next()) else { return glib::Propagation::Stop };
		let number = |text: &str| text.parse::<i32>().unwrap_or(0);
		let _ = label.activate_action(&format!("files.{how}"), Some(&(path.to_owned(), number(first), number(last)).to_variant()));
		glib::Propagation::Stop
	});
	label
}

/// A plain label in one line, cut at its end.
pub fn line_label(text: &str, classes: &[&str]) -> gtk::Label {
	gtk::Label::builder()
		.label(text)
		.xalign(0.0)
		.ellipsize(gtk::pango::EllipsizeMode::End)
		.single_line_mode(true)
		.css_classes(classes.iter().map(|class| (*class).to_owned()).collect::<Vec<_>>())
		.build()
}

/// The blocks of a model's Markdown, one below the other.
pub fn view(text: &str, classes: &[&str]) -> gtk::Box {
	let column = gtk::Box::new(gtk::Orientation::Vertical, 10);
	for block in blocks(text) {
		column.append(&block_view(&block, classes));
	}
	column
}

fn block_view(block: &MarkdownBlock, classes: &[&str]) -> gtk::Widget {
	match block {
		MarkdownBlock::Paragraph(text) => words(text, classes),
		MarkdownBlock::Heading(level, text) => {
			let class = format!("heading-{}", (*level).min(3));
			words(text, &[class.as_str()])
		}
		MarkdownBlock::Item { depth, marker, text } => {
			let row = gtk::Box::new(gtk::Orientation::Horizontal, 8);
			row.set_margin_start(*depth as i32 * 18 + 2);
			let mark = gtk::Label::builder().label(marker.as_str()).valign(gtk::Align::BaselineFill).css_classes(["marker"]).build();
			if marker != "•" {
				mark.add_css_class("mono");
			}
			if *depth > 0 {
				mark.set_opacity(0.6);
			}
			row.append(&mark);
			let text = words(text, classes);
			text.set_valign(gtk::Align::BaselineFill);
			row.append(&text);
			row.upcast()
		}
		MarkdownBlock::Quote(text) => words(text, &["quote"]),
		MarkdownBlock::Code { language, code, is_nested } => {
			let block = code_block(language, code);
			if *is_nested {
				block.set_margin_start(20);
			}
			block.upcast()
		}
		MarkdownBlock::Table { rows, trailing } => table(rows, trailing).upcast(),
		// A link to it, until this app shows pictures too.
		MarkdownBlock::Picture { path, text } => {
			let words = if text.is_empty() { path } else { text };
			text_label(&format!("<a href=\"{}\">{}</a>", escape(&format!("{FILE_LINK}open:0:0:{path}")), escape(words)), classes).upcast()
		}
		MarkdownBlock::Rule => {
			let rule = gtk::Separator::new(gtk::Orientation::Horizontal);
			rule.set_margin_top(4);
			rule.set_margin_bottom(4);
			rule.upcast()
		}
		MarkdownBlock::Math { tex, source } => match drawing(tex, true) {
			Some(drawing) => formula::block(source, drawing, classes),
			// As written, as code, as a formula in a line shows that cannot be drawn.
			None => text_label(&format!("<span font_family=\"monospace\" size=\"92%\" foreground=\"{}\">{}</span>", color(Tint::Green), escape(source)), classes).upcast(),
		},
	}
}

/// Lines of code a block shows until it is opened.
const FEW: usize = 18;

/// Commands and plain text break into the next line. Code does not, nor what is drawn with characters.
fn breaks(language: &str, code: &str) -> bool {
	["", "text", "txt", "sh", "bash", "shell", "zsh", "console", "markdown", "md"].contains(&language.to_lowercase().as_str())
		&& !code.contains(['│', '├', '└', '┌', '┐', '┘', '┤', '─', '━', '═', '║', '╔', '╗'])
		&& !code.split('\n').any(|line| line.trim().contains("   "))
}

pub fn code_block(language: &str, code: &str) -> gtk::Box {
	let block = gtk::Box::builder().orientation(gtk::Orientation::Vertical).css_classes(["code-block"]).build();
	let head = gtk::Box::builder().orientation(gtk::Orientation::Horizontal).css_classes(["code-head"]).build();
	let name = line_label(if language.is_empty() { "text" } else { language }, &["language"]);
	name.set_hexpand(true);
	head.append(&name);
	head.append(&copy_button(code));
	block.append(&head);
	let lines = code.split('\n').count();
	let shown = |all: bool| if all || lines <= FEW + 4 { code.to_owned() } else { code.split('\n').take(FEW).collect::<Vec<_>>().join("\n") };
	let body = gtk::Label::builder().use_markup(true).xalign(0.0).selectable(true).css_classes(["code-body"]).build();
	body.set_focus_on_click(false);
	body.set_markup(&code_markup(&shown(false), Language::of(language)));
	if breaks(language, code) {
		body.set_wrap(true);
		body.set_wrap_mode(gtk::pango::WrapMode::WordChar);
		block.append(&body);
	} else {
		let scroller = gtk::ScrolledWindow::builder().vscrollbar_policy(gtk::PolicyType::Never).propagate_natural_height(true).child(&body).build();
		block.append(&scroller);
	}
	if lines > FEW + 4 {
		let more = gtk::Button::builder().label(format!("Show all {lines} lines")).css_classes(["flat", "accent"]).halign(gtk::Align::Start).build();
		let code = code.to_owned();
		let language = language.to_owned();
		let label = body.clone();
		more.connect_clicked(move |button| {
			label.set_markup(&code_markup(&code, Language::of(&language)));
			button.set_visible(false);
		});
		block.append(&more);
	}
	block
}

/// Copies `text`, and says so for a moment.
pub fn copy_button(text: &str) -> gtk::Button {
	let button = gtk::Button::builder().icon_name("edit-copy-symbolic").tooltip_text("Copy").css_classes(["flat", "circular"]).valign(gtk::Align::Center).build();
	let text = text.to_owned();
	button.connect_clicked(move |button| {
		button.clipboard().set_text(&text);
		button.set_icon_name("object-select-symbolic");
		let button = button.clone();
		glib::timeout_add_local_once(std::time::Duration::from_millis(1400), move || button.set_icon_name("edit-copy-symbolic"));
	});
	button
}

fn table(rows: &[Vec<String>], trailing: &[usize]) -> gtk::Widget {
	let grid = gtk::Grid::builder().column_spacing(22).row_spacing(6).css_classes(["table"]).halign(gtk::Align::Start).build();
	for (y, row) in rows.iter().enumerate() {
		for (x, cell) in row.iter().enumerate() {
			let label = gtk::Label::builder()
				.use_markup(true)
				.xalign(if trailing.contains(&x) { 1.0 } else { 0.0 })
				.wrap(true)
				.wrap_mode(gtk::pango::WrapMode::WordChar)
				.selectable(true)
				.build();
			label.set_focus_on_click(false);
			let (markup, formulas) = inline_words(&cell.replace('\u{2028}', "\n"));
			label.set_markup(&markup);
			if y == 0 {
				label.add_css_class("head");
			}
			grid.attach(&Words::around(label, formulas), x as i32, y as i32, 1, 1);
		}
	}
	// Cells wrap within the reading width; a table needs no scroll bar of its own.
	grid.upcast()
}

/// What a command put out: its last lines, on the ground of a terminal.
pub fn output(text: &str) -> Option<gtk::Widget> {
	let lines = last_lines(text, 14);
	if lines.is_empty() {
		return None;
	}
	let label = gtk::Label::builder().use_markup(true).xalign(0.0).selectable(true).css_classes(["output"]).build();
	label.set_focus_on_click(false);
	label.set_markup(&output_markup(&lines.join("\n")));
	let scroller = gtk::ScrolledWindow::builder().vscrollbar_policy(gtk::PolicyType::Never).propagate_natural_height(true).child(&label).build();
	Some(scroller.upcast())
}

/// A file and what changed in it, line by line, with the code in its own colors.
pub fn change(change: &Change, limit: Option<usize>) -> gtk::Widget {
	let column = gtk::Box::new(gtk::Orientation::Vertical, 6);
	let path = change.path.clone().unwrap_or_else(|| "file".into());
	let parts: Vec<&str> = path.split('/').collect();
	let head = gtk::Box::new(gtk::Orientation::Horizontal, 8);
	head.append(&line_label(parts.last().copied().unwrap_or("file"), &["file-name"]));
	let folder = line_label(&parts[..parts.len().saturating_sub(1)].iter().rev().take(2).rev().copied().collect::<Vec<_>>().join("/"), &["faint", "mono", "small"]);
	folder.set_ellipsize(gtk::pango::EllipsizeMode::Start);
	folder.set_hexpand(true);
	head.append(&folder);
	head.append(&delta(change.added, change.removed));
	column.append(&head);
	let language = Language::of(&path);
	let lines: Vec<&str> = change.diff.split('\n').collect();
	// Starts just above the first change.
	let first = lines.iter().position(|line| line.starts_with(['+', '-'])).unwrap_or(0).saturating_sub(1);
	let shown: Vec<&str> = lines[first..].iter().take(limit.unwrap_or(usize::MAX)).copied().collect();
	let body = gtk::Box::builder().orientation(gtk::Orientation::Vertical).css_classes(["diff"]).build();
	for line in shown {
		let mark = line.chars().next().filter(|c| "+- ".contains(*c)).unwrap_or(' ');
		let rest = if line.is_empty() { "" } else { &line[mark.len_utf8().min(line.len())..] };
		let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
		let (number, text) = if !digits.is_empty() && rest[digits.len()..].starts_with('|') { (digits.clone(), &rest[digits.len() + 1..]) } else { (String::new(), rest) };
		let row = gtk::Box::new(gtk::Orientation::Horizontal, 9);
		match mark {
			'+' => row.add_css_class("added-line"),
			'-' => row.add_css_class("removed-line"),
			_ => {}
		}
		let number_label = gtk::Label::builder().label(if line.is_empty() { "⋯" } else { number.as_str() }).xalign(1.0).css_classes(["number"]).build();
		row.append(&number_label);
		let text_label = gtk::Label::builder().use_markup(true).xalign(0.0).build();
		text_label.set_markup(&code_markup(text, language));
		if mark == ' ' {
			text_label.add_css_class("quiet");
		}
		row.append(&text_label);
		body.append(&row);
	}
	let scroller = gtk::ScrolledWindow::builder().vscrollbar_policy(gtk::PolicyType::Never).propagate_natural_height(true).child(&body).build();
	column.append(&scroller);
	column.upcast()
}

/// Lines added and removed.
pub fn delta(added: i64, removed: i64) -> gtk::Box {
	let row = gtk::Box::new(gtk::Orientation::Horizontal, 5);
	if added > 0 {
		row.append(&gtk::Label::builder().label(format!("+{added}")).css_classes(["added"]).build());
	}
	if removed > 0 {
		row.append(&gtk::Label::builder().label(format!("-{removed}")).css_classes(["removed"]).build());
	}
	row
}
