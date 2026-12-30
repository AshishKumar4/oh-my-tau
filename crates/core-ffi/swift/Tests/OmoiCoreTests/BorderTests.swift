import Foundation
import OmoiCore
import Testing

/// The core answers Swift: the first snapshot crosses whole, a word only as that word, and bytes that are no frame as
/// an error. A message goes once its copy is saved.
@Test func theCoreAnswersSwift() throws {
	let conversation = Conversation(pid: 1, sessionId: "a", found: .nothing)
	let snapshot = #"{"type":"snapshot","snapshot":{"entries":[{"type":"message","id":"e1","message":{"role":"user","content":[{"type":"text","text":"hi"}]}}],"reset":true,"hasMore":false,"status":{"sessionId":"a"},"reply":[{"type":"live","phase":"start"},{"type":"live","text":"Hel"}]}}"#
	_ = try conversation.read(frame: Data(snapshot.utf8))
	let view = conversation.view()
	#expect(view.entries.map(\.id) == ["e1"])
	#expect(view.reply?.blocks.map(\.text) == ["Hel"])
	let word = try conversation.read(frame: Data(#"{"type":"live","text":"lo"}"#.utf8))
	#expect(word.changes == [.appended(block: 0, text: "lo")])
	#expect(throws: FrameError.self) { try conversation.read(frame: Data("{".utf8)) }

	_ = conversation.setTakesMessages(takes: true)
	let kept = conversation.send(id: "m1", text: "hello", images: [])
	guard case .save(_, let save, _) = kept.effects.last else { Issue.record("kept first: \(kept)"); return }
	let sent = conversation.saved(save: save)
	guard case .call(_, let command) = sent.effects.first else { Issue.record("then sent: \(sent)"); return }
	#expect(command.contains(#""submission":"m1""#))
}
