// What crossing to the shared core costs, against what the Swift core of the apps does today, on the same frames: those
// `cargo run --example conversation` writes. Each side takes the bytes of a frame as the connection reads them and
// leaves the conversation as an app shows it. Usage: `bench <frames> [rounds]`; prints a table in Markdown.
import Foundation
import OmoiCore
import OmpRpc
@testable import OmpKit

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
	let connection = Connection(watching: []) { throw LinkError.disconnected }

	// Opening: the copy from disk, then the first snapshot, with all agents in its status.
	let copies = try (0..<rounds).map { _ in try keptCopy() }
	var opened = 0
	let swiftOpen = try times(rounds) {
		let today = Session(pid: 1, sessionId: session, connection: connection, copy: copies[opened])
		opened += 1
		today.receive(try decoded(open))
	}
	let copyFile = copies[0].file(of: session)
	let coreOpen = try times(rounds) {
		let shared = OmoiCore.Conversation(pid: 1, sessionId: session, found: .bytes(try Data(contentsOf: copyFile)))
		_ = try shared.read(frame: open)
		_ = shared.view()
	}
	rows.append(Row(what: "open: copy of \(copyBytes.count / 1024) KB, first snapshot of \(open.count / 1024) KB", swift: swiftOpen, core: coreOpen))

	// The whole conversation at once, which the next cases go on with.
	var lastToday: Session?
	var lastShared: OmoiCore.Conversation?
	let swiftLong = try times(5) {
		let next = Session(pid: 1, sessionId: session, connection: connection, copy: LocalCopy(id: "bench-\(UUID().uuidString)"))
		next.receive(try decoded(long))
		lastToday = next
	}
	let coreLong = try times(5) {
		let next = OmoiCore.Conversation(pid: 1, sessionId: session, found: .nothing)
		_ = try next.read(frame: long)
		_ = next.view()
		lastShared = next
	}
	guard let today = lastToday, let shared = lastShared else { fatalError("no round ran") }
	rows.append(Row(what: "open: all \(today.entries.count) entries at once, \(long.count / 1024) KB", swift: swiftLong, core: coreLong))

	// A reply, frame by frame, while all of it is open.
	let swiftReply = try reply.map { frame in try clock.measure { today.receive(try decoded(frame)) } }
	let coreReply = try reply.map { frame in try clock.measure { _ = try shared.read(frame: frame) } }
	rows.append(Row(what: "a reply's frame (\(reply.count) of them)", swift: swiftReply, core: coreReply))

	// An entry written, and a status in which one agent changed.
	rows.append(Row(what: "an entry written", swift: try times(rounds) { today.receive(try decoded(entry)) }, core: try times(rounds) { _ = try shared.read(frame: entry) }))
	rows.append(Row(what: "a status, one of all agents changed, \(status.count / 1024) KB", swift: try times(rounds) { today.receive(try decoded(status)) }, core: try times(rounds) { _ = try shared.read(frame: status) }))

	// A call that changes nothing: what the border alone costs.
	rows.append(Row(what: "a call that changes nothing", swift: [], core: times(rounds * 100) { _ = shared.setTakesMessages(takes: false) }))

	print("| ms, median / p99 | Swift core today | shared core, through UniFFI |")
	print("| --- | ---: | ---: |")
	for row in rows {
		print("| \(row.what) | \(spread(row.swift)) | \(spread(row.core)) |")
	}
}

try run()
