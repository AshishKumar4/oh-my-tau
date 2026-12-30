//! Where a new session can start: the recent folders and saved conversations of the computer that is chosen. Each
//! place starts on the computer it came from, and what a computer answers after another one was chosen is dropped.

use crate::hub::RecentWork;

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

#[cfg(test)]
mod tests {
	use super::*;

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
