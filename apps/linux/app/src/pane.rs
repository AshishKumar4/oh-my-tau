//! One pane of a terminal, drawn from its screen with GSK: each row a render node kept until it changes, the cursor and
//! the selection on top. Keys go to the program by their tmux names, the mouse as the program asked for it. Selecting
//! and copying is the app's: what is copied is what was on the screen while the user selected.

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, HashMap};
use std::rc::Rc;

use gtk::glib::{self, ControlFlow};
use gtk::prelude::*;
use gtk::subclass::prelude::*;
use gtk::{gdk, graphene, gsk, pango};
use omoi_core::screen::{Color, Line, Mouse, Place, Style, Underline, text_between, whole_line, word_at};
use omoi_core::theme::{Rgb, Tint};
use omoi_core::wire::Input;

use crate::look::{is_dark, mix, readable_on, rgb, rgba};
use crate::view::View;

/// Cell size and font, the same for every pane of the app.
#[derive(Clone)]
pub struct Metrics {
	pub font: pango::FontDescription,
	pub width: f32,
	pub height: f32,
	pub ascent: f32,
}

impl Metrics {
	pub fn of(widget: &impl IsA<gtk::Widget>) -> Metrics {
		let name = adw::StyleManager::default().monospace_font_name();
		let font = pango::FontDescription::from_string(if name.is_empty() { "Monospace 11" } else { name.as_str() });
		let context = widget.pango_context();
		let metrics = context.metrics(Some(&font), None);
		let layout = pango::Layout::new(&context);
		layout.set_font_description(Some(&font));
		layout.set_text(&"M".repeat(20));
		let (_, logical) = layout.extents();
		let width = logical.width() as f32 / pango::SCALE as f32 / 20.0;
		let ascent = metrics.ascent() as f32 / pango::SCALE as f32;
		let height = (ascent + metrics.descent() as f32 / pango::SCALE as f32).ceil();
		Metrics { font, width, height, ascent }
	}

	/// How many cells fit.
	pub fn cells(&self, width: i32, height: i32) -> (usize, usize) {
		(((width as f32) / self.width).floor().max(1.0) as usize, ((height as f32) / self.height).floor().max(1.0) as usize)
	}
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Unit {
	Cell,
	Word,
	Line,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Selection {
	anchor: Place,
	head: Place,
	unit: Unit,
	block: bool,
}

/// What the pane's owner does with what is done in it, the focus, and what it tells the user.
pub struct Owner {
	/// A key by its tmux name, which the prefix table may give a meaning.
	pub key: Box<dyn Fn(&str)>,
	/// Text typed, or what the user did with the mouse in this pane.
	pub input: Box<dyn Fn(&[Input])>,
	/// A paste begins, in its place among what is typed: what to call with its text, or none, once the clipboard
	/// answered.
	pub paste: Box<dyn Fn() -> Box<dyn FnOnce(Option<String>)>>,
	/// The keys went into the pane.
	pub entered: Box<dyn Fn()>,
	/// The user chose the pane, with a click.
	pub chose: Box<dyn Fn()>,
	/// The view shows another pane now: tmux made it active after its own ended.
	pub moved: Box<dyn Fn()>,
	/// The view ended, with its window or before it showed.
	pub ended: Box<dyn Fn(&str)>,
	pub say: Box<dyn Fn(String)>,
}

pub struct State {
	pub view: Rc<View>,
	metrics: RefCell<Metrics>,
	owner: Owner,
	rows: RefCell<HashMap<i64, gsk::RenderNode>>,
	/// The first line number shown while scrolled back; `None` follows the screen.
	anchor: Cell<Option<i64>>,
	selection: Cell<Option<Selection>>,
	/// The lines as they were drawn while a selection is made, by number: what is copied, whatever came since.
	drawn: RefCell<Option<BTreeMap<i64, Line>>>,
	dragging: Cell<bool>,
	/// Whether the view followed the screen before a selection pinned it.
	was_live: Cell<bool>,
	hover: RefCell<Option<(i64, std::ops::Range<usize>, String)>>,
	im: gtk::IMMulticontext,
	/// The program has the mouse buttons pressed in it.
	pressed: Cell<Option<&'static str>>,

	wheel: Cell<f64>,
}

mod imp {
	use super::*;

	#[derive(Default)]
	pub struct PaneWidget {
		pub state: RefCell<Option<Rc<State>>>,
	}

	#[glib::object_subclass]
	impl ObjectSubclass for PaneWidget {
		const NAME: &'static str = "OmoiPane";
		type Type = super::PaneWidget;
		type ParentType = gtk::Widget;

		fn class_init(class: &mut Self::Class) {
			class.set_css_name("pane");
		}
	}

	impl ObjectImpl for PaneWidget {}

	impl WidgetImpl for PaneWidget {
		fn snapshot(&self, snapshot: &gtk::Snapshot) {
			if let Some(state) = self.state.borrow().as_ref() {
				state.draw(&self.obj(), snapshot);
			}
		}

		fn measure(&self, orientation: gtk::Orientation, _for_size: i32) -> (i32, i32, i32, i32) {
			let Some(state) = self.state.borrow().clone() else { return (0, 0, -1, -1) };
			let screen = state.view.screen.borrow();
			let metrics = state.metrics.borrow();
			let natural = match orientation {
				gtk::Orientation::Horizontal => (screen.columns as f32 * metrics.width).ceil() as i32,
				_ => (screen.rows as f32 * metrics.height).ceil() as i32,
			};
			(0, natural, -1, -1)
		}
	}
}

glib::wrapper! {
	pub struct PaneWidget(ObjectSubclass<imp::PaneWidget>) @extends gtk::Widget, @implements gtk::Accessible, gtk::Buildable, gtk::ConstraintTarget;
}

thread_local! {
	/// The one selection of the app: a new one anywhere lets go of the one before.
	static SELECTED: RefCell<glib::WeakRef<PaneWidget>> = RefCell::new(glib::WeakRef::new());
}

impl PaneWidget {
	pub fn new(view: Rc<View>, metrics: Metrics, owner: Owner) -> PaneWidget {
		let widget: PaneWidget = glib::Object::new();
		widget.set_focusable(true);
		widget.set_focus_on_click(true);
		widget.set_overflow(gtk::Overflow::Hidden);
		widget.add_css_class("terminal");
		widget.update_property(&[gtk::accessible::Property::Label("Terminal")]);
		let im = gtk::IMMulticontext::new();
		let state = Rc::new(State {
			view,
			metrics: RefCell::new(metrics),
			owner,
			rows: RefCell::new(HashMap::new()),
			anchor: Cell::new(None),
			selection: Cell::new(None),
			drawn: RefCell::new(None),
			dragging: Cell::new(false),
			was_live: Cell::new(true),
			hover: RefCell::new(None),
			im,
			pressed: Cell::new(None),

			wheel: Cell::new(0.0),
		});
		*widget.imp().state.borrow_mut() = Some(state.clone());
		let target = widget.downgrade();
		state.view.on_problem(Box::new(move |text| {
			if let Some(widget) = target.upgrade() {
				(widget.state().owner.say)(text);
			}
		}));
		widget.connect_view(&state);
		widget.connect_keys(&state);
		widget.connect_mouse(&state);
		widget
	}

	pub fn state(&self) -> Rc<State> {
		self.imp().state.borrow().clone().expect("a pane has its state")
	}

	/// The look or the font changed: every row is drawn again.
	pub fn restyle(&self, metrics: Metrics) {
		let state = self.state();
		*state.metrics.borrow_mut() = metrics;
		state.rows.borrow_mut().clear();
		self.queue_resize();
		self.queue_draw();
	}

	fn connect_view(&self, state: &Rc<State>) {
		let widget = self.downgrade();
		state.view.listen(move |news| {
			let Some(widget) = widget.upgrade() else { return ControlFlow::Break };
			let state = widget.state();
			{
				let screen = state.view.screen.borrow();
				let mut rows = state.rows.borrow_mut();
				for y in &news.rows {
					rows.remove(&(screen.top + *y as i64));
				}
				if news.history {
					rows.retain(|number, _| *number >= screen.first);
					// History numbered anew, as after a new width, has none of the lines that were read.
					if state.anchor.get().is_some_and(|anchor| anchor < screen.first) {
						state.anchor.set(None);
					}
				}
				if news.rows.len() == screen.rows {
					rows.retain(|number, _| *number < screen.top);
				}
			}
			if let Some(text) = &news.clip {
				widget.clipboard().set_text(text);
			}
			// A pane that closes or runs another program goes from the window by itself; anything else is said.
			match news.end.as_deref() {
				Some(reason @ ("closed" | "changed")) => (state.owner.ended)(reason),
				Some(reason) => (state.owner.say)(reason.to_owned()),
				None => {}
			}
			if news.pane.is_some() {
				(state.owner.moved)();
			}
			if news.bell {
				// A bell is seen, never heard.
				widget.add_css_class("bell");
				let target = widget.downgrade();
				glib::timeout_add_local_once(std::time::Duration::from_millis(180), move || {
					if let Some(widget) = target.upgrade() {
						widget.remove_css_class("bell");
					}
				});
			}
			state.forget_changed_selection();
			if news.rows.len() == state.view.screen.borrow().rows {
				widget.queue_resize();
			}
			widget.queue_draw();
			ControlFlow::Continue
		});
	}

	fn connect_keys(&self, state: &Rc<State>) {
		state.im.set_client_widget(Some(self));
		let keys = gtk::EventControllerKey::new();
		keys.set_im_context(Some(&state.im));
		let weak = self.downgrade();
		state.im.connect_commit(move |_, text| {
			if let Some(widget) = weak.upgrade() {
				widget.typed(&[Input::Text(text.to_owned())]);
			}
		});
		let weak = self.downgrade();
		keys.connect_key_pressed(move |_, key, _, modifiers| {
			let Some(widget) = weak.upgrade() else { return glib::Propagation::Proceed };
			widget.key(key, modifiers)
		});
		self.add_controller(keys);
		let focus = gtk::EventControllerFocus::new();
		let weak = self.downgrade();
		focus.connect_enter(move |_| {
			if let Some(widget) = weak.upgrade() {
				let state = widget.state();
				state.im.focus_in();
				(state.owner.entered)();
				widget.queue_draw();
			}
		});
		let weak = self.downgrade();
		focus.connect_leave(move |_| {
			if let Some(widget) = weak.upgrade() {
				widget.state().im.focus_out();
				widget.queue_draw();
			}
		});
		self.add_controller(focus);
	}

	fn key(&self, key: gdk::Key, modifiers: gdk::ModifierType) -> glib::Propagation {
		let state = self.state();
		match press(key, modifiers) {
			None => return glib::Propagation::Proceed,
			Some(Press::Copy) => self.copy(),
			Some(Press::Paste) => self.paste(&self.clipboard()),
			Some(Press::PastePrimary) => self.paste(&self.primary_clipboard()),
			Some(Press::Page(up)) => {
				let rows = state.view.screen.borrow().rows as i64;
				self.scroll_by(if up { -rows / 2 } else { rows / 2 });
			}
			Some(Press::Key(name)) => {
				state.let_go();
				state.anchor.set(None);
				self.queue_draw();
				(state.owner.key)(&name);
			}
		}
		glib::Propagation::Stop
	}

	/// What is typed lets go of the selection and brings the view back to the screen. It goes in the order it was
	/// typed, also behind a paste whose text is still being read.
	pub fn typed(&self, input: &[Input]) {
		let state = self.state();
		state.let_go();
		state.anchor.set(None);
		self.queue_draw();
		// One character may be a key of the prefix table; the owner reads it so.
		match input {
			[Input::Text(text)] if text.chars().count() == 1 => (state.owner.key)(text),
			_ => (state.owner.input)(input),
		}
	}

	/// A paste keeps its place among what is typed, and its pane, while the clipboard is read.
	fn paste(&self, clipboard: &gdk::Clipboard) {
		let state = self.state();
		state.let_go();
		state.anchor.set(None);
		let pasted = (state.owner.paste)();
		clipboard.read_text_async(None::<&gtk::gio::Cancellable>, move |text| pasted(text.ok().flatten().map(|text| text.to_string())));
		self.queue_draw();
	}

	/// Copies what is selected, as it was on the screen.
	fn copy(&self) {
		if let Some(text) = self.state().selected_text() {
			self.clipboard().set_text(&text);
			(self.state().owner.say)(copied(&text));
		}
	}

	/// Moves the view through the history; past the end it follows the screen again.
	pub fn scroll_by(&self, lines: i64) {
		let state = self.state();
		let (first, top, rows) = {
			let screen = state.view.screen.borrow();
			(screen.first, screen.top, screen.rows as i64)
		};
		let shown = state.anchor.get().unwrap_or(top);
		let next = (shown + lines).clamp(first, top);
		state.anchor.set((next < top).then_some(next));
		if next < top {
			state.view.want_lines(next..(next + rows).min(top));
		}
		self.queue_draw();
	}

	/// The place of a point: its line's number and its column.
	fn place(&self, x: f64, y: f64) -> Place {
		let state = self.state();
		let metrics = state.metrics.borrow();
		let row = (y as f32 / metrics.height).floor().max(0.0) as i64;
		let column = (x as f32 / metrics.width).floor().max(0.0) as usize;
		Place { line: state.first_line() + row, column }
	}

	fn connect_mouse(&self, state: &Rc<State>) {
		let click = gtk::GestureClick::builder().button(0).build();
		let weak = self.downgrade();
		click.connect_pressed(move |gesture, count, x, y| {
			let Some(widget) = weak.upgrade() else { return };
			widget.grab_focus();
			// A click says where the keys go, also in the pane that has the focus already.
			(widget.state().owner.chose)();
			widget.pressed(gesture, count, x, y);
		});
		let weak = self.downgrade();
		click.connect_released(move |gesture, _, x, y| {
			if let Some(widget) = weak.upgrade() {
				widget.released(gesture, x, y);
			}
		});
		self.add_controller(click);
		let motion = gtk::EventControllerMotion::new();
		let weak = self.downgrade();
		motion.connect_motion(move |controller, x, y| {
			if let Some(widget) = weak.upgrade() {
				widget.moved(controller.current_event_state(), x, y);
			}
		});
		self.add_controller(motion);
		let wheel = gtk::EventControllerScroll::new(gtk::EventControllerScrollFlags::VERTICAL);
		let weak = self.downgrade();
		wheel.connect_scroll(move |controller, _, dy| {
			let Some(widget) = weak.upgrade() else { return glib::Propagation::Proceed };
			widget.wheel(controller.current_event_state(), dy);
			glib::Propagation::Stop
		});
		self.add_controller(wheel);
		let _ = state;
	}

	/// Whether the program gets this event of the mouse rather than the app.
	fn program_takes(&self, modifiers: gdk::ModifierType) -> Option<Mouse> {
		let state = self.state();
		let mode = state.view.screen.borrow().modes.mouse;
		mode.filter(|_| !modifiers.contains(gdk::ModifierType::SHIFT_MASK) && state.anchor.get().is_none())
	}

	fn cell(&self, x: f64, y: f64) -> (usize, usize) {
		let state = self.state();
		let metrics = state.metrics.borrow();
		((y as f32 / metrics.height).max(0.0) as usize, (x as f32 / metrics.width).max(0.0) as usize)
	}

	fn pressed(&self, gesture: &gtk::GestureClick, count: i32, x: f64, y: f64) {
		let state = self.state();
		let modifiers = gesture.current_event_state();
		let button = match gesture.current_button() {
			1 => "left",
			2 => "middle",
			3 => "right",
			_ => return,
		};
		if self.program_takes(modifiers).is_some() {
			let (row, column) = self.cell(x, y);
			state.pressed.set(Some(button));
			(state.owner.input)(&[Input::Mouse { action: "press", button, y: row, x: column, mods: mods(modifiers) }]);
			return;
		}
		match button {
			"middle" => self.paste(&self.primary_clipboard()),
			"left" => {
				let at = self.place(x, y);
				if modifiers.contains(gdk::ModifierType::CONTROL_MASK)
					&& let Some((_, _, url)) = state.hover.borrow().clone() {
						gtk::UriLauncher::new(&url).launch(self.root().and_downcast_ref::<gtk::Window>(), None::<&gtk::gio::Cancellable>, |_| {});
						return;
					}
				let unit = match count {
					2 => Unit::Word,
					3 => Unit::Line,
					_ => Unit::Cell,
				};
				// The lines stay as they are now until the selection is made.
				state.was_live.set(state.anchor.get().is_none());
				state.anchor.set(Some(state.first_line()));
				*state.drawn.borrow_mut() = Some(BTreeMap::new());
				state.dragging.set(true);
				let (anchor, head) = state.span(at, unit);
				state.selection.set(Some(Selection { anchor, head, unit, block: modifiers.contains(gdk::ModifierType::ALT_MASK) }));
				SELECTED.with(|selected| {
					let before = selected.replace(self.downgrade());
					if let Some(before) = before.upgrade().filter(|before| before != self) {
						before.state().let_go();
						before.queue_draw();
					}
				});
				self.queue_draw();
			}
			_ => {}
		}
	}

	fn released(&self, gesture: &gtk::GestureClick, x: f64, y: f64) {
		let state = self.state();
		if let Some(button) = state.pressed.take() {
			let (row, column) = self.cell(x, y);
			(state.owner.input)(&[Input::Mouse { action: "release", button, y: row, x: column, mods: mods(gesture.current_event_state()) }]);
			return;
		}
		if !state.dragging.replace(false) {
			return;
		}
		match state.selection.get() {
			Some(selection) if selection.anchor != selection.head || selection.unit != Unit::Cell => {
				if let Some(text) = state.selected_text() {
					self.primary_clipboard().set_text(&text);
				}
			}
			_ => state.let_go(),
		}
		self.queue_draw();
	}

	fn moved(&self, modifiers: gdk::ModifierType, x: f64, y: f64) {
		let state = self.state();
		if let Some(mode) = self.program_takes(modifiers) {
			let (row, column) = self.cell(x, y);
			match state.pressed.get() {
				Some(button) if mode != Mouse::Click => (state.owner.input)(&[Input::Mouse { action: "drag", button, y: row, x: column, mods: mods(modifiers) }]),
				None if mode == Mouse::Any => (state.owner.input)(&[Input::Mouse { action: "move", button: "none", y: row, x: column, mods: mods(modifiers) }]),
				_ => {}
			}
			return;
		}
		if state.dragging.get() {
			if let Some(mut selection) = state.selection.get() {
				let at = self.place(x, y);
				let (start, end) = state.span(at, selection.unit);
				selection.head = if (at.line, at.column) < (selection.anchor.line, selection.anchor.column) { start } else { end };
				state.selection.set(Some(selection));
				self.queue_draw();
			}
			return;
		}
		// An address under the pointer opens with Ctrl and a click.
		let at = self.place(x, y);
		let link = state.view.screen.borrow().links(at.line).into_iter().find(|(columns, _)| columns.contains(&at.column)).map(|(columns, url)| (at.line, columns, url));
		let changed = *state.hover.borrow() != link;
		if changed {
			self.set_cursor_from_name(link.as_ref().map(|_| "pointer"));
			self.set_tooltip_text(link.as_ref().map(|_| "Ctrl+click to open"));
			*state.hover.borrow_mut() = link;
			self.queue_draw();
		}
	}

	fn wheel(&self, modifiers: gdk::ModifierType, dy: f64) {
		let state = self.state();
		let steps = {
			let total = state.wheel.get() + dy;
			let whole = total.trunc();
			state.wheel.set(total - whole);
			whole as i64
		};
		if steps == 0 {
			return;
		}
		let (alternate, rows) = {
			let screen = state.view.screen.borrow();
			(screen.modes.alternate, screen.rows)
		};
		if self.program_takes(modifiers).is_some() {
			let button = if steps < 0 { "wheel-up" } else { "wheel-down" };
			let input: Vec<Input> = (0..steps.abs()).map(|_| Input::Mouse { action: "press", button, y: rows / 2, x: 0, mods: mods(modifiers) }).collect();
			(state.owner.input)(&input);
		} else if alternate && state.anchor.get().is_none() {
			// A program on the alternate screen that wants no mouse scrolls with the arrow keys, as in a terminal.
			let key = if steps < 0 { "Up" } else { "Down" };
			let input: Vec<Input> = (0..steps.abs() * 3).map(|_| Input::Key(key.into())).collect();
			(state.owner.input)(&input);
		} else {
			self.scroll_by(steps * 3);
		}
	}
}

fn mods(modifiers: gdk::ModifierType) -> String {
	let mut mods = String::new();
	if modifiers.contains(gdk::ModifierType::SHIFT_MASK) {
		mods.push('S');
	}
	if modifiers.contains(gdk::ModifierType::ALT_MASK) {
		mods.push('M');
	}
	if modifiers.contains(gdk::ModifierType::CONTROL_MASK) {
		mods.push('C');
	}
	mods
}

fn copied(text: &str) -> String {
	let lines = text.split('\n').count();
	let characters = text.chars().count();
	if lines > 1 { format!("Copied {lines} lines") } else { format!("Copied {characters} character{}", if characters == 1 { "" } else { "s" }) }
}

/// What a key press in a terminal does: the same in a pane and in a part whose terminal is still on its way.
pub enum Press {
	Copy,
	Paste,
	/// What is selected anywhere, as Shift+Insert pastes it.
	PastePrimary,
	/// Half a screen through the history; true goes up.
	Page(bool),
	/// A key for the program, by its tmux name.
	Key(String),
}

/// `None` for a key the input method gives as text.
pub fn press(key: gdk::Key, modifiers: gdk::ModifierType) -> Option<Press> {
	let modifiers = modifiers & gtk::accelerator_get_default_mod_mask();
	let ctrl_shift = modifiers == gdk::ModifierType::CONTROL_MASK | gdk::ModifierType::SHIFT_MASK;
	let shift = modifiers == gdk::ModifierType::SHIFT_MASK;
	match key.to_lower() {
		gdk::Key::c if ctrl_shift => Some(Press::Copy),
		gdk::Key::v if ctrl_shift => Some(Press::Paste),
		gdk::Key::Insert if shift => Some(Press::PastePrimary),
		gdk::Key::Page_Up | gdk::Key::Page_Down if shift => Some(Press::Page(key == gdk::Key::Page_Up)),
		_ => key_name(key, modifiers).map(Press::Key),
	}
}

/// A key by its tmux name, or `None` for one the input method gives as text.
pub fn key_name(key: gdk::Key, modifiers: gdk::ModifierType) -> Option<String> {
	let ctrl = modifiers.contains(gdk::ModifierType::CONTROL_MASK);
	let alt = modifiers.contains(gdk::ModifierType::ALT_MASK);
	let shift = modifiers.contains(gdk::ModifierType::SHIFT_MASK);
	let named = match key {
		gdk::Key::Return | gdk::Key::KP_Enter => Some("Enter"),
		gdk::Key::BackSpace => Some("BSpace"),
		gdk::Key::Tab => Some("Tab"),
		gdk::Key::ISO_Left_Tab => Some("BTab"),
		gdk::Key::Escape => Some("Escape"),
		gdk::Key::Up | gdk::Key::KP_Up => Some("Up"),
		gdk::Key::Down | gdk::Key::KP_Down => Some("Down"),
		gdk::Key::Left | gdk::Key::KP_Left => Some("Left"),
		gdk::Key::Right | gdk::Key::KP_Right => Some("Right"),
		gdk::Key::Home | gdk::Key::KP_Home => Some("Home"),
		gdk::Key::End | gdk::Key::KP_End => Some("End"),
		gdk::Key::Page_Up | gdk::Key::KP_Page_Up => Some("PPage"),
		gdk::Key::Page_Down | gdk::Key::KP_Page_Down => Some("NPage"),
		gdk::Key::Insert | gdk::Key::KP_Insert => Some("IC"),
		gdk::Key::Delete | gdk::Key::KP_Delete => Some("DC"),
		gdk::Key::space if ctrl || alt => Some("Space"),
		_ => None,
	};
	let function = (1..=12).find(|n| key == gdk::Key::from_name(format!("F{n}")).unwrap_or(gdk::Key::VoidSymbol)).map(|n| format!("F{n}"));
	let mut prefix = String::new();
	if ctrl {
		prefix.push_str("C-");
	}
	if alt {
		prefix.push_str("M-");
	}
	if let Some(name) = named.map(str::to_owned).or(function) {
		// Shift is part of the character for printable keys, and of the name for these.
		if shift && key != gdk::Key::ISO_Left_Tab {
			prefix.push_str("S-");
		}
		return Some(format!("{prefix}{name}"));
	}
	if !ctrl && !alt {
		return None;
	}
	let character = key.to_lower().to_unicode().filter(|c| !c.is_control())?;
	let character = if ctrl { character } else { key.to_unicode().unwrap_or(character) };
	Some(format!("{prefix}{character}"))
}

impl State {
	/// The first line number shown.
	fn first_line(&self) -> i64 {
		self.anchor.get().unwrap_or_else(|| self.view.screen.borrow().top)
	}

	/// The lines as they are shown, by number: as they were drawn while a selection is made, else as they are.
	fn with_shown<T>(&self, f: impl for<'a> FnOnce(&dyn Fn(i64) -> Option<&'a Line>, &'a HashMap<u32, Style>, i64) -> T) -> T {
		let screen = self.view.screen.borrow();
		let drawn = self.drawn.borrow();
		let lookup = |number: i64| drawn.as_ref().and_then(|drawn| drawn.get(&number)).or_else(|| screen.line(number));
		f(&lookup, &screen.styles, screen.first)
	}

	fn shown_line(&self, number: i64) -> Option<Line> {
		self.with_shown(|lines, _, _| lines(number).cloned())
	}

	/// The cells a click of this unit takes at `at`.
	fn span(&self, at: Place, unit: Unit) -> (Place, Place) {
		self.with_shown(|lines, styles, first| match unit {
			Unit::Cell => (at, at),
			Unit::Word => lines(at.line).map_or((at, at), |line| word_at(line, styles, at)),
			Unit::Line => whole_line(lines, first, at),
		})
	}

	/// The selected text, from the lines as they were drawn.
	fn selected_text(&self) -> Option<String> {
		let selection = self.selection.get()?;
		let text = self.with_shown(|lines, styles, _| text_between(lines, styles, selection.anchor, selection.head, selection.block));
		(!text.is_empty()).then_some(text)
	}

	/// A selection whose lines changed since they were drawn goes, rather than copying what nobody saw.
	fn forget_changed_selection(&self) {
		if self.dragging.get() {
			return;
		}
		let Some(selection) = self.selection.get() else { return };
		let screen = self.view.screen.borrow();
		let drawn = self.drawn.borrow();
		let (from, to) = (selection.anchor.line.min(selection.head.line), selection.anchor.line.max(selection.head.line));
		let changed = drawn.as_ref().is_some_and(|drawn| (from..=to).any(|number| drawn.get(&number).is_some_and(|line| screen.line(number) != Some(line))));
		drop((screen, drawn));
		if changed {
			self.let_go();
		}
	}

	/// The selection goes, whole: the lines held for it follow the screen again, and so does a view that followed it
	/// before.
	fn let_go(&self) {
		self.selection.set(None);
		self.dragging.set(false);
		self.drawn.borrow_mut().take();
		if self.was_live.get() {
			self.anchor.set(None);
		}
	}

	fn selected(&self, number: i64, column: usize) -> bool {
		let Some(selection) = self.selection.get() else { return false };
		let Some((from, to)) = self.ordered() else { return false };
		if number < from.line || number > to.line {
			return false;
		}
		if selection.block {
			let (left, right) = (from.column.min(to.column), from.column.max(to.column));
			return (left..=right).contains(&column);
		}
		(number > from.line || column >= from.column) && (number < to.line || column <= to.column)
	}

	fn draw(&self, widget: &PaneWidget, snapshot: &gtk::Snapshot) {
		let metrics = self.metrics.borrow().clone();
		let (rows, columns, top, cursor, styles_ready) = {
			let screen = self.view.screen.borrow();
			(screen.rows, screen.columns, screen.top, screen.cursor, !screen.styles.is_empty() || screen.rows > 0)
		};
		let first = self.first_line();
		let width = widget.width() as f32;
		snapshot.append_color(&rgba(rgb(Tint::Page), 1.0), &graphene::Rect::new(0.0, 0.0, width, widget.height() as f32));
		if !styles_ready {
			return;
		}
		if self.anchor.get().is_some() {
			self.view.want_lines(first..(first + rows as i64).min(top));
		}
		let context = widget.pango_context();
		for y in 0..rows {
			let number = first + y as i64;
			let Some(line) = self.shown_line(number) else { continue };
			if let Some(drawn) = self.drawn.borrow_mut().as_mut() {
				drawn.entry(number).or_insert_with(|| line.clone());
			}
			let node = {
				let cached = self.rows.borrow().get(&number).cloned();
				match cached.filter(|_| self.drawn.borrow().is_none()) {
					Some(node) => node,
					None => {
						let node = self.row_node(&line, &metrics, &context, columns);
						if self.drawn.borrow().is_none() {
							self.rows.borrow_mut().insert(number, node.clone());
						}
						node
					}
				}
			};
			snapshot.save();
			snapshot.translate(&graphene::Point::new(0.0, y as f32 * metrics.height));
			snapshot.append_node(&node);
			snapshot.restore();
			// The selection, over the text.
			if self.selection.get().is_some() {
				let screen = self.view.screen.borrow();
				let styles = &screen.styles;
				let marked: Vec<(usize, usize)> = line.columns(styles).filter(|(at, _, _)| self.selected(number, *at)).map(|(at, width, _)| (at, at + width)).collect();
				let end = line.columns(styles).last().map_or(0, |(at, width, _)| at + width);
				let mut span = marked.first().zip(marked.last()).map(|(first, last)| (first.0, last.1));
				// A selection over several lines takes the rest of each line but its last.
				if let Some((from, _)) = self.ordered().filter(|(from, to)| !self.selection.get().is_some_and(|selection| selection.block) && number >= from.line && number < to.line) {
					let start = if number == from.line { from.column.max(end) } else { end };
					if start < columns {
						span = Some((span.map_or(start, |(first, _)| first.min(start)), columns));
					}
				}
				if let Some((start, stop)) = span {
					snapshot.append_color(&rgba(rgb(Tint::Accent), 0.32), &columns_rect(&metrics, start, stop, y as f32 * metrics.height, metrics.height));
				}
			}
			if let Some((line_number, link_columns, _)) = self.hover.borrow().as_ref()
				&& *line_number == number {
					snapshot.append_color(
						&rgba(rgb(Tint::Link), 0.9),
						&graphene::Rect::new(link_columns.start as f32 * metrics.width, (y as f32 + 1.0) * metrics.height - 1.0, (link_columns.end - link_columns.start) as f32 * metrics.width, 1.0),
					);
				}
		}
		// The cursor, where the program is, while the screen is shown as it is.
		if self.anchor.get().is_none() && cursor.visible && cursor.y < rows {
			let x = cursor.x.min(columns.saturating_sub(1)) as f32 * metrics.width;
			let y = cursor.y as f32 * metrics.height;
			let color = rgba(rgb(Tint::Ink), 0.9);
			let focused = widget.has_focus();
			match cursor.shape {
				3 | 4 => snapshot.append_color(&color, &graphene::Rect::new(x, y + metrics.height - 2.0, metrics.width, 2.0)),
				5 | 6 => snapshot.append_color(&color, &graphene::Rect::new(x, y, 2.0, metrics.height)),
				_ if focused => snapshot.append_color(&rgba(rgb(Tint::Ink), 0.55), &graphene::Rect::new(x, y, metrics.width, metrics.height)),
				_ => {
					let outline = gsk::RoundedRect::from_rect(graphene::Rect::new(x, y, metrics.width, metrics.height), 0.0);
					snapshot.append_border(&outline, &[1.0; 4], &[color; 4]);
				}
			}
		}
		// A screen that is not back after a lost connection says so over itself, and takes no keys meanwhile.
		if self.view.is_stalled() {
			let height = widget.height() as f32;
			snapshot.append_color(&rgba(rgb(Tint::Page), 0.7), &graphene::Rect::new(0.0, 0.0, width, height));
			let name = self.view.computer_name();
			let layout = pango::Layout::new(&context);
			layout.set_text(&format!("Reconnecting to {name}. Keys typed now are not sent."));
			layout.set_width((width.max(40.0) - 40.0) as i32 * pango::SCALE);
			layout.set_alignment(pango::Alignment::Center);
			let (_, logical) = layout.pixel_extents();
			snapshot.save();
			snapshot.translate(&graphene::Point::new(20.0, ((height - logical.height() as f32) / 2.0).max(0.0)));
			snapshot.append_layout(&layout, &rgba(rgb(Tint::Ink), 0.9));
			snapshot.restore();
		}
		if self.anchor.get().is_some_and(|anchor| anchor < top) {
			let below = top - self.anchor.get().unwrap_or(top);
			let label = format!("{below} lines below");
			let layout = pango::Layout::new(&context);
			layout.set_text(&label);
			let (_, logical) = layout.pixel_extents();
			let (w, h) = (logical.width() as f32 + 20.0, logical.height() as f32 + 8.0);
			let x = width - w - 10.0;
			let y = widget.height() as f32 - h - 10.0;
			let pill = gsk::RoundedRect::from_rect(graphene::Rect::new(x, y, w, h), h / 2.0);
			snapshot.push_rounded_clip(&pill);
			snapshot.append_color(&rgba(rgb(Tint::Raised), 0.95), &graphene::Rect::new(x, y, w, h));
			snapshot.pop();
			snapshot.save();
			snapshot.translate(&graphene::Point::new(x + 10.0, y + 4.0));
			snapshot.append_layout(&layout, &rgba(rgb(Tint::Quiet), 1.0));
			snapshot.restore();
		}
	}

	/// The selection from its first place to its last.
	fn ordered(&self) -> Option<(Place, Place)> {
		let selection = self.selection.get()?;
		Some(if (selection.anchor.line, selection.anchor.column) <= (selection.head.line, selection.head.column) {
			(selection.anchor, selection.head)
		} else {
			(selection.head, selection.anchor)
		})
	}

	fn row_node(&self, line: &Line, metrics: &Metrics, context: &pango::Context, columns: usize) -> gsk::RenderNode {
		let snapshot = gtk::Snapshot::new();
		let screen = self.view.screen.borrow();
		let styles = &screen.styles;
		let default = Style::default();
		// Runs of cells of one style that a monospace font sets exactly: plain ASCII. Anything else is set cell by cell.
		let mut run = String::new();
		let mut run_start = 0;
		let mut run_style = 0u32;
		let flush = |run: &mut String, start: usize, style_id: u32| {
			if run.is_empty() {
				return;
			}
			let style = styles.get(&style_id).unwrap_or(&default);
			draw_text(&snapshot, context, metrics, run, start, style);
			run.clear();
		};
		// Backgrounds first, a run of one color at a time, so that cells of one color meet without a seam.
		let mut backgrounds: Vec<(usize, usize, gdk::RGBA)> = Vec::new();
		for (at, width, cell) in line.columns(styles).take_while(|(at, _, _)| *at < columns) {
			let Some(background) = colors(styles.get(&cell.style).unwrap_or(&default)).1 else { continue };
			match backgrounds.last_mut() {
				Some((_, end, color)) if *end == at && *color == background => *end = at + width,
				_ => backgrounds.push((at, at + width, background)),
			}
		}
		for (start, end, color) in backgrounds {
			snapshot.append_color(&color, &columns_rect(metrics, start, end, 0.0, metrics.height));
		}
		for (at, width, cell) in line.columns(styles) {
			if at >= columns {
				break;
			}
			let style = styles.get(&cell.style).unwrap_or(&default);
			let simple = width == 1 && cell.text.len() == 1 && cell.text.as_bytes()[0].is_ascii_graphic();
			if cell.text == " " || cell.text.is_empty() {
				flush(&mut run, run_start, run_style);
				// A space draws nothing but its lines.
				if style.underline != Underline::None || style.strike {
					draw_text(&snapshot, context, metrics, " ", at, style);
				}
				continue;
			}
			if simple && !run.is_empty() && run_style == cell.style && run_start + run.len() == at {
				run.push_str(&cell.text);
				continue;
			}
			flush(&mut run, run_start, run_style);
			if simple {
				run.push_str(&cell.text);
				run_start = at;
				run_style = cell.style;
			} else {
				draw_text(&snapshot, context, metrics, &cell.text, at, style);
			}
		}
		flush(&mut run, run_start, run_style);
		snapshot.to_node().unwrap_or_else(|| gsk::ContainerNode::new(&[]).upcast())
	}
}

/// The pixels of the columns `start..end`, on whole pixels so that neighbours meet without a seam.
fn columns_rect(metrics: &Metrics, start: usize, end: usize, top: f32, height: f32) -> graphene::Rect {
	let (left, right) = ((start as f32 * metrics.width).round(), (end as f32 * metrics.width).round());
	graphene::Rect::new(left, top, right - left, height)
}

fn draw_text(snapshot: &gtk::Snapshot, context: &pango::Context, metrics: &Metrics, text: &str, column: usize, style: &Style) {
	if style.hidden {
		return;
	}
	let layout = pango::Layout::new(context);
	layout.set_font_description(Some(&metrics.font));
	layout.set_text(text);
	let attributes = pango::AttrList::new();
	if style.bold {
		attributes.insert(pango::AttrInt::new_weight(pango::Weight::Bold));
	}
	if style.italic {
		attributes.insert(pango::AttrInt::new_style(pango::Style::Italic));
	}
	let underline = match style.underline {
		Underline::None => None,
		Underline::Single => Some(pango::Underline::Single),
		Underline::Double => Some(pango::Underline::Double),
		Underline::Curly => Some(pango::Underline::Error),
		Underline::Dotted | Underline::Dashed => Some(pango::Underline::Single),
	};
	if let Some(underline) = underline {
		attributes.insert(pango::AttrInt::new_underline(underline));
		if let Some(color) = style.underline_color {
			let rgb = palette(color);
			attributes.insert(pango::AttrColor::new_underline_color((((rgb >> 16) & 0xff) * 257) as u16, (((rgb >> 8) & 0xff) * 257) as u16, ((rgb & 0xff) * 257) as u16));
		}
	}
	if style.strike {
		attributes.insert(pango::AttrInt::new_strikethrough(true));
	}
	if style.overline {
		attributes.insert(pango::AttrInt::new_overline(pango::Overline::Single));
	}
	layout.set_attributes(Some(&attributes));
	let (foreground, _) = colors(style);
	snapshot.save();
	snapshot.translate(&graphene::Point::new(column as f32 * metrics.width, 0.0));
	snapshot.append_layout(&layout, &foreground);
	snapshot.restore();
}

/// The text and background colors of a style; `None` is the page itself.
fn colors(style: &Style) -> (gdk::RGBA, Option<gdk::RGBA>) {
	let mut background = style.bg.map(palette);
	// The page's own ink on a color the program chose is the ink or the page, whichever reads there.
	let mut foreground = style.fg.map(palette).unwrap_or_else(|| background.map_or(rgb(Tint::Ink), |background| readable_on(background, rgb(Tint::Ink), rgb(Tint::Page))));
	if style.bold
		&& let Some(Color::Index(index @ 0..=7)) = style.fg {
			foreground = palette(Color::Index(index + 8));
		}
	if style.reverse {
		let page = rgb(Tint::Page);
		(foreground, background) = (background.unwrap_or(page), Some(foreground));
	}
	let alpha = if style.dim { 0.6 } else { 1.0 };
	(rgba(foreground, alpha), background.map(|color| rgba(color, 1.0)))
}

/// The 256 colors of a terminal, the first sixteen from the theme.
pub fn palette(color: Color) -> Rgb {
	let index = match color {
		Color::Rgb(rgb) => return rgb,
		Color::Index(index) => index,
	};
	let dark = is_dark();
	let (low, high) = if dark { (Tint::Raised, Tint::Ink) } else { (Tint::Ink, Tint::Raised) };
	match index {
		0 => mix(rgb(low), rgb(Tint::Page), 0.2),
		1 => rgb(Tint::Bad),
		2 => rgb(Tint::Green),
		3 => rgb(Tint::Yellow),
		4 => rgb(Tint::Blue),
		5 => rgb(Tint::Magenta),
		6 => rgb(Tint::Cyan),
		7 => rgb(Tint::Quiet),
		8 => rgb(Tint::Faint),
		9 => mix(rgb(Tint::Bad), rgb(high), 0.2),
		10 => rgb(Tint::Green2),
		11 => rgb(Tint::Yellow2),
		12 => rgb(Tint::Blue2),
		13 => rgb(Tint::Magenta2),
		14 => rgb(Tint::Cyan2),
		15 => rgb(high),
		16..=231 => {
			let index = index as u32 - 16;
			let level = |value: u32| if value == 0 { 0 } else { 55 + value * 40 };
			(level(index / 36) << 16) | (level(index / 6 % 6) << 8) | level(index % 6)
		}
		_ => {
			let gray = 8 + (index as u32 - 232) * 10;
			(gray << 16) | (gray << 8) | gray
		}
	}
}
