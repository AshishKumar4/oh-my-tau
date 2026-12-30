// The core's records as SwiftUI lists them: each by what identifies it in the core.
extension Entry: Identifiable {}
extension FollowAgent: Identifiable {}
extension ReplyBlock: Identifiable {}
extension Pending: Identifiable {}
extension Notice: Identifiable {}
extension NotTaken: Identifiable {
	public var id: String { submission }
}
