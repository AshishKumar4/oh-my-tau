//! The process that speaks for a computer: `omp remote stdio` here or through `ssh`. Its lines are read and parsed on
//! threads of their own, so a large conversation or a stalled network never holds up the window.

use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::Duration;

use futures_channel::mpsc::{UnboundedReceiver, UnboundedSender, unbounded};
use omoi_core::wire::{Incoming, parse};

pub enum LinkEvent {
	Line(Incoming),
	/// A line this app could not read; the connection goes on.
	Unreadable(String),
	/// The process ended or stopped taking lines, with what it said on stderr by then.
	Closed(String),
	/// All it said on stderr, once it closed that too: why it ended, said in full.
	Said(String),
	/// How it ended: its exit status, or none when a signal ended it.
	Ended(Option<i32>),
}

/// Lines of stderr kept to tell why a connection ended.
const STDERR_LINES: usize = 6;

pub struct Link {
	lines: mpsc::Sender<String>,
	/// The process until it is reaped, by the thread that waits for it: until then its id is this app's own, so a
	/// signal to it reaches no other process.
	child: Arc<Mutex<Option<Child>>>,
	id: u32,
}

impl Link {
	pub fn start(argv: &[String]) -> std::io::Result<(Link, UnboundedReceiver<LinkEvent>)> {
		let (program, arguments) = argv.split_first().ok_or_else(|| std::io::Error::other("The command to reach the computer is empty."))?;
		let mut child = Command::new(program)
			.args(arguments)
			.stdin(Stdio::piped())
			.stdout(Stdio::piped())
			.stderr(Stdio::piped())
			// Its own group: a signal meant for whoever started the app does not end the connection.
			.process_group(0)
			.spawn()?;
		let (events, receiver) = unbounded();
		let id = child.id();
		let stdout = child.stdout.take().expect("stdout is piped");
		let stderr = child.stderr.take().expect("stderr is piped");
		let mut stdin = child.stdin.take().expect("stdin is piped");
		// What it printed last. Programs it started can keep stderr open after it ended, so the end is told when stdout
		// ends, with what stderr had by then.
		let said: Arc<Mutex<Vec<String>>> = Arc::default();
		// The end is told once, by whichever side finds it first.
		let ended = Arc::new(AtomicBool::new(false));
		let end = {
			let (said, ended, events) = (said.clone(), ended.clone(), events.clone());
			move || {
				if !ended.swap(true, Ordering::SeqCst) {
					let why = said.lock().expect("stderr's lock").join("\n");
					let _ = events.unbounded_send(LinkEvent::Closed(why));
				}
			}
		};
		{
			let (said, events) = (said.clone(), events.clone());
			thread::Builder::new()
				.name("link stderr".into())
				.spawn(move || {
					for line in BufReader::new(stderr).lines().map_while(Result::ok) {
						if !line.trim().is_empty() {
							let mut last = said.lock().expect("stderr's lock");
							last.push(line);
							if last.len() > STDERR_LINES {
								last.remove(0);
							}
						}
					}
					let why = said.lock().expect("stderr's lock").join("\n");
					let _ = events.unbounded_send(LinkEvent::Said(why));
				})
				.expect("a thread for stderr");
		}
		{
			let (end, events) = (end.clone(), events.clone());
			thread::Builder::new()
				.name("link reader".into())
				.spawn(move || {
					read(stdout, &events);
					end();
				})
				.expect("a thread for the link");
		}
		let child = Arc::new(Mutex::new(Some(child)));
		{
			let (child, events) = (child.clone(), events.clone());
			thread::Builder::new()
				.name("link waiter".into())
				.spawn(move || {
					let status = exit_status(id);
					// It ended: reaped now, at once.
					if let Some(mut ended) = child.lock().expect("the child's lock").take() {
						let _ = ended.wait();
					}
					let _ = events.unbounded_send(LinkEvent::Ended(status));
				})
				.expect("a thread to wait for the link");
		}
		let (lines, outgoing) = mpsc::channel::<String>();
		thread::Builder::new()
			.name("link writer".into())
			.spawn(move || {
				for line in outgoing {
					if stdin.write_all(line.as_bytes()).and_then(|()| stdin.write_all(b"\n")).and_then(|()| stdin.flush()).is_err() {
						end();
						return;
					}
				}
				// Dropping stdin closes it, which ends `omp remote stdio` at once.
			})
			.expect("a thread for writing");
		Ok((Link { lines, child, id }, receiver))
	}

	/// False once the process cannot take it any more.
	pub fn send(&self, line: String) -> bool {
		self.lines.send(line).is_ok()
	}

	/// The connection is lost: the process and what it started end at once, with nothing it still holds.
	pub fn end(self) {
		kill(&self.child, self.id);
	}
}

/// Ends the process and what it started, while it is not reaped yet: it leads a process group of its own.
fn kill(child: &Mutex<Option<Child>>, id: u32) {
	let child = child.lock().expect("the child's lock");
	if child.is_some()
		&& let Ok(group) = libc::pid_t::try_from(id) {
			// SAFETY: a signal to a process group this app made, whose leader is not reaped; no memory is touched.
			unsafe { libc::killpg(group, libc::SIGKILL) };
		}
}

/// Waits until the process ends, without reaping it: the thread that called this reaps it after.
fn exit_status(id: u32) -> Option<i32> {
	// SAFETY: all zeros is a valid siginfo_t for waitid to fill.
	let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
	loop {
		// SAFETY: waits for a child of this app and leaves it unreaped (WNOWAIT), with `info` its own to fill.
		if unsafe { libc::waitid(libc::P_PID, id, &mut info, libc::WEXITED | libc::WNOWAIT) } == 0 {
			break;
		}
		if std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted {
			return None;
		}
	}
	// SAFETY: waitid filled it for a child that ended.
	(info.si_code == libc::CLD_EXITED).then(|| unsafe { info.si_status() })
}

fn read(stdout: impl Read, events: &UnboundedSender<LinkEvent>) {
	let mut reader = BufReader::with_capacity(1 << 16, stdout);
	let mut line = String::new();
	loop {
		line.clear();
		match reader.read_line(&mut line) {
			Ok(0) | Err(_) => break,
			Ok(_) => {}
		}
		let text = line.trim_end();
		if text.is_empty() {
			continue;
		}
		let event = match parse(text) {
			Ok(Some(incoming)) => LinkEvent::Line(incoming),
			Ok(None) => continue,
			Err(error) => LinkEvent::Unreadable(format!("{error}: {}", text.chars().take(200).collect::<String>())),
		};
		if events.unbounded_send(event).is_err() {
			return;
		}
	}
}

impl Drop for Link {
	fn drop(&mut self) {
		// Closing stdin ends it; one that does not end by itself soon is ended.
		let (lines, _) = mpsc::channel();
		drop(std::mem::replace(&mut self.lines, lines));
		let (child, id) = (self.child.clone(), self.id);
		thread::spawn(move || {
			for _ in 0..30 {
				if child.lock().expect("the child's lock").is_none() {
					return;
				}
				thread::sleep(Duration::from_millis(100));
			}
			kill(&child, id);
		});
	}
}
