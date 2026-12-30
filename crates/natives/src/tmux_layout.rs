//! Where the panes of a tmux window stand, as the core the omoi apps share reads it.

use napi::{Error, Result};
use napi_derive::napi;

/// One pane's place in its window, in cells. Panes are one cell apart, where tmux draws its border.
#[napi(object)]
pub struct TmuxPane {
	/// Its number, as in `%3`.
	pub pane:    u32,
	pub x:       u32,
	pub y:       u32,
	pub columns: u32,
	pub rows:    u32,
}

/// The size of a tmux window, and its panes.
#[napi(object)]
pub struct TmuxWindow {
	pub columns: u32,
	pub rows:    u32,
	pub panes:   Vec<TmuxPane>,
}

fn cells(count: usize) -> Result<u32> {
	u32::try_from(count).map_err(|_| Error::from_reason(format!("a window of {count} cells")))
}

/// The panes of a window from its `#{window_layout}`, such as `bb62,159x48,0,0{79x48,0,0,1,79x48,80,0,2}`; `null` for
/// text that is no layout.
#[napi(js_name = "tmuxPanes")]
pub fn tmux_panes(layout: String) -> Result<Option<TmuxWindow>> {
	let Some(((columns, rows), boxes)) = omoi_core::layout::panes(&layout) else { return Ok(None) };
	let panes = boxes
		.into_iter()
		.map(|pane| {
			Ok(TmuxPane { pane: pane.pane, x: cells(pane.x)?, y: cells(pane.y)?, columns: cells(pane.columns)?, rows: cells(pane.rows)? })
		})
		.collect::<Result<Vec<_>>>()?;
	Ok(Some(TmuxWindow { columns: cells(columns)?, rows: cells(rows)?, panes }))
}
