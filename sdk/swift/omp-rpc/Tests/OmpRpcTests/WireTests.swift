import Foundation
import Testing

@testable import OmpRpc

/// Every kind of frame a live terminal session sent to a remote client, recorded from omp.
private func recordedFrames() throws -> [Data] {
	let file = try #require(Bundle.module.url(forResource: "session", withExtension: "jsonl", subdirectory: "Fixtures"))
	return try Data(contentsOf: file).split(separator: UInt8(ascii: "\n")).map { Data($0) }
}

private struct Envelope: Decodable {
	var type: String
	var command: String?
	var success: Bool?
}

private struct Answer<Response: Decodable>: Decodable {
	var data: Response
}

private func roundTrips<Value: Codable & Equatable>(_ value: Value) throws -> Bool {
	try JSONDecoder().decode(Value.self, from: JSONEncoder().encode(value)) == value
}

@Test func `every recorded event decodes to its own type and survives a round trip`() throws {
	var kinds: Set<String> = []
	for line in try recordedFrames() {
		let envelope = try JSONDecoder().decode(Envelope.self, from: line)
		guard envelope.type != "response" else { continue }
		let frame = try JSONDecoder().decode(Wire.RpcNotification.self, from: line)
		if case .unknown = frame { Issue.record("\(envelope.type) is unknown") }
		#expect(try roundTrips(frame))
		kinds.insert(envelope.type)
	}
	#expect(kinds.isSuperset(of: ["message_update", "tool_execution_end", "extension_ui_request", "queue_update"]))
}

@Test func `every recorded response decodes as its command declares`() throws {
	func check<Command: WireCommand>(_: Command.Type) -> (Data) throws -> Void {
		{ _ = try JSONDecoder().decode(Answer<Command.Response>.self, from: $0) }
	}
	let responses: [String: (Data) throws -> Void] = [
		"get_status": check(Wire.Command.GetStatus.self),
		"get_state": check(Wire.Command.GetState.self),
		"get_history_page": check(Wire.Command.GetHistoryPage.self),
		"get_messages": check(Wire.Command.GetMessages.self),
		"get_session_stats": check(Wire.Command.GetSessionStats.self),
		"get_model_picker": check(Wire.Command.GetModelPicker.self),
		"get_available_commands": check(Wire.Command.GetAvailableCommands.self),
		"get_available_thinking_levels": check(Wire.Command.GetAvailableThinkingLevels.self),
		"get_subagents": check(Wire.Command.GetSubagents.self),
		"new_session": check(Wire.Command.NewSession.self),
		"switch_session": check(Wire.Command.SwitchSession.self),
		"set_form_dialog": check(Wire.Command.SetFormDialog.self),
	]
	var checked: Set<String> = []
	for line in try recordedFrames() {
		let envelope = try JSONDecoder().decode(Envelope.self, from: line)
		guard envelope.success == true, let command = envelope.command, let response = responses[command] else { continue }
		try response(line)
		checked.insert(command)
	}
	#expect(checked == Set(responses.keys))
}

@Test func `a newer omp's frames, enum values and fields do not break an older app`() throws {
	let frame = Data(#"{"type":"something_new","payload":{"a":[1,2.5,null]}}"#.utf8)
	let unknown = try JSONDecoder().decode(Wire.RpcNotification.self, from: frame)
	guard case .unknown(let raw) = unknown else { Issue.record("expected unknown"); return }
	#expect(raw["payload"]?["a"] == .array([.number(1), .number(2.5), .null]))
	let span = try JSONDecoder().decode(Wire.FormSpan.self, from: Data(#"{"text":"x","style":"glow","added":1}"#.utf8))
	#expect(span.style == .init(rawValue: "glow"))
}

@Test func `a command carries its name and only the parameters given`() throws {
	let page = try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(Wire.Command.GetHistoryPage(limit: 50)))
	#expect(page == .object(["type": .string("get_history_page"), "limit": .number(50)]))
}

@Test func `a required parameter that may be null is sent as null, not left out`() throws {
	let filter = try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(Wire.Command.SetEventFilter(events: nil)))
	#expect(filter == .object(["type": .string("set_event_filter"), "events": .null]))
}
