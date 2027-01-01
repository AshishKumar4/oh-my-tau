//! What the desktop has beside GTK, used where it is there: Poppler draws a PDF page by page, WebKit shows a page of
//! HTML. Both come with every GNOME desktop; where one is missing, the file shows as it would without it (its source,
//! or a word that it cannot be shown here) and opens with another program. And the numbers of the lines of code.

use std::cell::{Cell, RefCell};
use std::ffi::{CString, c_char, c_int, c_void};
use std::rc::Rc;
use std::sync::LazyLock;

use gtk::glib::translate::{FromGlibPtrNone, ToGlibPtr};
use gtk::glib::{self, BoxedAnyObject};
use gtk::prelude::*;
use gtk::subclass::prelude::*;
use gtk::{cairo, gdk, gio};
use omoi_core::theme::Tint;

use crate::look::{rgb, rgba};

/// A library of the desktop, found by its name, and its functions by theirs.
struct Library(*mut c_void);

// SAFETY: the handle is only read; the functions are found once and kept for the life of the process.
unsafe impl Send for Library {}
unsafe impl Sync for Library {}

impl Library {
	fn open(names: &[&std::ffi::CStr]) -> Option<Library> {
		names.iter().find_map(|name| {
			// SAFETY: a library of the system, by its name; a null answer is no library.
			let handle = unsafe { libc::dlopen(name.as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL) };
			(!handle.is_null()).then_some(Library(handle))
		})
	}

	/// # Safety
	/// `F` must be the function's own type.
	unsafe fn function<F: Copy>(&self, name: &std::ffi::CStr) -> Option<F> {
		// SAFETY: looked up in a library that stays open.
		let found = unsafe { libc::dlsym(self.0, name.as_ptr()) };
		// SAFETY: the caller names the function's own type, a pointer as large as this one.
		(!found.is_null()).then(|| unsafe { std::mem::transmute_copy::<*mut c_void, F>(&found) })
	}
}

// MARK: PDF

struct Poppler {
	new_from_bytes: unsafe extern "C" fn(*mut glib::ffi::GBytes, *const c_char, *mut *mut glib::ffi::GError) -> *mut c_void,
	pages: unsafe extern "C" fn(*mut c_void) -> c_int,
	page: unsafe extern "C" fn(*mut c_void, c_int) -> *mut c_void,
	size: unsafe extern "C" fn(*mut c_void, *mut f64, *mut f64),
	render: unsafe extern "C" fn(*mut c_void, *mut cairo::ffi::cairo_t),
}

static POPPLER: LazyLock<Option<Poppler>> = LazyLock::new(|| {
	let library = Library::open(&[c"libpoppler-glib.so.8", c"libpoppler-glib.so"])?;
	// SAFETY: the types of Poppler's GLib interface, as its headers declare them.
	unsafe {
		Some(Poppler {
			new_from_bytes: library.function(c"poppler_document_new_from_bytes")?,
			pages: library.function(c"poppler_document_get_n_pages")?,
			page: library.function(c"poppler_document_get_page")?,
			size: library.function(c"poppler_page_get_size")?,
			render: library.function(c"poppler_page_render")?,
		})
	}
});

/// A PDF, drawn by Poppler.
pub struct Pdf {
	document: *mut c_void,
	poppler: &'static Poppler,
	/// Kept while the document lives: Poppler reads from them.
	_bytes: glib::Bytes,
	pages: usize,
}

impl Drop for Pdf {
	fn drop(&mut self) {
		// SAFETY: the one reference this holds.
		unsafe { glib::gobject_ffi::g_object_unref(self.document.cast()) };
	}
}

impl Pdf {
	/// The PDF in `bytes`; none where Poppler is not installed, or the bytes are no PDF it reads.
	pub fn open(bytes: &glib::Bytes) -> Option<Rc<Pdf>> {
		let poppler = POPPLER.as_ref()?;
		let mut error: *mut glib::ffi::GError = std::ptr::null_mut();
		// SAFETY: the bytes stay with the document; an error is freed here.
		let document = unsafe { (poppler.new_from_bytes)(bytes.to_glib_none().0, std::ptr::null(), &mut error) };
		if !error.is_null() {
			// SAFETY: Poppler's error, owned by the caller.
			unsafe { glib::ffi::g_error_free(error) };
		}
		if document.is_null() {
			return None;
		}
		// SAFETY: a document Poppler made.
		let pages = usize::try_from(unsafe { (poppler.pages)(document) }).unwrap_or(0);
		Some(Rc::new(Pdf { document, poppler, _bytes: bytes.clone(), pages }))
	}

	/// Page `index`, `width` pixels wide, on white; and its height for that width.
	fn draw(&self, index: usize, width: i32) -> Option<(gdk::Texture, i32)> {
		// SAFETY: a page of this document, released at the end.
		let page = unsafe { (self.poppler.page)(self.document, c_int::try_from(index).ok()?) };
		if page.is_null() {
			return None;
		}
		let (mut page_width, mut page_height) = (0.0, 0.0);
		// SAFETY: the page lives until it is released below.
		unsafe { (self.poppler.size)(page, &mut page_width, &mut page_height) };
		let scale = f64::from(width) / page_width.max(1.0);
		let height = (page_height * scale).ceil() as i32;
		let texture = (|| {
			let mut surface = cairo::ImageSurface::create(cairo::Format::ARgb32, width, height.max(1)).ok()?;
			{
				let context = cairo::Context::new(&surface).ok()?;
				context.set_source_rgb(1.0, 1.0, 1.0);
				context.paint().ok()?;
				context.scale(scale, scale);
				// SAFETY: a context of a surface this owns, drawn on at once.
				unsafe { (self.poppler.render)(page, context.to_raw_none()) };
			}
			surface.flush();
			let stride = surface.stride() as usize;
			let data = surface.data().ok()?.to_vec();
			Some(gdk::MemoryTexture::new(width, height.max(1), gdk::MemoryFormat::B8g8r8a8Premultiplied, &glib::Bytes::from_owned(data), stride).upcast())
		})();
		// SAFETY: the one reference `get_page` gave.
		unsafe { glib::gobject_ffi::g_object_unref(page.cast()) };
		Some((texture?, height))
	}

	/// Its pages one below the other; only those on screen are drawn, as wide as the part is.
	pub fn view(self: &Rc<Self>) -> gtk::ScrolledWindow {
		let store = gio::ListStore::new::<BoxedAnyObject>();
		let pages: Vec<BoxedAnyObject> = (0..self.pages).map(BoxedAnyObject::new).collect();
		store.splice(0, 0, &pages);
		let factory = gtk::SignalListItemFactory::new();
		factory.connect_setup(|_, item| {
			let item = item.downcast_ref::<gtk::ListItem>().expect("a list item");
			// As wide as the part, as tall as the page is for that width.
			let picture = gtk::Picture::builder().content_fit(gtk::ContentFit::Contain).can_shrink(true).hexpand(true).css_classes(["files-page"]).build();
			item.set_child(Some(&picture));
		});
		let list = gtk::ListView::builder().model(&gtk::NoSelection::new(Some(store))).factory(&factory).css_classes(["files-pages"]).build();
		let (pdf, weak) = (self.clone(), list.downgrade());
		factory.connect_bind(move |_, item| {
			let item = item.downcast_ref::<gtk::ListItem>().expect("a list item");
			let (Some(picture), Some(object), Some(list)) = (item.child().and_downcast::<gtk::Picture>(), item.item().and_downcast::<BoxedAnyObject>(), weak.upgrade()) else { return };
			let index = *object.borrow::<usize>();
			// Before the list has its room, as wide as a page is read; drawn sharp for the screen's scale.
			let width = if list.width() > 0 { list.width() - 48 } else { 900 }.clamp(320, 1400);
			if let Some((texture, _)) = pdf.draw(index, width * list.scale_factor().max(1)) {
				picture.set_paintable(Some(&texture));
			}
		});
		gtk::ScrolledWindow::builder().child(&list).hexpand(true).vexpand(true).hscrollbar_policy(gtk::PolicyType::Never).build()
	}
}

// MARK: HTML

struct WebKit {
	new: unsafe extern "C" fn() -> *mut gtk::ffi::GtkWidget,
	load_html: unsafe extern "C" fn(*mut c_void, *const c_char, *const c_char),
}

static WEBKIT: LazyLock<Option<WebKit>> = LazyLock::new(|| {
	let library = Library::open(&[c"libwebkitgtk-6.0.so.4", c"libwebkitgtk-6.0.so"])?;
	// SAFETY: the types of WebKitGTK 6's interface, as its headers declare them.
	unsafe { Some(WebKit { new: library.function(c"webkit_web_view_new")?, load_html: library.function(c"webkit_web_view_load_html")? }) }
});

/// A page of HTML as a browser shows it; none where WebKit is not installed.
pub fn web_view(html: &str) -> Option<gtk::Widget> {
	let webkit = WEBKIT.as_ref()?;
	let html = CString::new(html).ok()?;
	// SAFETY: a new web view, which the widget below takes; the text is copied by WebKit.
	unsafe {
		let view = (webkit.new)();
		if view.is_null() {
			return None;
		}
		let widget = gtk::Widget::from_glib_none(view);
		(webkit.load_html)(view.cast(), html.as_ptr(), std::ptr::null());
		widget.set_hexpand(true);
		widget.set_vexpand(true);
		Some(widget)
	}
}

// MARK: Numbers of lines

mod imp {
	use super::*;

	/// How the numbers are drawn, for the lines on screen.
	pub type Draw = Box<dyn Fn(&super::Gutter, &gtk::Snapshot)>;

	#[derive(Default)]
	pub struct Gutter {
		pub draw: RefCell<Option<Draw>>,
		pub width: Cell<i32>,
	}

	#[glib::object_subclass]
	impl ObjectSubclass for Gutter {
		const NAME: &'static str = "OmoiGutter";
		type Type = super::Gutter;
		type ParentType = gtk::Widget;

		fn class_init(class: &mut Self::Class) {
			class.set_css_name("gutter");
		}
	}

	impl ObjectImpl for Gutter {}

	impl WidgetImpl for Gutter {
		fn snapshot(&self, snapshot: &gtk::Snapshot) {
			if let Some(draw) = self.draw.borrow().as_ref() {
				draw(&self.obj(), snapshot);
			}
		}

		fn measure(&self, orientation: gtk::Orientation, _for_size: i32) -> (i32, i32, i32, i32) {
			match orientation {
				gtk::Orientation::Horizontal => (self.width.get(), self.width.get(), -1, -1),
				_ => (0, 0, -1, -1),
			}
		}
	}
}

glib::wrapper! {
	/// The numbers of the lines of a text view, beside it, as it scrolls.
	pub struct Gutter(ObjectSubclass<imp::Gutter>) @extends gtk::Widget, @implements gtk::Accessible, gtk::Buildable, gtk::ConstraintTarget;
}

impl Gutter {
	/// The numbers of the lines of `view`, in its left gutter; lines of the text tagged `linked` stand out.
	pub fn numbers(view: &gtk::TextView) -> Gutter {
		let gutter: Gutter = glib::Object::new();
		gutter.add_css_class("files-gutter");
		let lines = view.buffer().line_count().max(1);
		let digits = lines.to_string().len() as i32;
		let probe = gutter.create_pango_layout(Some("0"));
		probe.set_font_description(Some(&gtk::pango::FontDescription::from_string("monospace")));
		let (digit, _) = probe.pixel_size();
		gutter.imp().width.set(digit * digits.max(2) + 16);
		let weak = view.downgrade();
		*gutter.imp().draw.borrow_mut() = Some(Box::new(move |gutter, snapshot| {
			let Some(view) = weak.upgrade() else { return };
			let visible = view.visible_rect();
			let linked = view.buffer().tag_table().lookup("linked");
			let (Some(mut line), _) = (Some(view.line_at_y(visible.y()).0), ()) else { return };
			let width = gutter.width();
			loop {
				let (y, height) = view.line_yrange(&line);
				if y > visible.y() + visible.height() {
					break;
				}
				let (_, top) = view.buffer_to_window_coords(gtk::TextWindowType::Left, 0, y);
				let layout = gutter.create_pango_layout(Some(&(line.line() + 1).to_string()));
				layout.set_font_description(Some(&gtk::pango::FontDescription::from_string("monospace")));
				let (text_width, text_height) = layout.pixel_size();
				let is_linked = linked.as_ref().is_some_and(|tag| line.has_tag(tag));
				snapshot.save();
				snapshot.translate(&gtk::graphene::Point::new((width - text_width - 8) as f32, (top + (height - text_height) / 2) as f32));
				snapshot.append_layout(&layout, &rgba(rgb(if is_linked { Tint::Accent } else { Tint::Faint }), 1.0));
				snapshot.restore();
				if !line.forward_line() {
					break;
				}
			}
		}));
		let redraw = gutter.downgrade();
		let follow = move |adjustment: Option<gtk::Adjustment>| {
			let redraw = redraw.clone();
			if let Some(adjustment) = adjustment {
				adjustment.connect_value_changed(move |_| {
					if let Some(gutter) = redraw.upgrade() {
						gutter.queue_draw();
					}
				});
			}
		};
		follow(view.vadjustment());
		view.connect_vadjustment_notify(move |view| follow(view.vadjustment()));
		gutter
	}
}
