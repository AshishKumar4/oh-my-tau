import Foundation
import OmoiCore
import Testing

/// The core answers Swift: the first snapshot crosses whole, a word only as that word, and bytes that are no frame as
/// an error. A message goes once its copy is saved.
@Test func theCoreAnswersSwift() throws {
	let core = Core(pid: 1, sessionId: "a", found: .nothing)
	let snapshot = #"{"type":"snapshot","snapshot":{"entries":[{"type":"message","id":"e1","message":{"role":"user","content":[{"type":"text","text":"hi"}]}}],"reset":true,"hasMore":false,"status":{"sessionId":"a"},"reply":[{"type":"live","phase":"start"},{"type":"live","text":"Hel"}]}}"#
	_ = try core.read(frame: Data(snapshot.utf8))
	let view = core.atOpen()
	#expect(view.entries.map(\.id) == ["e1"])
	#expect(view.reply?.blocks.map(\.text) == ["Hel"])
	let word = try core.read(frame: Data(#"{"type":"live","text":"lo"}"#.utf8))
	#expect(word.changes == [.appended(block: 0, text: "lo")])
	#expect(throws: FrameError.self) { try core.read(frame: Data("{".utf8)) }

	_ = core.setTakesMessages(takes: true)
	let kept = core.send(id: "m1", text: "hello", images: [], composed: false)
	guard case .save(_, let save, _) = kept.effects.last else { Issue.record("kept first: \(kept)"); return }
	let sent = core.saved(save: save)
	guard case .call(_, let command, _) = sent.effects.first else { Issue.record("then sent: \(sent)"); return }
	#expect(command.contains(#""submission":"m1""#))
}

/// A platform in memory: its files, and a session that takes each message and answers.
@MainActor private final class Memory: ConversationPlatform {
	var files: [String: Data] = [:]
	var commands: [String] = []

	func save(_ bytes: Data, of conversation: String, written: @escaping @MainActor @Sendable (String?) -> Void) {
		files[conversation] = bytes
		written(nil)
	}
	func open(_ conversation: String) -> Found { files[conversation].map { .bytes($0) } ?? .nothing }
	func note(_ bytes: Data, of pid: Int64) { files["note-\(pid)"] = bytes }
	func forgetNote(of pid: Int64) { files["note-\(pid)"] = nil }
	func call(_ command: Data, in pid: Int64, opens: Bool, answer: @escaping @MainActor (CallAnswer) -> Void) {
		commands.append(String(decoding: command, as: UTF8.self))
		answer(.answered(message: Data(#"{"s":1,"f":{"type":"response","command":"prompt","success":true,"data":{}}}"#.utf8)))
	}
}

/// A frame as the computer's hub carries it to the session's connection.
private func carried(_ frame: String) -> Data { Data(#"{"s":1,"f":\#(frame)}"#.utf8) }

@MainActor private func until(_ what: String, _ condition: () -> Bool) async throws {
	let end = Date.now.addingTimeInterval(5)
	while !condition() {
		try #require(Date.now < end, "\(what)")
		try await Task.sleep(for: .milliseconds(2))
	}
}

/// The layer SwiftUI reads: frames read off the main actor change its properties in place, in order; a message is
/// kept before it goes, and shows as taken once the session answered.
@Test @MainActor func theLayerKeepsWhatSwiftUIReads() async throws {
	let memory = Memory()
	let conversation = Conversation(pid: 1, sessionId: "a", found: .nothing, platform: memory)
	conversation.setTakesMessages(true)
	conversation.read(carried(#"{"type":"snapshot","snapshot":{"entries":[{"type":"message","id":"e1","message":{"role":"user","content":[{"type":"text","text":"hi"}]}}],"reset":true,"hasMore":false,"status":{"sessionId":"a","title":"Fix it"}}}"#))
	conversation.read(carried(#"{"type":"live","phase":"start","text":"Hel"}"#))
	conversation.read(carried(#"{"type":"live","text":"lo"}"#))
	try await until("the frames") { conversation.reply?.blocks.first?.text == "Hello" }
	#expect(conversation.entries.map(\.id) == ["e1"] && conversation.status.title == "Fix it" && conversation.isCurrent)
	let revision = conversation.entriesRevision
	conversation.read(carried(#"{"type":"live","text":"!"}"#))
	try await until("a word") { conversation.reply?.blocks.first?.text == "Hello!" }
	#expect(conversation.entriesRevision == revision)
	// An entry written again: its turn and its row are told again, and the rows above it are not.
	conversation.read(carried(#"{"type":"entry","entry":{"type":"message","id":"e2","message":{"role":"assistant","content":[{"type":"text","text":"a"}]}}}"#))
	try await until("an entry") { conversation.entries.count == 2 }
	let (rows, written) = (conversation.rowsRevision, conversation.entriesRevision)
	#expect(conversation.rows.count == 2)
	conversation.read(carried(#"{"type":"entry","entry":{"type":"message","id":"e2","message":{"role":"assistant","content":[{"type":"text","text":"ab"}]}}}"#))
	try await until("the entry written again") { conversation.entriesRevision > written }
	#expect(conversation.rowsRevision == rows + 1 && conversation.turns.count == 1)
	guard case .text(let id, let text) = conversation.rows.last else { Issue.record("a text row: \(conversation.rows)"); return }
	#expect(id == "e2.0" && text.blocks == [.paragraph(text: "ab")])

	conversation.send("look")
	try await until("it is taken") { conversation.outbox.first?.isTaken == true }
	#expect(memory.files["a"] != nil && memory.commands.contains { $0.contains(#""message":"look""#) })
}

/// What the user does acts on the conversation they see: a frame read but not shown yet changes nothing of it. A
/// message sent while the terminal's next conversation is on its way is kept with the one it was written in, and never
/// goes to the next (review, P0).
@Test @MainActor func aMessageStaysWithTheConversationItWasWrittenIn() async throws {
	let memory = Memory()
	let conversation = Conversation(pid: 1, sessionId: "a", found: .nothing, platform: memory)
	conversation.setTakesMessages(true)
	conversation.read(carried(#"{"type":"snapshot","snapshot":{"entries":[],"reset":true,"hasMore":false,"status":{"sessionId":"a"}}}"#))
	await conversation.caughtUp()
	conversation.read(carried(#"{"type":"status","status":{"sessionId":"b"}}"#))
	conversation.send("for a")
	#expect(memory.files["a"].map { String(decoding: $0, as: UTF8.self).contains("for a") } == true)
	await conversation.caughtUp()
	#expect(conversation.sessionId == "b")
	#expect(memory.commands.allSatisfy { !$0.contains("for a") || $0.contains(#""sessionId":"a""#) })
	#expect(memory.files["a"].map { String(decoding: $0, as: UTF8.self).contains("for a") } == true)
}

/// A tool's output shows while it runs, and goes once its result is an entry, or a new page leaves it behind (review,
/// P1).
@Test @MainActor func aToolThatEndedGoes() async throws {
	let conversation = Conversation(pid: 1, sessionId: "a", found: .nothing, platform: Memory())
	conversation.read(carried(#"{"type":"snapshot","snapshot":{"entries":[],"reset":true,"hasMore":false,"status":{"sessionId":"a"}}}"#))
	conversation.read(carried(#"{"type":"tool","toolCallId":"c1","output":"half"}"#))
	conversation.read(carried(#"{"type":"tool","toolCallId":"c2","output":"more"}"#))
	await conversation.caughtUp()
	#expect(Set(conversation.tools.keys) == ["c1", "c2"])
	conversation.read(carried(#"{"type":"entry","entry":{"type":"message","id":"r1","message":{"role":"toolResult","toolCallId":"c1","toolName":"bash","content":[{"type":"text","text":"done"}]}}}"#))
	await conversation.caughtUp()
	#expect(Set(conversation.tools.keys) == ["c2"])
	conversation.read(carried(#"{"type":"snapshot","snapshot":{"entries":[],"reset":true,"hasMore":false,"status":{"sessionId":"a"}}}"#))
	await conversation.caughtUp()
	#expect(conversation.tools.isEmpty)
}

/// What is written while a session starts is noted under its process and the folder the list gave it, also the moment
/// it opens: so it is found again for a session started there anew (review, P1).
@Test @MainActor func aMessageWrittenAsItStartsIsNotedWithItsFolder() async throws {
	let memory = Memory()
	let conversation = Conversation(pid: 1, sessionId: nil, found: .nothing, platform: memory)
	conversation.setFolder("/work/app")
	conversation.setTakesMessages(true)
	conversation.send("as it starts")
	let note = try #require(memory.files["note-1"])
	#expect(String(decoding: note, as: UTF8.self).contains("/work/app") && String(decoding: note, as: UTF8.self).contains("as it starts"))
}
