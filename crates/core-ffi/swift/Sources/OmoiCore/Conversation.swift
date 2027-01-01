import Foundation
import Observation

/// What the app gives the core: files and the connection. The core never opens either. It is asked on the main
/// actor, where the layer does what the core asks.
@MainActor public protocol ConversationPlatform: AnyObject {
	/// Keep `bytes` as the copy of `conversation`, in place of the one before, from now: `open` gives them at once, and a
	/// flush of the platform before the app ends writes them. `written` tells, on the main actor, once they are on disk:
	/// with nil, or with why they could not be.
	func save(_ bytes: Data, of conversation: String, written: @escaping @MainActor @Sendable (String?) -> Void)
	/// The copy of `conversation` as it was saved last, also while that is still being written.
	func open(_ conversation: String) -> Found
	/// Keep `bytes` as the note of process `pid`, which does not know its conversation yet, in place of the one before.
	func note(_ bytes: Data, of pid: Int64)
	func forgetNote(of pid: Int64)
	/// Send `command` (its JSON with its `type`; the platform adds an id of its own) to the session in process `pid`,
	/// opening the session first when `opens`, and hand the hub's message with its answer back in its place among the
	/// frames of this connection; `disconnected` when the connection is lost before it, or the call cannot go now.
	func call(_ command: Data, in pid: Int64, opens: Bool, answer: @escaping @MainActor (CallAnswer) -> Void)
}

/// One open session as SwiftUI reads it: one object for as long as it is open, whose properties change in place with
/// what the core says changed, never anew for one event. The core is asked on the main actor, so that what it holds is
/// what shows: what the user does acts on the conversation they see, at once, and a message is handed to the platform
/// to keep in the same step it is sent. Each answer of the core is applied, and what it asks for is done, before the
/// core is asked anything else. The bytes of a frame are read off the main actor, on a serial queue; what the connection
/// tells, and the follows that answer it, go by that queue too, so that the core hears them in the order they came.
/// What the app knows of the session from its list (its folder, its process, whether it takes messages) is told at once,
/// as what the user does is, so that what the user does next goes by it.
@MainActor @Observable
public final class Conversation {
	/// The process it runs in, which changes when its session is resumed in another.
	public private(set) var pid: Int64
	/// How many entries it has. The entries stay in the core: what is drawn of them crosses as `turns` and `rows`.
	public private(set) var entryCount: Int
	/// Grows with each change of the entries, and with nothing else.
	public private(set) var entriesRevision = 0
	/// The entries as they are now, asked of the core: for whoever reads them whole, such as a test.
	public var entries: [Entry] {
		_ = entriesRevision
		return core.entries()
	}
	/// The turns, in order, as the core reads them.
	public private(set) var turns: [ReadTurn]
	/// Grows with each change of `turns`, and with nothing else.
	public private(set) var turnsRevision = 0
	/// The rows of the list, ready to draw: changed from the first row that is not as it was, never above.
	public private(set) var rows: [ReadRow]
	/// Grows with each change of `rows`, and with nothing else.
	public private(set) var rowsRevision = 0
	public private(set) var reply: Reply?
	public private(set) var status: FollowStatus
	/// Every message of ours the conversation does not show yet, oldest first; those in the computer's line are named
	/// there too.
	public private(set) var outbox: [Pending]
	/// The computer's line, each message once, in the order the agent takes them.
	public private(set) var line: [InLine]
	/// The numbers of the messages the conversation has, among its last entries: one the computer still names as waiting
	/// waits no more, which it tells a moment after its entry.
	public private(set) var numbersHad: [String]
	public private(set) var tools: [String: RunningTool]
	/// Things to know that no entry keeps, newest last.
	public private(set) var notices: [Notice]
	/// Words of changes that did not take, for the drafts they came from: give each back once, then `gaveBack`.
	public private(set) var editsNotTaken: [NotTaken]
	public private(set) var state: ConversationState
	/// The last frame that could not be read, and why.
	public private(set) var unreadable: FrameError?

	public var sessionId: String? { state.sessionId }
	public var isCurrent: Bool { state.isCurrent }
	public var isAsking: Bool { state.isAsking }
	/// What shows is what is now, as far as the computer told: also from the file of a session that is busy.
	public var showsNow: Bool { state.showsNow }
	public var hasMore: Bool { state.hasMore }

	@ObservationIgnored private let core: Core
	@ObservationIgnored private weak var platform: (any ConversationPlatform)?
	@ObservationIgnored private let queue: DispatchQueue
	/// What waits for the outcome of a request the app made: a change, a take back, a page above. The core answers each
	/// once; whoever waits keeps this object alive meanwhile.
	@ObservationIgnored private var requests: [String: CheckedContinuation<Outcome, Never>] = [:]
	/// What the core is asked while an answer of it is applied: asked next, in order, so that what was asked for first is
	/// done first (a save before the one after it).
	@ObservationIgnored private var asked: [(Core) -> Update] = []
	@ObservationIgnored private var isApplying = false

	/// - Parameter found: what the platform has of the copy of `sessionId`.
	public init(pid: Int64, sessionId: String?, found: Found, platform: any ConversationPlatform) {
		self.pid = pid
		self.platform = platform
		core = Core(pid: pid, sessionId: sessionId, found: found)
		queue = DispatchQueue(label: "omoi.conversation.\(pid)")
		let opened = core.atOpen()
		(entryCount, reply, status, outbox, line, numbersHad) = (Int(opened.entryCount), opened.reply, opened.status, opened.outbox, opened.line, opened.had)
		(turns, rows) = (opened.turns, opened.rows)
		(tools, notices, editsNotTaken, state) = (opened.tools, opened.notices, opened.editsNotTaken, opened.state)
	}

	// MARK: In the order the connection read it

	/// A message of the computer's hub for this session, as the connection read it: the bytes of `{"s": …, "f": frame}`.
	public nonisolated func read(_ message: Data) {
		queue.async {
			do {
				let frame = try readFrame(message: message)
				DispatchQueue.main.async { MainActor.assumeIsolated { self.act { $0.receive(frame: frame) } } }
			} catch let error as FrameError {
				DispatchQueue.main.async { MainActor.assumeIsolated { self.unreadable = error } }
			} catch {
				preconditionFailure("the core throws only FrameError: \(error)")
			}
		}
	}

	public func lostConnection() { inOrder { $0.lostConnection() } }
	public func interrupted() { inOrder { $0.interrupted() } }

	// MARK: Following

	/// Asks for the conversation: at once, or once a wait after refusals is over.
	public func follow() { inOrder { $0.follow() } }
	/// The computer closed it right after answering: the next follow waits.
	public func refused() { inOrder { $0.refused() } }
	/// Loads the page above the first entry: `done(true)` once it came, `done(false)` when there is none to load now.
	public func loadOlder() async -> Outcome {
		await request { request in self.act { $0.loadOlder(request: request) } }
	}
	/// Loads the steps the computer keeps back from entry `from` on, the last of them where there are many: `done(true)`
	/// once they are in their row.
	public func unfold(_ from: String) async -> Outcome {
		await request { request in self.act { $0.unfold(from: from, request: request) } }
	}
	/// The copy that could not be read while the phone was locked can be read now.
	public func unlocked() { inOrder { $0.unlocked() } }
	/// Whether the session takes messages: one that is only read would refuse them for good.
	public func setTakesMessages(_ takes: Bool) { act { $0.setTakesMessages(takes: takes) } }
	public func setEnded(_ ended: Bool) { act { $0.setEnded(ended: ended) } }
	/// The folder the list says it works in: with its process, it names what was written before it knew its conversation.
	public func setFolder(_ folder: String?) { act { $0.setFolder(folder: folder) } }
	/// The conversation goes on in process `pid`: what is asked from now on goes there.
	public func moved(to pid: Int64) {
		self.pid = pid
		core.moved(pid: pid)
	}

	/// Opened again after the app let it go, in process `pid`, which has its conversation now: the next follow goes at
	/// once, from where it was left.
	public func goesOn(in pid: Int64) {
		self.pid = pid
		act { $0.goesOn(pid: pid) }
	}

	// MARK: What the user does

	/// Sends a message, now or as soon as the computer can be reached; while the session works, it steers it. Its id
	/// is its number on every try. `isComposed`: the composer's own message, which holds the draft of before a restart.
	@discardableResult
	public func send(_ text: String, images: [Data] = [], isComposed: Bool = false) -> String {
		let id = UUID().uuidString
		let pictures = images.map { Picture(data: $0, mimeType: "image/jpeg") }
		act { $0.send(id: id, text: text, images: pictures, composed: isComposed) }
		return id
	}

	public func discard(_ id: String) { act { $0.discard(id: id) } }

	/// Pins `text` word for word for the agent and every subagent (`/keep`), as a command typed in the message field goes.
	public func pin(_ text: String) { act { $0.pin(id: UUID().uuidString, text: text) } }
	/// Unpins the pin at `index` of the status's pins, by its place (`/kept drop`): until the pins change, or the session
	/// answered without changing them, no other goes (`state.isUnpinning`).
	public func unpin(_ index: Int) { act { $0.unpin(id: UUID().uuidString, index: UInt32(index)) } }
	public func retry(_ id: String) { act { $0.retry(id: id) } }

	/// Changes a message of ours that waits in the computer's line, where it stands (CONTRACT 3e): `done(true)` once it
	/// took, `done(false)` when the agent had it already, whose words then come back in `editsNotTaken`; `failed` with
	/// why when it could not go, or its answer was lost (the message's entry tells then).
	/// - Parameter images: none keeps its pictures, an empty list takes them away, a list puts these in their place.
	public func edit(_ id: String, to text: String, images: [Data]? = nil) async -> Outcome {
		let pictures = images.map { $0.map { Picture(data: $0, mimeType: "image/jpeg") } }
		return await request { change in self.act { $0.edit(change: change, id: id, text: text, images: pictures) } }
	}

	/// Takes a message of ours out of the computer's line by its number: `done(true)` once it is out, its whole words
	/// and pictures in `editsNotTaken`; `done(false)` when the agent had it; `failed` with why when it could not go.
	public func takeBack(_ id: String) async -> Outcome {
		await request { request in self.act { $0.takeBack(request: request, id: id) } }
	}

	/// Asks the core under a request of its own, and waits for its outcome.
	private func request(_ ask: (String) -> Void) async -> Outcome {
		await withCheckedContinuation { done in
			let request = UUID().uuidString
			requests[request] = done
			ask(request)
		}
	}

	/// The words of the change of `submission` that did not take were given back to the user.
	public func gaveBack(_ submission: String) { act { $0.gaveBack(submission: submission) } }

	/// Our message `id` waits for the agent and can be changed where it stands now.
	public func canEdit(_ id: String) -> Bool { outbox.contains { $0.id == id && $0.editable } }
	/// Our message `id` waits for the agent and can be taken out of the computer's line now.
	public func canTakeBack(_ id: String) -> Bool { outbox.contains { $0.id == id && $0.canTakeBack } }

	// MARK: What was written before a restart

	/// A note the platform kept for this process and folder before a restart; bytes that hold none change nothing.
	public func restore(_ note: Data) { act { $0.restore(note: note) } }
	/// The draft of before a restart, for the composer, once.
	public func takeDraft() -> Draft? { core.takeDraft() }
	/// The draft of before a restart was let go: the user emptied it.
	public func settleDraft() { act { $0.settleDraft() } }

	/// Returns once every frame read so far, and all the connection and the following told, has been taken in and applied
	/// here.
	public func caughtUp() async {
		await withCheckedContinuation { done in queue.async { DispatchQueue.main.async { done.resume() } } }
	}

	// MARK: Within

	/// Asks the core after all the connection told before, which may still be read: in the order it came.
	private func inOrder(_ work: @escaping @Sendable (Core) -> Update) {
		queue.async { DispatchQueue.main.async { MainActor.assumeIsolated { self.act(work) } } }
	}

	/// Asks the core, applies what it changed and does what it asks for; asked while an answer is applied, once that is.
	private func act(_ work: @escaping (Core) -> Update) {
		asked.append(work)
		guard !isApplying else { return }
		isApplying = true
		defer { isApplying = false }
		while !asked.isEmpty { apply(asked.removeFirst()(core)) }
	}

	private func apply(_ update: Update) {
		for change in update.changes { take(change) }
		for effect in update.effects { run(effect) }
	}

	private func take(_ change: Change) {
		switch change {
		case .entries(let count):
			entryCount = Int(count)
			entriesRevision += 1
		case .reply(let reply): self.reply = reply
		case .begun(let block): reply?.blocks.append(block)
		case .appended(let block, let text):
			if let at = reply?.blocks.firstIndex(where: { $0.id == block }) { reply?.blocks[at].text += text }
		case .code(let block):
			if let at = reply?.blocks.firstIndex(where: { $0.id == block.id }) { reply?.blocks[at] = block }
		case .status(let status):
			let agents = self.status.agents
			self.status = status
			self.status.agents = agents
		case .agents(let put, let gone):
			if status.agents == nil { status.agents = [] }
			for agent in put {
				if let at = status.agents?.firstIndex(where: { $0.id == agent.id }) { status.agents?[at] = agent } else { status.agents?.append(agent) }
			}
			if !gone.isEmpty {
				let gone = Set(gone)
				status.agents?.removeAll { gone.contains($0.id) }
			}
		case .allAgents(let agents): status.agents = agents
		case .waiting(let outbox, let line, let had): (self.outbox, self.line, numbersHad) = (outbox, line, had)
		case .tool(let call, let tool): tools[call] = tool
		case .toolsGone(let calls): for call in calls { tools[call] = nil }
		case .notices(let notices): self.notices = notices
		case .state(let state): self.state = state
		case .notTaken(let changes): editsNotTaken = changes
		case .turns(let from, let told):
			turnsRevision += 1
			turns.replaceSubrange(Int(from)..., with: told)
		case .rows(let from, let told):
			rowsRevision += 1
			rows.replaceSubrange(Int(from)..., with: told)
		case .items(let row, let from, let told, let tally):
			guard case .work(let id, var items, _) = rows[Int(row)] else { preconditionFailure("the core tells items of a phase only") }
			rowsRevision += 1
			items.replaceSubrange(Int(from)..., with: told)
			rows[Int(row)] = .work(id: id, items: items, tally: tally)
		case .answered(let request, let outcome): requests.removeValue(forKey: request)?.resume(returning: outcome)
		}
	}

	private func run(_ effect: Effect) {
		guard let platform else { return }
		switch effect {
		case .save(let conversation, let save, let bytes):
			// Heard in order with what the connection told meanwhile: a session closed before the save was written is
			// closed by then, and a change saved with it does not go.
			platform.save(bytes, of: conversation) { [weak self] why in
				self?.inOrder { core in why.map { core.notSaved(save: save, why: $0) } ?? core.saved(save: save) }
			}
		case .note(let pid, let bytes): platform.note(bytes, of: pid)
		case .forgetNote(let pid): platform.forgetNote(of: pid)
		case .open(let conversation):
			let found = platform.open(conversation)
			act { $0.opened(conversation: conversation, found: found) }
		case .call(let call, let command, let opens):
			platform.call(Data(command.utf8), in: pid, opens: opens) { [weak self] answer in
				self?.inOrder { $0.answered(call: call, answer: answer) }
			}
		case .wake(let wake, let afterMs):
			Task { [weak self] in
				// It throws only when cancelled, which this task never is.
				try? await Task.sleep(for: .milliseconds(afterMs))
				self?.act { $0.woke(wake: wake) }
			}
		}
	}
}

