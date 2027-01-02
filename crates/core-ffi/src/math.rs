//! Formulas as the apps draw them (`omoi_core::math`): what a formula's drawing holds, in em of the text around it,
//! and the outlines of the glyphs it names, which an app keeps once it has them.

use omoi_core::math::{self, Face, Mark, Step};
use omoi_core::theme::Tint;

/// A formula as it is drawn, in em; `x` goes right and `y` down from its top left corner, and its baseline stands at
/// `height`.
#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct MathDrawing {
	pub width: f32,
	/// How far it stands above its baseline.
	pub height: f32,
	/// How far it hangs below its baseline.
	pub depth: f32,
	/// In the order they are painted.
	pub marks: Vec<MathMark>,
}

/// One thing a drawing paints. `ink` is the place of a theme's tint in the order `Tint` names them, which TeX asked
/// for; none is the color of the text around it.
#[derive(Debug, Clone, PartialEq, uniffi::Enum)]
pub enum MathMark {
	/// A glyph whose origin stands at `x`, `y`, `size` em high; its shape is `math_outline(face, code)`.
	Glyph { face: u8, code: u32, x: f32, y: f32, size: f32, ink: Option<u32> },
	/// A filled box.
	Rule { x: f32, y: f32, width: f32, height: f32, ink: Option<u32> },
	/// Lines and curves from `x`, `y`: filled even-odd, or stroked `stroke` em wide.
	Path { x: f32, y: f32, steps: Vec<MathStep>, stroke: Option<f32>, ink: Option<u32> },
}

/// A step of an outline or a path, in em.
#[derive(Debug, Clone, Copy, PartialEq, uniffi::Enum)]
pub enum MathStep {
	Move { x: f32, y: f32 },
	Line { x: f32, y: f32 },
	Curve { x1: f32, y1: f32, x2: f32, y2: f32, x: f32, y: f32 },
	Close,
}

impl From<Step> for MathStep {
	fn from(step: Step) -> Self {
		match step {
			Step::Move { x, y } => Self::Move { x, y },
			Step::Line { x, y } => Self::Line { x, y },
			Step::Curve { x1, y1, x2, y2, x, y } => Self::Curve { x1, y1, x2, y2, x, y },
			Step::Close => Self::Close,
		}
	}
}

/// A tint's place in the order `Tint` names them.
fn ink(tint: Tint) -> u32 {
	u32::try_from(Tint::ALL.iter().position(|each| *each == tint).expect("a tint of all")).expect("fewer tints than u32 holds")
}

/// The drawing of `tex`, on a line of its own (`display`) or in the line of a text; none where it cannot be laid out,
/// and the app shows its source as code. The core lays each formula out once.
#[uniffi::export]
pub fn math_drawing(tex: String, display: bool) -> Option<MathDrawing> {
	let drawing = math::drawing(&tex, display)?;
	let marks = drawing
		.marks
		.iter()
		.map(|mark| match mark {
			Mark::Glyph { face, code, x, y, size, ink: tint } => MathMark::Glyph { face: face.index(), code: u32::from(*code), x: *x, y: *y, size: *size, ink: tint.map(ink) },
			Mark::Rule { x, y, width, height, ink: tint } => MathMark::Rule { x: *x, y: *y, width: *width, height: *height, ink: tint.map(ink) },
			Mark::Path { x, y, steps, stroke, ink: tint } => {
				MathMark::Path { x: *x, y: *y, steps: steps.iter().copied().map(MathStep::from).collect(), stroke: *stroke, ink: tint.map(ink) }
			}
		})
		.collect();
	Some(MathDrawing { width: drawing.width, height: drawing.height, depth: drawing.depth, marks })
}

/// The outline of glyph `code` of font `face`, 1 em high, from its origin on the baseline, `y` down; none for a font
/// or glyph the core does not have.
#[uniffi::export]
pub fn math_outline(face: u8, code: u32) -> Vec<MathStep> {
	let (Some(face), Some(code)) = (Face::at(face), char::from_u32(code)) else { return Vec::new() };
	math::outline(face, code).iter().copied().map(MathStep::from).collect()
}
