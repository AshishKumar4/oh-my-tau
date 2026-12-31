//! The stretches of steps a page of a conversation keeps back, told and counted as the core the omoi apps share counts
//! the steps it has: one closed line, whoever counted it.

use napi::{Error, Result};
use napi_derive::napi;
use omoi_core::entry::Entry;
use omoi_core::tally;

/// A stretch of a page that one entry stands for: `count` of its entries from `first`.
#[napi(object)]
pub struct StepStretch {
	pub first: u32,
	pub count: u32,
	/// The entry in their place, JSON.
	pub entry: String,
	/// What its line says, for a client that does not know such entries: "Ran 4 commands, edited 2 files, 1 failed".
	pub line:  String,
}

/// The stretches of steps in `entries`, a JSON array of compact entries, that a page can keep back.
#[napi(js_name = "stepStretches")]
pub fn step_stretches(entries: String) -> Result<Vec<StepStretch>> {
	let entries: Vec<Entry> = serde_json::from_str(&entries).map_err(|error| Error::from_reason(format!("entries: {error}")))?;
	tally::stretches(&entries)
		.into_iter()
		.map(|stretch| {
			let small = |count: usize| u32::try_from(count).map_err(|_| Error::from_reason("a page of too many entries"));
			let entry = serde_json::to_string(&stretch.entry).map_err(|error| Error::from_reason(error.to_string()))?;
			let tally = stretch.entry.tally.unwrap_or_default();
			let failed = (tally.failed > 0).then(|| format!(", {} failed", tally.failed)).unwrap_or_default();
			Ok(StepStretch { first: small(stretch.first)?, count: small(stretch.count)?, entry, line: tally.words() + &failed })
		})
		.collect()
}
