//! How the apps look, as the core has it: omp's terminal themes and the tint a name always has.

use omoi_core::theme::{self, Theme, Tint};

/// One of omp's terminal themes: its tints as 0xRRGGBB, in the order `Tint` names them.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct ThemeColors {
	pub name: String,
	/// `dark-tokyo-night` is Tokyo Night.
	pub title: String,
	pub is_dark: bool,
	pub colors: Vec<u32>,
}

/// Every theme, in their order.
#[uniffi::export]
pub fn themes() -> Vec<ThemeColors> {
	Theme::all()
		.iter()
		.map(|theme| ThemeColors { name: theme.name.clone(), title: theme.title(), is_dark: theme.is_dark, colors: Tint::ALL.map(|tint| theme.get(tint)).to_vec() })
		.collect()
}

/// The tint a name always has, such as an agent's or a project's: its place in the order `Tint` names them.
#[uniffi::export]
pub fn own_tint(name: String) -> u32 {
	let tint = theme::own(&name);
	u32::try_from(Tint::ALL.iter().position(|each| *each == tint).expect("a tint of all")).expect("fewer tints than u32 holds")
}

/// The same number for the same text in every launch.
#[uniffi::export]
pub fn stable_hash(text: String) -> u64 {
	theme::stable_hash(&text)
}
