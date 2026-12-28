/// What the generated `Wire.swift` leans on.
import Foundation

/// Any JSON value: the parts of the protocol that carry a tool's own data.
public enum JSONValue: Codable, Hashable, Sendable {
	case null
	case bool(Bool)
	case number(Double)
	case string(String)
	case array([JSONValue])
	case object([String: JSONValue])

	public init(from decoder: any Decoder) throws {
		let value = try decoder.singleValueContainer()
		if value.decodeNil() {
			self = .null
		} else if let bool = try? value.decode(Bool.self) {
			self = .bool(bool)
		} else if let number = try? value.decode(Double.self) {
			self = .number(number)
		} else if let string = try? value.decode(String.self) {
			self = .string(string)
		} else if let array = try? value.decode([JSONValue].self) {
			self = .array(array)
		} else {
			self = .object(try value.decode([String: JSONValue].self))
		}
	}

	public func encode(to encoder: any Encoder) throws {
		var container = encoder.singleValueContainer()
		switch self {
		case .null: try container.encodeNil()
		case .bool(let value): try container.encode(value)
		case .number(let value):
			// A whole number stays one: the server checks for integers.
			if let whole = Int(exactly: value) { try container.encode(whole) } else { try container.encode(value) }
		case .string(let value): try container.encode(value)
		case .array(let value): try container.encode(value)
		case .object(let value): try container.encode(value)
		}
	}

	public subscript(key: String) -> JSONValue? {
		if case .object(let object) = self { object[key] } else { nil }
	}

	public var string: String? {
		if case .string(let value) = self { value } else { nil }
	}

	public var number: Double? {
		if case .number(let value) = self { value } else { nil }
	}

	public var bool: Bool? {
		if case .bool(let value) = self { value } else { nil }
	}

	public var array: [JSONValue]? {
		if case .array(let value) = self { value } else { nil }
	}
}

/// One RPC command. Its encoded form lacks only the `id` the connection adds.
public protocol WireCommand: Encodable, Hashable, Sendable {
	associatedtype Response: Decodable & Sendable
	static var name: String { get }
}

/// The response of a command that answers with nothing but success.
public struct NoData: Codable, Hashable, Sendable {
	public init() {}
	public init(from decoder: any Decoder) throws {}
	public func encode(to encoder: any Encoder) throws {}
}

struct WireKey: CodingKey, ExpressibleByStringLiteral {
	let stringValue: String
	var intValue: Int? { nil }

	init(stringLiteral value: String) { stringValue = value }
	init(stringValue: String) { self.stringValue = stringValue }
	init?(intValue: Int) { nil }
}

extension Decoder {
	/// The discriminator of a union, or nil when the object has none.
	func tag(_ key: WireKey) throws -> String? {
		try? container(keyedBy: WireKey.self).decode(String.self, forKey: key)
	}
}

extension KeyedDecodingContainer where Key == WireKey {
	/// A list that older servers sent as its only element.
	func scalarOrArray<Element: Decodable>(_ type: Element.Type, forKey key: WireKey) throws -> [Element]? {
		if let list = try? decodeIfPresent([Element].self, forKey: key) { return list }
		return try decodeIfPresent(Element.self, forKey: key).map { [$0] }
	}
}
