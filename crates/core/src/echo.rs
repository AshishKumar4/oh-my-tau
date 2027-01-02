//! What the user types, shown at the cursor before the computer's answer has it: on a line far away a letter would
//! otherwise come half a second after its key.
//!
//! Each input has a number, and the computer says with a picture which one it is complete up to: it holds all that
//! input did, and nothing of what came after it. What is still on its way is typed onto that picture, from its cursor,
//! and anew onto each such picture, however late or uneven the line brings them. No time is guessed from.
//!
//! It types only what is plain: letters at the end of a text, and taking them back. They show only where the program is
//! known to show letters: it showed two different ones as they were typed, one after the other, and the cursor went
//! nowhere else since, or is at a prompt where it did so before. One letter is no proof, since a program can take a
//! single key and then ask for a password; nor is the same one twice, which can be what it shows for every letter of one.

use std::collections::VecDeque;

/// How long the program may take to show a letter, beyond the round trip, before it is known to do something else with it.
const PATIENCE_MS: u64 = 1_000;
/// On a line where the answer is there faster than this, the letter itself is as soon as one shown ahead would be. The
/// answer comes some 50 ms after the letter: the computer waits that long for the program.
const WORTH_MS: u64 = 100;
/// Prompts kept of one program.
const PROMPTS: usize = 16;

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
	/// The first column they changed, and what each column shows from there on.
	low: usize,
	text: Vec<char>,
	cursor: usize,
}

impl Place {
	fn of(seen: Seen<'_>) -> Self {
		Self { line: seen.line, column: seen.column, columns: seen.columns, cells: seen.cells.to_vec() }
	}

	fn at(&self, column: usize) -> &str {
		self.cells.get(column).map_or(" ", |text| if text.is_empty() { " " } else { text })
	}

	/// The line before `column`, as it reads.
	fn before(&self, column: usize) -> String {
		(0..column).map(|column| self.at(column)).collect()
	}

	/// Types `keys` at the cursor; those before column `from` are not the user's to take back.
	fn typed(&self, keys: impl Iterator<Item = Key>, from: usize) -> Typed {
		let mut typed = Typed { count: 0, low: self.column, text: Vec::new(), cursor: self.column };
		for key in keys {
			let is_blank = |column: usize| column.checked_sub(typed.low).and_then(|index| typed.text.get(index)).map_or_else(|| self.at(column) == " ", |text| *text == ' ');
			// At the end of a text alone: in one, a program inserts or overwrites. What stands further off, as the edge of a
			// box or a hint in it, stays there. The last column wraps.
			if typed.cursor + 1 >= self.columns || !is_blank(typed.cursor) || !is_blank(typed.cursor + 1) {
				break;
			}
			match key {
				Key::Letter(letter) => {
					let index = typed.cursor - typed.low;
					if index < typed.text.len() { typed.text[index] = letter } else { typed.text.push(letter) }
					typed.cursor += 1;
				}
				Key::Erase if typed.cursor > from => {
					typed.cursor -= 1;
					if typed.cursor < typed.low {
						typed.low = typed.cursor;
						typed.text.insert(0, ' ');
					} else {
						typed.text[typed.cursor - typed.low] = ' ';
					}
				}
				Key::Erase | Key::Other => break,
			}
			typed.count += 1;
		}
		typed
	}

	/// Whether `next` is this line with `typed` in it, and the cursor behind it. It may stand elsewhere on the screen.
	fn becomes(&self, next: &Self, typed: &Typed) -> bool {
		next.column == typed.cursor
			&& (0..typed.low).all(|column| self.at(column) == next.at(column))
			&& typed.text.iter().enumerate().all(|(index, text)| next.at(typed.low + index).chars().eq([*text]))
	}
}

/// What was typed in one screen. It keeps no clock: each call comes with the time.
#[derive(Debug, Default)]
pub struct Echo {
	/// The newest input the computer said a picture holds; none before it ever said so, as one that knows no numbers.
	done: Option<u64>,
	/// The cursor's line in the newest picture complete up to an input; none while there is no cursor.
	place: Option<Place>,
	/// Another picture came since, whose cursor went where none of this took it.
	is_elsewhere: bool,
	/// What no complete picture showed yet, in the order it was typed.
	inputs: VecDeque<Input>,
	/// The column the user's own letters begin at: before it may be a prompt.
	from: Option<usize>,
	/// The program is known to show letters where the cursor is.
	is_trusted: bool,
	/// A letter or digit it showed as typed since that was last unknown.
	proof: Option<char>,
	/// What stood before the cursor where the program showed letters: it does so there again.
	prompts: VecDeque<String>,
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
		let count = self.inputs.iter().take_while(|input| input.number <= known).count();
		self.is_elsewhere = false;
		let (Some(place), Some(next)) = (self.place.take(), next.clone()) else {
			self.inputs.drain(..count);
			return self.arrive(next, 0);
		};
		let keys = || self.inputs.iter().take(count).map(|input| input.key);
		let from = self.from.unwrap_or(place.column);
		// The most of them the line shows: a busy program may not have come to the last ones yet.
		let shown = (0..=count).rev().find(|count| {
			let typed = place.typed(keys().take(*count), from);
			typed.count == *count && place.becomes(&next, &typed)
		});
		let Some(shown) = shown else {
			// Something else came of it: another line, a prompt, a mark for each letter.
			let letters = keys().rev().take_while(|key| matches!(key, Key::Letter(_))).collect::<Vec<_>>();
			let is_own = letters.len() <= next.column
				&& letters.iter().enumerate().all(|(index, key)| matches!(key, Key::Letter(letter) if next.at(next.column - 1 - index).chars().eq([*letter])));
			// Nothing but letters went, where they were known to show: it is no such place, or not any more.
			if letters.len() == count && count > 0 && !is_own { self.forget(&place) }
			let own = if is_own { letters.len() } else { 0 };
			self.inputs.drain(..count);
			return self.arrive(Some(next), own);
		};
		let mut keys = self.inputs.drain(..shown).collect::<Vec<_>>().into_iter().peekable();
		if let Some(first) = keys.peek() {
			let took = now.saturating_sub(first.at);
			self.round_trip = Some(self.round_trip.map_or(took, |known| if took < known { took } else { known + (took - known) / 8 }));
			self.from.get_or_insert(place.column);
		}
		// A mark or a blank can stand for any letter of a password.
		for letter in keys.filter_map(|input| if let Key::Letter(letter) = input.key { letter.is_alphanumeric().then_some(letter) } else { None }) {
			self.is_trusted |= self.proof.is_some_and(|other| other != letter);
			self.proof.get_or_insert(letter);
		}
		if self.is_trusted { self.learn(&next) }
		self.place = Some(next);
		self.expire(now);
	}

	/// A picture came that may hold some of what is on its way.
	fn passed(&mut self, next: Option<Place>) {
		let Some(place) = &mut self.place else { return };
		let typed = place.typed(self.inputs.iter().map(|input| input.key), self.from.unwrap_or(place.column));
		let (low, high) = (typed.low.min(place.column), (typed.low + typed.text.len()).max(place.column));
		match next.filter(|next| (low..=high).contains(&next.column) && (0..low).all(|column| place.at(column) == next.at(column))) {
			Some(next) => (place.line, self.is_elsewhere) = (next.line, false),
			None => self.is_elsewhere = true,
		}
	}

	/// The cursor is somewhere else, behind `own` letters typed there: what the program does with letters is known only
	/// of a prompt it was at before.
	fn arrive(&mut self, place: Option<Place>, own: usize) {
		(self.is_trusted, self.proof, self.from) = (false, None, None);
		if let Some(place) = &place {
			let from = place.column - own;
			if self.prompts.contains(&place.before(from)) { (self.is_trusted, self.from) = (true, Some(from)) }
		}
		self.place = place;
	}

	/// Letters show behind what stands before the first of them.
	fn learn(&mut self, place: &Place) {
		let Some(prompt) = self.from.map(|from| place.before(from)).filter(|prompt| !prompt.trim().is_empty()) else { return };
		if self.prompts.contains(&prompt) { return }
		if self.prompts.len() == PROMPTS { self.prompts.pop_front(); }
		self.prompts.push_back(prompt);
	}

	fn forget(&mut self, place: &Place) {
		let prompt = place.before(self.from.unwrap_or(place.column));
		self.prompts.retain(|known| *known != prompt);
	}

	/// Lets go of letters the program had and never showed: to be asked while some wait, since a program that does
	/// nothing for a key tells nothing of it either. What did not reach it yet stays, however long the line takes.
	pub fn expire(&mut self, now: u64) {
		let (Some(done), Some(first)) = (self.done, self.inputs.front()) else { return };
		if first.number > done || now <= first.at + self.round_trip.unwrap_or(0) + PATIENCE_MS { return }
		self.inputs.retain(|input| input.number > done);
		if let Some(place) = self.place.take() {
			self.forget(&place);
			self.arrive(Some(place), 0);
		}
	}

	/// What shows ahead of the screen; none while nothing does.
	pub fn ahead(&self) -> Option<Ahead> {
		let place = self.place.as_ref().filter(|_| self.is_trusted && !self.is_elsewhere && self.round_trip.is_some_and(|took| took >= WORTH_MS))?;
		let typed = place.typed(self.inputs.iter().map(|input| input.key), self.from.unwrap_or(place.column));
		(typed.count > 0).then(|| Ahead { line: place.line, column: typed.low, text: typed.text.iter().collect(), cursor: typed.cursor })
	}

	/// The view was opened anew, on the same program: what was on its way is not known to have arrived.
	pub fn clear(&mut self) {
		*self = Self { round_trip: self.round_trip, prompts: std::mem::take(&mut self.prompts), ..Self::default() };
	}
}

/// A letter that takes one column everywhere: Latin, with its signs and accents.
fn is_plain(letter: char) -> bool {
	matches!(letter, ' '..='~' | '\u{a1}'..='\u{ac}' | '\u{ae}'..='\u{2ff}')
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
				shows: true,
				mask: None,
				asks: None,
			};
			far.show(Some(0));
			far
		}

		fn show(&mut self, done: Option<u64>) {
			let (line, column, mut cells) = self.here.clone();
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

		/// A key: a letter, `\n` for Enter, `\u{8}` for the key that takes back.
		fn press(&mut self, key: char) {
			self.pressed += 1;
			match key {
				'\n' => self.echo.other(self.pressed, self.now),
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
							self.there.2.pop();
							self.there.1 -= 1;
						}
						letter => {
							self.there.2.push(self.mask.unwrap_or(letter).to_string());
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
				let is_late = self.shown() != format!("{typed}|");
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
	fn whoever_types_on_sees_it_at_once_also_in_a_box_with_a_hint_and_on_an_uneven_line() {
		for (trip, late) in [(320, &[0][..]), (700, &[0]), (320, &[0, 700, 0, 0, 90, 1_300, 0, 0, 0, 40, 200, 0])] {
			for hint in ["", "a hint at the right"] {
				for every in [60, 120, 200, 400] {
					let mut far = Far::new(trip, "> ");
					(far.hint, far.late) = (hint, late);
					let first = far.late_of("please check the status of the tests", every);
					let most = (2 * trip + 2 * ANSWER + 2 * late.iter().max().unwrap()) / every + 2;
					assert!(first as u64 <= most, "{trip} {late:?} {hint:?} {every}: {first} late");
					// The program is known by then: what is typed at its prompt again shows from the first letter.
					far.wait(5_000);
					far.press('\n');
					far.wait(5_000);
					assert_eq!(far.late_of("and then go on", every), 0, "{trip} {late:?} {hint:?} {every}");
				}
			}
		}
	}

	#[test]
	fn a_line_that_moves_on_the_screen_keeps_what_was_typed() {
		let mut far = Far::new(500, "> ");
		assert!(far.late_of("go", 700) == 2);
		for (at, letter) in "on with it".chars().enumerate() {
			far.press(letter);
			// What the program writes above moves its box down while the user types.
			if at % 3 == 1 { far.there.0 += 1; far.tell(None); }
			far.wait(130);
			assert!(far.shown().starts_with(&format!("> go{}", &"on with it"[..=at])), "{}", far.shown());
		}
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
		let mut far = Far::new(500, "$ ");
		for key in "sudo".chars() {
			far.press(key);
			far.wait(300);
		}
		assert_eq!(far.shown(), "$ sudo|");
		far.prompt = "Password: ";
		far.press('\n');
		// Typed on right away, and after the prompt came.
		for (at, letter) in "secret".chars().enumerate() {
			far.press(letter);
			far.shows = false;
			far.wait(if at < 3 { 30 } else { 400 });
			assert!(["$ sudo|", "Password: |"].contains(&far.shown().as_str()), "{}", far.shown());
		}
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
		// While it is on its way it stays, however long the line takes.
		far.echo.expire(far.now + 20_000);
		assert_eq!(far.shown(), "> heyq|");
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
