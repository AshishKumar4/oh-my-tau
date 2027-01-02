//! One computer: its connection, which comes back by itself after every loss, its sessions and terminals, and the
//! conversations open on it. Ids are only unique within one computer.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet, VecDeque};
use std::rc::{Rc, Weak};
use std::time::{Duration, Instant};

use futures_channel::oneshot;
use futures_util::StreamExt;
use gtk::glib;
use gtk::glib::ControlFlow;
use gtk::prelude::{Cast, GtkWindowExt};
use omoi_core::accounts::SignInStep;
use omoi_core::calls::{Calls, Outcome};
use omoi_core::reach;
use omoi_core::stream::Stream;
use omoi_core::conversation::Failure;
use omoi_core::drafts::Drafts;
use omoi_core::files::{Changed, Facts, Fetch, Fetched, Found, Listed, Listing, Stats};
use omoi_core::hub::{HubSession, PaneRef, Request, SessionsChange, Started, Status, Terminal, TerminalAct, TerminalsChange, ThemeNames};
use omoi_core::keys::Bindings;
use omoi_core::wire::{self, Incoming, Input};
use omp_rpc::Command;
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::copy::LocalCopy;
use crate::kept::Kept;
use crate::chat::Chat;
use crate::link::{Link, LinkEvent};
use crate::observers::{Listening, Observers};
use crate::settings::ComputerConfig;
use crate::view::View;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum State {
	Connecting,
	Live,
	/// It was there, and is being reached again.
	Reconnecting,
	/// It could not be reached; it is tried again now and then, and at once when the owner asks.
	Away(String),
	/// It said no; nothing is tried until the owner changes something.
	Refused(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Change {
	State,
	Sessions,
	Terminals,
	Theme,
	/// A step of an account being added.
	SignIn,
}

fn misunderstood(error: serde_json::Error) -> Failure {
	Failure::Refused(format!("This app cannot read what the computer answered: {error}"))
}

fn decode<C: Command>(data: Option<Value>) -> Result<C::Output, Failure> {
	C::decode(data).map_err(|error| Failure::Refused(format!("This app cannot read what the computer answered: {error}")))
}

/// How long what went out may stay without a sign that the computer read it before it is asked whether it is there:
/// a question is answered within milliseconds, and asking is cheap.
const QUIET: Duration = Duration::from_secs(1);

/// How long the answer to that may take, also over a slow network.
const ANSWER: Duration = Duration::from_secs(2);

/// How long a computer may take to say it is ready: ssh gives up on a host after 10 s, and omp starts in a few.
const READY: Duration = Duration::from_secs(20);

/// How many conversations stay followed, those on screen among them. Those shown last stay as they are now while others
/// are looked at: opened again, each is there at once with what came meanwhile. The computer lets a client have eight
/// open: one more is brought up to date ahead of need, and one is left for a command to a session nobody follows;
/// more such commands at a time make room for themselves.
const MOST_FOLLOWED: usize = 6;

/// What would be lost if the app ended now.
pub enum Loss {
	/// A message to this conversation, not sent and not saved.
	Unsent(String),
	/// What was written could not be saved, for this reason.
	Unsaved(String),
}

/// After this many tries in a row it is away rather than coming back.
const TRIES: u32 = 3;

pub struct Computer {
	pub config: ComputerConfig,
	pub copy: LocalCopy,
	me: Weak<Computer>,
	state: RefCell<State>,
	name: RefCell<Option<String>>,
	home: RefCell<Option<String>>,
	features: RefCell<Vec<String>>,
	link: RefCell<Option<Link>>,
	/// Which connection the events belong to, and the last one that was lost.
	generation: Cell<u64>,
	lost: Cell<u64>,
	/// Of the connection now: what its command said last on stderr, how it ended, and the app's reason when the app
	/// ended it.
	said: RefCell<String>,
	exit: Cell<Option<i32>>,
	own: RefCell<Option<String>>,
	/// What was asked and waits for its answer.
	calls: RefCell<Calls>,
	sessions: RefCell<HashMap<i64, HubSession>>,
	/// The list is the computer's current one, not only what the app last saw.
	is_current: Cell<bool>,
	theme: RefCell<ThemeNames>,
	terminals: RefCell<HashMap<String, Terminal>>,
	/// When each session was last looked at, by its id: epoch ms.
	seen: RefCell<HashMap<String, f64>>,
	/// The time of the answer read here last, by conversation: the computer lists it as unread until it heard so.
	read: RefCell<HashMap<String, f64>>,
	/// The answers this connection told the computer of as read, by conversation.
	heard: RefCell<HashMap<String, f64>>,
	/// By conversation, the answer this app told its owner of; those from before it started need no telling.
	told: RefCell<HashMap<String, f64>>,
	started: f64,
	chats: RefCell<HashMap<i64, Rc<Chat>>>,
	/// The sessions a command the user waits for runs in, each once for each command: closed before its answer, one would
	/// be told to have failed.
	commanded: RefCell<Vec<i64>>,
	/// Where a session went on that was resumed in another process, and its conversation: only while no other conversation
	/// runs under the old number.
	successors: RefCell<HashMap<i64, (i64, String)>>,
	/// The conversation whose copy is brought up to date right now.
	warmed: RefCell<Option<Rc<Chat>>>,
	/// What the user wrote and has not sent, by conversation.
	pub drafts: RefCell<Drafts>,
	/// Conversations with messages written and not confirmed, by session id, until their session is listed.
	pending: RefCell<HashSet<String>>,
	/// Sessions whose words of before a restart are in their message field, by process.
	restored: RefCell<HashSet<i64>>,
	failures: Cell<u32>,
	/// The screens open on it, by their names on the wire.
	views: RefCell<HashMap<String, Weak<View>>>,
	views_opened: Cell<u64>,
	/// What went out and is not shown to be read yet, oldest first: how many questions were asked before it, and when
	/// the first of it went.
	unproven: RefCell<VecDeque<(u64, Instant)>>,
	/// A check of the link is due.
	checking: Cell<bool>,
	/// When the computer was last asked whether it is there.
	pinged_at: Cell<Option<Instant>>,
	/// The user's tmux keys there, by server, once read, and the servers whose keys are being read.
	bindings: RefCell<HashMap<String, Bindings>>,
	reading: RefCell<HashSet<String>>,
	/// The steps of each account being added, by its sign-in.
	sign_ins: RefCell<HashMap<String, Vec<SignInStep>>>,
	/// What the user does in its terminals, as one stream; new for each connection.
	stream: RefCell<Stream>,
	/// Files on their way, and folders' lists, by the id of their request, with who hears of each piece.
	reads: RefCell<HashMap<String, Reading>>,
	lists: RefCell<HashMap<String, Reading<Listing, Listed>>>,
	/// Who watches the files and folders shown, each by its token: watched again on every new connection.
	watches: RefCell<HashMap<u64, Watcher>>,
	watchers: Cell<u64>,
	/// Where the files read of it are kept: by the machine it says it is, else for this connection alone.
	kept: RefCell<Kept>,
	changed: Observers<Change>,
}

/// Who hears of a file or folder: what the computer answered when it was watched (true), and each change it told.
type Hears = Rc<dyn Fn(&Changed, bool)>;

/// One that watches a file or folder: by the path asked, and the one the computer answered, which its changes name.
struct Watcher {
	asked: String,
	answered: Option<String>,
	heard: Hears,
}

/// A file or a folder's list on its way, as it is put together, and who hears of each piece.
type Reading<Put = Fetch, Stand = Fetched> = (Put, Box<dyn FnMut(Stand)>);

/// What watches a file or folder of a computer: dropped, it watches no more.
pub struct Watching {
	computer: Weak<Computer>,
	path: String,
	token: u64,
}

impl Drop for Watching {
	fn drop(&mut self) {
		if let Some(computer) = self.computer.upgrade() {
			computer.unwatch(&self.path, self.token);
		}
	}
}

fn now_ms() -> f64 {
	std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |time| time.as_millis() as f64)
}

impl Computer {
	pub fn new(config: ComputerConfig) -> Rc<Computer> {
		let copy = LocalCopy::new(glib::user_data_dir().join(crate::settings::NAME).join(&config.id));
		Kept::remove_once(&config.id);
		let kept = RefCell::new(Kept::of(&config.id, None));
		let sessions = copy.sessions().into_iter().map(|session| (session.pid, session)).collect();
		let seen = copy.seen();
		let pending = copy.pending();
		let computer = Rc::new_cyclic(|me| Computer {
			config,
			copy,
			me: me.clone(),
			state: RefCell::new(State::Connecting),
			name: RefCell::new(None),
			home: RefCell::new(None),
			features: RefCell::new(Vec::new()),
			link: RefCell::new(None),
			generation: Cell::new(0),
			lost: Cell::new(0),
			said: RefCell::new(String::new()),
			exit: Cell::new(None),
			own: RefCell::new(None),
			calls: RefCell::new(Calls::default()),
			sessions: RefCell::new(sessions),
			is_current: Cell::new(false),
			theme: RefCell::new(ThemeNames::default()),
			terminals: RefCell::new(HashMap::new()),
			seen: RefCell::new(seen),
			read: RefCell::default(),
			heard: RefCell::default(),
			told: RefCell::default(),
			started: now_ms(),
			chats: RefCell::new(HashMap::new()),
			commanded: RefCell::default(),
			successors: RefCell::new(HashMap::new()),
			warmed: RefCell::new(None),
			drafts: RefCell::new(Drafts::default()),
			pending: RefCell::new(HashSet::new()),
			restored: RefCell::new(HashSet::new()),
			failures: Cell::new(0),
			views: RefCell::new(HashMap::new()),
			views_opened: Cell::new(0),
			unproven: RefCell::new(VecDeque::new()),
			checking: Cell::new(false),
			pinged_at: Cell::new(None),
			bindings: RefCell::new(HashMap::new()),
			sign_ins: RefCell::default(),
			reading: RefCell::new(HashSet::new()),
			stream: RefCell::new(Stream::default()),
			reads: RefCell::default(),
			lists: RefCell::default(),
			watches: RefCell::default(),
			watchers: Cell::new(0),
			kept,
			changed: Observers::default(),
		});
		// The messages written and not confirmed are found on the writer; they go out once their session is listed.
		let me = Rc::downgrade(&computer);
		glib::spawn_future_local(async move {
			let found = pending.await;
			if let Some(computer) = me.upgrade() {
				computer.pending.borrow_mut().extend(found);
				computer.send_pending();
			}
		});
		computer
	}

	pub fn state(&self) -> State {
		self.state.borrow().clone()
	}

	/// The name it gives itself, once it said it.
	pub fn name(&self) -> String {
		self.name.borrow().clone().unwrap_or_else(|| self.config.fallback_name())
	}

	/// Its home folder, when it said which.
	pub fn home(&self) -> Option<String> {
		self.home.borrow().clone()
	}

	pub fn theme(&self) -> ThemeNames {
		self.theme.borrow().clone()
	}

	/// Newest first, as last known.
	pub fn sessions(&self) -> Vec<HubSession> {
		let mut list: Vec<HubSession> = self.sessions.borrow().values().cloned().collect();
		list.sort_by(|a, b| b.since.total_cmp(&a.since).then(b.pid.cmp(&a.pid)));
		list
	}

	/// Whether a session takes messages; one that is only read would refuse them for good.
	pub fn takes_messages(&self, pid: i64) -> bool {
		self.sessions.borrow().get(&pid).is_some_and(|session| session.controllable)
	}

	/// Stops what a session does, also one that nothing shows: a command goes only to an open session.
	pub async fn interrupt(&self, pid: i64) -> Result<(), Failure> {
		self.run(pid, &omp_rpc::AbortCommand {}).await
	}

	/// Whether a session can go on in a copy. Another agent tells what it can once its conversation was opened here.
	pub fn can_fork(&self, session: &HubSession) -> bool {
		let tells = || {
			let chat = self.chats.borrow().get(&self.current(session.pid)).cloned()?;
			let conversation = chat.conversation.borrow();
			Some(conversation.status().can.as_ref()?.iter().any(|command| command == "fork"))
		};
		session.controllable && (session.agent.is_none() || tells() == Some(true))
	}

	/// Goes on in a copy of a session's conversation: Omoi Agent where it runs, another agent in a session of its own,
	/// which is answered.
	pub async fn fork(&self, session: &HubSession) -> Result<Option<Started>, Failure> {
		if session.agent.is_none() {
			return self.run(session.pid, &omp_rpc::ForkCommand { entry_id: None }).await.map(|_| None);
		}
		let cwd = session.cwd.clone().unwrap_or_else(|| session.project.clone());
		self.ask(&Request::Start { cwd, session_id: None, agent: None, fork: session.session_id.clone() }).await.map(Some)
	}

	/// Runs a command in a session, on screen or not: one that nothing follows is opened for it, and closed after unless it
	/// was opened or warmed meanwhile, whose new follow that would end. An open one takes the `open` as nothing.
	async fn run<C: Command<Output: 'static>>(&self, pid: i64, command: &C) -> Result<C::Output, Failure> {
		let is_followed = || self.chats.borrow().contains_key(&pid) || self.warmed.borrow().as_ref().is_some_and(|chat| chat.pid() == pid);
		let was_followed = is_followed();
		self.commanded.borrow_mut().push(pid);
		self.let_go();
		let done = self.call(pid, command, true).await;
		let at = self.commanded.borrow().iter().position(|commanded| *commanded == pid).expect("noted before it went");
		self.commanded.borrow_mut().swap_remove(at);
		if !was_followed && !is_followed() && !self.commanded.borrow().contains(&pid) {
			self.send(wire::close(pid));
		}
		self.let_go();
		done
	}

	/// Names a row by hand, as it was when the name was asked for. A session that takes a name live puts it on its own
	/// title at once, while it shows that conversation still; then its tmux window takes it, an empty one goes back to
	/// tmux's own naming, and every list follows the window. One of an older omp takes the window's name when it starts
	/// again; outside tmux it cannot be named.
	pub async fn name_row(&self, row: &omoi_core::list::ListRow, name: &str) -> Result<(), Failure> {
		let name = name.trim().to_owned();
		let rename = |window: &Terminal| self.ask::<Value>(&Request::Terminal(TerminalAct::Rename { terminal: window.id.clone(), name: name.clone() }));
		let Some(asked) = &row.session else {
			return match &row.terminal {
				Some(window) => rename(window).await.map(drop),
				None => Ok(()),
			};
		};
		// The session as it is now, while it shows the conversation it was asked about.
		let shown = || {
			let now = self.sessions.borrow().get(&asked.pid).filter(|now| now.session_id == asked.session_id).cloned();
			now.ok_or_else(|| Failure::Refused("It shows another conversation now. Rename it again if you want to.".into()))
		};
		if shown()?.window_in(&self.terminals()).is_none() && !asked.can_name {
			return Err(Failure::Refused("It runs outside tmux, in an older omp: update omp and start it again to rename it.".into()));
		}
		if asked.can_name {
			self.run(asked.pid, &omp_rpc::NameSessionCommand { name: name.clone(), session_id: asked.session_id.clone() }).await?;
		}
		// Where it runs now: naming it may have taken a while.
		let window = shown()?.window_in(&self.terminals()).cloned();
		match window {
			Some(window) => rename(&window).await.map(drop),
			None => Ok(()),
		}
	}

	pub fn session_info(&self, pid: i64) -> Option<HubSession> {
		self.sessions.borrow().get(&self.current(pid)).cloned()
	}

	pub fn terminals(&self) -> Vec<Terminal> {
		self.terminals.borrow().values().cloned().collect()
	}

	pub fn seen(&self) -> HashMap<String, f64> {
		self.seen.borrow().clone()
	}

	fn set_state(&self, state: State) {
		if *self.state.borrow() == state {
			return;
		}
		*self.state.borrow_mut() = state;
		self.changed.emit(&Change::State);
	}

	// MARK: Connection

	/// Connects, unless it is connected or on its way there.
	pub fn start(&self) {
		if self.link.borrow().is_some() {
			return;
		}
		self.connect();
	}

	// MARK: The stream

	/// Lines of the stream that may go now; the computer is to show it read them.
	fn send_lines(&self, lines: Vec<String>) {
		if lines.is_empty() {
			return;
		}
		for line in lines {
			self.send(line);
		}
		let asked = self.calls.borrow().count();
		self.owe(asked);
	}

	/// What the user did in view `view`, which showed `pane`, in order.
	pub fn type_in(&self, view: &str, pane: &PaneRef, input: &[Input]) {
		let lines = self.stream.borrow_mut().input(view, pane, input);
		self.send_lines(lines);
	}

	/// A command of the user's key table, typed in `view`: its number, which the view hears of in `ran`.
	pub fn command(&self, view: &str, pane: &PaneRef, command: &str) -> u64 {
		let (n, lines) = self.stream.borrow_mut().command(view, pane, command);
		self.send_lines(lines);
		n
	}

	/// A paste begins in `view`; what comes after it waits for `pasted`.
	pub fn paste(&self, view: &str, pane: &PaneRef) -> u64 {
		self.stream.borrow_mut().paste(view, pane)
	}

	pub fn pasted(&self, id: u64, text: Option<String>) {
		let lines = self.stream.borrow_mut().pasted(id, text);
		self.send_lines(lines);
	}

	/// The view closes once what was sent to it went out.
	pub fn close_view(&self, view: &str) {
		let lines = self.stream.borrow_mut().close(view);
		for line in lines {
			self.send(line);
		}
	}

	/// The user chose where the keys go.
	pub fn moved(&self) {
		self.stream.borrow_mut().moved();
	}

	/// The user sees the outcome of command `n` now.
	pub fn shown(&self, n: u64) {
		self.stream.borrow_mut().shown(n);
	}

	pub fn is_newest(&self, n: u64) -> bool {
		self.stream.borrow().is_newest(n)
	}

	/// Whether what is typed in `view` goes behind the newest command.
	pub fn follows(&self, view: &str) -> bool {
		self.stream.borrow().follows(view)
	}

	/// Something went out that the computer is to read, after `asked` questions.
	fn owe(&self, asked: u64) {
		{
			let mut unproven = self.unproven.borrow_mut();
			if unproven.back().is_none_or(|(before, _)| *before != asked) {
				unproven.push_back((asked, Instant::now()));
			}
		}
		if !self.checking.replace(true) {
			self.check_link(self.generation.get());
		}
	}

	/// The answer to question `n` shows that the computer read everything sent before it. Steps and news do not: they
	/// may have left before it read anything.
	fn proven(&self, n: u64) {
		let mut unproven = self.unproven.borrow_mut();
		while unproven.front().is_some_and(|(asked, _)| *asked < n) {
			unproven.pop_front();
		}
	}

	/// Watches that what went out is read, also while the owner types without a pause: what is not shown to be read
	/// after a second makes the app ask whether the computer is there, and without an answer to that either the
	/// connection is taken for lost, so that nobody types into the void.
	fn check_link(&self, generation: u64) {
		let since = self.unproven.borrow().front().map(|(_, at)| *at);
		let Some(since) = since else {
			self.checking.set(false);
			return;
		};
		let waited = since.elapsed();
		if waited >= QUIET + ANSWER {
			self.checking.set(false);
			self.lost(generation, Some("It stopped answering.".to_owned()));
			return;
		}
		let next = if waited >= QUIET {
			if self.pinged_at.get().is_none_or(|at| at < since) {
				self.pinged_at.set(Some(Instant::now()));
				self.ask_in_order::<Value>(&Request::Ping, |_| {});
			}
			QUIET + ANSWER - waited
		} else {
			QUIET - waited
		};
		let me = self.me.clone();
		glib::timeout_add_local_once(next, move || {
			if let Some(computer) = me.upgrade().filter(|computer| computer.generation.get() == generation) {
				computer.check_link(generation);
			}
		});
	}

	/// Why it is not reached: the app's own reason when the app ended the connection, or else what the command said
	/// and how it ended, as `reach` puts it in the user's words.
	fn unreached(&self) -> String {
		self.own.borrow().clone().unwrap_or_else(|| reach::unreached(&self.said.borrow(), self.exit.get(), self.config.ssh.as_deref()))
	}

	/// The owner asks to try again, also after the computer said no.
	pub fn retry_now(&self) {
		if self.link.borrow().is_none() {
			self.failures.set(0);
			self.set_state(State::Reconnecting);
			self.connect();
		}
	}

	/// Tries again at once, as when the owner asks or the network changed.
	pub fn retry(&self) {
		if matches!(self.state(), State::Away(_) | State::Refused(_) | State::Reconnecting) && self.link.borrow().is_none() {
			self.failures.set(0);
			self.connect();
		}
	}

	fn connect(&self) {
		let generation = self.generation.get() + 1;
		self.generation.set(generation);
		self.unproven.borrow_mut().clear();
		self.checking.set(false);
		self.stream.borrow_mut().reset();
		self.said.borrow_mut().clear();
		self.exit.set(None);
		self.own.borrow_mut().take();
		if !matches!(self.state(), State::Reconnecting | State::Away(_)) {
			self.set_state(State::Connecting);
		}
		match Link::start(&self.config.argv()) {
			Ok((link, mut events)) => {
				*self.link.borrow_mut() = Some(link);
				let me = self.me.clone();
				glib::spawn_future_local(async move {
					while let Some(event) = events.next().await {
						let Some(computer) = me.upgrade() else { return };
						if computer.generation.get() != generation {
							return;
						}
						computer.receive(event, generation);
					}
				});
			}
			Err(error) => self.lost(generation, Some(format!("{} could not be started: {error}.", self.config.argv()[0]))),
		}
		// A computer that does not say it is ready in time is not waited for any longer: ssh or the shell may hang.
		let me = self.me.clone();
		glib::timeout_add_local_once(READY, move || {
			if let Some(computer) = me.upgrade()
				&& computer.generation.get() == generation && computer.link.borrow().is_some() && !matches!(computer.state(), State::Live | State::Refused(_)) {
					computer.lost(generation, Some(format!("No answer within {} seconds.", READY.as_secs())));
				}
		});
	}

	/// The connection `generation` is lost, once: what its ending link still says after this, as that its pipe closed,
	/// is of a connection that is lost already. `own` is the app's reason, when the app ends it.
	fn lost(&self, generation: u64, own: Option<String>) {
		if self.generation.get() != generation || self.lost.replace(generation) == generation {
			return;
		}
		if own.is_some() {
			*self.own.borrow_mut() = own;
		}
		let was_live = self.state() == State::Live;
		// It ends now: what it still holds of what was typed must not reach a program later.
		if let Some(link) = self.link.borrow_mut().take() {
			link.end();
		}
		let unanswered = self.calls.borrow_mut().all();
		for done in unanswered {
			done(Err(Failure::Disconnected));
		}
		let reads: Vec<_> = self.reads.borrow_mut().drain().collect();
		for (_, (_, mut each)) in reads {
			each(Fetched::Failed(Failure::Disconnected.to_string()));
		}
		let lists: Vec<_> = self.lists.borrow_mut().drain().collect();
		for (_, (_, mut each)) in lists {
			each(Listed::Failed(Failure::Disconnected.to_string()));
		}
		self.is_current.set(false);
		for chat in self.open_chats() {
			chat.lost_connection();
		}

		let views: Vec<Rc<View>> = self.views.borrow().values().filter_map(Weak::upgrade).collect();
		for view in &views {
			view.disconnected();
		}
		self.unproven.borrow_mut().clear();
		self.checking.set(false);
		let failures = if was_live { 1 } else { self.failures.get() + 1 };
		self.failures.set(failures);
		if let State::Refused(_) = self.state() {
			return;
		}
		if failures >= TRIES {
			self.set_state(State::Away(self.unreached()));
		} else {
			self.set_state(State::Reconnecting);
		}
		// Someone who looks at it, as on a line that comes and goes, waits a few seconds at most once it is back.
		let is_looked_at = gtk::Window::list_toplevels().iter().any(|window| window.downcast_ref::<gtk::Window>().is_some_and(|window| window.is_active()));
		let delay = (0.25 * 2f64.powi(failures as i32 - 1)).min(if is_looked_at { 5.0 } else { 60.0 });
		let me = self.me.clone();
		glib::timeout_add_local_once(Duration::from_secs_f64(delay), move || {
			if let Some(computer) = me.upgrade()
				&& computer.generation.get() == generation && computer.link.borrow().is_none() && !matches!(computer.state(), State::Refused(_)) {
					computer.connect();
				}
		});
	}

	/// Sends a line; false when it cannot go out now.
	pub(crate) fn send(&self, line: String) -> bool {
		self.link.borrow().as_ref().is_some_and(|link| link.send(line))
	}

	// MARK: Files

	/// Reads a file, in pieces: `each` hears where it stands after every piece, last whole, the same as `have`, a
	/// folder, or why not. Answers the id that gives it up.
	pub fn read_file(&self, path: &str, have: Option<Facts>, each: impl FnMut(Fetched) + 'static) -> Option<String> {
		let id = self.calls.borrow_mut().next_id();
		let mut each: Box<dyn FnMut(Fetched)> = Box::new(each);
		if self.state() != State::Live || !self.send(wire::request(&id, &Request::Read { path: path.to_owned(), have })) {
			each(Fetched::Failed(Failure::Disconnected.to_string()));
			return None;
		}
		self.reads.borrow_mut().insert(id.clone(), (Fetch::default(), each));
		self.owe(Calls::number(&id).expect("each question is numbered") - 1);
		Some(id)
	}

	/// A folder's entries, in pieces: `each` hears how many came, and at last all of them or why not.
	pub fn list_folder(&self, path: &str, each: impl FnMut(Listed) + 'static) -> Option<String> {
		let id = self.calls.borrow_mut().next_id();
		let mut each: Box<dyn FnMut(Listed)> = Box::new(each);
		if self.state() != State::Live || !self.send(wire::request(&id, &Request::List { path: path.to_owned() })) {
			each(Listed::Failed(Failure::Disconnected.to_string()));
			return None;
		}
		self.lists.borrow_mut().insert(id.clone(), (Listing::default(), each));
		self.owe(Calls::number(&id).expect("each question is numbered") - 1);
		Some(id)
	}

	/// Gives up a read or list: nothing more of it is heard, and the computer sends no more.
	pub fn stop_reading(&self, id: &str) {
		let was = self.reads.borrow_mut().remove(id).is_some() | self.lists.borrow_mut().remove(id).is_some();
		if was {
			self.ask_in_order::<Value>(&Request::Stop { read: id.to_owned() }, |_| {});
		}
	}

	/// What is at these paths, as the computer resolves them.
	pub fn stat(&self, paths: Vec<String>) -> impl Future<Output = Result<Vec<Option<Found>>, Failure>> + use<> {
		let asked = self.ask::<Stats>(&Request::Stat { paths });
		async move { asked.await.map(|stats| stats.files) }
	}

	/// Where the files read of it are kept now.
	pub(crate) fn kept(&self) -> Kept {
		self.kept.borrow().clone()
	}

	/// `heard` hears of the file or folder at `path` as long as what this answers lives: what the computer answers each
	/// time it is watched, on every connection (true), and each change it tells (false). Each watch is the computer's
	/// own, as is its end.
	pub fn watch(&self, path: &str, heard: impl Fn(&Changed, bool) + 'static) -> Watching {
		let token = self.watchers.get() + 1;
		self.watchers.set(token);
		self.watches.borrow_mut().insert(token, Watcher { asked: path.to_owned(), answered: None, heard: Rc::new(heard) });
		if self.state() == State::Live {
			self.ask_watch(token);
		}
		Watching { computer: self.me.clone(), path: path.to_owned(), token }
	}

	/// Asks the computer to watch it, and tells what it answered: what is there now, or that nothing is.
	fn ask_watch(&self, token: u64) {
		let Some(asked) = self.watches.borrow().get(&token).map(|watcher| watcher.asked.clone()) else { return };
		let me = self.me.clone();
		self.ask_in_order::<Found>(&Request::Watch { path: asked.clone() }, move |answer| {
			let Some(computer) = me.upgrade() else { return };
			let changed = match answer {
				Ok(found) => Changed { path: found.path, kind: Some(found.kind), size: Some(found.size), mtime: Some(found.mtime) },
				Err(Failure::Refused(_)) => Changed { path: asked, kind: None, size: None, mtime: None },
				// The link went: the next one asks again.
				Err(_) => return,
			};
			let heard = {
				let mut watches = computer.watches.borrow_mut();
				let Some(watcher) = watches.get_mut(&token) else { return };
				watcher.answered = Some(changed.path.clone());
				watcher.heard.clone()
			};
			heard(&changed, true);
		});
	}

	fn unwatch(&self, path: &str, token: u64) {
		if self.watches.borrow_mut().remove(&token).is_some() && self.state() == State::Live {
			self.ask_in_order::<Value>(&Request::Unwatch { path: path.to_owned() }, |_| {});
		}
	}

	/// Drops what the user pinned for the agents of the session of `pid`, by when it was pinned: a pin another device
	/// dropped already is dropped once. Where the computer has the feature `pins`.
	pub fn unpin(&self, pid: i64, at: f64) -> impl Future<Output = Result<Value, Failure>> + use<> {
		self.ask::<Value>(&Request::Unpin { pid, at })
	}

	// MARK: Terminals

	pub fn has(&self, feature: &str) -> bool {
		self.features.borrow().iter().any(|known| known == feature)
	}

	/// The steps an account being added has come to.
	pub fn sign_in(&self, id: &str) -> Vec<SignInStep> {
		self.sign_ins.borrow().get(id).cloned().unwrap_or_default()
	}

	pub fn forget_sign_in(&self, id: &str) {
		self.sign_ins.borrow_mut().remove(id);
	}

	/// Whether this computer shows its terminals, and takes what is typed in them as one stream.
	pub fn has_terminals(&self) -> bool {
		self.has("terminals") && self.has("input-stream")
	}

	/// It has terminals, in an omp too old for this app to type in them.
	pub fn terminals_need_update(&self) -> bool {
		self.has("terminals") && !self.has("input-stream")
	}

	/// A new name on the wire for a view, which now gets the steps sent under it.
	pub(crate) fn view_name(&self, view: &Rc<View>) -> String {
		self.views_opened.set(self.views_opened.get() + 1);
		let name = format!("v{}", self.views_opened.get());
		self.views.borrow_mut().insert(name.clone(), Rc::downgrade(view));
		name
	}

	pub(crate) fn forget_view(&self, name: &str) {
		self.views.borrow_mut().remove(name);
	}

	/// Reads the terminals once, after which the computer tells what differs.
	fn follow_terminals(&self) {
		if !self.has_terminals() {
			return;
		}
		let read = self.read_terminals();
		glib::spawn_future_local(async move {
			read.await;
		});
	}

	/// The terminals as tmux has them now, as after a command: the computer reads them anew to answer. The list is
	/// put in place as it is read, before any change the computer tells after it.
	/// True once the list is read and in place; false when it could not be read.
	pub fn read_terminals(&self) -> impl Future<Output = bool> + use<> {
		let me = self.me.clone();
		let (done, read) = oneshot::channel::<bool>();
		self.ask_in_order::<Vec<Terminal>>(&Request::Terminals, move |terminals| {
			let read = match (terminals, me.upgrade()) {
				(Ok(terminals), Some(computer)) => {
					TerminalsChange { terminals: Some(terminals), changed: None, gone: None }.apply(&mut computer.terminals.borrow_mut());
					computer.read_new_bindings();
					computer.changed.emit(&Change::Terminals);
					true
				}
				_ => false,
			};
			let _ = done.send(read);
		});
		async move { read.await.unwrap_or(false) }
	}

	/// The prefix and keys of a tmux server, once read.
	pub fn bindings(&self, server: &str) -> Option<Bindings> {
		self.bindings.borrow().get(server).cloned()
	}

	/// The keys of each server the list names, read once as soon as it names it: a terminal opened then already knows
	/// what its prefix is.
	fn read_new_bindings(&self) {
		let mut servers: HashMap<String, Terminal> = HashMap::new();
		for terminal in self.terminals.borrow().values() {
			if !self.bindings.borrow().contains_key(&terminal.server) && !self.reading.borrow().contains(&terminal.server) {
				servers.entry(terminal.server.clone()).or_insert_with(|| terminal.clone());
			}
		}
		for (server, terminal) in servers {
			self.reading.borrow_mut().insert(server.clone());
			let read = self.read_bindings(&terminal);
			let me = self.me.clone();
			glib::spawn_future_local(async move {
				let _ = read.await;
				if let Some(computer) = me.upgrade() {
					computer.reading.borrow_mut().remove(&server);
				}
			});
		}
	}

	/// Reads the keys of the server of `terminal`: each server has its own.
	pub fn read_bindings(&self, terminal: &Terminal) -> impl Future<Output = Result<(), Failure>> + use<> {
		let me = self.me.clone();
		let server = terminal.server.clone();
		let call = self.ask::<Bindings>(&Request::Terminal(TerminalAct::Bindings { terminal: terminal.id.clone() }));
		async move {
			let bindings = call.await?;
			if let Some(computer) = me.upgrade() {
				computer.bindings.borrow_mut().insert(server, bindings);
			}
			Ok(())
		}
	}

	/// The keys of every server read again, as when the owner comes back: they may have changed them.
	pub fn read_all_bindings(&self) {
		if !self.has("terminals") || self.state() != State::Live {
			return;
		}
		let mut servers: HashMap<String, Terminal> = HashMap::new();
		for terminal in self.terminals() {
			servers.entry(terminal.server.clone()).or_insert(terminal);
		}
		for terminal in servers.values() {
			glib::spawn_future_local(self.read_bindings(terminal));
		}
	}

	fn receive(&self, event: LinkEvent, generation: u64) {
		match event {
			LinkEvent::Closed(why) => {
				self.heard(generation, Some(why), None);
				self.lost(generation, None);
			}
			// Why it ended, in full now, and how: they say more than what there was when its output ended.
			LinkEvent::Said(why) => self.heard(generation, Some(why), None),
			LinkEvent::Ended(status) => self.heard(generation, None, Some(status)),
			LinkEvent::Unreadable(what) => eprintln!("{}: {} sent a line this app cannot read: {what}", crate::settings::NAME, self.name()),
			LinkEvent::Line(incoming) => self.incoming(incoming),
		}
	}

	/// What the command of connection `generation` said on stderr, and how it ended; a computer that is away says why
	/// anew with it.
	fn heard(&self, generation: u64, said: Option<String>, status: Option<Option<i32>>) {
		if self.generation.get() != generation {
			return;
		}
		if let Some(said) = said.filter(|said| !said.trim().is_empty()) {
			*self.said.borrow_mut() = said;
		}
		if let Some(status) = status {
			self.exit.set(status);
		}
		if matches!(self.state(), State::Away(_)) {
			self.set_state(State::Away(self.unreached()));
		}
	}

	fn incoming(&self, incoming: Incoming) {
		match incoming {
			Incoming::Ready(ready) => {
				*self.name.borrow_mut() = Some(ready.name);
				*self.home.borrow_mut() = ready.home;
				*self.features.borrow_mut() = ready.features;
				// Another machine may answer to the same name: what was kept of one is never shown as the other's.
				*self.kept.borrow_mut() = Kept::of(&self.config.id, ready.machine.as_deref());
				self.failures.set(0);
				self.heard.borrow_mut().clear();
				// The computer paces what it sends by the app's pongs: a word never waits behind a file or a page.
				self.send(wire::pong(0));
				let watched: Vec<u64> = self.watches.borrow().keys().copied().collect();
				for token in watched {
					self.ask_watch(token);
				}
				self.set_state(State::Live);
				for chat in self.open_chats() {
					self.follow(&chat, 0);
				}
				self.follow_terminals();
				let views: Vec<Rc<View>> = self.views.borrow_mut().drain().filter_map(|(_, view)| view.upgrade()).collect();
				for view in views {
					view.start();
				}
			}
			Incoming::Sessions(change) => self.sessions_changed(change),
			Incoming::Terminals(change) => {
				change.apply(&mut self.terminals.borrow_mut());
				self.read_new_bindings();
				self.changed.emit(&Change::Terminals);
			}
			Incoming::SignIn(frame) => {
				self.sign_ins.borrow_mut().entry(frame.sign_in).or_default().push(frame.step);
				self.changed.emit(&Change::SignIn);
			}
			Incoming::Ran { view, n, outcome } => {
				let view = self.views.borrow().get(&view).and_then(Weak::upgrade);
				if let Some(view) = view {
					view.ran(n, outcome);
				}
			}
			Incoming::Result { id, outcome } => self.answer(&id, outcome.map(Some).map_err(Failure::Refused)),
			Incoming::Answer { id, outcome, .. } => self.answer(&id, outcome.map_err(Failure::Refused)),
			Incoming::Closed { pid } => {
				self.settle(pid);
				if let Some(chat) = self.chats.borrow().get(&pid).cloned() {
					chat.interrupted();
					self.follow(&chat, 1);
				}
			}
			Incoming::Frame { pid, frame } => {
				let chat = self.chats.borrow().get(&pid).cloned().or_else(|| self.warmed.borrow().clone().filter(|chat| chat.pid() == pid));
				if let Some(chat) = chat {
					chat.receive(*frame);
				}
			}
			Incoming::Screen { view, step } => {
				let view = self.views.borrow().get(&view).and_then(Weak::upgrade);
				if let Some(view) = view {
					view.step(*step);
				}
			}
			Incoming::Refused(why) => {
				self.set_state(State::Refused(why));
				self.link.borrow_mut().take();
			}
			Incoming::Ping(n) => {
				self.send(wire::pong(n));
			}
			Incoming::Read(frame) => {
				let id = frame.id.clone();
				if let Some(n) = Calls::number(&id) {
					self.proven(n);
				}
				// Taken out while its listener runs: that may read again.
				let Some((mut fetch, mut each)) = self.reads.borrow_mut().remove(&id) else { return };
				let Some(fetched) = fetch.take(frame) else {
					self.reads.borrow_mut().insert(id, (fetch, each));
					return;
				};
				let goes_on = matches!(fetched, Fetched::Bytes { whole: None, .. });
				each(fetched);
				if goes_on {
					self.reads.borrow_mut().insert(id, (fetch, each));
				}
			}
			Incoming::List(frame) => {
				let id = frame.id.clone();
				if let Some(n) = Calls::number(&id) {
					self.proven(n);
				}
				let Some((mut listing, mut each)) = self.lists.borrow_mut().remove(&id) else { return };
				let listed = listing.take(frame);
				let goes_on = matches!(listed, Listed::Coming { .. });
				each(listed);
				if goes_on {
					self.lists.borrow_mut().insert(id, (listing, each));
				}
			}
			Incoming::Changed(changed) => {
				let listeners: Vec<Hears> = self
					.watches
					.borrow()
					.values()
					.filter(|watcher| watcher.answered.as_deref() == Some(changed.path.as_str()) || watcher.asked == changed.path)
					.map(|watcher| watcher.heard.clone())
					.collect();
				for listener in listeners {
					listener(&changed, false);
				}
			}
		}
	}

	fn sessions_changed(&self, change: SessionsChange) {
		if let Some(theme) = change.theme.clone() {
			*self.theme.borrow_mut() = theme;
			self.changed.emit(&Change::Theme);
		}
		if !change.has_sessions() {
			return;
		}
		change.apply(&mut self.sessions.borrow_mut());
		// A number used again by another conversation is that one's.
		self.successors.borrow_mut().retain(|pid, (_, conversation)| self.sessions.borrow().get(pid).is_none_or(|session| session.session_id.as_ref() == Some(conversation)));
		if !self.is_current.get() {
			self.is_current.set(true);
			self.warm();
		}
		self.leave_out_read();
		for chat in self.open_chats() {
			self.claim_note(&chat);
			self.follow_on(&chat);
			// A session that takes messages now gets what waited for it.
			if chat.is_current() && chat.is_sending() {
				chat.deliver();
			}
		}
		self.send_pending();
		self.copy.save_sessions(&self.sessions());
		self.changed.emit(&Change::Sessions);
	}

	fn answer(&self, id: &str, outcome: Outcome) {
		if let Some(n) = Calls::number(id) {
			self.proven(n);
		}
		let done = self.calls.borrow_mut().take(id);
		if let Some(done) = done {
			done(outcome);
		}
	}

	/// Nobody is there any more to answer what the session was asked.
	fn settle(&self, pid: i64) {
		let unanswered = self.calls.borrow_mut().of_session(pid);
		for done in unanswered {
			done(Err(Failure::Disconnected));
		}
	}

	/// Sends `line`, asked under `id`; `done` gets the answer the moment it is read, before anything after it.
	fn waiting_for(&self, id: String, pid: Option<i64>, line: String, opens: bool, done: Box<dyn FnOnce(Outcome)>) {
		if self.link.borrow().is_none() || self.state() != State::Live {
			done(Err(Failure::Disconnected));
			return;
		}
		self.calls.borrow_mut().wait(id.clone(), pid, done);
		let sent = (!opens || self.send(wire::open(pid.expect("only a session is opened")))) && self.send(line);
		if !sent {
			self.answer(&id, Err(Failure::Disconnected));
			return;
		}
		// Its own answer shows that this question was read, and all that went before it.
		self.owe(Calls::number(&id).expect("each question is numbered") - 1);
	}

	/// Runs a command in a session; `opens` opens the session first.
	pub fn call<C: Command<Output: 'static>>(&self, pid: i64, command: &C, opens: bool) -> impl Future<Output = Result<C::Output, Failure>> + use<C> {
		let (done, answer) = oneshot::channel();
		self.call_in_order(pid, command, opens, move |output| {
			let _ = done.send(output);
		});
		async move { answer.await.unwrap_or(Err(Failure::Disconnected)) }
	}

	/// Runs a command in a session, and hands the answer to `apply` as it is read: what the session says after it
	/// comes after it.
	pub fn call_in_order<C: Command<Output: 'static>>(&self, pid: i64, command: &C, opens: bool, apply: impl FnOnce(Result<C::Output, Failure>) + 'static) {
		let id = self.calls.borrow_mut().next_id();
		let line = wire::command(pid, &id, command);
		self.waiting_for(id, Some(pid), line, opens, Box::new(move |outcome| apply(outcome.and_then(decode::<C>))));
	}

	/// Runs a command a conversation asked for, and hands its answer, as the session gave it, to `apply` as it is read.
	pub fn run_in_order(&self, pid: i64, command: &omoi_core::conversation::Command, apply: impl FnOnce(Outcome) + 'static) {
		let id = self.calls.borrow_mut().next_id();
		let line = wire::session_frame(pid, command.frame(&id));
		self.waiting_for(id, Some(pid), line, command.opens(), Box::new(apply));
	}

	/// Asks the computer itself.
	pub fn ask<T: DeserializeOwned + 'static>(&self, request: &Request) -> impl Future<Output = Result<T, Failure>> + use<T> {
		let (done, answer) = oneshot::channel();
		self.ask_in_order(request, move |output| {
			let _ = done.send(output);
		});
		async move { answer.await.unwrap_or(Err(Failure::Disconnected)) }
	}

	/// Asks the computer itself, and hands the answer to `apply` as it is read.
	pub fn ask_in_order<T: DeserializeOwned>(&self, request: &Request, apply: impl FnOnce(Result<T, Failure>) + 'static) {
		let id = self.calls.borrow_mut().next_id();
		let line = wire::request(&id, request);
		self.waiting_for(
			id,
			None,
			line,
			false,
			Box::new(move |outcome| {
				apply(outcome.and_then(|data| serde_json::from_value(data.unwrap_or(Value::Null)).map_err(misunderstood)));
			}),
		);
	}

	// MARK: Conversations

	fn open_chats(&self) -> Vec<Rc<Chat>> {
		self.chats.borrow().values().cloned().collect()
	}

	fn current(&self, pid: i64) -> i64 {
		let successors = self.successors.borrow();
		let mut pid = pid;
		while let Some((next, _)) = successors.get(&pid) {
			pid = *next;
		}
		pid
	}

	/// The conversation of a session, opened on first use. Each caller that shows it gives it back with `put_away`.
	pub fn conversation(&self, first: i64) -> Rc<Chat> {
		let pid = self.current(first);
		let found = self.chats.borrow().get(&pid).cloned();
		let chat = match found {
			Some(chat) => chat,
			None => {
				let warmed = self.warmed.borrow().clone().filter(|chat| chat.pid() == pid);
				// It is being followed already.
				let chat = warmed.unwrap_or_else(|| self.made(pid, self.sessions.borrow().get(&pid).and_then(|session| session.session_id.clone())));
				self.chats.borrow_mut().insert(pid, chat.clone());
				if !chat.is_current() {
					self.follow(&chat, 0);
				}
				chat
			}
		};
		chat.shown(1);
		// Before its follow goes: the computer refuses one more than it lets a client have open.
		self.let_go();
		self.claim_note(&chat);
		chat.give_back();
		chat
	}

	/// A view of it closed. It is followed as long as it is among those shown last, and until all it asked for is answered
	/// and all that waits to be sent has gone out.
	pub fn put_away(&self, chat: &Rc<Chat>) {
		chat.shown(-1);
		chat.save();
		self.let_go();
	}

	/// Lets go of what is followed for nobody: a session that ended, and of more than stay followed the one shown longest
	/// ago. One on screen stays, and one with something on its way out or a command to answer.
	pub fn let_go(&self) {
		loop {
			let gone = {
				let chats = self.chats.borrow();
				let commanded = self.commanded.borrow();
				let idle = || chats.values().filter(|chat| !chat.is_on_screen() && chat.is_settled() && !commanded.contains(&chat.pid()));
				let warmed = self.warmed.borrow().as_ref().map(|chat| chat.pid());
				let alone: HashSet<i64> = commanded.iter().copied().filter(|pid| !chats.contains_key(pid) && warmed != Some(*pid)).collect();
				let is_full = chats.len() + alone.len().saturating_sub(1) > MOST_FOLLOWED;
				let ended = idle().find(|chat| chat.has_ended());
				ended.or_else(|| idle().filter(|_| is_full).min_by_key(|chat| chat.shown_at())).cloned()
			};
			let Some(chat) = gone else { return };
			let pid = chat.pid();
			chat.save();
			self.chats.borrow_mut().remove(&pid);
			self.settle(pid);
			self.send(wire::close(pid));
		}
	}

	fn made(&self, pid: i64, session_id: Option<String>) -> Rc<Chat> {
		Chat::new(self.me.clone(), pid, session_id, self.copy.clone())
	}

	/// What was written in this process and folder before a restart, while the session was starting, goes to its message
	/// field, once its folder is known.
	fn claim_note(&self, chat: &Rc<Chat>) {
		if chat.conversation.borrow().folder.is_some() {
			return;
		}
		let Some(folder) = self.session_info(chat.pid()).map(|session| session.cwd.unwrap_or(session.project)) else { return };
		chat.conversation.borrow_mut().folder = Some(folder.clone());
		if let Some(note) = self.copy.note(chat.pid()).filter(|note| note.folder.as_ref() == Some(&folder)) {
			// Its words are in the field once; opened again, the conversation only knows of them.
			chat.restore(note, self.restored.borrow_mut().insert(chat.pid()));
		}
	}

	/// Follows a conversation that is open, after `seconds`, unless it is current or gone meanwhile.
	fn follow(&self, chat: &Rc<Chat>, seconds: u64) {
		let me = self.me.clone();
		let chat = chat.clone();
		glib::spawn_future_local(async move {
			if seconds > 0 {
				glib::timeout_future(Duration::from_secs(seconds)).await;
			}
			let Some(computer) = me.upgrade() else { return };
			let is_open = computer.chats.borrow().get(&chat.pid()).is_some_and(|open| Rc::ptr_eq(open, &chat));
			let listed = computer.sessions.borrow().contains_key(&chat.pid()) || !computer.is_current.get();
			if !is_open || computer.state() != State::Live || chat.is_current() || !listed {
				return;
			}
			drop(computer);
			// A follow refused waits and is asked again, as the conversation says.
			chat.follow().await;
		});
	}

	/// A conversation outlives its process: once the list has it in another one, it goes on there. It has stopped when
	/// the list was without it for a while; a computer that just started fills its list bit by bit.
	fn follow_on(&self, chat: &Rc<Chat>) {
		let pid = chat.pid();
		if self.sessions.borrow().contains_key(&pid) {
			// It came back, or it was opened before the list had it, as a session that just started.
			if chat.has_ended() {
				chat.set_ended(false);
			}
			if !chat.is_current() {
				self.follow(chat, 0);
			}
			return;
		}
		let next = chat.session_id().and_then(|id| self.sessions.borrow().values().find(|session| session.session_id.as_ref() == Some(&id)).map(|session| (session.pid, id.clone())));
		match next {
			Some((next, id)) if !self.chats.borrow().contains_key(&next) => {
				self.chats.borrow_mut().remove(&pid);
				self.chats.borrow_mut().insert(next, chat.clone());
				self.successors.borrow_mut().insert(pid, (next, id));
				self.successors.borrow_mut().remove(&next);
				chat.moved_to(next);
				self.follow(chat, 0);
			}
			_ => {
				let me = self.me.clone();
				let chat = chat.clone();
				glib::timeout_add_local_once(Duration::from_secs(4), move || {
					if let Some(computer) = me.upgrade()
						&& computer.is_current.get() && !computer.sessions.borrow().contains_key(&chat.pid()) {
							chat.set_ended(true);
							computer.let_go();
						}
				});
			}
		}
	}

	/// What was written and not confirmed goes out as soon as its session is listed, whether it is opened or not; the
	/// conversation is let go once it has gone.
	fn send_pending(&self) {
		if self.state() != State::Live {
			return;
		}
		// Only a session that takes messages: one that is only read would refuse them for good.
		let found: Vec<(i64, String)> = {
			let pending = self.pending.borrow();
			self.sessions
				.borrow()
				.values()
				.filter(|session| session.controllable)
				.filter_map(|session| session.session_id.clone().filter(|id| pending.contains(id)).map(|id| (session.pid, id)))
				.collect()
		};
		for (pid, id) in found {
			self.pending.borrow_mut().remove(&id);
			if self.chats.borrow().contains_key(&pid) {
				continue;
			}
			let chat = self.made(pid, Some(id));
			self.chats.borrow_mut().insert(pid, chat.clone());
			self.let_go();
			self.follow(&chat, 0);
		}
	}

	/// Settles once everything written so far is on disk, or with what would be lost, also a message that cannot be
	/// saved at all; the app waits for this before it ends.
	pub fn keep_all(self: &Rc<Self>) -> impl Future<Output = Vec<Loss>> + use<> {
		let mut lost = Vec::new();
		for chat in self.open_chats() {
			chat.save();
			if chat.unkept().is_some() {
				let name = self.session_info(chat.pid()).map_or_else(|| self.name(), |session| crate::sidebar::row_name(self, &session));
				lost.push(Loss::Unsent(name));
			}
		}
		let flushed = self.copy.flush();
		async move {
			if let Err(why) = flushed.await {
				lost.push(Loss::Unsaved(why));
			}
			lost
		}
	}

	/// Brings the kept copies up to date, the sessions most likely to be opened first, so that each opens as it is now.
	fn warm(&self) {
		let mut next = self.sessions();
		let order = |status: Status| match status {
			Status::Asking => 0,
			Status::Working => 1,
			Status::Idle => 2,
		};
		next.sort_by(|a, b| order(a.status).cmp(&order(b.status)).then(b.since.total_cmp(&a.since)));
		next.truncate(6);
		let me = self.me.clone();
		let generation = self.generation.get();
		glib::spawn_future_local(async move {
			for session in next {
				let Some(computer) = me.upgrade() else { return };
				if computer.generation.get() != generation || computer.state() != State::Live {
					return;
				}
				if computer.chats.borrow().contains_key(&session.pid) {
					continue;
				}
				let kept = computer.made(session.pid, session.session_id.clone());
				*computer.warmed.borrow_mut() = Some(kept.clone());
				drop(computer);
				kept.follow().await;
				let Some(computer) = me.upgrade() else { return };
				computer.warmed.borrow_mut().take();
				// Unless it was opened for real meanwhile.
				if computer.chats.borrow().contains_key(&session.pid) {
					continue;
				}
				// It has something to send or a command to answer first, or stays as it is now while there is room.
				let stays = kept.is_current() && (!kept.is_settled() || computer.chats.borrow().len() < MOST_FOLLOWED);
				if stays || computer.commanded.borrow().contains(&session.pid) {
					computer.chats.borrow_mut().insert(session.pid, kept);
				} else {
					computer.settle(session.pid);
					computer.send(wire::close(session.pid));
				}
			}
		});
	}

	/// The owner looks at it, and has read what it answered.
	pub fn look_at(&self, pid: i64) {
		let Some(session) = self.sessions.borrow().get(&self.current(pid)).cloned() else { return };
		let Some(id) = session.session_id.clone() else { return };
		// Only what came since it was last looked at is news; anything else changes nothing.
		if session.reply.is_none() && self.seen.borrow().get(&id).is_some_and(|seen| *seen >= session.since) {
			return;
		}
		self.seen.borrow_mut().insert(id.clone(), now_ms().max(session.since));
		self.copy.save_seen(&self.seen.borrow());
		if let Some(reply) = session.reply {
			self.read.borrow_mut().insert(id, reply.at);
			self.leave_out_read();
		}
		self.changed.emit(&Change::Sessions);
	}

	/// Takes the answers read here out of the list, and tells the computer of those it still lists: once a connection,
	/// so what was read without one is told with the next.
	fn leave_out_read(&self) {
		let mut unheard = Vec::new();
		{
			let read = self.read.borrow();
			for session in self.sessions.borrow_mut().values_mut() {
				let known = session.session_id.as_ref().and_then(|id| read.get(id).map(|at| (id.clone(), *at)));
				if let Some((id, at)) = known && session.reply.as_ref().is_some_and(|reply| reply.at <= at) {
					session.reply = None;
					unheard.push((id, at));
				}
			}
		}
		for (session_id, at) in unheard {
			if self.heard.borrow_mut().insert(session_id.clone(), at) != Some(at) {
				self.ask_in_order::<Value>(&Request::Seen { session_id, at }, |_| {});
			}
		}
	}

	/// Whether the owner still has to be told of the answer of that time; from then on they are.
	pub fn tells(&self, session_id: &str, at: f64) -> bool {
		at > self.started && self.told.borrow_mut().insert(session_id.to_owned(), at) != Some(at)
	}

	/// Calls `listener` with every change until it says it is done.
	pub fn listen(&self, listener: impl Fn(&Change) -> ControlFlow + 'static) -> Listening<Change> {
		self.changed.listen(listener)
	}

	pub fn stop_listening(&self, listening: &Listening<Change>) {
		self.changed.stop(listening);
	}
}
