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
		let bounds = graphene::Rect::new(0.0, 0.0, self.width() as f32, self.height() as f32);
		let cr = snapshot.append_cairo(&bounds);
		let rooms = rooms(&layout);
		for (placed, (left, baseline)) in formulas.iter().filter_map(|placed| rooms.get(&placed.at).map(|room| (placed, *room))) {
			// From the label's own place, margins and all, to this one's.
			let point = graphene::Point::new((f64::from(dx) + left) as f32, (f64::from(dy) + baseline) as f32);
			let Some(origin) = label.compute_point(self, &point) else { continue };
			paint(&cr, &placed.drawing, f64::from(origin.x()), f64::from(origin.y()) - f64::from(placed.drawing.height) * em, em, &color);
		}
	}
}

/// Where each letter a layout shows stands, by its byte: its left and its line's baseline, in pixels from the layout's
/// corner. In the order the layout shows them, which is not that of their bytes where words run right to left; what an
/// ellipsis hides is not there.
fn rooms(layout: &pango::Layout) -> std::collections::HashMap<u32, (f64, f64)> {
	let scale = f64::from(pango::SCALE);
	let mut rooms = std::collections::HashMap::new();
	let mut at = layout.iter();
	loop {
		let letter = at.char_extents();
		let left = f64::from(letter.x().min(letter.x() + letter.width())) / scale;
		rooms.entry(at.index() as u32).or_insert((left, f64::from(at.baseline()) / scale));
		if !at.next_char() {
			break rooms;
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

#[cfg(test)]
mod tests {
	use std::time::Duration;

	use super::*;
	use crate::settings::{Mode, Settings};

	/// A reply with formulas in a paragraph, a list, a quote and a table, on lines of their own, one wider than the
	/// room, one that cannot be laid out, and money and a shell's variable that only look like them.
	const REPLY: &str = r#"## The gate

For each $k \ge 2$ the update proposes a candidate, and the step is $\Delta = z_{\text{cand}} - z_{\text{in}}$. The gate
$$\gamma_k = \sigma\!\left(\frac{\mathrm{RMSNorm}(z_{\text{in}})^\top w_{\text{in}}(\tau_k) + \dots}{\sqrt{d}} + b(\tau_k)\right), \qquad z_{\text{new}} = z_{\text{in}} + \gamma_k\,\Delta$$
decides how much of it is kept.

- With $\gamma_k \to 0$ the input stays as it is
- With $\gamma_k \to 1$ it is replaced: $z_{\text{new}} = z_{\text{cand}}$

> The gate is $\sigma(x) = \frac{1}{1 + e^{-x}}$, so it never reaches $0$ or $1$.

| Step | Gate | Cost |
|---|---|---:|
| $k = 2$ | $\gamma_2 \approx 0.31$ | $O(d^2)$ |
| $k = 3$ | $\gamma_3 \approx 0.74$ | $O(d^2)$ |

The loss over all steps:

$$
\mathcal{L} = \sum_{k=2}^{K} \left( \lVert z_{\text{new}}^{(k)} - z^{\star} \rVert_2^2 + \lambda \, \gamma_k \log \gamma_k + (1 - \gamma_k) \log (1 - \gamma_k) \right) + \beta \sum_{i=1}^{d} \left| w_{\text{in},i} \right| + \frac{\eta}{2} \sum_{k=2}^{K} \lVert b(\tau_k) \rVert^2 + \mu \sum_{k=2}^{K} \left( \gamma_k - \bar{\gamma} \right)^2
$$

One I could not write: $\unknownmacro{z}$. A run costs $5 and $10, with `$HOME` unset.

לכל צעד $k \ge 2$ השער הוא $\gamma_k$ והוא נשמר."#;

	/// Lets GTK lay out and draw what waits.
	fn settle() {
		let context = glib::MainContext::default();
		for _ in 0..30 {
			while context.iteration(false) {}
			std::thread::sleep(Duration::from_millis(15));
		}
	}

	fn all<W: IsA<gtk::Widget>>(widget: &gtk::Widget) -> Vec<W> {
		let mut found = Vec::new();
		let mut child = widget.first_child();
		while let Some(each) = child {
			found.extend(each.clone().downcast::<W>().ok());
			found.extend(all::<W>(&each));
			child = each.next_sibling();
		}
		found
	}

	/// The window as a picture, `scale` pixels to a point: its bytes (blue, green, red, alpha) and the length of a row.
	fn picture(window: &gtk::Window, scale: f32) -> (gdk::Texture, Vec<u8>, usize) {
		let (width, height) = (window.width() as f32, window.height() as f32);
		let snapshot = gtk::Snapshot::new();
		snapshot.scale(scale, scale);
		gtk::WidgetPaintable::new(Some(window)).snapshot(&snapshot, f64::from(width), f64::from(height));
		let node = snapshot.to_node().expect("something drawn");
		let renderer = window.native().and_then(|native| native.renderer()).expect("a renderer");
		let texture = renderer.render_texture(&node, Some(&graphene::Rect::new(0.0, 0.0, width * scale, height * scale)));
		let stride = texture.width() as usize * 4;
		let mut bytes = vec![0; stride * texture.height() as usize];
		texture.download(&mut bytes, stride);
		(texture, bytes, stride)
	}

	/// In a desktop: `cargo test -- --ignored formulas`, as `scripts/key-loop/desk.sh` starts one. With
	/// `OMOI_PICTURES=<folder>`, the reply is written there as pictures, light and dark.
	#[test]
	#[ignore = "draws in a desktop: run it in one, as scripts/key-loop/desk.sh starts one"]
	fn formulas_are_drawn_where_they_stand_and_kept_as_written() {
		gtk::init().expect("a desktop to draw in");
		adw::init().expect("libadwaita");
		for (mode, name) in [(Mode::Light, "light"), (Mode::Dark, "dark")] {
			crate::look::apply(&Settings { mode, ..Settings::default() }, (None, None));
			let view = crate::markdown::view(REPLY, &["reading"]);
			view.set_margin_start(24);
			view.set_margin_end(24);
			view.set_margin_top(24);
			view.set_margin_bottom(24);
			// As wide as a conversation in a part of the window, whatever room the desktop gives the window.
			let clamp = adw::Clamp::builder().maximum_size(720).tightening_threshold(720).valign(gtk::Align::Start).child(&view).build();
			let window = gtk::Window::builder().default_width(720).default_height(1000).child(&clamp).build();
			window.present();
			settle();
			let root = view.clone().upcast::<gtk::Widget>();
			let words: Vec<Words> = all(&root);
			let labels: Vec<gtk::Label> = all(&root);
			// Nothing selected, as a conversation shows: the first label took the keys, and all of it.
			GtkWindowExt::set_focus(&window, None::<&gtk::Widget>);
			labels.iter().for_each(|label| label.select_region(0, 0));
			settle();
			// Each formula stands as written in the text of its label: that is what is selected, copied and read.
			let first = words.iter().find(|words| words.imp().label.borrow().as_ref().is_some_and(|label| label.text().starts_with(r"For each $k \ge 2$"))).expect("the paragraph draws its formulas");
			let label = first.imp().label.borrow().clone().expect("its label");
			assert!(label.text().contains(r"$\Delta = z_{\text{cand}} - z_{\text{in}}$"));
			assert!(labels.iter().any(|label| label.text().starts_with(r"$$\gamma_k = \sigma\!\left(")), "the gate stands on its own, as written");
			assert!(labels.iter().any(|label| label.text().contains(r"$\unknownmacro{z}$")), "what cannot be laid out shows as written");
			assert!(labels.iter().any(|label| label.text().contains("A run costs $5 and $10")));
			// The wide one moves sideways: its room is narrower than the formula.
			let wide = words.iter().find(|words| words.imp().label.borrow().as_ref().is_some_and(|label| label.text().contains(r"\mathcal{L}"))).expect("the loss");
			let scroller = wide.ancestor(gtk::ScrolledWindow::static_type()).expect("it scrolls");
			assert!(wide.width() > scroller.width(), "{} in {}", wide.width(), scroller.width());
			assert!(scroller.width() <= view.width());

			// The ink of a formula in the picture: how many dots of it stand in its room, the lowest, and its baseline.
			let scale = 2.0;
			let (texture, bytes, stride) = picture(&window, scale);
			let ink = |words: &Words, formula: usize| {
				let label = words.imp().label.borrow().clone().expect("its label");
				let (dx, dy) = label.layout_offsets();
				let em = words.imp().sized.get();
				let formulas = words.imp().formulas.borrow();
				let placed = &formulas[formula];
				let (left, baseline) = rooms(&label.layout())[&placed.at];
				let origin = label.compute_point(&window, &graphene::Point::new((f64::from(dx) + left) as f32, (f64::from(dy) + baseline) as f32)).expect("in the window");
				let (x0, y0) = (f64::from(origin.x()), f64::from(origin.y()));
				let brightness = |x: f64, y: f64| {
					let at = (y * f64::from(scale)) as usize * stride + (x * f64::from(scale)) as usize * 4;
					(0.0722 * f64::from(bytes[at]) + 0.7152 * f64::from(bytes[at + 1]) + 0.2126 * f64::from(bytes[at + 2])) / 255.0
				};
				let ground = brightness(x0 - 1.0, y0 - f64::from(placed.drawing.height) * em - 3.0);
				let (mut inked, mut bottom) = (0, f64::MIN);
				let (width, above, below) = (f64::from(placed.drawing.width) * em, f64::from(placed.drawing.height) * em, f64::from(placed.drawing.depth) * em + 3.0);
				let mut y = y0 - above;
				while y < y0 + below {
					let mut x = x0;
					while x < x0 + width {
						if (brightness(x, y) - ground).abs() > 0.4 {
							inked += 1;
							bottom = bottom.max(y);
						}
						x += 0.5;
					}
					y += 0.5;
				}
				(inked, bottom, y0 + f64::from(placed.drawing.depth) * em)
			};
			// `k \ge 2`: there, in the text's color, and from the line's baseline down by as much as its ≥ hangs below it.
			let (inked, bottom, hangs) = ink(first, 0);
			assert!(inked > 40, "{name}: the formula is not drawn: {inked} dots of ink");
			assert!((bottom - hangs).abs() < 1.5, "{name}: its ink ends at {bottom}, not {hangs}");
			// Words that run right to left show their formulas in another order than that of their bytes: each is drawn.
			let hebrew = words.iter().find(|words| words.imp().label.borrow().as_ref().is_some_and(|label| label.text().starts_with("לכל"))).expect("the words that run right to left");
			for formula in 0..2 {
				let (inked, _, _) = ink(hebrew, formula);
				assert!(inked > 20, "{name}: formula {formula} of the words right to left is not drawn: {inked} dots");
			}
			if let Some(folder) = std::env::var_os("OMOI_PICTURES") {
				texture.save_to_png(std::path::Path::new(&folder).join(format!("linux-formulas-{name}.png"))).expect("a picture written");
			}
			window.close();
			settle();
		}
	}
}
