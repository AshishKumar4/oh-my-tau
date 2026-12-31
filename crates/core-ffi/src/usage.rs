//! What the apps show of a computer's accounts, by the core's rules: providers in their order and by their names, the
//! account sessions use, what is left of each, and the foot of the list. How sessions choose an account is the
//! computer's, and none of this.

use omoi_core::accounts::{self, Usage};

/// The accounts of a computer as the apps show them, from its usage as the computer told it: places refer to its
/// accounts and their limits, in the order it told them.
#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct UsageLook {
	/// By provider, those the owner uses most first.
	pub sections: Vec<AccountSection>,
	/// Each provider in use, with the limit that ends first of the account sessions take next.
	pub in_use: Vec<InUseLine>,
}

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct AccountSection {
	pub provider: String,
	pub name: String,
	/// The sign-ins, then the keys, each by name.
	pub accounts: Vec<AccountPlace>,
}

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct AccountPlace {
	/// Its place among the accounts the computer told.
	pub index: u32,
	/// The address of a sign-in, or `API key`, with its number where there are several.
	pub name: String,
	/// Sessions use this one: the others of its provider are set aside.
	pub is_used: bool,
	/// Percent left of the limit that ends first.
	pub left: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct InUseLine {
	pub provider: String,
	pub name: String,
	/// The account sessions take next, and its limit that ends first, by their places.
	pub account: u32,
	pub limit: u32,
	/// How many accounts sessions could take.
	pub accounts: u32,
}

fn place(at: usize) -> u32 {
	u32::try_from(at).expect("fewer accounts than u32 holds")
}

/// The accounts of `usage` (its JSON, as the computer tells it) as the apps show them; none where it does not read.
#[uniffi::export]
pub fn usage_look(usage: Vec<u8>) -> Option<UsageLook> {
	let usage: Usage = serde_json::from_slice(&usage).ok()?;
	let index = |account: &accounts::Account| place(usage.accounts.iter().position(|each| std::ptr::eq(each, account)).expect("an account of the usage"));
	let sections = usage
		.sections()
		.iter()
		.map(|section| AccountSection {
			provider: section.provider.to_owned(),
			name: accounts::provider_name(section.provider),
			accounts: section.accounts.iter().map(|account| AccountPlace { index: index(account), name: section.name(account), is_used: section.is_used(account), left: account.left() }).collect(),
		})
		.collect();
	let in_use = usage
		.in_use()
		.into_iter()
		.map(|(provider, limit, count)| {
			let (account, at) = usage
				.accounts
				.iter()
				.enumerate()
				.find_map(|(account, each)| each.limits.iter().position(|own| std::ptr::eq(own, limit)).map(|at| (account, at)))
				.expect("a limit of an account");
			InUseLine { provider: provider.to_owned(), name: accounts::provider_name(provider), account: place(account), limit: place(at), accounts: place(count) }
		})
		.collect();
	Some(UsageLook { sections, in_use })
}

/// The name the owner knows a provider by.
#[uniffi::export]
pub fn provider_name(provider: String) -> String {
	accounts::provider_name(&provider)
}
