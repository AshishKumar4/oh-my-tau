//! What the user types, shown at the cursor before the computer's answer has it: on a line far away a letter would
//! otherwise come half a second after its key.
//!
//! Each input has a number, and the computer says with a picture which one it is complete up to: it holds all that
//! input did, and nothing of what came after it. What is still on its way is typed onto that picture, from its cursor,
//! and anew onto each such picture, however late or uneven the line brings them. No time is guessed from.
//!
//! It types only what is plain: letters, and taking them back. What the user wrote behind the cursor moves with them;
//! anything else there, as a word the program proposes, gives way, once a letter was seen to take its place: it can as
//! well be the question for a password.
//!
//! They show only where the program is known to show letters: two different ones stood there as they were typed, and
//! since then nothing but letters was typed or taken back, and no picture showed anything else. One letter is no proof, since a program
//! can take a single key and then ask for a password; nor is the same one twice, which can be what it shows for every
//! letter of one; nor is a prompt that reads as one before, since the next question behind it can be for a password.

use std::collections::VecDeque;

/// How long the program may take to show a letter, beyond the round trip, before it is known to do something else with it.
const PATIENCE_MS: u64 = 1_000;
/// How long a letter shows that nothing came back for, as on a line that hangs.
const SHOWN_MS: u64 = 8_000;
/// On a line where the answer is there faster than this, the letter itself is as soon as one shown ahead would be. The
/// answer comes some 50 ms after the letter: the computer waits that long for the program.
const WORTH_MS: u64 = 100;

/// The cursor as the computer told it last, on a line by its number, and what each column of that line shows.
#[derive(Debug, Clone, Copy)]
pub struct Seen<'a> {
	pub line: i64,
	pub column: usize,
	pub is_visible: bool,
	pub columns: usize,
	/// The text of each column of the cursor's line; what is missing is blank. What the program conceals is not told as
	/// it is: whoever asks gives something no key types for it.
	pub cells: &'a [String],
}

/// What shows before the computer said so: `text` from `column` of `line` on, and the cursor in that line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ahead {
	pub line: i64,
	pub column: usize,
	pub text: String,
	pub cursor: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Key {
	Letter(char),
	/// The key that takes back the letter before the cursor.
	Erase,
	/// What it does, only the screen tells.
	Other,
}

#[derive(Debug, Clone, Copy)]
struct Input {
	number: u64,
	key: Key,
	at: u64,
}

/// The cursor's line in a picture.
#[derive(Debug, Clone)]
struct Place {
	line: i64,
	column: usize,
	columns: usize,
	cells: Vec<String>,
}

/// Keys typed onto a place, as far as it is plain what they do.
struct Typed {
	/// How many of the keys that is.
	count: usize,
	/// The first column they changed, and the letters from there to the cursor.
	low: usize,
	letters: Vec<char>,
	/// What the line shows behind them, to where it is as before.
	behind: Vec<char>,
	/// The last column the cursor was in.
	high: usize,
}

impl Typed {
	fn cursor(&self) -> usize {
		self.low + self.letters.len()
	}
}

impl Place {
	fn of(seen: Seen<'_>) -> Self {
		Self { line: seen.line, column: seen.column, columns: seen.columns, cells: seen.cells.to_vec() }
	}

	fn at(&self, column: usize) -> &str {
		self.cells.get(column).map_or(" ", |text| if text.is_empty() { " " } else { text })
	}

	/// Whether the lines read the same before `column`.
	fn reads(&self, other: &Self, column: usize) -> bool {
		(0..column).all(|column| self.at(column) == other.at(column))
	}

	/// Whether something stands at the cursor that is not the user's `own`.
	fn is_proposing(&self, own: &std::ops::Range<usize>) -> bool {
		own.end <= self.column && self.at(self.column) != " "
	}

	/// Whether the same stands behind the cursor in both; what is missing is blank.
	fn is_same_behind(&self, other: &Self) -> bool {
		(0..self.columns.max(other.columns)).all(|index| self.at(self.column + index) == other.at(other.column + index))
	}

	/// The letters in `columns`; none when one of them is no plain one.
	fn letters(&self, columns: std::ops::Range<usize>) -> Option<Vec<char>> {
		columns.map(|column| self.at(column).chars().next().filter(|letter| is_plain(*letter) && self.at(column).chars().count() == 1)).collect()
	}

	/// Where what the program proposes at the cursor ends: at two blanks, or the edge of a box. What stands a blank away
	/// is no proposal.
	fn proposed(&self) -> usize {
		if self.at(self.column) == " " {
			return self.column;
		}
		(self.column..self.columns).find(|column| is_edge(self.at(*column)) || (self.at(*column) == " " && matches!(self.at(column + 1), " "))).unwrap_or(self.columns)
	}

	/// Types `keys` at the cursor, in the text the user wrote from column `own.start` to `own.end`.
	fn typed(&self, keys: impl Iterator<Item = Key>, own: &std::ops::Range<usize>) -> Typed {
		let mut typed = Typed { count: 0, low: self.column, letters: Vec::new(), behind: Vec::new(), high: self.column };
		let Some(rest) = self.letters(self.column..own.end.max(self.column)) else { return typed };
		let was = if rest.is_empty() { self.proposed() } else { own.end };
		for key in keys {
			match key {
				Key::Letter(letter) => {
					// The last column wraps, in a box as on the screen; what stands off to the right stays there.
					let end = typed.cursor() + 1 + rest.len();
					if end >= self.columns || (end > was && (self.at(end - 1) != " " || self.at(end) != " ")) || is_edge(self.at(end)) {
						break;
					}
					typed.letters.push(letter);
				}
				Key::Erase if typed.cursor() > own.start => {
					if typed.letters.pop().is_none() {
						typed.low -= 1;
					}
				}
				Key::Erase | Key::Other => break,
			}
			typed.count += 1;
			typed.high = typed.high.max(typed.cursor());
		}
		// What is proposed goes on behind the letters it began with.
		let goes_on = rest.is_empty() && typed.low == self.column && typed.high == typed.cursor() && typed.letters.iter().enumerate().all(|(index, letter)| self.at(self.column + index).chars().eq([*letter]));
		if typed.count > 0 && !goes_on {
			// As far as the line ever went with them: a picture on the way can show that.
			let blank = was.max(typed.high + rest.len()) - typed.cursor();
			typed.behind = rest;
			typed.behind.resize(blank.max(typed.behind.len()), ' ');
		}
		typed
	}

	/// Whether `next` is this line with `typed` in it, and the cursor behind it.
	fn becomes(&self, next: &Self, typed: &Typed) -> bool {
		next.line == self.line && next.column == typed.cursor() && self.reads(next, typed.low) && typed.letters.iter().enumerate().all(|(index, letter)| next.at(typed.low + index).chars().eq([*letter]))
	}
}

/// What was typed in one screen. It keeps no clock: each call comes with the time.
#[derive(Debug, Default)]
pub struct Echo {
	/// The newest input the computer said a picture holds; none before it ever said so, as one that knows no numbers.
	done: Option<u64>,
	/// The cursor's line in the newest picture complete up to an input; none while there is no cursor.
	place: Option<Place>,
	/// Another picture came since that no key of these leads to: the next complete one tells where things are.
	is_lost: bool,
	/// What no complete picture showed yet, in the order it was typed.
	inputs: VecDeque<Input>,
	/// How many of them, at least, another picture showed already: one without them is not from before them.
	came: usize,
	/// The columns of the user's own text in the line: before it may be a prompt, behind it something proposed.
	own: Option<std::ops::Range<usize>>,
	/// The program is known to show letters where the cursor is.
	is_trusted: bool,
	/// A letter or digit it showed as typed since that was last unknown.
	proof: Option<char>,
	/// Since then a letter took the place of something that stood at the cursor and was not the user's.
	gives_way: bool,
	/// Something stood at the cursor before a letter was typed there: it is no word proposed for one.
	was_there: bool,
	/// The letters are written over that one by one, as Vim's `R` does: what the key that takes back does there is not plain.
	writes_over: bool,
	/// From a letter's key to the picture complete with it, the shortest of late.
	round_trip: Option<u64>,
}

impl Echo {
	/// Whether something typed waits for its picture.
	pub fn is_waiting(&self) -> bool {
		!self.inputs.is_empty()
	}

	/// `text` was typed, as input `number`.
	pub fn typed(&mut self, number: u64, text: &str, now: u64) {
		for letter in text.chars() {
			self.push(number, if is_plain(letter) { Key::Letter(letter) } else { Key::Other }, now);
		}
	}

	/// The key that takes back the letter before the cursor.
	pub fn erased(&mut self, number: u64, now: u64) {
		self.push(number, Key::Erase, now);
	}

	/// Something else went to the program.
	pub fn other(&mut self, number: u64, now: u64) {
		self.push(number, Key::Other, now);
	}

	fn push(&mut self, number: u64, key: Key, at: u64) {
		if self.done.is_some() {
			self.inputs.push_back(Input { number, key, at });
		}
	}

	/// The computer told of the screen; `done`: this picture is complete up to that input.
	pub fn stepped(&mut self, seen: Seen<'_>, done: Option<u64>, now: u64) {
		self.done = done.or(self.done);
		let Some(known) = self.done else { return };
		let next = seen.is_visible.then(|| Place::of(seen));
		if done.is_none() && self.inputs.back().is_some_and(|input| input.number > known) {
			// It can hold some of what is on its way: the letters stay where they are, unless the cursor says otherwise.
			return self.passed(next);
		}
		let was_lost = std::mem::take(&mut self.is_lost);
		let count = self.inputs.iter().take_while(|input| input.number <= known).count();
		let (Some(place), Some(next)) = (self.place.take(), next.clone()) else {
			self.inputs.drain(..count);
			return self.arrive(None, next, 0);
		};
		let keys = || self.inputs.iter().take(count).map(|input| input.key);
		let answered = count;
		let own = self.own.clone().unwrap_or(place.column..place.column);
		// What a key did that is not plain, this picture tells, and nothing known before it holds. Of letters, the most the
		// line shows: a busy program may not have come to the last ones yet.
		let is_plain = !was_lost && !keys().any(|key| key == Key::Other);
		let shown = (std::mem::take(&mut self.came).min(count)..=count).rev().filter(|_| is_plain).find_map(|count| {
			let typed = place.typed(keys().take(count), &own);
			// While some are missing nothing else may have changed: the picture is complete, and could tell of another key.
			let is_all = count == answered || place.is_same_behind(&next);
			(typed.count == count && is_all && place.becomes(&next, &typed)).then_some(typed)
		});
		let Some(typed) = shown else {
			// Something else came of it: another line, a prompt, a mark for each letter.
			let letters = keys().rev().map_while(|key| if let Key::Letter(letter) = key { Some(letter) } else { None }).collect::<Vec<_>>();
			let is_own = letters.len() <= next.column && letters.iter().enumerate().all(|(index, letter)| next.at(next.column - 1 - index).chars().eq([*letter]));
			let behind = if is_own { letters.len() } else { 0 };
			self.inputs.drain(..count);
			return self.arrive(Some(place), Some(next), behind);
		};
		// What is proposed changes with a letter; by itself it can be something else.
		let is_changed = typed.count == 0 && !place.is_same_behind(&next);
		if is_changed {
			self.gives_way = false;
		}
		if self.was_there && !typed.letters.is_empty() && place.is_proposing(&own) {
			// Where letters go into a text it moves along, and a hint for an empty line is gone with the first: all else writes
			// over it, also over the last one of a text.
			let is_gone = (next.column..next.columns).all(|column| next.at(column) == " ") && (next.column..place.columns).any(|column| place.at(column) != " ");
			self.writes_over |= !is_gone && !place.is_same_behind(&next);
		}
		if !typed.letters.is_empty() && place.is_proposing(&own) {
			// It gave way, or was proposed for these letters and goes on with them. Where the rest is left as it was, each is
			// written over one of a text, as Vim's `R` does.
			let goes_on = typed.behind.is_empty() && !self.was_there;
			let is_left = (next.column..next.columns).all(|column| next.at(column) == place.at(column)) && next.at(next.column) != " ";
			self.gives_way = goes_on || !is_left;
		}
		if let Some(first) = self.inputs.drain(..typed.count).next() {
			let took = now.saturating_sub(first.at);
			self.round_trip = Some(self.round_trip.map_or(took, |known| if took < known { took } else { known + (took - known) / 8 }));
			// What the user wrote behind the cursor moved with it, if it is there still.
			let rest = own.end.saturating_sub(place.column);
			let is_there = (0..rest).all(|index| place.at(place.column + index) == next.at(next.column + index));
			self.own = Some(own.start.min(typed.low)..next.column + if is_there { rest } else { 0 });
		}
		// Only what stands there counts, not what was taken back: a program that hides letters shows nothing of either. A
		// mark or a blank can stand for any letter of a password.
		for letter in typed.letters.into_iter().filter(|letter| letter.is_alphanumeric() && !self.writes_over) {
			self.is_trusted |= self.proof.is_some_and(|other| other != letter);
			self.proof.get_or_insert(letter);
		}
		self.place = Some(next);
		self.expire(now);
	}

	/// A picture came that may hold some of what is on its way: as far as one of the keys, or the program did something
	/// else, and only the next complete one tells where things are.
	fn passed(&mut self, next: Option<Place>) {
		let Some(place) = self.place.as_ref().filter(|_| !self.is_lost) else { return };
		let own = self.own.clone().unwrap_or(place.column..place.column);
		let came = next.and_then(|next| {
			// The fewest: a letter that came and was taken back since looks as if neither had.
			(self.came..=self.inputs.len()).find(|count| {
				let typed = place.typed(self.inputs.iter().take(*count).map(|input| input.key), &own);
				// Without a letter, all behind the cursor is as it was: what stands there now came by itself, or is a letter that
				// somebody else went back from.
				let is_same = *count > 0 || place.is_same_behind(&next);
				typed.count == *count && is_same && place.becomes(&next, &typed)
			})
		});
		match came {
			Some(came) => self.came = came,
			None => self.lose(),
		}
	}

	/// Where the cursor is, and what the program does there, only the next complete picture tells. What showed is done with.
	fn lose(&mut self) {
		self.inputs.drain(..std::mem::take(&mut self.came));
		self.is_lost = true;
		self.distrust();
	}

	fn distrust(&mut self) {
		(self.is_trusted, self.proof, self.gives_way) = (false, None, false);
	}

	/// The cursor went from `before` to somewhere else, behind `letters` typed there: what the program does with letters
	/// is not known any more. What the user wrote is, as long as the line reads the same.
	fn arrive(&mut self, before: Option<Place>, place: Option<Place>, letters: usize) {
		self.distrust();
		self.came = 0;
		self.own = place.as_ref().and_then(|place| {
			let same = before.zip(self.own.take()).filter(|(before, own)| (own.start..=own.end).contains(&place.column) && before.reads(place, place.column));
			match same {
				Some((before, own)) => Some(own.start..if before.reads(place, own.end) { own.end } else { place.column }),
				None => (letters > 0).then(|| place.column - letters..place.column),
			}
		});
		self.writes_over = false;
		self.was_there = place.as_ref().is_some_and(|place| place.is_proposing(&self.own.clone().unwrap_or(place.column..place.column)));
		self.place = place;
	}

	/// Lets go of letters the program had and never showed: to be asked while some wait, since a program that does
	/// nothing for a key tells nothing of it either. What did not reach it yet is still to come, and shows for a while only.
	pub fn expire(&mut self, now: u64) {
		let (Some(done), Some(first)) = (self.done, self.inputs.front().copied()) else { return };
		if now > first.at + SHOWN_MS {
			self.lose();
		}
		if first.number > done || now <= first.at + self.round_trip.unwrap_or(0) + PATIENCE_MS { return }
		self.inputs.retain(|input| input.number > done);
		let place = self.place.take();
		self.arrive(None, place, 0);
	}

	/// What shows ahead of the screen; none while nothing does.
	pub fn ahead(&self) -> Option<Ahead> {
		let place = self.place.as_ref().filter(|_| self.is_trusted && self.round_trip.is_some_and(|took| took >= WORTH_MS))?;
		let own = self.own.clone().unwrap_or(place.column..place.column);
		if place.is_proposing(&own) && !self.gives_way {
			return None;
		}
		let typed = place.typed(self.inputs.iter().map(|input| input.key), &own);
		(typed.count > 0).then(|| Ahead { line: place.line, column: typed.low, text: typed.letters.iter().chain(&typed.behind).collect(), cursor: typed.cursor() })
	}

	/// The screen is another one now, of another size or the program's alternate one: nothing known of a line holds in it.
	pub fn changed(&mut self) {
		self.lose();
		(self.place, self.own) = (None, None);
	}

	/// The view was opened anew, on the same program: what was on its way is not known to have arrived.
	pub fn clear(&mut self) {
		*self = Self { round_trip: self.round_trip, ..Self::default() };
	}
}

/// A letter that takes one column everywhere: Latin, with its signs and accents.
fn is_plain(letter: char) -> bool {
	matches!(letter, ' '..='~' | '\u{a1}'..='\u{ac}' | '\u{ae}'..='\u{2ff}')
}

/// A line of a box: text in it ends before that.
fn is_edge(text: &str) -> bool {
	text.chars().next().is_some_and(|edge| matches!(edge, '\u{2500}'..='\u{259f}'))
}

#[cfg(test)]
mod tests {
	use super::*;

	type Screen = (i64, usize, Vec<String>);

	/// How long the computer waits for the program before it says that a picture is complete.
	const ANSWER: u64 = 50;

	/// A program at the far end of a line: what it gets and what it shows each take `trip / 2` ms, and what the line is
	/// late by then.
	struct Far {
		echo: Echo,
		trip: u64,
		/// By how much each thing is late in turn, as on a line over the air.
		late: &'static [u64],
		now: u64,
		/// The screen at the far end, and the pictures on their way here with when each arrives and what it is complete up to.
		there: Screen,
		coming: VecDeque<(u64, Screen, Option<u64>)>,
		here: Screen,
		/// Keys on their way there, by their numbers.
		going: VecDeque<(u64, u64, char)>,
		pressed: u64,
		/// The newest key there, and when it came; none once that was said.
		got: Option<(u64, u64)>,
		/// What the next line begins with.
		prompt: &'static str,
		/// Shown at the right of an empty line.
		hint: &'static str,
		/// Words it proposes: the rest of the first one that begins as the last word does stands behind the cursor.
		words: &'static [&'static str],
		shows: bool,
		/// It shows this for every letter.
		mask: Option<char>,
		/// After this one key it asks for a password so, and hides what is typed.
		asks: Option<(char, &'static str)>,
	}

	impl Far {
		fn new(trip: u64, prompt: &'static str) -> Far {
			let screen = (0, prompt.chars().count(), prompt.chars().map(String::from).collect::<Vec<_>>());
			let mut far = Far {
				echo: Echo::default(),
				trip,
				late: &[0],
				now: 0,
				there: screen.clone(),
				coming: VecDeque::new(),
				here: screen,
				going: VecDeque::new(),
				pressed: 0,
				got: None,
				prompt,
				hint: "",
				words: &[],
				shows: true,
				mask: None,
				asks: None,
			};
			far.show(Some(0));
			far
		}

		/// What the program proposes behind the cursor at the end of `line`.
		fn proposes(&self, line: &str) -> String {
			let last = line.rsplit(' ').next().filter(|last| !last.is_empty());
			last.and_then(|last| self.words.iter().find_map(|word| word.strip_prefix(last))).unwrap_or("").to_owned()
		}

		fn show(&mut self, done: Option<u64>) {
			let (line, column, mut cells) = self.here.clone();
			if column == cells.len() {
				cells.extend(self.proposes(&cells.concat()).chars().map(String::from));
			}
			if !self.hint.is_empty() && cells.len() == 2 {
				cells.resize(30, " ".into());
				cells.extend(self.hint.chars().map(String::from));
			}
			self.echo.stepped(Seen { line, column, is_visible: true, columns: 60, cells: &cells }, done, self.now);
		}

		/// When something that leaves now is there: after all that left before it.
		fn arrives(&self, last: Option<u64>) -> u64 {
			let late = self.late[usize::try_from(self.now).unwrap() / 90 % self.late.len()];
			last.unwrap_or(0).max(self.now + self.trip / 2 + late)
		}

		fn tell(&mut self, done: Option<u64>) {
			self.coming.push_back((self.arrives(self.coming.back().map(|(at, ..)| *at)), self.there.clone(), done));
		}

		/// A key: a letter, `\n` for Enter, `\u{8}` for the key that takes back, `\u{2}` for the arrow to the left.
		fn press(&mut self, key: char) {
			self.pressed += 1;
			match key {
				'\n' | '\u{2}' => self.echo.other(self.pressed, self.now),
				'\u{8}' => self.echo.erased(self.pressed, self.now),
				letter => self.echo.typed(self.pressed, &letter.to_string(), self.now),
			}
			self.going.push_back((self.arrives(self.going.back().map(|(at, ..)| *at)), self.pressed, key));
		}

		/// `ms` pass.
		fn wait(&mut self, ms: u64) {
			for _ in 0..ms {
				self.now += 1;
				while self.going.front().is_some_and(|(at, ..)| *at <= self.now) {
					let (_, number, key) = self.going.pop_front().unwrap();
					self.got = Some((number, self.now));
					match key {
						'\n' => self.there = (self.there.0 + 1, self.prompt.chars().count(), self.prompt.chars().map(String::from).collect()),
						_ if !self.shows => continue,
						'\u{8}' => {
							self.there.1 -= 1;
							self.there.2.remove(self.there.1);
						}
						'\u{2}' => self.there.1 -= 1,
						letter => {
							self.there.2.insert(self.there.1, self.mask.unwrap_or(letter).to_string());
							self.there.1 += 1;
							if let Some((_, question)) = self.asks.filter(|(key, _)| *key == letter) {
								// What it wrote before the question is on its way by itself.
								self.tell(None);
								self.shows = false;
								if let Some(next) = question.strip_prefix('\n') {
									self.there = (self.there.0 + 1, next.len(), next.chars().map(String::from).collect());
								} else {
									self.there.2.extend(question.chars().map(String::from));
									self.there.1 += question.len();
								}
							}
						}
					}
					self.tell(None);
				}
				if let Some((number, _)) = self.got.filter(|(_, at)| self.now == at + ANSWER) {
					self.got = None;
					self.tell(Some(number));
				}
				while self.coming.front().is_some_and(|(at, ..)| *at <= self.now) {
					let (_, here, done) = self.coming.pop_front().unwrap();
					self.here = here;
					self.show(done);
				}
			}
		}

		/// The line of the cursor as the user sees it, with the cursor as `|`.
		fn shown(&self) -> String {
			let mut cells = self.here.2.clone();
			let mut cursor = self.here.1;
			if cursor == cells.len() {
				cells.extend(self.proposes(&cells.concat()).chars().map(String::from));
			}
			if let Some(ahead) = self.echo.ahead() {
				assert_eq!(ahead.line, self.here.0);
				for (index, letter) in ahead.text.chars().enumerate() {
					let column = ahead.column + index;
					cells.resize(cells.len().max(column + 1), " ".into());
					cells[column] = letter.to_string();
				}
				cursor = ahead.cursor;
			}
			cells.resize(cells.len().max(cursor), " ".into());
			format!("{}|{}", cells[..cursor].concat(), cells[cursor..].concat().trim_end())
		}

		/// Types `words`, a key each `every` ms: how many of them did not show at once.
		fn late_of(&mut self, words: &str, every: u64) -> usize {
			let mut typed = self.there.2.concat();
			words.chars().filter(|key| {
				self.press(*key);
				typed.push(*key);
				// The rest of a word that was proposed may still stand there, and nothing else.
				let shown = self.shown();
				let is_late = shown.strip_prefix(&format!("{typed}|")).is_none_or(|rest| !rest.is_empty() && !self.words.iter().any(|word| word.ends_with(rest)));
				self.wait(every);
				is_late
			}).count()
		}
	}

	#[test]
	fn letters_show_at_once_after_two_came_back() {
		let mut far = Far::new(500, "$ ");
		far.press('g');
		far.wait(100);
		far.press('i');
		far.wait(460);
		assert_eq!(far.shown(), "$ g|", "one letter tells nothing yet");
		far.wait(100);
		for letter in "t stat".chars() {
			far.press(letter);
			far.wait(40);
		}
		assert_eq!(far.shown(), "$ git stat|");
		// Each comes true in its turn, and nothing jumps meanwhile.
		for _ in 0..90 {
			far.wait(10);
			assert_eq!(far.shown(), "$ git stat|");
		}
		assert!(far.echo.ahead().is_none() && far.here.2.concat() == "$ git stat");
	}

	#[test]
	fn whoever_types_on_sees_it_at_once_also_beside_hints_and_proposals_and_on_an_uneven_line() {
		for (trip, late) in [(320, &[0][..]), (700, &[0]), (320, &[0, 700, 0, 0, 90, 1_300, 0, 0, 0, 40, 200, 0])] {
			for (hint, words) in [("", &[][..]), ("a hint at the right", &[]), ("", &["please", "contact", "checks", "theory", "go"])] {
				for every in [60, 120, 200, 400] {
					let mut far = Far::new(trip, "> ");
					(far.hint, far.words, far.late) = (hint, words, late);
					let first = far.late_of("please check the status of the tests", every);
					let most = (2 * trip + 2 * ANSWER + 2 * late.iter().max().unwrap()) / every + 2;
					assert!(first as u64 <= most, "{trip} {late:?} {hint:?} {every}: {first} late");
					// After Enter it is asked anew, which takes no longer than the first time.
					far.wait(5_000);
					far.press('\n');
					far.wait(5_000);
					assert!(far.late_of("and then go on", every) as u64 <= most, "{trip} {late:?} {hint:?} {every}");
				}
			}
		}
	}

	#[test]
	fn what_stands_behind_the_cursor_moves_or_gives_way() {
		let mut far = Far::new(500, "> ");
		far.words = &["contact"];
		far.late_of("go wst", 700);
		// Back in the user's own text, what is typed there moves the rest along.
		for _ in 0..2 {
			far.press('\u{2}');
		}
		far.wait(700);
		for key in "in".chars() {
			far.press(key);
			far.wait(700);
		}
		assert_eq!(far.shown(), "> go win|st");
		for (key, shown) in [('e', "> go wine|st"), ('\u{8}', "> go win|st"), ('\u{8}', "> go wi|st"), ('b', "> go wib|st"), ('e', "> go wibe|st")] {
			far.press(key);
			assert_eq!(far.shown(), shown);
			far.wait(130);
			assert_eq!(far.shown(), shown);
		}
		far.wait(1_500);
		assert_eq!((far.shown().as_str(), far.echo.ahead()), ("> go wibe|st", None));
		// A word the program proposed goes on while the letters are its own, and is gone with the first that is not.
		let mut far = Far::new(500, "> ");
		far.words = &["contact"];
		far.late_of("go c", 700);
		// The first letter on a proposal shows what becomes of one.
		far.press('o');
		assert_eq!(far.shown(), "> go c|ontact");
		far.wait(700);
		for (key, shown) in [('n', "> go con|tact"), ('t', "> go cont|act"), ('e', "> go conte|"), ('\u{8}', "> go cont|")] {
			far.press(key);
			assert_eq!(far.shown(), shown);
			far.wait(60);
		}
	}

	#[test]
	fn letters_taken_back_before_their_picture_prove_nothing() {
		let mut far = Far::new(500, "Password: ");
		far.shows = false;
		for key in "ab\u{8}\u{8}hunter2".chars() {
			far.press(key);
			far.wait(if key == '\u{8}' { 700 } else { 10 });
			assert_eq!(far.echo.ahead(), None);
		}
		far.press('\n');
		far.wait(2_000);
		// At the same question again.
		for key in "hunter2".chars() {
			far.press(key);
			far.wait(100);
			assert_eq!(far.echo.ahead(), None);
		}
	}

	#[test]
	fn a_question_without_a_word_is_none_it_was_at_before() {
		let mut far = Far::new(500, "");
		far.late_of("yes", 700);
		far.press('\n');
		far.wait(700);
		far.shows = false;
		for key in "hunter2".chars() {
			far.press(key);
			far.wait(40);
			assert_eq!(far.echo.ahead(), None);
		}
	}

	#[test]
	fn a_line_that_moves_on_the_screen_never_shows_a_letter_elsewhere() {
		let mut far = Far::new(500, "> ");
		assert!(far.late_of("go", 700) == 2);
		for (at, letter) in " on with it".chars().enumerate() {
			far.press(letter);
			// What the program writes above moves its box down while the user types.
			if at % 3 == 1 {
				far.there.0 += 1;
				far.tell(None);
			}
			for _ in 0..13 {
				far.wait(10);
				assert!("> go on with it|".starts_with(far.shown().trim_end_matches('|').trim_end()), "{}", far.shown());
			}
		}
		far.wait(2_000);
		assert_eq!(far.shown(), "> go on with it|");
		// Where it stands now it is asked anew.
		assert!(far.late_of("so", 700) <= 2);
		far.press('!');
		assert_eq!(far.shown(), "> go on with itso!|");
	}

	#[test]
	fn another_field_that_reads_the_same_is_asked_anew() {
		let mut far = Far::new(500, "Key: ");
		far.late_of("ab", 700);
		// The program goes on to its next field by itself.
		far.there.0 += 1;
		far.tell(None);
		far.wait(700);
		far.shows = false;
		far.press('s');
		assert_eq!(far.echo.ahead(), None);
		// Or while a letter is on its way, and back: what shows then is the picture alone.
		let mut far = Far::new(500, "Key: ");
		far.late_of("ab", 700);
		far.press('c');
		assert!(far.echo.ahead().is_some());
		for step in [1, -1] {
			far.there.0 += step;
			far.tell(None);
			far.wait(1);
		}
		far.wait(252);
		assert_eq!(far.echo.ahead(), None);
		far.wait(600);
		assert_eq!(far.shown(), "Key: abc|");
		far.press('d');
		assert_eq!(far.echo.ahead(), None, "the program was somewhere else meanwhile");
	}

	#[test]
	fn the_first_picture_that_shows_something_else_ends_it() {
		let mut far = Far::new(500, "> ");
		far.late_of("ab", 700);
		far.mask = Some('*');
		far.press('c');
		// The mark is here before the picture that is complete with the letter.
		far.wait(501);
		assert!(far.echo.is_waiting());
		assert_eq!(far.shown(), "> ab*|");
		far.press('d');
		assert_eq!(far.shown(), "> ab*|");
		// Another device moved the cursor as the letter came: nothing is typed on from where it was.
		let cells = |text: &str| text.chars().map(String::from).collect::<Vec<_>>();
		let mut echo = Echo::default();
		for (number, text, column, types) in [(0, "$ ", 2, "ab"), (1, "$ ab", 4, "c"), (2, "$ abc", 4, "d")] {
			let line = cells(text);
			echo.stepped(Seen { line: 0, column, is_visible: true, columns: 40, cells: &line }, Some(number), number * 400);
			echo.typed(number + 1, types, number * 400);
		}
		assert_eq!(echo.ahead(), None);
		// Nor as soon as the first picture of it is there.
		let mut echo = Echo::default();
		for (number, text, types) in [(0, "$ ", "ab"), (1, "$ ab", "c")] {
			let line = cells(text);
			echo.stepped(Seen { line: 0, column: text.len(), is_visible: true, columns: 40, cells: &line }, Some(number), number * 400);
			echo.typed(number + 1, types, number * 400);
		}
		assert!(echo.ahead().is_some());
		echo.stepped(Seen { line: 0, column: 4, is_visible: true, columns: 40, cells: &cells("$ abc") }, None, 800);
		assert_eq!(echo.ahead(), None);
		echo.typed(3, "d", 810);
		assert_eq!(echo.ahead(), None);
	}

	#[test]
	fn a_question_at_the_cursor_is_no_word_proposed() {
		// It comes by itself, or with the letter before it.
		for with_letter in [false, true] {
			let cells = |text: &str| text.chars().map(String::from).collect::<Vec<_>>();
			let mut echo = Echo::default();
			let mut step = |number: u64, text: &str, column: usize, types: &str| {
				echo.stepped(Seen { line: 0, column, is_visible: true, columns: 40, cells: &cells(text) }, Some(number), number * 400);
				echo.typed(number + 1, types, number * 400);
				echo.ahead()
			};
			step(0, "$ ", 2, "ab");
			assert!(step(1, "$ ab", 4, "c").is_some());
			if !with_letter {
				step(2, "$ abc", 5, "");
			}
			assert_eq!(step(2, "$ abcPassword:", 5, "s"), None);
			assert_eq!(step(3, "$ abcPassword:", 5, "e"), None);
		}
		// Also where words were proposed before, and letters took their place.
		let cells = |text: &str| text.chars().map(String::from).collect::<Vec<_>>();
		let mut echo = Echo::default();
		let mut step = |number: u64, text: &str, column: usize, types: &str| {
			echo.stepped(Seen { line: 0, column, is_visible: true, columns: 40, cells: &cells(text) }, Some(number), number * 400);
			echo.typed(number + 1, types, number * 400);
			echo.ahead()
		};
		step(0, "> ", 2, "go");
		step(1, "> go", 4, "c");
		assert!(step(2, "> gocontact", 5, "o").is_none());
		assert!(step(3, "> gocontact", 6, "").is_none());
		assert!(step(3, "> gocontact", 6, "n").is_some());
		step(4, "> gocontact", 7, "");
		assert_eq!(step(4, "> goconPassword:", 7, "s"), None);
	}

	#[test]
	fn text_written_over_letter_by_letter_stays() {
		let cells = |text: &str| text.chars().map(String::from).collect::<Vec<_>>();
		// Vim's `R`: each letter takes the place of one, also where it is the same, and a blank; what it takes back, it puts
		// there again.
		for (text, types) in [("abcdefgh", "xyzw"), ("abcdefgh", "cdzw"), ("abcd efgh", "xyzq"), ("abcd", "xy\u{8}"), ("abc", "xy\u{8}\u{8}")] {
			let (mut echo, mut line, mut column) = (Echo::default(), cells(text), 2);
			for (number, key) in types.chars().enumerate() {
				let at = number as u64 * 400;
				echo.stepped(Seen { line: 0, column, is_visible: true, columns: 40, cells: &line }, Some(number as u64), at);
				if key == '\u{8}' { echo.erased(number as u64 + 1, at) } else { echo.typed(number as u64 + 1, &key.to_string(), at) }
				assert_eq!(echo.ahead(), None, "{line:?}");
				line[column] = key.to_string();
				column += 1;
				line.resize(line.len().max(column + 1), " ".into());
			}
		}
	}

	#[test]
	fn wide_text_written_over_stays() {
		// One letter of one column in the place of a character of two: all behind it moves by one.
		let wide = |text: &str| text.chars().flat_map(|text| if text > '\u{2e80}' { vec![text.to_string(), String::new()] } else { vec![text.to_string()] }).collect::<Vec<_>>();
		let mut echo = Echo::default();
		for (number, text, types) in [(0, "ab\u{4f60}\u{597d}cdef", "x"), (1, "abx\u{597d}cdef", "y"), (2, "abxycdef", "z"), (3, "abxyzdef", "w")] {
			echo.stepped(Seen { line: 0, column: 2 + number, is_visible: true, columns: 40, cells: &wide(text) }, Some(number as u64), number as u64 * 400);
			echo.typed(number as u64 + 1, types, number as u64 * 400);
			assert_eq!(echo.ahead(), None, "{text}");
		}
	}

	#[test]
	fn letters_written_over_in_one_picture_stay_over() {
		// Two letters typed at once onto the last two of a text, which one picture shows: what takes one back puts the other
		// there again, so nothing is shown of it ahead.
		let cells = |text: &str| text.chars().map(String::from).collect::<Vec<_>>();
		let mut echo = Echo::default();
		let seen = |echo: &mut Echo, text: &str, column, done, at| echo.stepped(Seen { line: 0, column, is_visible: true, columns: 40, cells: &cells(text) }, Some(done), at);
		seen(&mut echo, "abcd", 2, 0, 0);
		echo.typed(1, "x", 0);
		echo.typed(2, "y", 10);
		seen(&mut echo, "abxy", 4, 2, 400);
		echo.erased(3, 800);
		assert_eq!(echo.ahead(), None);
		seen(&mut echo, "abxd", 3, 3, 1_200);
		echo.typed(4, "z", 1_200);
		assert_eq!(echo.ahead(), None);
	}

	#[test]
	fn a_letter_another_device_takes_away_does_not_come_back() {
		let cells = |text: &str| text.chars().map(String::from).collect::<Vec<_>>();
		let mut echo = Echo::default();
		for (number, done, text, types) in [(0, Some(0), "$ ", "ab"), (1, Some(1), "$ ab", "cd"), (2, None, "$ abcd", "")] {
			echo.stepped(Seen { line: 0, column: text.len(), is_visible: true, columns: 40, cells: &cells(text) }, done, number * 400);
			echo.typed(number + 1, types, number * 400);
		}
		assert_eq!(echo.ahead().map(|ahead| ahead.text), Some("cd".into()));
		echo.stepped(Seen { line: 0, column: 5, is_visible: true, columns: 40, cells: &cells("$ abc") }, Some(2), 820);
		echo.typed(3, "e", 830);
		assert_eq!(echo.ahead(), None);
	}

	#[test]
	fn a_letter_typed_again_after_another_device_took_it_away_shows_once() {
		let cells = |text: &str| text.chars().map(String::from).collect::<Vec<_>>();
		let mut echo = Echo::default();
		echo.stepped(Seen { line: 0, column: 2, is_visible: true, columns: 40, cells: &cells("$ ") }, Some(0), 0);
		echo.typed(1, "ab", 0);
		let step = |echo: &mut Echo, at: u64, done: Option<u64>, text: &str| {
			echo.stepped(Seen { line: 0, column: text.len(), is_visible: true, columns: 40, cells: &cells(text) }, done, at);
			// As the user sees it: the picture, and what shows ahead on it.
			echo.ahead().map_or_else(|| text.to_owned(), |ahead| format!("{}{}", &text[..ahead.column.min(text.len())], ahead.text.trim_end()))
		};
		step(&mut echo, 400, Some(1), "$ ab");
		echo.typed(2, "cd", 410);
		assert_eq!(step(&mut echo, 800, None, "$ abcd"), "$ abcd");
		assert_eq!(step(&mut echo, 810, None, "$ abc"), "$ abc");
		assert_eq!(step(&mut echo, 820, Some(2), "$ abc"), "$ abc");
		echo.typed(3, "d", 830);
		assert_eq!(step(&mut echo, 1_230, None, "$ abcd"), "$ abcd");
		assert_eq!(step(&mut echo, 1_240, Some(3), "$ abcd"), "$ abcd");
	}

	#[test]
	fn another_screen_that_reads_the_same_is_asked_anew() {
		let line = ["$", " ", "a", "b"].map(String::from);
		let seen = |column| Seen { line: 0, column, is_visible: true, columns: 40, cells: &line[..column] };
		let mut echo = Echo::default();
		echo.stepped(seen(2), Some(0), 0);
		echo.typed(1, "ab", 0);
		echo.stepped(seen(4), Some(1), 400);
		echo.typed(2, "c", 410);
		assert!(echo.ahead().is_some());
		echo.changed();
		echo.stepped(seen(4), None, 420);
		assert_eq!(echo.ahead(), None);
		echo.stepped(seen(4), Some(2), 800);
		echo.typed(3, "s", 810);
		assert_eq!(echo.ahead(), None);
	}

	#[test]
	fn a_letter_taken_back_never_comes_back() {
		let mut far = Far::new(500, "> ");
		far.late_of("ab", 700);
		far.press('x');
		far.wait(100);
		far.press('\u{8}');
		// Nor with a picture of something else in the meantime, as a bell.
		far.tell(None);
		for _ in 0..90 {
			far.wait(10);
			assert_eq!(far.shown(), "> ab|");
		}
	}

	#[test]
	fn a_label_beside_the_text_stays() {
		let cells = |text: &str| text.chars().map(String::from).collect::<Vec<_>>();
		let mut echo = Echo::default();
		for (number, text, more) in [(0, "> ", ""), (1, "> ab", "")] {
			let line = cells(&format!("{text:<8}a label {more}"));
			echo.stepped(Seen { line: 0, column: text.len(), is_visible: true, columns: 40, cells: &line }, Some(number), number * 400);
			echo.typed(number + 1, if number == 0 { "ab" } else { "cde" }, number * 400);
		}
		// The letters end before it, and nothing of it is painted over.
		assert_eq!(echo.ahead(), Some(Ahead { line: 0, column: 4, text: "cde".into(), cursor: 7 }));
	}

	#[test]
	fn a_letter_taken_back_and_typed_anew_never_jumps() {
		let mut far = Far::new(500, "$ ");
		far.press('c');
		far.press('d');
		far.wait(600);
		for (key, shown) in [('a', "$ cda|"), ('\u{8}', "$ cd|"), ('s', "$ cds|"), (' ', "$ cds |"), ('x', "$ cds x|"), ('\u{8}', "$ cds |")] {
			far.press(key);
			far.wait(60);
			assert_eq!(far.shown(), shown);
		}
		far.wait(1_500);
		assert_eq!((far.shown().as_str(), far.echo.ahead()), ("$ cds |", None));
		// Letters that came back long ago are taken back at once as well, and the prompt never is.
		for shown in ["$ cds|", "$ cd|", "$ c|", "$ |"] {
			far.press('\u{8}');
			assert_eq!(far.shown(), shown);
		}
		far.press('\u{8}');
		assert_eq!(far.shown(), "$ |");
	}

	#[test]
	fn what_a_program_hides_never_shows() {
		// Also where it asks with the very words of the prompt before, at which letters showed.
		for prompt in ["Password: ", "$ "] {
			for pause in [30, 400] {
				let mut far = Far::new(500, "$ ");
				for key in "sudo".chars() {
					far.press(key);
					far.wait(300);
				}
				assert_eq!(far.shown(), "$ sudo|");
				far.prompt = prompt;
				far.press('\n');
				// Typed on right away, and after the prompt came.
				for letter in "secret".chars() {
					far.press(letter);
					far.shows = false;
					for _ in 0..pause / 10 {
						far.wait(10);
						assert!(["$ sudo|".to_owned(), format!("{prompt}|")].contains(&far.shown()), "{}", far.shown());
					}
				}
			}
		}
	}

	#[test]
	fn a_secret_read_without_a_word_or_after_a_new_opening_never_shows() {
		// Enter in the middle of the text, and the cursor stays there: the next letters are for a question nobody sees.
		let mut far = Far::new(500, "$ ");
		far.late_of("sudo", 700);
		for key in "\u{2}\u{2}".chars() {
			far.press(key);
			far.wait(700);
		}
		for key in "ab".chars() {
			far.press(key);
			far.wait(700);
		}
		assert_eq!(far.shown(), "$ suab|do");
		far.shows = false;
		far.echo.other(far.pressed + 1, far.now);
		far.pressed += 1;
		far.tell(Some(far.pressed));
		for letter in "hunter2".chars() {
			far.press(letter);
			far.wait(120);
			assert_eq!(far.echo.ahead(), None);
		}
		// The view is opened anew, at the prompt where letters showed before.
		let cells = |text: &str| text.chars().map(String::from).collect::<Vec<_>>();
		let (empty, full) = (cells("$ "), cells("$ ls"));
		let mut echo = Echo::default();
		echo.stepped(Seen { line: 0, column: 2, is_visible: true, columns: 40, cells: &empty }, Some(0), 0);
		echo.typed(1, "ls", 0);
		echo.stepped(Seen { line: 0, column: 4, is_visible: true, columns: 40, cells: &full }, Some(1), 400);
		echo.typed(2, "x", 410);
		assert!(echo.ahead().is_some());
		echo.clear();
		echo.stepped(Seen { line: 1, column: 2, is_visible: true, columns: 40, cells: &empty }, Some(0), 800);
		echo.typed(1, "hunter2", 810);
		assert_eq!(echo.ahead(), None);
	}

	#[test]
	fn a_password_asked_for_after_one_key_never_shows() {
		for question in ["\nPassword: ", " Password: ", ""] {
			// Typed after the question came, or ahead of it.
			for pause in [1_200, 30] {
				let mut far = Far::new(500, "Go on? ");
				far.asks = Some(('y', question));
				far.press('y');
				far.wait(pause);
				for letter in "hunter2".chars() {
					far.press(letter);
					for _ in 0..20 {
						far.wait(10);
						assert_eq!(far.echo.ahead(), None, "{question:?} {pause}");
					}
				}
			}
		}
	}

	#[test]
	fn a_password_shown_as_marks_never_shows() {
		for (mask, secret) in [('*', "**ab*c"), ('x', "xxabxc"), ('\u{b7}', "\u{b7}\u{b7}ab")] {
			let mut far = Far::new(500, "Password: ");
			far.mask = Some(mask);
			for letter in secret.chars() {
				far.press(letter);
				for _ in 0..70 {
					far.wait(10);
					assert_eq!(far.echo.ahead(), None, "{secret}");
				}
			}
		}
	}

	#[test]
	fn a_question_after_letters_that_showed_ends_it() {
		for question in ["\nPassword: ", " Password: "] {
			let mut far = Far::new(500, "Go on? ");
			far.asks = Some(('s', question));
			for letter in "yes".chars() {
				far.press(letter);
				far.wait(150);
			}
			far.wait(1_000);
			for letter in "hunter2".chars() {
				far.press(letter);
				far.wait(150);
				assert_eq!(far.echo.ahead(), None, "{question:?}");
			}
		}
	}

	#[test]
	fn a_program_that_does_something_else_with_letters_has_the_last_word() {
		let mut far = Far::new(300, "> ");
		assert_eq!(far.late_of("am", 500), 2);
		far.press('b');
		assert_eq!(far.shown(), "> amb|");
		far.mask = Some('*');
		far.wait(600);
		assert_eq!((far.shown().as_str(), far.echo.ahead()), ("> am*|", None));
		// From then on it is asked anew, and where it was known to show them as well.
		far.press('c');
		assert_eq!(far.shown(), "> am*|");
		// In the middle of a text, or without a cursor, nothing shows ahead.
		let cells = |text: &str| text.chars().map(String::from).collect::<Vec<_>>();
		let (empty, full) = (cells("> "), cells("> no way"));
		let mut echo = Echo::default();
		echo.stepped(Seen { line: 7, column: 2, is_visible: true, columns: 40, cells: &empty }, Some(0), 0);
		echo.typed(1, "no way", 0);
		echo.stepped(Seen { line: 7, column: 8, is_visible: true, columns: 40, cells: &full }, Some(1), 400);
		echo.typed(2, "!", 410);
		assert_eq!(echo.ahead(), Some(Ahead { line: 7, column: 8, text: "!".into(), cursor: 9 }));
		echo.stepped(Seen { line: 7, column: 4, is_visible: true, columns: 40, cells: &full }, Some(2), 800);
		echo.typed(3, "x", 810);
		assert_eq!(echo.ahead(), None);
		echo.stepped(Seen { line: 7, column: 8, is_visible: false, columns: 40, cells: &full }, Some(3), 1_200);
		echo.typed(4, "x", 1_210);
		assert_eq!(echo.ahead(), None);
	}

	#[test]
	fn a_computer_that_numbers_nothing_shows_what_it_shows() {
		let cells = ["$".to_owned(), " ".to_owned()];
		let mut echo = Echo::default();
		for number in 1..9 {
			echo.stepped(Seen { line: 0, column: 2, is_visible: true, columns: 40, cells: &cells }, None, number * 400);
			echo.typed(number, "ls", number * 400 + 10);
		}
		assert!(echo.ahead().is_none() && !echo.is_waiting());
	}

	#[test]
	fn a_key_the_program_takes_without_a_word_shows_for_a_moment_only() {
		let mut far = Far::new(500, "> ");
		for key in "hey".chars() {
			far.press(key);
			far.wait(600);
		}
		far.shows = false;
		far.press('q');
		assert_eq!(far.shown(), "> heyq|");
		// While it is on its way it stays, for a while.
		far.echo.expire(far.now + 7_000);
		assert_eq!(far.shown(), "> heyq|");
		let mut hanging = Far::new(500, "> ");
		hanging.late_of("hey", 700);
		hanging.press('q');
		hanging.echo.expire(hanging.now + 9_000);
		assert_eq!((hanging.shown().as_str(), hanging.echo.is_waiting()), ("> hey|", true));
		far.wait(9_000);
		far.echo.expire(far.now);
		assert_eq!((far.shown().as_str(), far.echo.is_waiting()), ("> hey|", false));
		// What it shows from then on, only the screen tells again.
		far.press('q');
		assert_eq!(far.shown(), "> hey|");
	}

	#[test]
	fn a_line_that_is_near_needs_no_guesses() {
		let mut far = Far::new(8, "$ ");
		for key in "make".chars() {
			far.press(key);
			far.wait(120);
			far.press(key);
			assert!(far.echo.ahead().is_none());
			far.wait(120);
		}
	}
}
