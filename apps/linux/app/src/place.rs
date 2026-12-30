//! A folder as a row shows it: as much of its end as fits, cut only before a folder, so that the last folder stays
//! whole. The whole path is its tooltip.

use std::cell::RefCell;

use gtk::prelude::*;
use gtk::subclass::prelude::*;
use gtk::{glib, pango};

mod imp {
	use super::*;

	#[derive(Default)]
	pub struct Place {
		pub path: RefCell<String>,
	}

	#[glib::object_subclass]
	impl ObjectSubclass for Place {
		const NAME: &'static str = "OmoiPlace";
		type Type = super::Place;
		type ParentType = gtk::Widget;
	}

	impl ObjectImpl for Place {}

	impl WidgetImpl for Place {
		/// It may be as narrow as the row makes it, and would be as wide as the whole path.
		fn measure(&self, orientation: gtk::Orientation, _: i32) -> (i32, i32, i32, i32) {
			let (width, height) = self.obj().create_pango_layout(Some(&self.path.borrow())).pixel_size();
			match orientation {
				gtk::Orientation::Horizontal => (0, width, -1, -1),
				_ => (height, height, -1, -1),
			}
		}

		fn snapshot(&self, snapshot: &gtk::Snapshot) {
			let widget = self.obj();
			let width = widget.width();
			let path = self.path.borrow();
			let fits = endings(&path).map(|text| widget.create_pango_layout(Some(&text))).find(|layout| layout.pixel_size().0 <= width);
			let layout = fits.unwrap_or_else(|| {
				// Not even the last folder fits: it is cut at its end.
				let layout = widget.create_pango_layout(endings(&path).last().as_deref());
				layout.set_width(width * pango::SCALE);
				layout.set_ellipsize(pango::EllipsizeMode::End);
				layout
			});
			snapshot.append_layout(&layout, &widget.color());
		}
	}
}

glib::wrapper! {
	pub struct Place(ObjectSubclass<imp::Place>) @extends gtk::Widget, @implements gtk::Accessible, gtk::Buildable, gtk::ConstraintTarget;
}

impl Place {
	pub fn new(classes: &[&str]) -> Place {
		let place: Place = glib::Object::new();
		for class in classes {
			place.add_css_class(class);
		}
		place
	}

	pub fn set_path(&self, path: &str) {
		if *self.imp().path.borrow() != path {
			*self.imp().path.borrow_mut() = path.to_owned();
			self.set_tooltip_text(Some(path));
			self.queue_resize();
		}
	}
}

/// The path whole, then without its first folders one after another, down to the last folder alone.
fn endings(path: &str) -> impl Iterator<Item = String> + '_ {
	let folders: Vec<&str> = path.split('/').filter(|folder| !folder.is_empty()).collect();
	let last = folders.len().saturating_sub(1);
	std::iter::once(path.to_owned()).chain((1..=last).map(move |from| format!("…/{}", folders[from..].join("/"))))
}
