//! Where a new session can start: the folders used most, named as the sidebar names their sessions, then the recent
//! folders and saved conversations of the computer that is chosen. Each place starts on the computer it came from, and
//! what a computer answers after another one was chosen is dropped.

use crate::hub::{RecentWork, Title};

/// A place to start, on one computer: a folder, or a saved conversation to resume there.
#[derive(Debug, Clone, PartialEq)]
pub struct Place {
	/// Which computer, by its place in the list of computers.
	pub computer: usize,
	pub cwd: String,
	pub session_id: Option<String>,
	/// The conversation's title; none for a folder.
	pub title: Option<String>,
}

/// The places of the computer asked last.
#[derive(Debug, Default)]
pub struct Recent {
	asked: u64,
}

impl Recent {
	/// A question to `computer`; its answer is the one to show until the next question.
	pub fn ask(&mut self) -> u64 {
		self.asked += 1;
		self.asked
	}

	/// No other question was asked since this one.
	pub fn is_latest(&self, asked: u64) -> bool {
		asked == self.asked
	}

	/// The places an answer offers, newest first: folders, then saved conversations. `None` when another question was
	/// asked since.
	pub fn answer(&self, asked: u64, computer: usize, work: &RecentWork, most: usize) -> Option<(Vec<Place>, Vec<Place>)> {
		if !self.is_latest(asked) {
			return None;
		}
		let folders = work.projects.iter().take(most).map(|project| Place { computer, cwd: project.cwd.clone(), session_id: None, title: None }).collect();
		let saved = work
			.sessions
			.iter()
			.take(most)
			.map(|session| Place { computer, cwd: session.cwd.clone(), session_id: Some(session.session_id.clone()), title: Some(session.title.clone()) })
			.collect();
		Some((folders, saved))
	}
}

/// A folder to start in at once, named as the sidebar names its sessions: the icon and name of its last conversation's
/// card, else the folder's name.
#[derive(Debug, Clone, PartialEq)]
pub struct Start {
	pub cwd: String,
	pub icon: Option<String>,
	pub name: String,
	/// Its last conversation, to go on with; none from an older service.
	pub session_id: Option<String>,
	pub title: Option<String>,
}

/// The `most` folders used most: by their uses, as the PC weighs them, then the newest. An older service tells no uses,
/// and its folders come newest first.
pub fn starts(work: &RecentWork, most: usize) -> Vec<Start> {
	let mut projects: Vec<_> = work.projects.iter().collect();
	projects.sort_by(|a, b| b.uses.total_cmp(&a.uses).then(b.at.total_cmp(&a.at)));
	projects
		.into_iter()
		.take(most)
		.map(|project| {
			let folder = project.cwd.rsplit('/').find(|part| !part.is_empty()).unwrap_or(&project.cwd);
			let card = Title::new(project.title.as_deref(), None, folder);
			// Only a title with an icon names it; a plain one is what it was about.
			let named = card.topic.is_some();
			Start {
				cwd: project.cwd.clone(),
				icon: card.icon.filter(|_| named),
				name: if named { card.name } else { folder.to_owned() },
				session_id: project.session_id.clone(),
				title: project.title.clone(),
			}
		})
		.collect()
}

#[cfg(test)]
mod tests {
	use super::*;

	/// The folders used most come first, by their uses then the newest, each named as the sidebar names its sessions;
	/// an older service's come newest first, by their folders.
	#[test]
	fn the_folders_used_most_start_at_once() {
		let work: RecentWork = serde_json::from_value(serde_json::json!({"projects": [
			{"cwd": "/w/new", "at": 9, "uses": 0.5, "sessionId": "n", "title": "Plain words: no card"},
			{"cwd": "/w/harbor", "at": 5, "uses": 12.0, "sessionId": "h", "title": "⛵ harbor: Tidy the docks"},
			{"cwd": "/w/quill/", "at": 7, "uses": 12.0, "sessionId": "q", "title": "🧪 QUILL: Sharpen the parser"},
			{"cwd": "/w/old", "at": 1, "uses": 0.01}
		], "sessions": []})).expect("recent work");
		let most = starts(&work, 3);
		let shown: Vec<(&str, Option<&str>, &str, Option<&str>)> = most.iter().map(|start| (start.cwd.as_str(), start.icon.as_deref(), start.name.as_str(), start.session_id.as_deref())).collect();
		assert_eq!(shown, [("/w/quill/", Some("🧪"), "QUILL", Some("q")), ("/w/harbor", Some("⛵"), "harbor", Some("h")), ("/w/new", None, "new", Some("n"))]);
		let older: RecentWork = serde_json::from_value(serde_json::json!({"projects": [{"cwd": "/a/one", "at": 1}, {"cwd": "/a/two", "at": 2}], "sessions": []})).expect("an older service's");
		let names: Vec<(String, Option<String>)> = starts(&older, 9).into_iter().map(|start| (start.name, start.session_id)).collect();
		assert_eq!(names, [("two".to_owned(), None), ("one".to_owned(), None)]);
	}

	/// A slow computer answers after another was chosen: its places are not shown, and those shown start where they
	/// came from.
	#[test]
	fn places_belong_to_the_computer_that_offered_them() {
		let work = |cwd: &str| -> RecentWork {
			serde_json::from_value(serde_json::json!({"projects": [{"cwd": cwd, "at": 1}], "sessions": [{"sessionId": "s", "title": "T", "cwd": cwd, "at": 1}]})).expect("recent work")
		};
		let mut recent = Recent::default();
		let slow = recent.ask();
		let chosen = recent.ask();
		assert_eq!(recent.answer(slow, 0, &work("/slow"), 12), None);
		let (folders, saved) = recent.answer(chosen, 1, &work("/b"), 12).expect("the chosen computer's places");
		assert_eq!((folders[0].computer, folders[0].cwd.as_str()), (1, "/b"));
		assert_eq!((saved[0].computer, saved[0].session_id.as_deref()), (1, Some("s")));
	}
}
