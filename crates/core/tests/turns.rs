use omoi_core::entry::{Change, Entry, Job};
use omoi_core::rows::Row;
use omoi_core::step::Kind;
use omoi_core::tally::Tally;
use omoi_core::turn::{EventKind, Prompt, Turn, Work};

fn turns(lines: &str) -> Vec<Turn> {
	let entries: Vec<Entry> = serde_json::from_str(&format!("[{lines}]")).expect("entries");
	Turn::turns(&entries)
}

#[test]
fn a_turn_keeps_all_of_its_work_in_order() {
	let turns = turns(
		r##"
		{"type":"message","id":"1","timestamp":"2026-12-28T05:00:00.000Z","message":{"role":"user","content":[{"type":"text","text":"Fix it"},{"type":"image","mimeType":"image/png","data":"","elided":9}]}},
		{"type":"message","id":"2","timestamp":"2026-12-28T05:00:10.000Z","message":{"role":"assistant","cost":0.25,"content":[{"type":"thinking","thinking":"Let me look","elided":40},{"type":"text","text":"Looking."},{"type":"toolCall","id":"a","name":"read","arguments":{"path":"/x/a.ts"}},{"type":"toolCall","id":"b","name":"bash","arguments":{"command":"bun test\nmore","description":"Run the tests"}}]}},
		{"type":"message","id":"3","timestamp":"2026-12-28T05:00:12.000Z","message":{"role":"toolResult","toolCallId":"a","toolName":"read","content":[{"type":"text","text":"x"}],"isError":false}},
		{"type":"message","id":"4","timestamp":"2026-12-28T05:01:00.000Z","message":{"role":"toolResult","toolCallId":"b","toolName":"bash","content":[{"type":"text","text":"start","tail":"boom\n\n[took 40.0s]\n[exit code 1]","elided":900}],"isError":true,"details":{"ms":40000,"exitCode":1}}},
		{"type":"message","id":"5","timestamp":"2026-12-28T05:01:05.000Z","message":{"role":"assistant","cost":0.5,"content":[{"type":"toolCall","id":"c","name":"edit","arguments":{"path":"/x/a.ts"}},{"type":"toolCall","id":"d","name":"write","arguments":{"path":"/x/new.ts","content":"one\ntwo"}},{"type":"toolCall","id":"e","name":"write","arguments":{"to":"scout","message":"Go on"}}]}},
		{"type":"message","id":"6","timestamp":"2026-12-28T05:01:06.000Z","message":{"role":"toolResult","toolCallId":"c","toolName":"edit","content":[],"details":{"diff":"-1|a\n+1|b","added":1,"removed":1}}},
		{"type":"message","id":"7","timestamp":"2026-12-28T05:01:07.000Z","message":{"role":"toolResult","toolCallId":"d","toolName":"write","content":[{"type":"text","text":"ok"}]}},
		{"type":"custom_message","id":"8","timestamp":"2026-12-28T05:01:08.000Z","customType":"async-result","notice":{"jobs":[{"id":"t","type":"bash","status":"completed","ms":2000,"output":"200 pass"},{"id":"scout","type":"task","status":"completed","output":"# Found"}]}},
		{"type":"custom_message","id":"9","timestamp":"2026-12-28T05:01:09.000Z","customType":"irc:incoming","content":[{"type":"text","text":"<irc>x</irc>"}],"notice":{"from":"scout","message":"Found it"}},
		{"type":"message","id":"10","timestamp":"2026-12-28T05:01:12.000Z","message":{"role":"assistant","content":[{"type":"text","text":"Done."}]}},
		{"type":"message","id":"11","timestamp":"2026-12-28T05:02:00.000Z","message":{"role":"user","content":[{"type":"text","text":"Thanks"}]}}
		"##,
	);
	assert_eq!(turns.len(), 2);
	assert_eq!(turns[0].prompt, Some(Prompt { text: "Fix it".into(), images: 1 }));
	assert_eq!(turns[0].work[turns[0].answer_start()..].last(), Some(&Work::Said { id: "10.0".into(), text: "Done.".into() }));
	assert_eq!((turns[0].cost, turns[0].ended_at.zip(turns[0].started_at).map(|(end, start)| end - start)), (0.75, Some(72.0)));
	assert!(turns[1].work.is_empty() && turns[1].answer_start() == 0);
	assert_eq!(turns[0].work[0], Work::Thought { id: "2.0".into(), text: "Let me look".into(), elided: 40 });
	assert_eq!(turns[0].work[1], Work::Said { id: "2.1".into(), text: "Looking.".into() });
	let steps: Vec<_> = turns[0].steps().collect();
	assert_eq!(steps.iter().map(|step| step.kind).collect::<Vec<_>>(), [Kind::Read, Kind::Run, Kind::Edit, Kind::Edit, Kind::Message]);
	assert_eq!((steps[0].file(), steps[0].seconds()), ("a.ts".to_owned(), Some(2.0)));
	assert_eq!((steps[1].intent.as_deref(), steps[1].body.as_deref(), steps[1].failed, steps[1].seconds()), (Some("Run the tests"), Some("bun test\nmore"), true, Some(40.0)));
	assert_eq!((steps[1].output.as_str(), steps[1].last_output()), ("start", "boom"));
	assert_eq!(steps[2].facts.changes, Some(vec![Change { path: Some("/x/a.ts".into()), diff: "-1|a\n+1|b".into(), added: 1, removed: 1 }]));
	assert_eq!(steps[3].facts.changes, Some(vec![Change { path: Some("/x/new.ts".into()), diff: "+1|one\n+2|two".into(), added: 2, removed: 0 }]));
	assert!(steps[4].is_running() && steps[4].body.as_deref() == Some("Go on"));
	let events: Vec<&EventKind> = turns[0].work.iter().filter_map(|item| if let Work::Event(event) = item { Some(&event.kind) } else { None }).collect();
	let job = |id: &str, kind: &str, ms: Option<f64>, output: &str| Job { id: Some(id.into()), kind: Some(kind.into()), status: Some("completed".into()), ms, output: Some(output.into()), ..Job::default() };
	assert_eq!(
		events,
		[
			&EventKind::Report(job("scout", "task", None, "# Found")),
			&EventKind::Jobs(vec![job("t", "bash", Some(2000.0), "200 pass")]),
			&EventKind::Message { from: "scout".into(), text: "Found it".into() },
		]
	);

	// Folded once it is over: the earlier turn shows its answer, and what it did as one line.
	let rows = Row::rows(&turns, false, false, |_| false);
	assert!(matches!(&rows[1], Row::Past { is_open: false, .. }));
	let Row::Work { items, .. } = &Row::rows(&turns, false, false, |_| true)[4] else { panic!("the work of the turn") };
	assert_eq!(Tally::of(items).words(), "Read 1 file, ran 1 command, edited 2 files, wrote 1 message, 1 agent finished, 1 job finished, got 1 message");
}

/// Some models number their calls from zero in each reply.
#[test]
fn calls_of_the_same_number_keep_their_own_results() {
	let turns = turns(
		r##"
		{"type":"message","id":"1","message":{"role":"assistant","content":[{"type":"toolCall","id":"call_0","name":"bash","arguments":{"command":"one"}}]}},
		{"type":"message","id":"2","message":{"role":"toolResult","toolCallId":"call_0","content":[{"type":"text","text":"first"}]}},
		{"type":"message","id":"2b","message":{"role":"assistant","content":[{"type":"toolCall","id":"call_0","name":"bash","arguments":{"command":"stopped"}}]}},
		{"type":"message","id":"3","message":{"role":"assistant","content":[{"type":"toolCall","id":"call_0","name":"bash","arguments":{"command":"two"}}]}},
		{"type":"message","id":"4","message":{"role":"toolResult","toolCallId":"call_0","content":[{"type":"text","text":"second"}]}},
		{"type":"message","id":"5","message":{"role":"assistant","content":[{"type":"toolCall","id":"call_0","name":"bash","arguments":{"command":"three"}}]}}
		"##,
	);
	let steps: Vec<_> = turns.iter().flat_map(Turn::steps).collect();
	assert_eq!(steps.iter().map(|step| step.output.as_str()).collect::<Vec<_>>(), ["first", "", "second", ""]);
	assert_eq!(steps.iter().map(|step| step.is_running()).collect::<Vec<_>>(), [false, true, false, true]);
	let ids: std::collections::HashSet<_> = steps.iter().map(|step| step.id.as_str()).collect();
	assert_eq!(ids.len(), 4);
}
