//! The sessions and terminals of a computer as one list, those that need the user first, in the one order of every
//! client: questions by how long they waited, then failures; what answered the user and is not read yet, newest first;
//! what works, newest first; what is ready, what nobody looked at yet first, then newest; terminals as tmux orders them, by group and window index, which stands still while things
//! run and is what the next and previous window keys go by.

use std::collections::HashMap;

use crate::hub::{HubSession, Pane, Status, Terminal, Title};
use crate::question::Question;
use crate::text::first_line;
use crate::theme::Tint;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Section {
	Asks,
	/// It answered the user, who has not read it yet; it stays here while it works on.
	Replied,
	Working,
	Ready,
	Terminals,
}

impl Section {
	pub const ALL: [Section; 5] = [Section::Asks, Section::Replied, Section::Working, Section::Ready, Section::Terminals];

	pub fn title(self) -> &'static str {
		match self {
			Section::Asks => "Needs you",
			Section::Replied => "Replied",
			Section::Working => "Working",
			Section::Ready => "Ready",
			Section::Terminals => "Terminals",
		}
	}
}

/// The sign of an agent that is not Omoi Agent, and its color: small, on the tile of its sessions and where one chooses
/// an agent.
pub fn agent_mark(agent: &str) -> (String, Tint) {
	let (sign, tint) = match agent {
		"codex" => ("❯", Tint::Green),
		// As text, not as the emoji some fonts have for it.
		"claude" => ("✳\u{fe0e}", Tint::Yellow2),
		"agy" => ("↑", Tint::Blue),
		"pi" => ("π", Tint::Magenta2),
		"omp" => ("Ω", Tint::Cyan),
		other => return (other.chars().next().unwrap_or('?').to_uppercase().collect(), Tint::Quiet),
	};
	(sign.to_owned(), tint)
}

/// A line of the list: a session, the window it runs in, or both.
#[derive(Debug, Clone, PartialEq)]
pub struct ListRow {
	/// `s<pid>` for a session, the window's id for a terminal.
	pub key: String,
	pub section: Section,
	pub name: String,
	/// What it is about, in words; empty when only its folder tells.
	pub topic: String,
	/// Its folder, as `~/…` under the computer's home.
	pub place: String,
	/// Epoch ms since when it is as it is.
	pub since: f64,
	pub session: Option<HubSession>,
	pub terminal: Option<Terminal>,
	/// What opens of it: the pane of the session, or the one that was active in the window.
	pub pane: Option<Pane>,
}

/// What stands after a session's name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sign {
	Failed,
	Asks,
	Works,
	/// It finished, and nobody has looked at it since.
	New,
	Nothing,
}

impl ListRow {
	pub fn sign(&self, seen: &HashMap<String, f64>) -> Sign {
		let Some(session) = &self.session else { return Sign::Nothing };
		if session.problem.is_some() {
			Sign::Failed
		} else if self.section == Section::Asks {
			Sign::Asks
		} else if self.section == Section::Working {
			Sign::Works
		} else if self.section == Section::Replied || is_new(session, seen) {
			Sign::New
		} else {
			Sign::Nothing
		}
	}

	/// The quiet line under a session: what it asks, what it does now, or what it is about.
	pub fn quiet_line(&self) -> String {
		let Some(session) = &self.session else { return self.topic.clone() };
		let line = match self.section {
			Section::Asks => session.problem.clone().or_else(|| Question::of(session).map(|question| question.title)).or(session.asks.clone()),
			Section::Replied => session.reply.as_ref().map(|reply| first_line(&reply.text)),
			Section::Working if session.status == Status::Working => session.line.clone().or(session.todo.clone()),
			Section::Working => Some(others_working(session)),
			_ => None,
		};
		line.unwrap_or_else(|| self.topic.clone())
	}

	/// What it is about, or else its folder.
	pub fn about(&self) -> &str {
		if self.topic.is_empty() { &self.place } else { &self.topic }
	}
}

/// It works: its own turn runs, or agents or background commands it started still do.
fn works(session: &HubSession) -> bool {
	session.status == Status::Working || session.running_agents > 0 || session.running_jobs > 0
}

/// What works for it while its own turn rests: `3 agents working, 1 command running`.
fn others_working(session: &HubSession) -> String {
	let count = |count: i64, one: &str, doing: &str| (count > 0).then(|| format!("{count} {one}{} {doing}", if count == 1 { "" } else { "s" }));
	[count(session.running_agents, "agent", "working"), count(session.running_jobs, "command", "running")].into_iter().flatten().collect::<Vec<_>>().join(", ")
}

/// Something came of it since the owner last looked.
pub fn is_new(session: &HubSession, seen: &HashMap<String, f64>) -> bool {
	session.status == Status::Idle && session.session_id.as_ref().is_some_and(|id| session.since > seen.get(id).copied().unwrap_or(0.0))
}

/// A path as the owner reads it, with `~` for the home folder.
pub fn shortened(path: &str, home: Option<&str>) -> String {
	match home.filter(|home| !home.is_empty()).and_then(|home| path.strip_prefix(home)) {
		Some("") => "~".to_owned(),
		Some(rest) if rest.starts_with('/') => format!("~{rest}"),
		_ => path.to_owned(),
	}
}

/// One line of text from elsewhere: titles, names and paths may hold control characters.
fn plain(text: &str) -> String {
	text.chars().map(|c| if c == '\n' || c == '\t' { ' ' } else { c }).filter(|c| !c.is_control()).collect()
}

/// The rows of one computer, in the one order. `seen`: when the owner last looked at each conversation, as the client keeps
/// it; a client that keeps none passes none, and its Ready is newest first.
pub fn rows<'a>(sessions: impl IntoIterator<Item = &'a HubSession>, terminals: &[Terminal], home: Option<&str>, seen: Option<&HashMap<String, f64>>) -> Vec<ListRow> {
	let mut taken: Vec<&str> = Vec::new();
	let mut rows: Vec<ListRow> = Vec::new();
	// Sessions whose topic is only their folder, by key.
	let mut only_folder: Vec<String> = Vec::new();
	for session in sessions {
		let window = session.window_in(terminals);
		if let Some(window) = window {
			taken.push(&window.id);
		}
		let cwd = session.cwd.as_deref().unwrap_or(&session.project);
		let folder = cwd.rsplit('/').find(|part| !part.is_empty()).unwrap_or(cwd);
		// Only a title with an icon names the session; a plain one is what it is about.
		let title = Title::new(session.title.as_deref(), None, folder);
		let card = title.topic.is_some().then_some(&title);
		let section = if session.status == Status::Asking || session.problem.is_some() {
			Section::Asks
		} else if session.reply.is_some() {
			Section::Replied
		} else if works(session) {
			Section::Working
		} else {
			Section::Ready
		};
		if card.is_none() && session.title.is_none() {
			only_folder.push(format!("s{}", session.pid));
		}
		rows.push(ListRow {
			key: format!("s{}", session.pid),
			section,
			name: plain(window.and_then(|window| window.name.as_deref()).or(session.name.as_deref()).or(card.map(|card| card.name.as_str())).unwrap_or(folder)),
			topic: plain(&card.and_then(|card| card.topic.clone()).or(session.title.clone()).unwrap_or_default()),
			place: plain(&shortened(cwd, home)),
			since: session.reply.as_ref().filter(|_| section == Section::Replied).map_or(session.since, |reply| reply.at),
			session: Some(session.clone()),
			terminal: window.cloned(),
			pane: window.and_then(|window| window.panes.iter().find(|pane| Some(&pane.tty) == session.tty.as_ref())).cloned(),
		});
	}
	// Two that would read the same are told apart by what they said last, rather than by their folder.
	let alike: Vec<bool> = rows.iter().map(|row| rows.iter().filter(|other| other.name == row.name && other.topic == row.topic && other.place == row.place).count() > 1).collect();
	for (row, alike) in rows.iter_mut().zip(alike) {
		let line = row.session.as_ref().and_then(|session| session.line.clone()).filter(|line| !line.trim().is_empty());
		if let (true, true, Some(line)) = (alike, only_folder.contains(&row.key), line) {
			row.topic = plain(&line);
		}
	}
	for window in terminals.iter().filter(|terminal| !taken.contains(&terminal.id.as_str())) {
		// A window named apart from what runs in it says what runs; else its name is that already.
		let topic = match (&window.name, &window.command) {
			(Some(_), Some(command)) => command.clone(),
			_ => String::new(),
		};
		rows.push(ListRow {
			key: window.id.clone(),
			section: Section::Terminals,
			name: plain(window.name.as_deref().or(window.command.as_deref()).unwrap_or("shell")),
			topic: plain(&topic),
			place: plain(&shortened(&window.cwd, home)),
			since: window.active_at,
			session: None,
			terminal: Some(window.clone()),
			pane: window.panes.iter().find(|pane| pane.active).cloned(),
		});
	}
	rows.sort_by(|a, b| a.section.cmp(&b.section).then_with(|| within(a, b, seen)));
	rows
}

/// A question asks: one that waited longer comes first. A failure stopped, and comes after the questions.
fn is_question(row: &ListRow) -> bool {
	row.session.as_ref().is_some_and(|session| session.status == Status::Asking)
}

/// The order of two rows of the same section and computer.
fn within(a: &ListRow, b: &ListRow, seen: Option<&HashMap<String, f64>>) -> std::cmp::Ordering {
	let newest = || b.since.total_cmp(&a.since);
	match a.section {
		Section::Asks => is_question(b).cmp(&is_question(a)).then_with(|| if is_question(a) { a.since.total_cmp(&b.since) } else { newest() }),
		Section::Replied | Section::Working => newest(),
		Section::Ready => {
			let unseen = |row: &ListRow| seen.zip(row.session.as_ref()).is_some_and(|(seen, session)| is_new(session, seen));
			unseen(b).cmp(&unseen(a)).then_with(newest)
		}
		Section::Terminals => match (&a.terminal, &b.terminal) {
			(Some(left), Some(right)) => left.group.cmp(&right.group).then(left.index.cmp(&right.index)),
			_ => newest(),
		},
	}
}

/// The rows of several computers in one list, as the sidebar shows them: section by section, computer by computer, each
/// in its own order; only the questions go across computers, by how long they waited. Each row comes with its
/// computer's place in `per_computer`.
pub fn merged(per_computer: Vec<Vec<ListRow>>) -> Vec<(usize, ListRow)> {
	let mut all: Vec<(usize, usize, ListRow)> = per_computer.into_iter().enumerate().flat_map(|(computer, rows)| rows.into_iter().enumerate().map(move |(at, row)| (computer, at, row))).collect();
	all.sort_by(|(a_computer, a_at, a), (b_computer, b_at, b)| {
		a.section.cmp(&b.section).then_with(|| match (is_question(a), is_question(b)) {
			(true, true) => a.since.total_cmp(&b.since),
			(true, false) => std::cmp::Ordering::Less,
			(false, true) => std::cmp::Ordering::Greater,
			(false, false) if a.section == Section::Replied => b.since.total_cmp(&a.since),
			(false, false) => (a_computer, a_at).cmp(&(b_computer, b_at)),
		})
	});
	all.into_iter().map(|(computer, _, row)| (computer, row)).collect()
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::hub::Reply;

	fn session(pid: i64, title: Option<&str>, line: Option<&str>, status: &str) -> HubSession {
		serde_json::from_value(serde_json::json!({
			"pid": pid, "sessionId": format!("s{pid}"), "project": "/home/me/work", "cwd": "/home/me/work", "status": status,
			"title": title, "line": line, "since": pid as f64, "runningAgents": 0, "controllable": true,
		}))
		.expect("a session")
	}

	#[test]
	fn rows_are_named_sorted_and_told_apart() {
		let sessions = [
			session(1, None, Some("Looking at the pool"), "idle"),
			session(2, None, Some("Fixed the build"), "idle"),
			session(3, Some("🏎️ media: Speed up images"), None, "working"),
			session(4, Some("Rate limits per customer"), None, "asking"),
		];
		let rows = rows(&sessions, &[], Some("/home/me"), None);
		let shown: Vec<(&str, &str, Section)> = rows.iter().map(|row| (row.name.as_str(), row.topic.as_str(), row.section)).collect();
		assert_eq!(
			shown,
			[
				("work", "Rate limits per customer", Section::Asks),
				("media", "Speed up images", Section::Working),
				("work", "Fixed the build", Section::Ready),
				("work", "Looking at the pool", Section::Ready),
			]
		);
		// One alone tells by its folder, kept apart from words.
		let alone = super::rows(&sessions[..1], &[], Some("/home/me"), None);
		assert_eq!((alone[0].topic.as_str(), alone[0].place.as_str(), alone[0].about()), ("", "~/work", "~/work"));
	}

	fn failed(pid: i64) -> HubSession {
		HubSession { problem: Some("It stopped.".into()), ..session(pid, None, None, "idle") }
	}

	fn pids(rows: &[ListRow]) -> Vec<i64> {
		rows.iter().map(|row| row.session.as_ref().map_or(-1, |session| session.pid)).collect()
	}

	/// The one order: questions, the one that waited longest first, then failures, newest first; what works, newest
	/// first; what is ready, what nobody looked at yet first, then newest; a client that keeps no `seen` gets Ready
	/// newest first. Terminals by group and window index, whatever ran in them last.
	#[test]
	fn the_one_order() {
		let sessions = [session(1, None, None, "idle"), session(2, None, None, "asking"), failed(3), session(4, None, None, "asking"), session(5, None, None, "working"), session(6, None, None, "idle"), failed(7), session(8, None, None, "working")];
		let seen = HashMap::from([("s6".to_owned(), 100.0), ("s1".to_owned(), 0.5)]);
		assert_eq!(pids(&rows(&sessions, &[], None, Some(&seen))), [2, 4, 7, 3, 8, 5, 1, 6]);
		assert_eq!(pids(&rows(&sessions, &[], None, None)), [2, 4, 7, 3, 8, 5, 6, 1]);
		let window = |id: &str, group: &str, index: i64, active_at: f64| -> Terminal {
			serde_json::from_value(serde_json::json!({"id": id, "server": "default", "group": group, "index": index, "cwd": "/w", "activeAt": active_at, "layout": "", "panes": []})).expect("a window")
		};
		let windows = [window("@3", "b", 0, 9.0), window("@2", "a", 2, 1.0), window("@1", "a", 1, 5.0)];
		let keys: Vec<String> = rows(&[], &windows, None, None).into_iter().map(|row| row.key).collect();
		assert_eq!(keys, ["@1", "@2", "@3"]);
	}

	/// What answered the user stands behind the questions, the newest answer first, also while it works on; its sign is
	/// that of something new and its line the answer.
	#[test]
	fn an_answer_comes_before_what_works() {
		let answered = |pid: i64, at: f64, status: &str| HubSession { reply: Some(Reply { at, text: "**Done.**\nTwo files".into() }), ..session(pid, None, Some("Runs the tests"), status) };
		let sessions = [session(1, None, None, "working"), answered(2, 50.0, "idle"), answered(3, 60.0, "working"), answered(4, 70.0, "asking"), session(5, None, None, "idle")];
		let rows = rows(&sessions, &[], None, None);
		assert_eq!(pids(&rows), [4, 3, 2, 1, 5]);
		assert_eq!((rows[1].section, rows[1].since, rows[1].sign(&HashMap::new()), rows[1].quiet_line().as_str()), (Section::Replied, 60.0, Sign::New, "Done."));
	}

	/// A session works while its own turn runs, and while agents or background commands it started do: its line then
	/// says which. A question and an unread answer still come first; once they end, it is ready.
	#[test]
	fn what_its_agents_and_commands_do_is_work() {
		let busy = |pid: i64, status: &str, agents: i64, jobs: i64| HubSession { running_agents: agents, running_jobs: jobs, ..session(pid, None, Some("Said last"), status) };
		let answered = HubSession { reply: Some(Reply { at: 9.0, text: "Done.".into() }), ..busy(5, "idle", 2, 0) };
		let sessions = [busy(1, "idle", 3, 1), busy(2, "idle", 0, 1), busy(3, "working", 1, 0), busy(4, "idle", 0, 0), answered, busy(6, "asking", 1, 0), busy(7, "idle", 1, 0)];
		let rows = rows(&sessions, &[], None, None);
		let shown: Vec<(i64, Section, Sign, String)> = rows.iter().map(|row| (row.session.as_ref().map_or(0, |session| session.pid), row.section, row.sign(&HashMap::new()), row.quiet_line())).collect();
		let row = |pid: i64, section: Section, sign: Sign, line: &str| (pid, section, sign, line.to_owned());
		assert_eq!(
			shown,
			[
				row(6, Section::Asks, Sign::Asks, "Said last"),
				row(5, Section::Replied, Sign::New, "Done."),
				row(7, Section::Working, Sign::Works, "1 agent working"),
				row(3, Section::Working, Sign::Works, "Said last"),
				row(2, Section::Working, Sign::Works, "1 command running"),
				row(1, Section::Working, Sign::Works, "3 agents working, 1 command running"),
				row(4, Section::Ready, Sign::New, "Said last"),
			]
		);
	}

	/// Two computers in one list: section by section, computer by computer, each in its own order; only the questions, by
	/// how long they waited, and the answers, newest first, go across computers.
	#[test]
	fn computers_share_the_sections() {
		let here = rows(&[session(5, None, Some("Here"), "idle"), session(1, Some("Which one?"), None, "asking"), failed(6), session(8, None, None, "idle")], &[], None, None);
		let there = rows(&[session(3, Some("There"), None, "asking"), session(9, None, Some("Done there"), "idle"), failed(2)], &[], None, None);
		let order: Vec<(usize, i64)> = merged(vec![here, there]).into_iter().map(|(computer, row)| (computer, row.session.map_or(0, |session| session.pid))).collect();
		assert_eq!(order, [(0, 1), (1, 3), (0, 6), (1, 2), (0, 8), (0, 5), (1, 9)]);
		// Answers too: the newest is the newest of all.
		let answered = |pid: i64| HubSession { reply: Some(Reply { at: pid as f64, text: "Done.".into() }), ..session(pid, None, None, "idle") };
		let order: Vec<i64> = merged(vec![rows(&[answered(1), answered(3)], &[], None, None), rows(&[answered(2), answered(4)], &[], None, None)]).into_iter().filter_map(|(_, row)| row.session).map(|session| session.pid).collect();
		assert_eq!(order, [4, 3, 2, 1]);
	}
}
