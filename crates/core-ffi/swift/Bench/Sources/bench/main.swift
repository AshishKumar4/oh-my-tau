// What crossing to the shared core costs, against what the Swift core of the apps does today, on the same frames: those
// `cargo run --example conversation` writes. Each side takes the bytes of a frame as the connection reads them and
// leaves the conversation as an app shows it. Usage: `bench <frames> [rounds]`; prints a table in Markdown.
import Foundation
import OmoiCore
import OmpRpc
@testable import OmpKit

/// A turn as the app builds it from the core's bounds: its own entries as `Turn.turns` reads them, then the results of
/// its calls that came in later turns.
func built(_ bounds: ArraySlice<TurnBounds>, entries: [OmpKit.Entry]) -> [Turn] {
	bounds.map { bound in
		var turn = Turn.turns(of: Array(entries[Int(bound.first)..<Int(bound.first + bound.count)]))[0]
		for at in bound.results {
			let result = entries[Int(at)]
			guard let call = result.message?.toolCallId,
				let item = turn.work.lastIndex(where: { if case .step(let step) = $0 { step.call == call } else { false } }),
				case .step(var step) = turn.work[item]
			else { continue }
			step.end(with: result)
			turn.work[item] = .step(step)
		}
		return turn
	}
}

func milliseconds(_ duration: Duration) -> String {
	let (seconds, attoseconds) = duration.components
	return String(format: "%.3f", Double(seconds) * 1_000 + Double(attoseconds) / 1e15)
}

func spread(_ times: [Duration]) -> String {
	guard !times.isEmpty else { return "–" }
	let sorted = times.sorted()
	return "\(milliseconds(sorted[(sorted.count - 1) / 2])) / \(milliseconds(sorted[(sorted.count - 1) * 99 / 100]))"
}

struct Row {
	var what: String
	var swift: [Duration]
	var core: [Duration]
}

/// What both cores show at one point, as words: entry ids, or the texts of the reply's blocks.
struct Shown {
	var what: String
	var today: [String]
	var shared: [String]
	var same: Bool

	init(what: String, today: [String], shared: [String], same: Bool? = nil) {
		(self.what, self.today, self.shared, self.same) = (what, today, shared, same ?? (today == shared))
	}
}

/// FNV-1a: the same number for the same words in every process, unlike Swift's own hash.
func fingerprint(_ words: [String]) -> String {
	var hash: UInt64 = 0xcbf2_9ce4_8422_2325
	for byte in words.joined(separator: "\n").utf8 { hash = (hash ^ UInt64(byte)) &* 0x0000_0100_0000_01b3 }
	return "\(words.count), \(String(hash, radix: 16))"
}

/// The Swift core lives on the main actor, as in the apps; so does every measure.
@MainActor func run() throws {
	let arguments = CommandLine.arguments
	let folder = URL(filePath: arguments[1], directoryHint: .isDirectory)
	let rounds = arguments.count > 2 ? Int(arguments[2]) ?? 20 : 20
	func bytes(_ name: String) throws -> Data { try Data(contentsOf: folder.appending(path: name)) }
	let (copyBytes, open, long, entry, status) = (try bytes("copy.json"), try bytes("open.json"), try bytes("long.json"), try bytes("entry.json"), try bytes("status.json"))
	let reply = try String(contentsOf: folder.appending(path: "reply.jsonl"), encoding: .utf8).split(separator: "\n").map { Data($0.utf8) }
	let clock = ContinuousClock()
	let session = "s-bench"

	func decoded(_ frame: Data) throws -> Wire.RpcNotification { try JSONDecoder().decode(Wire.RpcNotification.self, from: frame) }

	func times(_ count: Int, _ work: () throws -> Void) rethrows -> [Duration] {
		try (0..<count).map { _ in try clock.measure(work) }
	}

	/// A fresh copy of the conversation, as the app keeps it, in a folder of its own: no round reads what another saved.
	func keptCopy() throws -> LocalCopy {
		let copy = LocalCopy(id: "bench-\(UUID().uuidString)")
		let file = copy.file(of: session)
		try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
		try copyBytes.write(to: file)
		return copy
	}

	var rows: [Row] = []
	var shown: [Shown] = []
	let connection = Connection(watching: []) { throw LinkError.disconnected }

	// Opening: the copy from disk, then the first snapshot, with all agents in its status.
	let copies = try (0..<rounds).map { _ in try keptCopy() }
	var opened = 0
	var openedToday: [String] = []
	let swiftOpen = try times(rounds) {
		let today = Session(pid: 1, sessionId: session, connection: connection, copy: copies[opened])
		opened += 1
		today.receive(try decoded(open))
		openedToday = today.entries.map(\.id)
	}
	// The Swift core saves what it opened into its copy; the shared core opens one that nothing wrote into.
	let copyFile = try keptCopy().file(of: session)
	var openedShared: [String] = []
	let coreOpen = try times(rounds) {
		// As the layer opens it: the copy whole, once; then the first snapshot, as what it changed.
		let shared = OmoiCore.Core(pid: 1, sessionId: session, found: .bytes(try Data(contentsOf: copyFile)))
		var entries = shared.atOpen().entries
		for change in try shared.read(frame: open).changes {
			if case .put(let put) = change { entries += put.filter { entry in !entries.contains { $0.id == entry.id } } }
			if case .entries(let all) = change { entries = all }
		}
		openedShared = entries.map(\.id)
	}
	shown.append(Shown(what: "entries, opened", today: openedToday, shared: openedShared))
	rows.append(Row(what: "open: copy of \(copyBytes.count / 1024) KB, first snapshot of \(open.count / 1024) KB", swift: swiftOpen, core: coreOpen))

	// The whole conversation at once, which the next cases go on with.
	var lastToday: Session?
	var lastShared: OmoiCore.Core?
	let swiftLong = try times(5) {
		let next = Session(pid: 1, sessionId: session, connection: connection, copy: LocalCopy(id: "bench-\(UUID().uuidString)"))
		next.receive(try decoded(long))
		lastToday = next
	}
	let coreLong = try times(5) {
		let next = OmoiCore.Core(pid: 1, sessionId: session, found: .nothing)
		_ = next.atOpen()
		_ = try next.read(frame: long)
		lastShared = next
	}
	guard let today = lastToday, let shared = lastShared else { fatalError("no round ran") }
	rows.append(Row(what: "open: all \(today.entries.count) entries at once, \(long.count / 1024) KB", swift: swiftLong, core: coreLong))

	shown.append(Shown(what: "entries, all at once", today: today.entries.map(\.id), shared: shared.atOpen().entries.map(\.id)))

	// A reply, frame by frame, while all of it is open; what each shows just before its end.
	var swiftReply: [Duration] = []
	var coreReply: [Duration] = []
	var written = Shown(what: "the reply's blocks", today: [], shared: [])
	for (index, frame) in reply.enumerated() {
		swiftReply.append(try clock.measure { today.receive(try decoded(frame)) })
		coreReply.append(try clock.measure { _ = try shared.read(frame: frame) })
		if index == reply.count - 2 {
			written.today = today.reply?.blocks.map(\.text) ?? []
			written.shared = shared.atOpen().reply?.blocks.map(\.text) ?? []
		}
	}
	shown.append(written)
	rows.append(Row(what: "a reply's frame (\(reply.count) of them)", swift: swiftReply, core: coreReply))

	// An entry written, the first time and again: today all turns are built anew; with the shared core, only those it
	// tells changed, in the turns the app keeps.
	var bounds = shared.atOpen().turns
	var kept = built(bounds[...], entries: today.entries)
	let swiftEntry = try times(rounds) { today.receive(try decoded(entry)) }
	let coreEntry = try times(rounds) {
		for change in try shared.read(frame: entry).changes {
			guard case .turns(let from, let told) = change else { continue }
			bounds.replaceSubrange(Int(from)..., with: told)
			kept.replaceSubrange(Int(from)..., with: built(bounds[Int(from)...], entries: today.entries))
		}
	}
	rows.append(Row(what: "an entry written, its turns built", swift: swiftEntry, core: coreEntry))
	// The turns the app keeps from the core's changes are the turns Swift builds today from all entries, whole; the words
	// name what is in them, in an order that is the same in every process.
	let words = { (turns: [Turn]) in
		turns.map { turn in
			let work = turn.work.map { item in if case .step(let step) = item { "\(step.id) \(step.call) \(step.result ?? "running") \(step.output.count)" } else { item.id } }
			return "\(turn.id) \(turn.prompt?.text.count ?? -1) " + work.joined(separator: " ")
		}
	}
	let whole = Turn.turns(of: today.entries)
	shown.append(Shown(what: "turns", today: words(whole), shared: words(kept), same: whole == kept))
	// A status in which one agent changed.
	rows.append(Row(what: "a status, one of all agents changed, \(status.count / 1024) KB", swift: try times(rounds) { today.receive(try decoded(status)) }, core: try times(rounds) { _ = try shared.read(frame: status) }))

	shown.append(Shown(what: "entries, at the end", today: today.entries.map(\.id), shared: shared.atOpen().entries.map(\.id)))

	// What the app still does in Swift with the shared core until slice 3 moves it: the turns, built again from all entries
	// when they change.
	let entries = today.entries
	rows.append(Row(what: "the turns of \(entries.count) entries, which the app builds in Swift until slice 3", swift: times(rounds) { _ = Turn.turns(of: entries) }, core: []))

	// One field of the status changed; and one agent, as the Swift core gets it today (all named) and as the shared core
	// gets it once it follows early (that one alone).
	let field = try bytes("field.json")
	rows.append(Row(what: "a status, one field changed", swift: try times(rounds) { today.receive(try decoded(field)) }, core: try times(rounds) { _ = try shared.read(frame: field) }))
	let early = OmoiCore.Core(pid: 1, sessionId: session, found: .nothing)
	_ = early.atOpen()
	_ = try early.read(frame: try bytes("long-early.json"))
	let statusEarly = try bytes("status-early.json")
	rows.append(Row(what: "one agent changed: today all named, \(status.count / 1024) KB; shared, early, that one", swift: try times(rounds) { today.receive(try decoded(status)) }, core: try times(rounds) { _ = try early.read(frame: statusEarly) }))

	// A call that changes nothing: what the border alone costs.
	rows.append(Row(what: "a call that changes nothing", swift: [], core: times(rounds * 100) { _ = shared.setTakesMessages(takes: false) }))

	print("| ms, median / p99 | Swift core before | shared core, through UniFFI |")
	print("| --- | ---: | ---: |")
	for row in rows {
		print("| \(row.what) | \(spread(row.swift)) | \(spread(row.core)) |")
	}
	print("\n| what both show: count, hash | Swift core before | shared core | the same |")
	print("| --- | --- | --- | --- |")
	for both in shown {
		print("| \(both.what) | \(fingerprint(both.today)) | \(fingerprint(both.shared)) | \(both.same ? "yes" : "NO") |")
	}
}

try run()
