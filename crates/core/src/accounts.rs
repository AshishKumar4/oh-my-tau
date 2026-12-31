//! The accounts of a computer: what is left of each, which one sessions use, and the steps of adding one.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct Usage {
	/// Epoch milliseconds of the check.
	pub at: f64,
	pub accounts: Vec<Account>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
	pub provider: String,
	pub label: String,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub credential_id: Option<i64>,
	/// An API key rather than a sign-in.
	#[serde(default)]
	pub is_key: bool,
	/// Set aside by hand: no session uses it, until then or until it is released.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub hold: Option<Hold>,
	/// Set aside for one family of models.
	#[serde(default)]
	pub family_holds: Vec<FamilyHold>,
	/// Rate limits that omp waits out.
	#[serde(default)]
	pub blocks: Vec<Block>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub problem: Option<String>,
	#[serde(default)]
	pub limits: Vec<Limit>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct Hold {
	/// Epoch milliseconds; none lasts until it is released.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub until: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct FamilyHold {
	pub family: String,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub until: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct Block {
	/// A kind of model, or empty for all of them.
	pub scope: String,
	pub until: f64,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Limit {
	pub label: String,
	/// Percent left, 0 to 100.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub left: Option<f64>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub resets_at: Option<f64>,
	/// The models it is for, when it is not for all of them.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub family: Option<String>,
}

impl Account {
	/// The limit that ends first; one for some of the models counts only where there is no other.
	pub fn tightest(&self) -> Option<&Limit> {
		let known = || self.limits.iter().filter(|limit| limit.left.is_some());
		let least = |a: &&Limit, b: &&Limit| a.left.unwrap_or(100.0).total_cmp(&b.left.unwrap_or(100.0));
		known().filter(|limit| limit.family.is_none()).min_by(least).or_else(|| known().min_by(least))
	}

	pub fn left(&self) -> Option<f64> {
		self.tightest().and_then(|limit| limit.left)
	}
}

/// The accounts of one provider.
#[derive(Debug, Clone, PartialEq)]
pub struct Section<'a> {
	pub provider: &'a str,
	/// The sign-ins, then the keys, each by name.
	pub accounts: Vec<&'a Account>,
}

impl Section<'_> {
	/// Sessions use this one: the others of its provider are set aside.
	pub fn is_used(&self, account: &Account) -> bool {
		account.hold.is_none() && self.accounts.iter().all(|other| *other == account || other.hold.is_some())
	}

	/// What the owner calls it: the address of a sign-in, or `API key`, with its number where there are several.
	pub fn name(&self, account: &Account) -> String {
		if !account.is_key {
			return account.label.clone();
		}
		let keys: Vec<_> = self.accounts.iter().filter(|other| other.is_key).collect();
		match keys.iter().position(|key| **key == account) {
			Some(at) if keys.len() > 1 => format!("API key {}", at + 1),
			_ => "API key".into(),
		}
	}
}

impl Usage {
	/// By provider, those the owner uses most first.
	pub fn sections(&self) -> Vec<Section<'_>> {
		let mut sections: Vec<Section> = Vec::new();
		for account in &self.accounts {
			match sections.iter_mut().find(|section| section.provider == account.provider) {
				Some(section) => section.accounts.push(account),
				None => sections.push(Section { provider: &account.provider, accounts: vec![account] }),
			}
		}
		for section in &mut sections {
			section.accounts.sort_by(|a, b| (a.is_key, &a.label).cmp(&(b.is_key, &b.label)));
		}
		sections.sort_by_key(|section| place(section.provider));
		sections
	}

	/// Each provider in use, with the limit that ends first of the account sessions take next: of those not set aside and
	/// without a problem, the one with the most left. The number is how many such accounts there are.
	pub fn in_use(&self) -> Vec<(&str, &Limit, usize)> {
		self.sections()
			.into_iter()
			.filter_map(|section| {
				let usable: Vec<&Account> = section.accounts.into_iter().filter(|account| account.hold.is_none() && account.problem.is_none() && !account.is_key && !account.limits.is_empty()).collect();
				let best = usable.iter().max_by(|a, b| a.left().unwrap_or(100.0).total_cmp(&b.left().unwrap_or(100.0)))?;
				Some((section.provider, best.tightest()?, usable.len()))
			})
			.collect()
	}
}

fn place(provider: &str) -> (u8, String) {
	match provider {
		"anthropic" => (0, String::new()),
		"antigravity-cli" => (1, String::new()),
		"openai-codex" => (2, String::new()),
		_ => (3, provider_name(provider)),
	}
}

/// The name the owner knows a provider by.
pub fn provider_name(provider: &str) -> String {
	match provider {
		"anthropic" => "Claude".into(),
		"openai-codex" => "Codex".into(),
		"antigravity-cli" => "agy".into(),
		"google-antigravity" => "Antigravity".into(),
		"xai-oauth" => "Grok".into(),
		"github-copilot" => "Copilot".into(),
		_ => {
			let words = provider.split('-').map(|word| {
				let mut letters = word.chars();
				letters.next().map(|first| first.to_uppercase().chain(letters).collect::<String>()).unwrap_or_default()
			});
			words.collect::<Vec<_>>().join(" ")
		}
	}
}

/// A provider an account can be added of.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Provider {
	pub id: String,
	pub name: String,
	#[serde(rename = "signIn")]
	pub sign_in: bool,
	/// It takes a plain API key too.
	pub key: bool,
	/// What signing in puts at risk; shown, and accepted, first.
	#[serde(default)]
	pub warning: Option<String>,
}

/// An account being added: its steps come as frames of their own.
#[derive(Debug, Clone, Deserialize)]
pub struct Adding {
	#[serde(rename = "signIn")]
	pub sign_in: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StepKind {
	/// A page to open.
	Open,
	/// Words while it waits, such as a code to type on another page.
	Progress,
	/// The code, or the address the browser ended on, to paste back.
	Paste,
	/// A question; `choices` when it is one of them.
	Ask,
	Done,
	Failed,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Added {
	pub label: String,
}

/// One step of adding an account, as the computer's sign-in comes to it.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignInStep {
	pub kind: StepKind,
	pub url: Option<String>,
	pub instructions: Option<String>,
	pub message: Option<String>,
	pub placeholder: Option<String>,
	/// Typed hidden, as a key is.
	#[serde(default)]
	pub secret: bool,
	#[serde(default)]
	pub allow_empty: bool,
	pub choices: Option<Vec<String>>,
	pub account: Option<Added>,
	pub reason: Option<String>,
}

impl SignInStep {
	/// It waits for what the user types.
	pub fn asks(&self) -> bool {
		matches!(self.kind, StepKind::Paste | StepKind::Ask)
	}
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignInFrame {
	pub sign_in: String,
	pub step: SignInStep,
}

#[cfg(test)]
mod tests {
	use super::*;

	/// The providers stand in the owner's order; the foot of the list shows the account sessions take next, by the limit
	/// that ends first; the one in use is the one not set aside.
	#[test]
	fn the_account_sessions_take_next() {
		let usage: Usage = serde_json::from_value(serde_json::json!({"at": 1, "accounts": [
			{"provider": "openai-codex", "label": "c", "credentialId": 5, "limits": [{"label": "Week", "left": 46}]},
			{"provider": "anthropic", "label": "b", "credentialId": 2, "limits": [{"label": "5 hours", "left": 90}, {"label": "Week", "left": 30}, {"label": "Opus", "left": 5, "family": "opus"}]},
			{"provider": "anthropic", "label": "a", "credentialId": 1, "hold": {}, "limits": [{"label": "Week", "left": 99}]},
			{"provider": "anthropic", "label": "k", "credentialId": 3, "isKey": true, "hold": {"until": 9}, "limits": []},
			{"provider": "anthropic", "label": "z", "credentialId": 4, "problem": "The sign-in expired.", "hold": {}, "limits": []}
		]}))
		.expect("usage");
		let sections = usage.sections();
		assert_eq!(sections.iter().map(|section| section.provider).collect::<Vec<_>>(), ["anthropic", "openai-codex"]);
		let claude = &sections[0];
		assert_eq!(claude.accounts.iter().map(|account| (claude.name(account), claude.is_used(account))).collect::<Vec<_>>(), [("a".into(), false), ("b".into(), true), ("z".into(), false), ("API key".into(), false)]);
		assert_eq!(usage.in_use().iter().map(|(provider, limit, accounts)| (*provider, limit.left, *accounts)).collect::<Vec<_>>(), [("anthropic", Some(30.0), 1), ("openai-codex", Some(46.0), 1)]);
	}
}
