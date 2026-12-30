//! The frames the service lane recorded from a real `omp remote stdio` (`tests/fixtures`), read as the app reads them.

use std::collections::HashMap;

use omoi_core::hub::{SessionsChange, Terminal, TerminalsChange};
use omoi_core::screen::{History, Screen};
use omoi_core::wire::{Incoming, parse};
use serde_json::Value;

/// What the computer sent, in order, as the lines `omp remote stdio` writes.
fn from_hub(name: &str) -> Vec<String> {
	let text = std::fs::read_to_string(format!("{}/tests/fixtures/{name}.jsonl", env!("CARGO_MANIFEST_DIR"))).expect("a fixture");
	text.lines()
		.map(|line| serde_json::from_str::<Value>(line).expect("a recorded frame"))
		.filter(|record| record["from"] == "hub")
		.map(|record| record["frame"].to_string())
		.collect()
}

fn shown(screen: &Screen) -> Vec<String> {
	(0..screen.rows).map(|y| screen.row(y).map(|line| line.text(&screen.styles, 0..usize::MAX)).unwrap_or_default()).collect()
}

#[test]
fn every_recorded_line_is_understood() {
	for name in ["ready", "sessions", "terminals", "screen"] {
		for line in from_hub(name) {
			let incoming = parse(&line).unwrap_or_else(|error| panic!("{name}: {error}: {line}"));
			assert!(incoming.is_some(), "{name}: a line the app drops: {line}");
		}
	}
}

#[test]
fn the_terminal_list_follows_its_changes() {
	let mut list: HashMap<String, Terminal> = HashMap::new();
	for line in from_hub("terminals") {
		match parse(&line).expect("a line") {
			Some(Incoming::Terminals(change)) => change.apply(&mut list),
			Some(Incoming::Result { outcome: Ok(Value::Array(all)), .. }) => {
				let terminals: Vec<Terminal> = serde_json::from_value(Value::Array(all)).expect("terminals");
				TerminalsChange { terminals: Some(terminals), changed: None, gone: None }.apply(&mut list);
			}
			_ => {}
		}
	}
	assert!(!list.is_empty());
	assert!(list.values().all(|terminal| !terminal.panes.is_empty() && terminal.panes.iter().filter(|pane| pane.active).count() == 1));
	let mut sessions = HashMap::new();
	for line in from_hub("sessions") {
		if let Some(Incoming::Sessions(change)) = parse(&line).expect("a line") {
			SessionsChange::apply(change, &mut sessions);
		}
	}
}

#[test]
fn a_screen_is_rebuilt_from_its_steps_alone() {
	let mut screens: HashMap<String, Screen> = HashMap::new();
	let mut ended: HashMap<String, String> = HashMap::new();
	let mut views: Vec<String> = Vec::new();
	let mut first_history: Option<Vec<String>> = None;
	let mut wide_columns: Vec<(usize, usize)> = Vec::new();
	for line in from_hub("screen") {
		match parse(&line).expect("a line") {
			Some(Incoming::Screen { view, step }) => {
				let screen = screens.entry(view.clone()).or_default();
				assert_eq!(step.n, screen.step + 1, "steps of {view} come in order");
				let news = screen.apply(*step);
				if let Some(reason) = news.end {
					ended.insert(view.clone(), reason);
				}
				if !views.contains(&view) {
					views.push(view);
				}
			}
			Some(Incoming::Result { outcome: Ok(data), .. }) if data.get("rows").is_some() && first_history.is_none() => {
				let history: History = serde_json::from_value(data).expect("history lines");
				let screen = screens.get_mut("a").expect("the view that asked");
				screen.add_history(history);
				wide_columns = screen.line(3).expect("the line with wide characters").columns(&screen.styles).map(|(at, width, _)| (at, width)).collect();
				first_history = Some((0..5).map(|number| screen.line(number).map(|line| line.text(&screen.styles, 0..usize::MAX)).unwrap_or_default()).collect());
			}
			_ => {}
		}
	}
	// The first view: typed, colored, wide and joined characters where the computer says they begin.
	let history = first_history.expect("history was read");
	assert_eq!(history[0], "$ echo hi");
	assert_eq!(history[1], "hi");
	assert_eq!(history[3], "ok e\u{301} 🇩🇪 日本");
	let a = &screens["a"];
	assert_eq!(wide_columns, [(0, 1), (1, 1), (2, 1), (3, 1), (4, 1), (5, 2), (7, 1), (8, 2), (10, 2)]);
	assert_eq!(ended.get("a").map(String::as_str), Some("closed"));
	assert!(a.only_looks, "the newer view took the window, and the first one only looks");
	assert_eq!((a.columns, a.rows), (80, 24));
	let rows = shown(a);
	assert_eq!(rows[0], "41");
	assert_eq!(rows[23], "$");
	// A row that goes on from the one above is joined to it when copied.
	assert!(a.row(22).is_some_and(|line| line.wrapped));
	let command = a.text(
		omoi_core::screen::Place { line: a.top + 21, column: 0 },
		omoi_core::screen::Place { line: a.top + 22, column: 200 },
		false,
	);
	assert_eq!(command, "$ printf '\\033[?1049h\\033[?1000h\\033[Hfull screen'; read x; printf '\\033[?1000l\\033[?1049l'");
	assert_eq!(a.modes.title.as_deref(), Some("a title"));
	// What a program copied, and a view that could not open, each say so.
	assert!(ended.get("c").is_some_and(|reason| reason.starts_with("no server running")));
	assert_eq!(views, ["a", "b", "c"]);
}
