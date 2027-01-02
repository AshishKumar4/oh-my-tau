//! Formulas in TeX, drawn from the paths the core lays them out in (`omoi_core::math`): in the lines of a label, over
//! room its text keeps for each of them, and on lines of their own.
//!
//! A label holds a formula as it is written, `$k \ge 2$`: its first letter keeps the room of the drawing (a Pango
//! shape as wide, high and deep as the formula at the label's size), the others none. So the label measures the line
//! with the formula in it, and what is selected, copied, commented on, pinned or read aloud of it is its TeX. The
//! drawing is painted over that room in the label's own color, asked for each time it is drawn, light or dark.

use std::cell::{Cell, RefCell};
use std::sync::Arc;

use gtk::prelude::*;
use gtk::subclass::prelude::*;
use gtk::{gdk, glib, graphene, pango};
use omoi_core::math::{Drawing, Mark, Step, outline};

use crate::look::{rgb, rgba};

/// A formula in a label's text: where its source starts and how long it is, in bytes, and its drawing.
pub struct Placed {
	pub at: u32,
	pub length: u32,
	pub drawing: Arc<Drawing>,
}

/// Paints `drawing` with its top left corner at `left`, `top`, `em` pixels to an em, in `color` where TeX asked for none.
pub fn paint(cr: &gtk::cairo::Context, drawing: &Drawing, left: f64, top: f64, em: f64, color: &gdk::RGBA) {
	cr.save().ok();
	cr.translate(left, top);
	cr.scale(em, em);
	for mark in &drawing.marks {
		let ink = match mark {
			Mark::Glyph { ink, .. } | Mark::Rule { ink, .. } | Mark::Path { ink, .. } => ink.map_or(*color, |tint| rgba(rgb(tint), color.alpha())),
		};
		cr.set_source_rgba(f64::from(ink.red()), f64::from(ink.green()), f64::from(ink.blue()), f64::from(ink.alpha()));
		match mark {
			Mark::Glyph { face, code, x, y, size, .. } => {
				cr.save().ok();
				cr.translate(f64::from(*x), f64::from(*y));
				cr.scale(f64::from(*size), f64::from(*size));
				trace(cr, &outline(*face, *code));
				cr.restore().ok();
				cr.set_fill_rule(gtk::cairo::FillRule::Winding);
				cr.fill().ok();
			}
			Mark::Rule { x, y, width, height, .. } => {
				cr.rectangle(f64::from(*x), f64::from(*y), f64::from(*width), f64::from(*height));
				cr.fill().ok();
			}
			Mark::Path { x, y, steps, stroke, .. } => {
				cr.save().ok();
				cr.translate(f64::from(*x), f64::from(*y));
				trace(cr, steps);
				cr.restore().ok();
				match stroke {
					Some(width) => {
						cr.set_line_width(f64::from(*width));
						cr.stroke().ok();
					}
					None => {
						cr.set_fill_rule(gtk::cairo::FillRule::EvenOdd);
						cr.fill().ok();
					}
				}
			}
		}
	}
	cr.restore().ok();
}

/// Lays the steps of a path into the context's path, in its units.
fn trace(cr: &gtk::cairo::Context, steps: &[Step]) {
	for step in steps {
		match *step {
			Step::Move { x, y } => cr.move_to(f64::from(x), f64::from(y)),
			Step::Line { x, y } => cr.line_to(f64::from(x), f64::from(y)),
			Step::Curve { x1, y1, x2, y2, x, y } => cr.curve_to(f64::from(x1), f64::from(y1), f64::from(x2), f64::from(y2), f64::from(x), f64::from(y)),
			Step::Close => cr.close_path(),
		}
	}
}

/// The size of a label's letters in pixels, as its style has them now: an em of its formulas.
fn letters(label: &gtk::Label) -> f64 {
	let Some(font) = label.pango_context().font_description() else { return 14.0 };
	let size = f64::from(font.size()) / f64::from(pango::SCALE);
	// GTK gives sizes in pixels; one in points is at the 96 dots an inch it lays out at.
	if font.is_size_absolute() { size } else { size * 96.0 / 72.0 }
}

mod imp {
	use super::*;

	#[derive(Default)]
	pub struct Words {
		pub label: RefCell<Option<gtk::Label>>,
		pub formulas: RefCell<Vec<Placed>>,
		/// The size of the letters the label keeps room for its formulas at.
		pub sized: Cell<f64>,
	}

	#[glib::object_subclass]
	impl ObjectSubclass for Words {
		const NAME: &'static str = "OmoiWords";
		type Type = super::Words;
		type ParentType = gtk::Widget;
	}

	impl ObjectImpl for Words {
		fn dispose(&self) {
			if let Some(label) = self.label.take() {
				label.unparent();
			}
		}
	}

	impl WidgetImpl for Words {
		fn request_mode(&self) -> gtk::SizeRequestMode {
			self.label.borrow().as_ref().map_or(gtk::SizeRequestMode::ConstantSize, |label| label.request_mode())
		}

		fn measure(&self, orientation: gtk::Orientation, for_size: i32) -> (i32, i32, i32, i32) {
			self.obj().keep_room();
			self.label.borrow().as_ref().map_or((0, 0, -1, -1), |label| label.measure(orientation, for_size))
		}

		fn size_allocate(&self, width: i32, height: i32, baseline: i32) {
			if let Some(label) = self.label.borrow().as_ref() {
				label.allocate(width, height, baseline, None);
			}
		}

		fn snapshot(&self, snapshot: &gtk::Snapshot) {
			let Some(label) = self.label.borrow().clone() else { return };
			self.obj().snapshot_child(&label, snapshot);
			self.obj().draw(&label, snapshot);
		}
	}
}

glib::wrapper! {
	/// A label with formulas drawn in its lines.
	pub struct Words(ObjectSubclass<imp::Words>) @extends gtk::Widget, @implements gtk::Accessible, gtk::Buildable, gtk::ConstraintTarget;
}

impl Words {
	/// `label`, whose text holds `formulas` as written, with each drawn where it stands; the label as it is where it
	/// holds none.
	pub fn around(label: gtk::Label, formulas: Vec<Placed>) -> gtk::Widget {
		if formulas.is_empty() {
			return label.upcast();
		}
		let words: Words = glib::Object::new();
		words.set_hexpand(label.hexpands());
		words.set_halign(label.halign());
		words.set_valign(label.valign());
		label.set_parent(&words);
		*words.imp().label.borrow_mut() = Some(label);
		*words.imp().formulas.borrow_mut() = formulas;
		words.upcast()
	}

	/// The label keeps room for each formula as large as it is at the size of its letters now: the first letter of its
	/// source as wide, high and deep as its drawing, the others none.
	fn keep_room(&self) {
		let Some(label) = self.imp().label.borrow().clone() else { return };
		let em = letters(&label);
		if self.imp().sized.replace(em) == em {
			return;
		}
		let attributes = pango::AttrList::new();
		let units = |pixels: f64| (pixels * f64::from(pango::SCALE)).round() as i32;
		let text = label.text();
		for placed in self.imp().formulas.borrow().iter() {
			let drawing = &placed.drawing;
			let room = pango::Rectangle::new(0, units(-f64::from(drawing.height) * em), units(f64::from(drawing.width) * em), units(f64::from(drawing.height + drawing.depth) * em));
			let first = text[placed.at as usize..].chars().next().map_or(1, char::len_utf8) as u32;
			let mut whole = pango::AttrShape::new(&room, &room);
			whole.set_start_index(placed.at);
			whole.set_end_index(placed.at + first);
			attributes.insert(whole);
			let none = pango::Rectangle::new(0, 0, 0, 0);
			let mut rest = pango::AttrShape::new(&none, &none);
			rest.set_start_index(placed.at + first);
			rest.set_end_index(placed.at + placed.length);
			attributes.insert(rest);
		}
		label.set_attributes(Some(&attributes));
	}

	/// Paints each formula over the room its label keeps for it, on that line's baseline.
	fn draw(&self, label: &gtk::Label, snapshot: &gtk::Snapshot) {
		let formulas = self.imp().formulas.borrow();
		let layout = label.layout();
		let (dx, dy) = label.layout_offsets();
		let em = self.imp().sized.get();
		let color = label.color();
		let mut at = layout.iter();
		let bounds = graphene::Rect::new(0.0, 0.0, self.width() as f32, self.height() as f32);
		let cr = snapshot.append_cairo(&bounds);
		for placed in formulas.iter() {
			while (at.index() as u32) < placed.at && at.next_char() {}
			if at.index() as u32 != placed.at {
				break;
			}
			let scale = f64::from(pango::SCALE);
			let left = f64::from(dx) + f64::from(at.char_extents().x()) / scale;
			let baseline = f64::from(dy) + f64::from(at.baseline()) / scale;
			paint(&cr, &placed.drawing, left, baseline - f64::from(placed.drawing.height) * em, em, &color);
		}
	}
}

/// A formula on lines of its own: centered, drawn as the words around it are, and moving sideways where it is wider
/// than the room, which it never widens.
pub fn block(source: &str, drawing: Arc<Drawing>, classes: &[&str]) -> gtk::Widget {
	let label = gtk::Label::builder()
		.label(source)
		.xalign(0.5)
		.selectable(true)
		.hexpand(true)
		.css_classes(classes.iter().map(|class| (*class).to_owned()).collect::<Vec<_>>())
		.build();
	label.set_focus_on_click(false);
	let length = u32::try_from(source.len()).unwrap_or(u32::MAX);
	let words = Words::around(label, vec![Placed { at: 0, length, drawing }]);
	gtk::ScrolledWindow::builder()
		.vscrollbar_policy(gtk::PolicyType::Never)
		.propagate_natural_height(true)
		.child(&words)
		.css_classes(["formula"])
		.build()
		.upcast()
}
