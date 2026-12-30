// Drives a headless wlroots desktop: pictures, keys and the pointer, for the key loop.
// drive shot out.png | type "text" | key ctrl+shift+n | click x y [right] | move x y | down x y | up x y | scroll x y dy | sleep ms
//   | slowclip ms file: the clipboard holds the file's text, and gives it each time it is read only after ms
// drive serve: the same commands, one line at a time from stdin, words split by tabs; it answers `ok` after each line.
use std::io::Write as _;
use std::os::fd::AsFd;

use wayland_client::globals::{GlobalListContents, registry_queue_init};
use wayland_client::protocol::{wl_buffer, wl_output, wl_registry, wl_seat, wl_shm, wl_shm_pool};
use wayland_client::{Connection, Dispatch, QueueHandle, WEnum, delegate_noop};
use wayland_protocols_misc::zwp_virtual_keyboard_v1::client::{zwp_virtual_keyboard_manager_v1 as vkm, zwp_virtual_keyboard_v1 as vk};
use wayland_protocols_wlr::screencopy::v1::client::{zwlr_screencopy_frame_v1 as frame, zwlr_screencopy_manager_v1 as scm};
use wayland_protocols_wlr::virtual_pointer::v1::client::{zwlr_virtual_pointer_manager_v1 as vpm, zwlr_virtual_pointer_v1 as vp};

#[derive(Default)]
struct State {
	format: Option<wl_shm::Format>,
	size: (u32, u32, u32),
	ready: bool,
	failed: bool,
	mode: (i32, i32),
	inverted: bool,
}

impl Dispatch<wl_registry::WlRegistry, GlobalListContents> for State {
	fn event(_: &mut Self, _: &wl_registry::WlRegistry, _: wl_registry::Event, _: &GlobalListContents, _: &Connection, _: &QueueHandle<Self>) {}
}
impl Dispatch<wl_output::WlOutput, ()> for State {
	fn event(state: &mut Self, _: &wl_output::WlOutput, event: wl_output::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {
		if let wl_output::Event::Mode { width, height, .. } = event {
			state.mode = (width, height);
		}
	}
}
impl Dispatch<frame::ZwlrScreencopyFrameV1, ()> for State {
	fn event(state: &mut Self, _: &frame::ZwlrScreencopyFrameV1, event: frame::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {
		match event {
			frame::Event::Buffer { format: WEnum::Value(format), width, height, stride } => {
				if state.format.is_none() {
					state.format = Some(format);
					state.size = (width, height, stride);
				}
			}
			frame::Event::Flags { flags: WEnum::Value(flags) } => state.inverted = flags.contains(frame::Flags::YInvert),
			frame::Event::Ready { .. } => state.ready = true,
			frame::Event::Failed => state.failed = true,
			_ => {}
		}
	}
}
delegate_noop!(State: ignore wl_seat::WlSeat);
delegate_noop!(State: ignore wl_shm::WlShm);
delegate_noop!(State: ignore wl_shm_pool::WlShmPool);
delegate_noop!(State: ignore wl_buffer::WlBuffer);
delegate_noop!(State: ignore scm::ZwlrScreencopyManagerV1);
delegate_noop!(State: ignore vkm::ZwpVirtualKeyboardManagerV1);
delegate_noop!(State: ignore vk::ZwpVirtualKeyboardV1);
delegate_noop!(State: ignore vpm::ZwlrVirtualPointerManagerV1);
delegate_noop!(State: ignore vp::ZwlrVirtualPointerV1);

fn time() -> u32 {
	std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u32
}

fn main() {
	let argv: Vec<String> = std::env::args().skip(1).collect();
	// `serve` reads one command line at a time from stdin, words split by tabs, and answers `ok` after each.
	let serve = argv.first().map(String::as_str) == Some("serve");
	let mut batches: Box<dyn Iterator<Item = Vec<String>>> = if serve {
		Box::new(std::io::stdin().lines().map_while(Result::ok).map(|line| line.split('\t').map(str::to_owned).collect()))
	} else {
		Box::new(std::iter::once(argv))
	};
	let connection = Connection::connect_to_env().expect("a wayland display");
	let (globals, mut queue) = registry_queue_init::<State>(&connection).expect("globals");
	let qh = queue.handle();
	let mut state = State::default();
	let output: wl_output::WlOutput = globals.bind(&qh, 1..=4, ()).expect("an output");
	let seat: wl_seat::WlSeat = globals.bind(&qh, 1..=7, ()).expect("a seat");
	queue.roundtrip(&mut state).unwrap();
	// The keymap and keyboard are made once for all the key commands.
	let context = xkbcommon::xkb::Context::new(xkbcommon::xkb::CONTEXT_NO_FLAGS);
	let keymap = xkbcommon::xkb::Keymap::new_from_names(&context, "", "", "us", "", None, xkbcommon::xkb::KEYMAP_COMPILE_NO_FLAGS).expect("a keymap");
	let mut keyboard: Option<vk::ZwpVirtualKeyboardV1> = None;
	let mut pointer: Option<vp::ZwlrVirtualPointerV1> = None;
	while let Some(args) = batches.next() {
	let mut index = 0;
	while index < args.len() {
		let command = args[index].as_str();
		index += 1;
		match command {
			"shot" => {
				let path = &args[index];
				index += 1;
				let manager: scm::ZwlrScreencopyManagerV1 = globals.bind(&qh, 1..=3, ()).expect("screencopy");
				let shm: wl_shm::WlShm = globals.bind(&qh, 1..=1, ()).expect("shm");
				state.format = None;
				state.ready = false;
				state.failed = false;
				let capture = manager.capture_output(0, &output, &qh, ());
				while state.format.is_none() {
					queue.blocking_dispatch(&mut state).unwrap();
				}
				let (width, height, stride) = state.size;
				let file = memfd::MemfdOptions::default().create("shot").unwrap();
				file.as_file().set_len((stride * height) as u64).unwrap();
				let pool = shm.create_pool(file.as_file().as_fd(), (stride * height) as i32, &qh, ());
				let buffer = pool.create_buffer(0, width as i32, height as i32, stride as i32, state.format.unwrap(), &qh, ());
				capture.copy(&buffer);
				while !state.ready && !state.failed {
					queue.blocking_dispatch(&mut state).unwrap();
				}
				assert!(!state.failed, "the copy failed");
				let data = unsafe { memmap(&file, (stride * height) as usize) };
				let mut rgb = Vec::with_capacity((width * height * 3) as usize);
				for y in 0..height {
					let row = if state.inverted { height - 1 - y } else { y };
					for x in 0..width {
						let at = (row * stride + x * 4) as usize;
						let (b, g, r) = (data[at], data[at + 1], data[at + 2]);
						match state.format.unwrap() {
							wl_shm::Format::Xbgr8888 | wl_shm::Format::Abgr8888 => rgb.extend_from_slice(&[b, g, r]),
							_ => rgb.extend_from_slice(&[r, g, b]),
						}
					}
				}
				let out = std::fs::File::create(path).unwrap();
				let mut encoder = png::Encoder::new(out, width, height);
				encoder.set_color(png::ColorType::Rgb);
				encoder.set_depth(png::BitDepth::Eight);
				encoder.write_header().unwrap().write_image_data(&rgb).unwrap();
				buffer.destroy();
				pool.destroy();
			}
			"type" | "key" => {
				let text = args[index].clone();
				index += 1;
				let board = keyboard.get_or_insert_with(|| {
					let manager: vkm::ZwpVirtualKeyboardManagerV1 = globals.bind(&qh, 1..=1, ()).expect("virtual keyboard");
					let board = manager.create_virtual_keyboard(&seat, &qh, ());
					let text = keymap.get_as_string(xkbcommon::xkb::KEYMAP_FORMAT_TEXT_V1);
					let file = memfd::MemfdOptions::default().create("keymap").unwrap();
					file.as_file().write_all(text.as_bytes()).unwrap();
					file.as_file().write_all(&[0]).unwrap();
					board.keymap(1, file.as_file().as_fd(), text.len() as u32 + 1);
					queue.roundtrip(&mut state).unwrap();
					// The compositor takes a moment to give the keymap to the focused client.
					std::thread::sleep(std::time::Duration::from_millis(150));
					std::mem::forget(file);
					board
				});
				let presses: Vec<(u32, Vec<&str>)> = if command == "type" {
					text.chars().map(|c| { let (code, shift) = find(&keymap, xkbcommon::xkb::utf32_to_keysym(c as u32)); (code, if shift { vec!["shift"] } else { vec![] }) }).collect()
				} else {
					let parts: Vec<&str> = text.split('+').collect();
					let (key, mods) = parts.split_last().unwrap();
					let sym = xkbcommon::xkb::keysym_from_name(key, xkbcommon::xkb::KEYSYM_CASE_INSENSITIVE);
					let (code, shift) = find(&keymap, sym);
					let mut mods: Vec<&str> = mods.to_vec();
					if shift && !mods.contains(&"shift") { mods.push("shift"); }
					vec![(code, mods)]
				};
				for (code, mods) in presses {
					let mut mask = 0;
					for m in &mods { mask |= match *m { "shift" => 1, "ctrl" => 4, "alt" => 8, "super" => 64, _ => 0 }; }
					let modcodes: Vec<u32> = mods.iter().map(|m| match *m { "shift" => 42, "ctrl" => 29, "alt" => 56, _ => 125 }).collect();
					for c in &modcodes { board.key(time(), *c, 1); }
					board.modifiers(mask, 0, 0, 0);
					board.key(time(), code, 1);
					queue.roundtrip(&mut state).unwrap();
					board.key(time(), code, 0);
					for c in &modcodes { board.key(time(), *c, 0); }
					board.modifiers(0, 0, 0, 0);
					queue.roundtrip(&mut state).unwrap();
					std::thread::sleep(std::time::Duration::from_millis(12));
				}
			}
			"move" | "click" | "scroll" | "down" | "up" => {
				let x: u32 = args[index].parse().unwrap();
				let y: u32 = args[index + 1].parse().unwrap();
				index += 2;
				let p = pointer.get_or_insert_with(|| {
					let manager: vpm::ZwlrVirtualPointerManagerV1 = globals.bind(&qh, 1..=2, ()).expect("virtual pointer");
					let pointer = manager.create_virtual_pointer(Some(&seat), &qh, ());
					queue.roundtrip(&mut state).unwrap();
					// The client binds the new pointer only once it hears of it.
					std::thread::sleep(std::time::Duration::from_millis(120));
					pointer
				});
				let (w, h) = state.mode;
				// A pointer that does not move enters nothing: a step aside first.
				p.motion_absolute(time(), x + 1, y, w as u32, h as u32);
				p.frame();
				p.motion_absolute(time(), x, y, w as u32, h as u32);
				p.frame();
				queue.roundtrip(&mut state).unwrap();
				if command == "click" {
					let button = if args.get(index).map(String::as_str) == Some("right") { index += 1; 0x111 } else { 0x110 };
					std::thread::sleep(std::time::Duration::from_millis(30));
					p.button(time(), button, wayland_client::protocol::wl_pointer::ButtonState::Pressed);
					p.frame();
					queue.roundtrip(&mut state).unwrap();
					p.button(time(), button, wayland_client::protocol::wl_pointer::ButtonState::Released);
					p.frame();
					queue.roundtrip(&mut state).unwrap();
				}
				if command == "down" || command == "up" {
					let pressed = if command == "down" { wayland_client::protocol::wl_pointer::ButtonState::Pressed } else { wayland_client::protocol::wl_pointer::ButtonState::Released };
					p.button(time(), 0x110, pressed);
					p.frame();
					queue.roundtrip(&mut state).unwrap();
				}
				if command == "scroll" {
					let dy: f64 = args[index].parse().unwrap();
					index += 1;
					p.axis_source(wayland_client::protocol::wl_pointer::AxisSource::Wheel);
					let steps = (dy / 15.0).round() as i32;
					p.axis_discrete(time(), wayland_client::protocol::wl_pointer::Axis::VerticalScroll, dy, steps);
					p.frame();
					queue.roundtrip(&mut state).unwrap();
				}
			}
			"sleep" => {
				std::thread::sleep(std::time::Duration::from_millis(args[index].parse().unwrap()));
				index += 1;
			}
			"slowclip" => {
				let (delay, text) = (args[index].parse().unwrap(), std::fs::read_to_string(&args[index + 1]).expect("the clipboard's text"));
				index += 2;
				let (set, wait) = std::sync::mpsc::channel();
				std::thread::spawn(move || clipboard::offer(delay, text, set));
				wait.recv().expect("the clipboard is set");
			}
			other => panic!("unknown command {other}"),
		}
	}
	connection.flush().unwrap();
	if serve {
		println!("ok");
		std::io::stdout().flush().unwrap();
	}
	}
}

/// The evdev code and whether shift is needed for a keysym.
fn find(keymap: &xkbcommon::xkb::Keymap, sym: xkbcommon::xkb::Keysym) -> (u32, bool) {
	for code in keymap.min_keycode().raw()..=keymap.max_keycode().raw() {
		let keycode = xkbcommon::xkb::Keycode::new(code);
		for level in 0..2 {
			if keymap.key_get_syms_by_level(keycode, 0, level).contains(&sym) {
				return (code - 8, level == 1);
			}
		}
	}
	panic!("no key for {sym:?}");
}

unsafe fn memmap(file: &memfd::Memfd, size: usize) -> Vec<u8> {
	use std::io::{Read, Seek};
	let mut f = file.as_file();
	f.seek(std::io::SeekFrom::Start(0)).unwrap();
	let mut data = vec![0; size];
	f.read_exact(&mut data).unwrap();
	data
}

/// A clipboard that answers slowly, on a connection and thread of its own, so that it answers while keys are typed.
mod clipboard {
	use std::io::Write as _;
	use std::sync::mpsc::Sender;
	use std::time::Duration;

	use wayland_client::globals::{GlobalListContents, registry_queue_init};
	use wayland_client::protocol::{wl_registry, wl_seat};
	use wayland_client::{Connection, Dispatch, QueueHandle, delegate_noop, event_created_child};
	use wayland_protocols_wlr::data_control::v1::client::{
		zwlr_data_control_device_v1 as device, zwlr_data_control_manager_v1 as manager, zwlr_data_control_offer_v1 as offer, zwlr_data_control_source_v1 as source,
	};

	struct Clip {
		delay: u64,
		text: String,
		gone: bool,
	}

	impl Dispatch<wl_registry::WlRegistry, GlobalListContents> for Clip {
		fn event(_: &mut Self, _: &wl_registry::WlRegistry, _: wl_registry::Event, _: &GlobalListContents, _: &Connection, _: &QueueHandle<Self>) {}
	}
	impl Dispatch<source::ZwlrDataControlSourceV1, ()> for Clip {
		fn event(clip: &mut Self, _: &source::ZwlrDataControlSourceV1, event: source::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {
			match event {
				source::Event::Send { fd, .. } => {
					let (delay, text) = (clip.delay, clip.text.clone());
					std::thread::spawn(move || {
						std::thread::sleep(Duration::from_millis(delay));
						let _ = std::fs::File::from(fd).write_all(text.as_bytes());
					});
				}
				source::Event::Cancelled => clip.gone = true,
				_ => {}
			}
		}
	}
	impl Dispatch<device::ZwlrDataControlDeviceV1, ()> for Clip {
		fn event(_: &mut Self, _: &device::ZwlrDataControlDeviceV1, _: device::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {}
		event_created_child!(Clip, device::ZwlrDataControlDeviceV1, [device::EVT_DATA_OFFER_OPCODE => (offer::ZwlrDataControlOfferV1, ())]);
	}
	delegate_noop!(Clip: ignore offer::ZwlrDataControlOfferV1);
	delegate_noop!(Clip: ignore manager::ZwlrDataControlManagerV1);
	delegate_noop!(Clip: ignore wl_seat::WlSeat);

	/// Owns the clipboard with `text` until another takes it; `set` hears once it is the clipboard.
	pub fn offer(delay: u64, text: String, set: Sender<()>) {
		let connection = Connection::connect_to_env().expect("a wayland display");
		let (globals, mut queue) = registry_queue_init::<Clip>(&connection).expect("globals");
		let qh = queue.handle();
		let seat: wl_seat::WlSeat = globals.bind(&qh, 1..=7, ()).expect("a seat");
		let manager: manager::ZwlrDataControlManagerV1 = globals.bind(&qh, 1..=2, ()).expect("data control");
		let source = manager.create_data_source(&qh, ());
		for mime in ["text/plain;charset=utf-8", "text/plain", "UTF8_STRING", "TEXT", "STRING"] {
			source.offer(mime.into());
		}
		let device = manager.get_data_device(&seat, &qh, ());
		device.set_selection(Some(&source));
		let mut clip = Clip { delay, text, gone: false };
		queue.roundtrip(&mut clip).expect("the clipboard is set");
		let _ = set.send(());
		while !clip.gone {
			queue.blocking_dispatch(&mut clip).expect("the clipboard's connection");
		}
	}
}
