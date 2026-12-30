//! omp's own terminal themes, as the tints the apps draw with. `data/themes.json` is what the iPhone app's
//! `scripts/themes.ts` writes from the themes of the fork.

use std::sync::LazyLock;

/// The colors of a theme, in the order the file writes them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(usize)]
pub enum Tint {
	Page,
	Card,
	Raised,
	Line,
	Ink,
	Quiet,
	Faint,
	Accent,
	Good,
	Bad,
	Warning,
	Green,
	Blue,
	Cyan,
	Yellow,
	Magenta,
	Green2,
	Blue2,
	Cyan2,
	Yellow2,
	Magenta2,
	Heading,
	Link,
	Code,
	Added,
	Removed,
	Keyword,
	String,
	Number,
	Type,
	Function,
	Variable,
	Comment,
	Punctuation,
	Think,
	Thought,
}

impl Tint {
	pub const ALL: [Tint; 36] = [
		Tint::Page,
		Tint::Card,
		Tint::Raised,
		Tint::Line,
		Tint::Ink,
		Tint::Quiet,
		Tint::Faint,
		Tint::Accent,
		Tint::Good,
		Tint::Bad,
		Tint::Warning,
		Tint::Green,
		Tint::Blue,
		Tint::Cyan,
		Tint::Yellow,
		Tint::Magenta,
		Tint::Green2,
		Tint::Blue2,
		Tint::Cyan2,
		Tint::Yellow2,
		Tint::Magenta2,
		Tint::Heading,
		Tint::Link,
		Tint::Code,
		Tint::Added,
		Tint::Removed,
		Tint::Keyword,
		Tint::String,
		Tint::Number,
		Tint::Type,
		Tint::Function,
		Tint::Variable,
		Tint::Comment,
		Tint::Punctuation,
		Tint::Think,
		Tint::Thought,
	];

	/// Its name in the style sheet: `magenta2`.
	pub fn name(self) -> String {
		format!("{self:?}").to_lowercase()
	}
}

/// 0xRRGGBB.
pub type Rgb = u32;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Theme {
	pub name: String,
	pub is_dark: bool,
	colors: Vec<Rgb>,
}

impl Theme {
	pub fn get(&self, tint: Tint) -> Rgb {
		self.colors[tint as usize]
	}

	/// `dark-tokyo-night` is Tokyo Night.
	pub fn title(&self) -> String {
		let words: Vec<String> = self
			.name
			.split('-')
			.filter(|word| (*word != "dark" && *word != "light") || self.name.len() < 6)
			.map(|word| {
				let mut chars = word.chars();
				chars.next().map(|first| first.to_uppercase().chain(chars).collect()).unwrap_or_default()
			})
			.collect();
		words.join(" ")
	}

	pub fn all() -> &'static [Theme] {
		&THEMES
	}

	pub fn named(name: &str) -> Option<&'static Theme> {
		THEMES.iter().find(|theme| theme.name == name)
	}

	/// The theme a computer uses, or the one the apps start from.
	pub fn for_mode(name: Option<&str>, dark: bool) -> &'static Theme {
		name.and_then(Theme::named)
			.or_else(|| Theme::named(if dark { "titanium" } else { "light-github" }))
			.unwrap_or(&THEMES[if dark { 0 } else { 1 }])
	}
}

static THEMES: LazyLock<Vec<Theme>> = LazyLock::new(|| {
	let list: Vec<(String, u8, String)> = serde_json::from_str(include_str!("../../data/themes.json")).expect("the themes are JSON");
	list.into_iter()
		.map(|(name, dark, hex)| {
			let colors: Vec<Rgb> = hex.as_bytes().chunks(6).map(|part| u32::from_str_radix(std::str::from_utf8(part).unwrap_or("0"), 16).unwrap_or(0)).collect();
			assert_eq!(colors.len(), Tint::ALL.len(), "theme {name} has every tint");
			Theme { name, is_dark: dark == 1, colors }
		})
		.collect()
});

/// The tint a name always has, such as a session's or a project's: the same hash and order of tints as the iPhone
/// app's `Color.own`.
pub fn own(name: &str) -> Tint {
	const HUES: [Tint; 8] = [Tint::Blue2, Tint::Yellow2, Tint::Magenta, Tint::Cyan, Tint::Green2, Tint::Warning, Tint::Magenta2, Tint::Blue];
	HUES[(stable_hash(name) % HUES.len() as u64) as usize]
}

/// The same in every launch.
pub fn stable_hash(text: &str) -> u64 {
	let mut hash = text.bytes().fold(14_695_981_039_346_656_037_u64, |hash, byte| (hash ^ u64::from(byte)).wrapping_mul(1_099_511_628_211));
	// The last letters alone decide the low bits otherwise.
	hash ^= hash >> 33;
	hash.wrapping_mul(0xff51_afd7_ed55_8ccd) >> 7
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn every_theme_reads_and_names_keep_their_tint() {
		assert!(Theme::all().len() > 50);
		assert!(Theme::named("titanium").is_some_and(|theme| theme.is_dark));
		assert_eq!(Theme::named("dark-tokyo-night").map(Theme::title).as_deref(), Some("Tokyo Night"));
		// The same names get the same tints as on the iPhone, whose hash this is.
		assert_eq!(["checkout", "docs", "search", "infra", "mobile"].map(own), [Tint::Warning, Tint::Cyan, Tint::Yellow2, Tint::Blue, Tint::Green2]);
	}
}
