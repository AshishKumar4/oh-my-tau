//! Formulas in TeX as drawings the apps paint: glyphs of the KaTeX fonts by their place, boxes and paths, in em of
//! the text they stand in, so one layout serves every size. RaTeX lays them out as KaTeX does, here, with the fonts
//! built in: nothing is fetched and no font of the system is asked.
//!
//! A formula is laid out once for its TeX and how it stands (in the line or on a line of its own) and kept. What
//! cannot be laid out (TeX that is wrong or not known, a letter no KaTeX font has) has no drawing: the app shows its
//! source as code.

use std::collections::HashMap;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::{Arc, LazyLock, Mutex, PoisonError};

use ratex_font::FontId;
use ratex_layout::{LayoutOptions, MAX_LAYOUT_OUTPUT_ITEMS, layout, to_display_list, validate_layout};
use ratex_types::color::Color;
use ratex_types::display_item::DisplayItem;
use ratex_types::math_style::MathStyle;
use ratex_types::path_command::PathCommand;

use crate::theme::Tint;

/// A formula as it is drawn, in em of the text around it; `x` goes right and `y` down from its top left corner, and
/// its baseline stands at `height`.
#[derive(Debug, Clone, PartialEq)]
pub struct Drawing {
	pub width: f32,
	/// How far it stands above its baseline.
	pub height: f32,
	/// How far it hangs below its baseline.
	pub depth: f32,
	/// In the order they are painted.
	pub marks: Vec<Mark>,
}

/// One thing a drawing paints. `ink` is the theme's tint that TeX asked for (`\color{red}`); none is the color of the
/// text around it.
#[derive(Debug, Clone, PartialEq)]
pub enum Mark {
	/// A glyph whose origin stands at `x`, `y`, `size` em high; its shape is [`outline`] of `face` and `code`.
	Glyph { face: Face, code: char, x: f32, y: f32, size: f32, ink: Option<Tint> },
	/// A filled box: the bar of a fraction, the line over a root, a table's rules.
	Rule { x: f32, y: f32, width: f32, height: f32, ink: Option<Tint> },
	/// A shape of lines and curves from `x`, `y`: filled (even-odd), or stroked `stroke` em wide. Large delimiters and
	/// the signs of roots are drawn so.
	Path { x: f32, y: f32, steps: Arc<[Step]>, stroke: Option<f32>, ink: Option<Tint> },
}

/// A step of an outline or a path, in em.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Step {
	Move { x: f32, y: f32 },
	Line { x: f32, y: f32 },
	/// A cubic curve through two control points.
	Curve { x1: f32, y1: f32, x2: f32, y2: f32, x: f32, y: f32 },
	Close,
}

/// One of the KaTeX fonts, which the core carries.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Face(u8);

/// The fonts, and the files they are in.
const FACES: [(FontId, &str); 19] = [
	(FontId::AmsRegular, "KaTeX_AMS-Regular.ttf"),
	(FontId::CaligraphicRegular, "KaTeX_Caligraphic-Regular.ttf"),
	(FontId::FrakturRegular, "KaTeX_Fraktur-Regular.ttf"),
	(FontId::FrakturBold, "KaTeX_Fraktur-Bold.ttf"),
	(FontId::MainBold, "KaTeX_Main-Bold.ttf"),
	(FontId::MainBoldItalic, "KaTeX_Main-BoldItalic.ttf"),
	(FontId::MainItalic, "KaTeX_Main-Italic.ttf"),
	(FontId::MainRegular, "KaTeX_Main-Regular.ttf"),
	(FontId::MathBoldItalic, "KaTeX_Math-BoldItalic.ttf"),
	(FontId::MathItalic, "KaTeX_Math-Italic.ttf"),
	(FontId::SansSerifBold, "KaTeX_SansSerif-Bold.ttf"),
	(FontId::SansSerifItalic, "KaTeX_SansSerif-Italic.ttf"),
	(FontId::SansSerifRegular, "KaTeX_SansSerif-Regular.ttf"),
	(FontId::ScriptRegular, "KaTeX_Script-Regular.ttf"),
	(FontId::Size1Regular, "KaTeX_Size1-Regular.ttf"),
	(FontId::Size2Regular, "KaTeX_Size2-Regular.ttf"),
	(FontId::Size3Regular, "KaTeX_Size3-Regular.ttf"),
	(FontId::Size4Regular, "KaTeX_Size4-Regular.ttf"),
	(FontId::TypewriterRegular, "KaTeX_Typewriter-Regular.ttf"),
];

/// The fonts, read once.
static FONTS: LazyLock<Vec<Option<ttf_parser::Face<'static>>>> = LazyLock::new(|| {
	FACES
		.iter()
		.map(|(_, file)| match ratex_katex_fonts::ttf_bytes(file)? {
			std::borrow::Cow::Borrowed(bytes) => ttf_parser::Face::parse(bytes, 0).ok(),
			std::borrow::Cow::Owned(_) => None,
		})
		.collect()
});

impl Face {
	/// Its place among the fonts, which names it across the apps' bridges.
	pub fn index(self) -> u8 {
		self.0
	}

	/// The font of that place.
	pub fn at(index: u8) -> Option<Face> {
		(usize::from(index) < FACES.len()).then_some(Face(index))
	}

	fn of(id: FontId) -> Option<Face> {
		FACES.iter().position(|(each, _)| *each == id).and_then(|at| u8::try_from(at).ok()).map(Face)
	}

	fn font(self) -> Option<&'static ttf_parser::Face<'static>> {
		FONTS.get(usize::from(self.0))?.as_ref()
	}

	/// What KaTeX calls it, as `Main-Regular`.
	pub fn name(self) -> &'static str {
		FACES[usize::from(self.0)].0.as_str()
	}
}

/// How many formulas each of the two generations of kept drawings holds. A drawing is a few kilobytes; a long
/// conversation has some hundreds of formulas, and one in sight again is found in either generation.
const KEPT: usize = 2_048;

#[derive(Default)]
struct Kept {
	now: HashMap<(String, bool), Option<Arc<Drawing>>>,
	before: HashMap<(String, bool), Option<Arc<Drawing>>>,
}

static KEPT_DRAWINGS: LazyLock<Mutex<Kept>> = LazyLock::new(Mutex::default);

/// The drawing of `tex`, laid out on a line of its own (`display`) or in the line of a text, once for both; none
/// where it cannot be laid out.
pub fn drawing(tex: &str, display: bool) -> Option<Arc<Drawing>> {
	let key = (tex.to_owned(), display);
	{
		let mut kept = KEPT_DRAWINGS.lock().unwrap_or_else(PoisonError::into_inner);
		if let Some(found) = kept.now.get(&key).cloned() {
			return found;
		}
		if let Some(found) = kept.before.remove(&key) {
			kept.now.insert(key, found.clone());
			return found;
		}
	}
	let made = laid_out(tex, display).map(Arc::new);
	let mut kept = KEPT_DRAWINGS.lock().unwrap_or_else(PoisonError::into_inner);
	if kept.now.len() >= KEPT {
		kept.before = std::mem::take(&mut kept.now);
	}
	kept.now.insert(key, made.clone());
	made
}

/// The color that stands for "the text's own": no TeX color is transparent black.
const OWN: Color = Color { r: 0.0, g: 0.0, b: 0.0, a: 0.0 };

/// The longest TeX laid out, in bytes: a formula of a reply is a few hundred, and one of 400 KB takes a fifth of a
/// second on the thread that draws. A longer one shows as written.
const LONGEST: usize = 16 * 1024;
/// The widest and the highest drawing there is, in em: a formula of a page is some tens of em either way. TeX that
/// asks for more (`\rule{99999999em}{1em}`, `\kern-99999999em`) shows as written.
const WIDEST: f32 = 2_000.0;
const HIGHEST: f32 = 500.0;

fn laid_out(tex: &str, display: bool) -> Option<Drawing> {
	if tex.len() > LONGEST {
		return None;
	}
	// What the layout of another's TeX may do, a formula that does not draw does: it shows its source.
	let list = catch_unwind(AssertUnwindSafe(|| {
		let nodes = ratex_parser::parse(tex).ok()?;
		let options = LayoutOptions { style: if display { MathStyle::Display } else { MathStyle::Text }, color: OWN, ..LayoutOptions::default() };
		let laid = layout(&nodes, &options);
		validate_layout(&laid).ok()?;
		Some(to_display_list(&laid))
	}))
	.ok()??;
	let (width, height, depth) = (list.width as f32, list.height as f32, list.depth as f32);
	let sane = |value: f32, most: f32| value.is_finite() && value.abs() <= most;
	if !(sane(width, WIDEST) && sane(height, HIGHEST) && sane(depth, HIGHEST) && sane(height + depth, HIGHEST)) {
		return None;
	}
	// As many marks as RaTeX lets a layout draw: a dashed line, which it counts as one, counts here as its dashes.
	let mut left = MAX_LAYOUT_OUTPUT_ITEMS;
	let mut marks = Vec::with_capacity(list.items.len().min(left));
	for item in list.items {
		marks.extend(mark(item, &mut left)?);
	}
	Some(Drawing { width, height, depth, marks })
}

/// What a display item paints, of the marks `left` to paint; none when it is a glyph the fonts lack, or more than is
/// left, so that the formula shows its source. A dashed line paints as its dashes, counted before they are made.
fn mark(item: DisplayItem, left: &mut usize) -> Option<Vec<Mark>> {
	let count = match &item {
		DisplayItem::Line { width, thickness, dashed: true, .. } => {
			let period = thickness * 6.0;
			if !(period.is_finite() && period > 0.0 && width.is_finite()) {
				return Some(Vec::new());
			}
			(width.max(0.0) / period).ceil() as usize
		}
		_ => 1,
	};
	*left = left.checked_sub(count)?;
	Some(match item {
		DisplayItem::GlyphPath { x, y, scale, font, char_code, color } => {
			let id = FontId::parse(&font)?;
			let face = Face::of(id)?;
			let code = ratex_font::katex_ttf_glyph_char(id, char_code);
			face.font()?.glyph_index(code)?;
			vec![Mark::Glyph { face, code, x: x as f32, y: y as f32, size: scale as f32, ink: ink(color) }]
		}
		DisplayItem::Line { x, y, width, thickness, color, dashed } => {
			let (x, y, width, thickness) = (x as f32, y as f32, width as f32, thickness as f32);
			let rule = |x: f32, width: f32| Mark::Rule { x, y: y - thickness / 2.0, width, height: thickness, ink: ink(color) };
			if !dashed {
				vec![rule(x, width)]
			} else {
				let dash = thickness * 3.0;
				let count = (width / (dash * 2.0)).ceil() as usize;
				(0..count).map(|at| x + at as f32 * dash * 2.0).map(|from| rule(from, dash.min(x + width - from))).collect()
			}
		}
		DisplayItem::Rect { x, y, width, height, color } => vec![Mark::Rule { x: x as f32, y: y as f32, width: width as f32, height: height as f32, ink: ink(color) }],
		DisplayItem::Path { x, y, commands, fill, color } => {
			let steps: Arc<[Step]> = steps(&commands).into();
			// As thick as a fraction's bar.
			vec![Mark::Path { x: x as f32, y: y as f32, steps, stroke: (!fill).then_some(0.04), ink: ink(color) }]
		}
	})
}

fn steps(commands: &[PathCommand]) -> Vec<Step> {
	let mut steps = Vec::with_capacity(commands.len());
	let mut at = (0.0_f32, 0.0_f32);
	for command in commands {
		let step = match *command {
			PathCommand::MoveTo { x, y } => Step::Move { x: x as f32, y: y as f32 },
			PathCommand::LineTo { x, y } => Step::Line { x: x as f32, y: y as f32 },
			PathCommand::CubicTo { x1, y1, x2, y2, x, y } => Step::Curve { x1: x1 as f32, y1: y1 as f32, x2: x2 as f32, y2: y2 as f32, x: x as f32, y: y as f32 },
			PathCommand::QuadTo { x1, y1, x, y } => cubic(at, (x1 as f32, y1 as f32), (x as f32, y as f32)),
			PathCommand::Close => Step::Close,
		};
		if let Step::Move { x, y } | Step::Line { x, y } | Step::Curve { x, y, .. } = step {
			at = (x, y);
		}
		steps.push(step);
	}
	steps
}

/// A quadratic curve from `from` as the cubic curve it is.
fn cubic(from: (f32, f32), control: (f32, f32), to: (f32, f32)) -> Step {
	let third = |a: f32, b: f32| a + (b - a) * 2.0 / 3.0;
	Step::Curve { x1: third(from.0, control.0), y1: third(from.1, control.1), x2: third(to.0, control.0), y2: third(to.1, control.1), x: to.0, y: to.1 }
}

/// The theme's tint nearest to a color TeX names: grays are the quiet ink, black and white the text's own, every other
/// the tint of its hue.
fn ink(color: Color) -> Option<Tint> {
	if color == OWN {
		return None;
	}
	let (r, g, b) = (color.r, color.g, color.b);
	let (most, least) = (r.max(g).max(b), r.min(g).min(b));
	let lightness = (most + least) / 2.0;
	let chroma = most - least;
	if chroma < 0.2 {
		return (0.2..0.8).contains(&lightness).then_some(Tint::Quiet);
	}
	let hue = if most == r {
		60.0 * ((g - b) / chroma).rem_euclid(6.0)
	} else if most == g {
		60.0 * ((b - r) / chroma + 2.0)
	} else {
		60.0 * ((r - g) / chroma + 4.0)
	};
	let hues = [(0.0, Tint::Bad), (30.0, Tint::Warning), (60.0, Tint::Yellow), (120.0, Tint::Green), (180.0, Tint::Cyan), (240.0, Tint::Blue), (300.0, Tint::Magenta), (360.0, Tint::Bad)];
	hues.iter().min_by(|a, b| (a.0 - hue).abs().total_cmp(&(b.0 - hue).abs())).map(|(_, tint)| *tint)
}

/// The outline of each glyph once made, by its font and code.
type Outlines = HashMap<(Face, char), Arc<[Step]>>;

static OUTLINES: LazyLock<Mutex<Outlines>> = LazyLock::new(Mutex::default);

/// The shape of glyph `code` of `face`, 1 em high, from its origin on the baseline, `y` down; kept once made.
pub fn outline(face: Face, code: char) -> Arc<[Step]> {
	if let Some(found) = OUTLINES.lock().unwrap_or_else(PoisonError::into_inner).get(&(face, code)) {
		return found.clone();
	}
	let made: Arc<[Step]> = face
		.font()
		.and_then(|font| {
			let glyph = font.glyph_index(code)?;
			let mut pen = Pen { steps: Vec::new(), scale: 1.0 / f32::from(font.units_per_em()), at: (0.0, 0.0) };
			font.outline_glyph(glyph, &mut pen);
			Some(pen.steps)
		})
		.unwrap_or_default()
		.into();
	OUTLINES.lock().unwrap_or_else(PoisonError::into_inner).insert((face, code), made.clone());
	made
}

/// Writes a glyph's outline down as steps in em, its `y` turned down.
struct Pen {
	steps: Vec<Step>,
	scale: f32,
	at: (f32, f32),
}

impl Pen {
	fn point(&self, x: f32, y: f32) -> (f32, f32) {
		(x * self.scale, -y * self.scale)
	}
}

impl ttf_parser::OutlineBuilder for Pen {
	fn move_to(&mut self, x: f32, y: f32) {
		let (x, y) = self.point(x, y);
		self.at = (x, y);
		self.steps.push(Step::Move { x, y });
	}

	fn line_to(&mut self, x: f32, y: f32) {
		let (x, y) = self.point(x, y);
		self.at = (x, y);
		self.steps.push(Step::Line { x, y });
	}

	fn quad_to(&mut self, x1: f32, y1: f32, x: f32, y: f32) {
		let (control, to) = (self.point(x1, y1), self.point(x, y));
		self.steps.push(cubic(self.at, control, to));
		self.at = to;
	}

	fn curve_to(&mut self, x1: f32, y1: f32, x2: f32, y2: f32, x: f32, y: f32) {
		let ((x1, y1), (x2, y2), (x, y)) = (self.point(x1, y1), self.point(x2, y2), self.point(x, y));
		self.at = (x, y);
		self.steps.push(Step::Curve { x1, y1, x2, y2, x, y });
	}

	fn close(&mut self) {
		self.steps.push(Step::Close);
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	/// Where each glyph's ink stands, left to right: its face, code and box in em.
	fn glyphs(drawing: &Drawing) -> Vec<(char, f32, f32, f32, f32)> {
		drawing
			.marks
			.iter()
			.filter_map(|mark| match mark {
				Mark::Glyph { face, code, x, y, size, .. } => {
					let (mut left, mut top, mut right, mut bottom) = (f32::MAX, f32::MAX, f32::MIN, f32::MIN);
					for step in outline(*face, *code).iter() {
						if let Step::Move { x: px, y: py } | Step::Line { x: px, y: py } | Step::Curve { x: px, y: py, .. } = *step {
							(left, right, top, bottom) = (left.min(x + px * size), right.max(x + px * size), top.min(y + py * size), bottom.max(y + py * size));
						}
					}
					Some((*code, left, top, right, bottom))
				}
				_ => None,
			})
			.collect()
	}

	#[test]
	fn a_formula_in_a_line_stands_on_its_baseline_in_order() {
		let drawing = drawing(r"k \ge 2", false).expect("a drawing");
		let shown = glyphs(&drawing);
		assert_eq!(shown.iter().map(|glyph| glyph.0).collect::<String>(), "k≥2");
		// Left to right without overlapping, each within the formula's box and on its baseline.
		for pair in shown.windows(2) {
			assert!(pair[0].3 <= pair[1].1 + 1e-3, "{pair:?}");
		}
		// A glyph's ink may pass its box by the overshoot of its curves, a few thousandths of an em.
		let overshoot = 0.01;
		for (code, left, top, right, bottom) in &shown {
			assert!(*left >= -overshoot && *right <= drawing.width + overshoot, "{code} across the sides");
			assert!(*top >= -overshoot && *bottom <= drawing.height + drawing.depth + overshoot, "{code} above or below");
		}
		let two = shown[2];
		assert!((two.4 - drawing.height).abs() < 0.02, "the 2 sits on the baseline: {two:?}, {}", drawing.height);
		// About as high as the letters of a text, and no ink of a color of its own.
		assert!(drawing.height < 0.8 && drawing.depth < 0.3);
		assert!(drawing.marks.iter().all(|mark| matches!(mark, Mark::Glyph { ink: None, .. })));
	}

	#[test]
	fn a_formula_of_its_own_is_laid_out_whole() {
		let tex = r"\gamma_k = \sigma\!\left(\frac{\mathrm{RMSNorm}(z_{\text{in}})^\top w_{\text{in}}(\tau_k) + \dots}{\sqrt{d}} + b(\tau_k)\right), \qquad z_{\text{new}} = z_{\text{in}} + \gamma_k\,\Delta";
		let block = drawing(tex, true).expect("a drawing");
		let line = drawing(tex, false).expect("a drawing");
		// The fraction stands above and below the baseline, its bar a rule; the parentheses grow to hold it.
		assert!(block.height > 1.0 && block.depth > 0.5, "{} {}", block.height, block.depth);
		assert!(block.marks.iter().any(|mark| matches!(mark, Mark::Rule { .. })));
		assert!(block.height > line.height && block.width > 20.0);
		let letters: String = glyphs(&block).iter().map(|glyph| glyph.0).collect();
		assert!(letters.starts_with("γk=σ") && letters.contains("RMSNorm") && letters.ends_with("γkΔ"), "{letters}");
		// `\!` pulls what follows a sixth of an em closer, `\,` sets it as far apart: they are TeX, not marks escaped.
		let gap = |tex: &str| {
			let shown = glyphs(&drawing(tex, true).expect("a drawing"));
			shown[2].1 - shown[1].3
		};
		assert!((gap(r"\gamma_k\Delta") - gap(r"\gamma_k\,\Delta") + 0.167).abs() < 0.01);
		assert!((gap(r"x\sigma(y)") - gap(r"x\sigma\!(y)") - 0.167).abs() < 0.01);
		// Once for its TeX.
		assert!(Arc::ptr_eq(&block, &drawing(tex, true).expect("a drawing")));
	}

	#[test]
	fn what_cannot_be_laid_out_has_no_drawing() {
		// Wrong, unknown, letters no KaTeX font has, as large as no page is, and longer than a reply's: here the length
		// is a comment's, the formula itself small.
		let long = |length: usize| format!("x + 1 % {}", "a".repeat(length - 8));
		for tex in [r"\frac{1}{2", r"\undefinedmacro{x}", r"\text{日本語}", "x^{", r"\rule{99999999em}{1em}", r"a\kern-99999999em b", r"\rule{1em}{99999em}", &long(LONGEST + 1)] {
			assert!(drawing(tex, false).is_none(), "{}", &tex[..tex.len().min(40)]);
		}
		assert!(drawing(&long(LONGEST), false).is_some_and(|drawing| drawing.width < 5.0));
		// A dashed rule is as many marks as it has dashes: more than a layout may draw is none, and no mark is made.
		let dashes = |rows: usize| format!(r"\begin{{array}}{{c}}{}\end{{array}}", r"\rule{1900em}{0em} \\ \hdashline ".repeat(rows));
		assert!(drawing(&dashes(2), true).is_some_and(|drawing| drawing.marks.len() > 10_000 && drawing.height + drawing.depth < 10.0));
		assert!(drawing(&dashes(60), true).is_none());
		// A color TeX names is the theme's tint of its hue; what it does not name is the text's own.
		let colored = drawing(r"\color{red}{x} + \textcolor{blue}{y} + \color{gray}{z}", false).expect("a drawing");
		let inks: Vec<Option<Tint>> = colored.marks.iter().filter_map(|mark| if let Mark::Glyph { ink, .. } = mark { Some(*ink) } else { None }).collect();
		assert_eq!(inks, vec![Some(Tint::Bad), Some(Tint::Bad), Some(Tint::Blue), Some(Tint::Bad), Some(Tint::Quiet)]);
	}
}
