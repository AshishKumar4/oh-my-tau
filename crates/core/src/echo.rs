//! What the user types, shown at the cursor before the computer's answer has it: on a line far away a letter would
//! otherwise come half a second after its key.
//!
//! It guesses only what is plain: letters typed at the end of a line, and taking them back. A guess shows only while the
//! program is known to show letters right here: it showed two different ones as they were typed, one after the other, and
//! the cursor has been nowhere else since. One letter is no proof, since a program can take a single key and then ask for
//! a password; nor is the same one twice, which can be what it shows for every letter of one. Any other key, another
//! place of the cursor or a lost connection ends it. The screen has the last word: a guess it shows is done, and one it
//! shows otherwise takes all of them with it.

use std::collections::VecDeque;

/// How long a guess stays that the screen neither shows nor contradicts, while the program is known to show letters.
const PATIENCE_MS: u64 = 8_000;
/// On a line faster than this the letter itself is there as soon as a guess would be.
const WORTH_MS: u64 = 40;

/// The cursor as the computer told it last, on a line by its number, and what each column of that line shows.
#[derive(Debug, Clone, Copy)]
pub struct Seen<'a> {
	pub line: i64,
	pub column: usize,
	pub is_visible: bool,
	pub columns: usize,
	/// The text of each column of the line asked for; what is missing is blank. What the program conceals is not told as
	/// it is: whoever asks gives something no key types for it.
	pub cells: &'a [String],
}

impl Seen<'_> {
	fn at(&self, column: usize) -> &str {
		self.cells.get(column).map_or(" ", |text| if text.is_empty() { " " } else { text })
	}
}

/// What shows before the computer said so: `text` from `column` of `line` on, and the cursor in that line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ahead {
	pub line: i64,
	pub column: usize,
	pub text: String,
	pub cursor: usize,
}

#[derive(Debug)]
struct Guess {
	text: char,
	/// What stood here in turn since the screen was told last: it can still show one of them.
	before: Vec<char>,
	/// It was taken back: the column is blank again, and the cursor in or before it.
	is_erased: bool,
	at: u64,
}

/// The guesses of one screen, all in one line. It keeps no clock: each call comes with the time.
#[derive(Debug, Default)]
pub struct Echo {
	line: i64,
	/// The column of the first guess; the others follow it.
	start: usize,
	guesses: VecDeque<Guess>,
	cursor: usize,
	/// The first column typed into since a key whose effect is not known: before it may be a prompt.
	from: Option<usize>,
	/// The program is known to show letters where the cursor is.
	is_trusted: bool,
	/// The guesses show: that was known as they were made, or since. They stay so when a key ends it, as Enter does for
	/// what comes after it.
	is_showing: bool,
	/// A letter or digit it showed as typed since that was last unknown.
	proof: Option<char>,
	/// When a key went out last whose effect is not known: where the cursor is then, only the screen tells.
	blind: Option<u64>,
	/// The round trip, as the guesses that came true measured it.
	round_trip: Option<u64>,
}

impl Echo {
	/// The line whose cells `typed`, `erased` and `stepped` are to see: that of the guesses, else the cursor's.
	pub fn line(&self) -> Option<i64> {
		(!self.guesses.is_empty()).then_some(self.line)
	}

	/// `text` was typed.
	pub fn typed(&mut self, text: &str, seen: Seen<'_>, now: u64) {
		for letter in text.chars() {
			if !self.guess(letter, seen, now) {
				return self.other(now);
			}
		}
	}

	/// The first guess stands at the cursor.
	fn begin(&mut self, seen: Seen<'_>) {
		if self.guesses.is_empty() {
			(self.line, self.start, self.cursor) = (seen.line, seen.column, seen.column);
			self.is_showing = self.is_trusted;
		}
	}

	fn guess(&mut self, letter: char, seen: Seen<'_>, now: u64) -> bool {
		if self.blind.is_some() || !seen.is_visible || !is_plain(letter) {
			return false;
		}
		self.begin(seen);
		// At the end of a line alone: elsewhere a program inserts, overwrites or completes. The last column wraps.
		let own = self.start + self.guesses.len();
		if self.cursor + 1 >= seen.columns || (self.cursor.max(own)..seen.columns).any(|column| seen.at(column) != " ") {
			return false;
		}
		self.from.get_or_insert(self.cursor);
		match self.guesses.get_mut(self.cursor - self.start) {
			Some(guess) => {
				guess.before.push(guess.text);
				(guess.text, guess.is_erased, guess.at) = (letter, false, now);
			}
			None => self.guesses.push_back(Guess { text: letter, before: vec![' '], is_erased: false, at: now }),
		}
		self.cursor += 1;
		true
	}

	/// The key that takes back the letter before the cursor.
	pub fn erased(&mut self, seen: Seen<'_>, now: u64) {
		self.begin(seen);
		let is_own = self.from.is_some_and(|from| self.cursor > from);
		if self.blind.is_some() || !seen.is_visible || !is_own {
			return self.other(now);
		}
		self.cursor -= 1;
		if self.cursor < self.start {
			let Some(shown) = seen.at(self.cursor).chars().next().filter(|_| seen.line == self.line) else { return self.other(now) };
			self.start = self.cursor;
			self.guesses.push_front(Guess { text: ' ', before: vec![shown], is_erased: true, at: now });
			return;
		}
		if let Some(guess) = self.guesses.get_mut(self.cursor - self.start) {
			guess.before.push(guess.text);
			(guess.text, guess.is_erased, guess.at) = (' ', true, now);
		}
	}

	/// Something else went to the program: what it does with the cursor, and with letters from then on, is not known.
	pub fn other(&mut self, now: u64) {
		self.blind = Some(now);
		self.distrust();
	}

	fn distrust(&mut self) {
		self.is_trusted = false;
		self.proof = None;
		self.from = None;
	}

	/// The computer told of the screen: `seen` has the cells of [`Echo::line`].
	pub fn stepped(&mut self, seen: Seen<'_>, now: u64) {
		self.settle(seen, now);
		// The step can have the effect of a key once a round trip passed since it.
		if let Some(at) = self.blind
			&& (self.guesses.is_empty() || seen.line != self.line)
			&& now >= at + self.round_trip.unwrap_or(0) * 9 / 10
		{
			self.blind = None;
			self.guesses.clear();
		}
	}

	fn settle(&mut self, seen: Seen<'_>, now: u64) {
		while let Some(guess) = self.guesses.front() {
			let shown = seen.at(self.start);
			let is_past = seen.line != self.line || seen.column > self.start;
			let is_right = shown.chars().eq([guess.text]);
			if guess.is_erased {
				// Blank may also be from before the letter came: it counts once the key had its round trip.
				if is_right && !is_past && now >= guess.at + self.round_trip.unwrap_or(0) * 9 / 10 {
					self.guesses.clear();
				}
				break;
			}
			if is_right && is_past {
				let took = now.saturating_sub(guess.at);
				self.round_trip = Some(self.round_trip.map_or(took, |known| if took < known { took } else { known + (took - known) / 8 }));
				// A mark or a blank can stand for any letter of a password.
				if guess.text.is_alphanumeric() && self.blind.is_none() {
					self.is_trusted |= self.proof.is_some_and(|other| other != guess.text);
					self.proof.get_or_insert(guess.text);
					self.is_showing |= self.is_trusted;
				}
				self.guesses.pop_front();
				self.start += 1;
				continue;
			}
			if seen.line != self.line || (is_past && !shown.chars().next().is_some_and(|shown| guess.before.contains(&shown))) {
				self.guesses.clear();
				self.distrust();
			}
			break;
		}
		self.expire(now);
		// The cursor went where no letter took it: the program is at something else, such as the next question.
		let is_here = seen.is_visible && seen.line == self.line && if self.guesses.is_empty() { seen.column == self.cursor } else { (self.start..=self.start + self.guesses.len()).contains(&seen.column) };
		if !is_here {
			self.guesses.clear();
			self.distrust();
		}
	}

	/// Lets go of guesses the screen neither showed nor contradicted in time: to be asked while there are any, since a
	/// program that does nothing for a key tells nothing of it either.
	pub fn expire(&mut self, now: u64) {
		let patience = if self.is_showing { PATIENCE_MS } else { self.round_trip.unwrap_or(0) * 2 + 1_000 };
		if self.guesses.front().is_some_and(|guess| now > guess.at + patience) {
			self.guesses.clear();
			self.distrust();
		}
	}

	/// What shows ahead of the screen at `now`; none while nothing does.
	pub fn ahead(&self, now: u64) -> Option<Ahead> {
		let first = self.guesses.front()?;
		let is_worth = self.round_trip.is_some_and(|took| took >= WORTH_MS);
		if !self.is_showing || !is_worth || now > first.at + PATIENCE_MS {
			return None;
		}
		Some(Ahead { line: self.line, column: self.start, text: self.guesses.iter().map(|guess| guess.text).collect(), cursor: self.cursor })
	}

	/// The screen is another one now, of another size or pane, or the connection is lost: nothing known of it holds.
	pub fn clear(&mut self) {
		*self = Self { round_trip: self.round_trip, ..Self::default() };
	}
}

/// A letter that takes one column everywhere: Latin, with its signs and accents.
fn is_plain(letter: char) -> bool {
	matches!(letter, ' '..='~' | '\u{a1}'..='\u{ac}' | '\u{ae}'..='\u{2ff}')
}

#[cfg(test)]
mod tests {
	use super::*;

	/// A program at the far end of a line: what it gets and what it shows each take `trip / 2` ms.
	struct Far {
		echo: Echo,
		trip: u64,
		now: u64,
		/// The screen at the far end, and the ones on their way here with when each arrives.
		there: (i64, usize, Vec<String>),
		coming: VecDeque<(u64, (i64, usize, Vec<String>))>,
		here: (i64, usize, Vec<String>),
		/// Keys on their way there.
		going: VecDeque<(u64, char)>,
		shows: bool,
		/// It shows this for every letter.
		mask: Option<char>,
		/// After this one key it asks for a password so, and hides what is typed.
		asks: Option<(char, &'static str)>,
	}

	impl Far {
		fn new(trip: u64, prompt: &str) -> Far {
			let screen = (0, prompt.len(), prompt.chars().map(String::from).collect::<Vec<_>>());
			Far { echo: Echo::default(), trip, now: 0, there: screen.clone(), coming: VecDeque::new(), here: screen, going: VecDeque::new(), shows: true, mask: None, asks: None }
		}

		fn seen<'a>(cells: &'a [String], here: &(i64, usize, Vec<String>)) -> Seen<'a> {
			Seen { line: here.0, column: here.1, is_visible: true, columns: 40, cells }
		}

		/// A key: a letter, `\n` for Enter, `\u{8}` for the key that takes back.
		fn press(&mut self, key: char) {
			let here = self.here.clone();
			let seen = Self::seen(&here.2, &here);
			match key {
				'\n' => self.echo.other(self.now),
				'\u{8}' => self.echo.erased(seen, self.now),
				letter => self.echo.typed(&letter.to_string(), seen, self.now),
			}
			self.going.push_back((self.now + self.trip / 2, key));
		}

		/// `ms` pass.
		fn wait(&mut self, ms: u64) {
			for _ in 0..ms {
				self.now += 1;
				while self.going.front().is_some_and(|(at, _)| *at <= self.now) {
					let (_, key) = self.going.pop_front().unwrap();
					match key {
						'\n' => self.there = (self.there.0 + 1, 2, vec!["$".into(), " ".into()]),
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
								self.coming.push_back((self.now + self.trip / 2, self.there.clone()));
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
					self.coming.push_back((self.now + self.trip / 2, self.there.clone()));
				}
				while self.coming.front().is_some_and(|(at, _)| *at <= self.now) {
					self.here = self.coming.pop_front().unwrap().1;
					let here = self.here.clone();
					// The cells are those of the line of the guesses, which here only the cursor's line has.
					let cells = if self.echo.line().is_none_or(|line| line == here.0) { here.2.clone() } else { Vec::new() };
					self.echo.stepped(Self::seen(&cells, &here), self.now);
				}
			}
		}

		/// The line of the cursor as the user sees it, with the cursor as `|`.
		fn shown(&self) -> String {
			let mut cells = self.here.2.clone();
			let mut cursor = self.here.1;
			if let Some(ahead) = self.echo.ahead(self.now) {
				assert_eq!(ahead.line, self.here.0);
				for (index, letter) in ahead.text.chars().enumerate() {
					let column = ahead.column + index;
					cells.resize(cells.len().max(column + 1), " ".into());
					cells[column] = letter.to_string();
				}
				cursor = ahead.cursor;
			}
			let text = cells.concat();
			format!("{}|{}", &text[..cursor], text[cursor..].trim_end())
		}
	}

	#[test]
	fn letters_show_at_once_after_two_came_back() {
		let mut far = Far::new(500, "$ ");
		far.press('g');
		far.wait(100);
		far.press('i');
		far.wait(410);
		assert_eq!(far.shown(), "$ g|", "one letter tells nothing yet");
		far.wait(100);
		for letter in "t stat".chars() {
			far.press(letter);
			far.wait(40);
		}
		assert_eq!(far.shown(), "$ git stat|");
		// Each comes true in its turn, and nothing jumps meanwhile.
		for _ in 0..70 {
			far.wait(10);
			assert_eq!(far.shown(), "$ git stat|");
		}
		assert!(far.echo.ahead(far.now).is_none() && far.here.2.concat() == "$ git stat");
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
		assert_eq!((far.shown().as_str(), far.echo.ahead(far.now)), ("$ cds |", None));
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
		far.press('\n');
		// Typed on right away, and after the prompt came.
		for (at, letter) in "secret".chars().enumerate() {
			far.press(letter);
			far.shows = false;
			far.wait(if at < 3 { 30 } else { 400 });
			assert!(!far.shown().contains('s') || far.shown().starts_with("$ sudo"), "{}", far.shown());
			assert!(!far.shown().contains('e') && !far.shown().contains('c'), "{}", far.shown());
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
						assert_eq!(far.echo.ahead(far.now), None, "{question:?} {pause}");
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
					assert_eq!(far.echo.ahead(far.now), None, "{secret}");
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
				assert_eq!(far.echo.ahead(far.now), None, "{question:?}");
			}
		}
	}

	#[test]
	fn a_program_that_does_something_else_with_letters_has_the_last_word() {
		let cells = |text: &str| text.chars().map(String::from).collect::<Vec<_>>();
		let seen = |column, cells| Seen { line: 7, column, is_visible: true, columns: 40, cells };
		let mut echo = Echo::default();
		let (empty, one, stars) = (cells("> "), cells("> am"), cells("> am*"));
		echo.typed("am", seen(2, &empty), 0);
		echo.stepped(seen(4, &one), 300);
		echo.typed("bc", seen(4, &one), 310);
		assert_eq!(echo.ahead(320), Some(Ahead { line: 7, column: 4, text: "bc".into(), cursor: 6 }));
		echo.stepped(seen(5, &stars), 620);
		assert_eq!(echo.ahead(620), None, "it shows a star for the letter");
		// Nor does a letter still on its way show once the cursor went back for something else.
		echo.stepped(seen(5, &stars), 1_000);
		echo.typed("no", seen(5, &stars), 1_010);
		echo.stepped(seen(0, &[]), 1_400);
		assert_eq!((echo.ahead(1_400), echo.line()), (None, None));
		// In the middle of a line, or without a cursor, nothing is guessed.
		echo.stepped(seen(5, &stars), 2_000);
		echo.typed("x", seen(2, &stars), 2_010);
		echo.typed("x", Seen { is_visible: false, ..seen(5, &stars) }, 2_020);
		assert_eq!(echo.line(), None);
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
		far.now += 9_000;
		far.echo.expire(far.now);
		assert_eq!((far.shown().as_str(), far.echo.line()), ("> hey|", None));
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
			assert!(far.echo.ahead(far.now).is_none());
			far.wait(120);
		}
	}
}
