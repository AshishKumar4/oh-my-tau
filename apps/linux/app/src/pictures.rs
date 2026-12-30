//! Pictures in a conversation: small where they stand, large on a click.

use adw::prelude::*;
use gtk::{gdk, gio, glib};
use omoi_core::copy::Image;

use crate::markdown::line_label;

/// The side of a picture where it stands, as in the composer's tray.
pub const THUMBNAIL: i32 = 64;

/// The pictures of a message, each read from its data off the thread that draws, and opened large on a click.
pub fn strip(images: &[Image]) -> gtk::Widget {
	let strip = gtk::Box::builder().orientation(gtk::Orientation::Horizontal).spacing(8).build();
	for image in images {
		let button = gtk::Button::builder().css_classes(["flat", "picture"]).tooltip_text("Open the picture").halign(gtk::Align::Start).build();
		button.set_child(Some(&adw::Spinner::builder().width_request(THUMBNAIL).height_request(THUMBNAIL).build()));
		let data = image.data.clone();
		let shown = button.downgrade();
		glib::spawn_future_local(async move {
			let texture = gio::spawn_blocking(move || gdk::Texture::from_bytes(&glib::Bytes::from_owned(glib::base64_decode(&data)))).await.expect("reading a picture does not panic");
			let Some(button) = shown.upgrade() else { return };
			match texture {
				Ok(texture) => {
					button.set_child(Some(&gtk::Image::builder().paintable(&texture).pixel_size(THUMBNAIL).build()));
					button.connect_clicked(move |button| open(button, &texture));
				}
				Err(failure) => {
					button.set_child(Some(&line_label(&format!("This picture cannot be shown: {failure}"), &["faint", "small"])));
					button.set_sensitive(false);
				}
			}
		});
		strip.append(&button);
	}
	strip.upcast()
}

/// The picture as large as the window lets it be.
pub fn open(from: &impl IsA<gtk::Widget>, texture: &gdk::Texture) {
	let picture = gtk::Picture::builder().paintable(texture).content_fit(gtk::ContentFit::Contain).can_shrink(true).build();
	let view = adw::ToolbarView::new();
	view.add_top_bar(&adw::HeaderBar::new());
	view.set_content(Some(&picture));
	let dialog = adw::Dialog::builder().title("Picture").content_width(texture.width()).content_height(texture.height()).child(&view).build();
	dialog.present(Some(from));
}
