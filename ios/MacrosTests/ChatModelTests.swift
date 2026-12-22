import Foundation
import Synchronization
import Testing
@testable import Macros

// A server for the chat: the turn answer is set per test; day reads and undo answer with fixtures.
private final class ChatServer: Sendable {
    struct Answer: Sendable {
        var status = 200
        var headers: [String: String] = [:]
        var body = Data()
    }

    let turn = Mutex(Answer())
    // When set, a turn waits for a signal before it answers.
    let hold = Mutex<DispatchSemaphore?>(nil)
    private let turnData = Mutex<[Data]>([])
    private let undoData = Mutex<[Data]>([])
    private let confirmData = Mutex<[Data]>([])
    let confirm = Mutex(Answer())
    let paths = Mutex<[String]>([])

    func handle(_ request: URLRequest) -> (status: Int, headers: [String: String], body: Data) {
        let path = request.url?.path() ?? ""
        paths.withLock { $0.append(path) }
        let body = request.httpBody ?? request.httpBodyStream.map(Self.read) ?? Data()
        switch path {
        case "/api/assistant/turns":
            turnData.withLock { $0.append(body) }
            hold.withLock { $0 }?.wait()
            let answer = turn.withLock { $0 }
            return (answer.status, answer.headers, answer.body)
        case let path where path.hasPrefix("/api/assistant/proposals/"):
            confirmData.withLock { $0.append(body) }
            let answer = confirm.withLock { $0 }
            return (answer.status, answer.headers, answer.body)
        case "/api/diary/undo":
            undoData.withLock { $0.append(body) }
            return (200, [:], try! Fixture.data("undo"))
        default:
            return (200, [:], try! Fixture.data("day"))
        }
    }

    var turnBodies: [[String: Any]] { turnData.withLock { $0 }.map(Self.object) }
    var undoBodies: [[String: Any]] { undoData.withLock { $0 }.map(Self.object) }
    var confirmBodies: [[String: Any]] { confirmData.withLock { $0 }.map(Self.object) }

    func answerConfirm(_ status: Int, _ json: Any) {
        let body = try! JSONSerialization.data(withJSONObject: json)
        confirm.withLock { $0 = Answer(status: status, body: body) }
    }

    private static func object(_ data: Data) -> [String: Any] {
        (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
    }

    func answer(_ status: Int, _ json: Any, headers: [String: String] = [:]) {
        let body = try! JSONSerialization.data(withJSONObject: json)
        turn.withLock { $0 = Answer(status: status, headers: headers, body: body) }
    }

    private static func read(_ stream: InputStream) -> Data {
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let count = stream.read(&buffer, maxLength: buffer.count)
            if count <= 0 { break }
            data.append(buffer, count: count)
        }
        return data
    }
}

private func fixtureObject(_ name: String) throws -> [String: Any] {
    try JSONSerialization.jsonObject(with: Fixture.data(name)) as! [String: Any]
}

private func turnJSON(
    reply: String, writes: [(String, String)] = [], choices: [[String: Any]] = [], stopped: Bool = false,
    incomplete: Bool = false
) throws -> [String: Any] {
    [
        "reply": reply,
        "writes": try writes.map { tool, fixture in ["tool": tool, "output": try fixtureObject(fixture)] },
        "choices": choices,
        "model": NSNull(),
        "stopped_at_step_limit": stopped,
        "incomplete": incomplete,
    ]
}

private func proposalJSON(macros: Bool = true, grams: Any = 191) -> [String: Any] {
    [
        "id": "6f1c2a52-6c34-4d0e-9a7e-2f6f4f1d9b11", "name": "Sweet popcorn, medium", "brand": "ODEON",
        "serving_name": "Medium", "serving_grams": grams, "kcal": 876.74,
        "protein_g": macros ? 13.66 : NSNull(), "carbs_g": macros ? 117.29 : NSNull(), "fat_g": macros ? 35.45 : NSNull(),
        "source_url": "https://www.odeon.co.uk/media/nutrition.pdf", "source_kind": "official",
    ]
}

private var yoghurtChoices: [[String: Any]] {
    [
    [
        "label": "Fage Total 0%, 1 pot",
        "food": [
            "id": "f1", "name": "Fage Total 0%", "brand": "Fage", "serving_label": "1 pot (170 g)", "kcal": 97,
            "protein_g": 17, "carbs_g": 5.1, "fat_g": 0,
        ],
    ],
    ["label": "Something else", "food": NSNull()],
    ]
}

// Start-up that waits until the test lets it finish, and records what the recording was asked to do.
@MainActor
private final class FakeRecording: DictationRecording {
    var started = false
    var cancelled = false
    var finished = false
    func start() throws { started = true }
    func finish() async { finished = true }
    func cancel() async { cancelled = true }
}

@MainActor
struct ChatModelTests {
    private let today = "2026-11-02"

    private func makeChat(
        _ server: ChatServer = ChatServer(), defaults: UserDefaults = UserDefaults(suiteName: "test-\(UUID().uuidString)")!,
        now: @escaping () -> Date = { .now }, today: @escaping () -> IsoDate = { "2026-11-02" }
    ) -> (ChatModel, DiaryStore, LiveAPI, UserDefaults) {
        let (api, _, _) = StubURLProtocol.api { server.handle($0) }
        let diary = DiaryStore(api: api, toasts: ToastCenter(), today: today)
        return (ChatModel(
            api: api, diary: diary, defaults: defaults,
            photos: ChatPhotos(directory: URL.temporaryDirectory.appending(path: "chat-\(UUID().uuidString)")), userId: "u1", now: now, today: today), diary, api, defaults)
    }

    // MARK: Request

    @Test func historyKeepsTheLast20SentMessagesAndRepliesAsText() throws {
        var messages: [ChatMessage] = []
        for index in 0..<15 {
            messages.append(ChatMessage(kind: .user("u\(index)")))
            messages.append(ChatMessage(kind: .reply("r\(index)")))
        }
        let card = ChatCard(tool: .logFoods, result: try Fixture.decode(DiaryWriteResult.self, "log-foods"))
        messages.append(ChatMessage(kind: .card(card)))
        messages.append(ChatMessage(kind: .notice("The assistant stopped before it replied.")))
        messages.append(ChatMessage(kind: .user("failed"), state: .failed(SendFailure(line: "Not sent."))))
        messages.append(ChatMessage(kind: .reply(String(repeating: "a", count: 5000))))
        messages.append(ChatMessage(kind: .user("now")))

        let history = ChatModel.history(before: messages.count - 1, in: messages)

        #expect(history.count == 20)
        #expect(history.first == AssistantHistoryMessage(role: .assistant, content: "r5"))
        #expect(history.dropLast().last == AssistantHistoryMessage(role: .assistant, content: "r14"))
        #expect(history.last?.content.count == 4000)
        #expect(!history.contains { $0.content == "failed" || $0.content == "now" })
    }

    @Test func theRequestCarriesHistoryAndMessage() throws {
        let request = AssistantTurnRequest(
            turnId: "t1",
            history: [AssistantHistoryMessage(role: .user, content: "Two eggs"), AssistantHistoryMessage(role: .assistant, content: "Logged.")],
            message: "And toast")
        let object = try JSONSerialization.jsonObject(with: JSON.encoder.encode(request)) as! [String: Any]
        #expect(object["message"] as? String == "And toast")
        #expect(object["turn_id"] as? String == "t1")
        let history = object["history"] as! [[String: String]]
        #expect(history == [["role": "user", "content": "Two eggs"], ["role": "assistant", "content": "Logged."]])
    }

    @Test func aSendGoesWithTheConversationSoFar() async throws {
        let server = ChatServer()
        server.answer(200, try turnJSON(reply: "Logged."))
        let (chat, _, _, _) = makeChat(server)

        await chat.send("  Two eggs  ")
        await chat.send("And toast")

        let bodies = server.turnBodies
        #expect(bodies.count == 2)
        #expect(bodies[0]["message"] as? String == "Two eggs")
        #expect((bodies[0]["history"] as? [Any])?.isEmpty == true)
        let history = bodies[1]["history"] as? [[String: String]]
        #expect(history == [["role": "user", "content": "Two eggs"], ["role": "assistant", "content": "Logged."]])
    }

    // MARK: Response

    @Test func everyWriteToolDecodes() throws {
        let tools = [
            ("log_foods", "log-foods"), ("quick_add", "quick-add"), ("log_saved_meal", "log-saved-meal"),
            ("update_entry", "update-entry"), ("delete_entries", "delete-entries"), ("undo", "undo"),
        ]
        let data = try JSONSerialization.data(withJSONObject: try turnJSON(reply: "Done.", writes: tools, stopped: true))
        let turn = try JSON.decoder.decode(AssistantTurn.self, from: data)

        #expect(turn.writes.map(\.tool) == [.logFoods, .quickAdd, .logSavedMeal, .updateEntry, .deleteEntries, .undo])
        #expect(turn.writes[0].output.operationId == (try Fixture.decode(DiaryWriteResult.self, "log-foods")).operationId)
        #expect(turn.writes[2].output.items.count == 2)
        #expect(turn.writes[5].output.undoneOperationId == turn.writes[4].output.operationId)
        #expect(turn.model == nil)
        #expect(turn.stoppedAtStepLimit)
    }

    @Test func aTurnAddsACardPerWriteThenTheReplyAndReloadsTheDiary() async throws {
        let server = ChatServer()
        server.answer(200, try turnJSON(reply: "Logged to **lunch**.", writes: [("log_foods", "log-foods")]))
        let (chat, diary, _, _) = makeChat(server)
        let revision = diary.revision

        #expect(await chat.send("Toast"))

        #expect(chat.messages.count == 3)
        #expect(chat.messages[0].state == .sent)
        guard case .card(let card) = chat.messages[1].kind else { Issue.record("Expected a card"); return }
        #expect(card.tool == .logFoods)
        #expect(chat.messages[2].kind == .reply("Logged to **lunch**."))
        #expect(diary.days[today] != nil)
        #expect(diary.revision > revision)
        #expect(!chat.isSending)
    }

    @Test func anEmptyReplyAtTheStepLimitLeavesANotice() async throws {
        let server = ChatServer()
        server.answer(200, try turnJSON(reply: " ", stopped: true))
        let (chat, _, _, _) = makeChat(server)

        await chat.send("Everything I ate this week")

        #expect(chat.messages.last?.kind == .notice("The assistant stopped before it replied."))
    }

    // The sample server takes 1.5 seconds a turn, without blocking a loading thread.
    @Test func aSecondSendWaitsForTheReply() async throws {
        let api = SampleAPI(today: today)
        let diary = DiaryStore(api: api, toasts: ToastCenter()) { "2026-11-02" }
        let chat = ChatModel(api: api, diary: diary, defaults: UserDefaults(suiteName: "test-\(UUID().uuidString)")!) {
            "2026-11-02"
        }

        let first = Task { await chat.send("Toast for lunch") }
        while !chat.isSending { await Task.yield() }
        #expect(await chat.send("And a banana") == false)
        #expect(await first.value)

        #expect(chat.messages.filter { if case .user = $0.kind { true } else { false } }.count == 1)
        #expect(!chat.isSending)
    }

    // MARK: Undo

    @Test func undoOnACardUndoesItsOperationAndStrikesItThrough() async throws {
        let server = ChatServer()
        server.answer(200, try turnJSON(reply: "Logged.", writes: [("log_foods", "log-foods")]))
        let (chat, _, _, _) = makeChat(server)
        await chat.send("Toast")
        try #require(chat.messages.count == 3, "\(chat.messages)")
        let cardId = chat.messages[1].id
        guard case .card(let card) = chat.messages[1].kind else { Issue.record("Expected a card"); return }

        await chat.undo(cardId)

        #expect(server.undoBodies.first?["operation_id"] as? String == card.result.operationId)
        guard case .card(let undone) = chat.messages[1].kind else { Issue.record("Expected a card"); return }
        #expect(undone.undone)
        #expect(undone.struck)
        #expect(!undone.canUndo)
        #expect(undone.title(today: today) == "Undone")
    }

    @Test func anUndoByTheAssistantMarksTheCardItReversed() async throws {
        let server = ChatServer()
        server.answer(200, try turnJSON(reply: "Removed.", writes: [("delete_entries", "delete-entries")]))
        let (chat, _, _, _) = makeChat(server)
        await chat.send("Remove the bread")
        server.answer(200, try turnJSON(reply: "Put it back.", writes: [("undo", "undo")]))

        await chat.send("Put it back")

        guard case .card(let delete) = chat.messages[1].kind, case .card(let undo) = chat.messages[4].kind else {
            Issue.record("Expected two cards")
            return
        }
        #expect(delete.undone)
        #expect(!undo.canUndo)
    }

    // MARK: Errors

    @Test func failuresMapToTheBoardWords() {
        #expect(SendFailure.from(APIError.offline) == SendFailure(line: "Not sent. No connection."))
        let start = Date(timeIntervalSince1970: 1000)
        let limited = SendFailure.from(APIError.rateLimited(retryAfter: 30), now: start)
        #expect(limited.text(at: start) == "Not sent. Try again in 30 s.")
        #expect(limited.text(at: start.addingTimeInterval(30)) == "Not sent.")
        #expect(SendFailure.from(APIError.server(status: 409, code: "turn_in_progress", currentVersion: nil)).retryable)
        let disabled = SendFailure.from(APIError.server(status: 503, code: "assistant_disabled", currentVersion: nil))
        #expect(disabled.notice == "Chat is off. The server has no OpenRouter key.")
        #expect(!disabled.retryable)
        let unavailable = SendFailure.from(APIError.server(status: 502, code: "assistant_unavailable", currentVersion: nil))
        #expect(unavailable.retryable)
        #expect(SendFailure.from(APIError.server(status: 400, code: "invalid_request", currentVersion: nil)).line
            == "Not sent. Check the values and try again.")
    }

    @Test func chatOffShowsTheNoticeAndIsNotRetried() async throws {
        let server = ChatServer()
        server.answer(503, ["error": "assistant_disabled"])
        let (chat, _, _, _) = makeChat(server)

        await chat.send("Toast")

        #expect(chat.messages.count == 1)
        #expect(chat.messages[0].failure?.notice == "Chat is off. The server has no OpenRouter key.")
        #expect(server.turnBodies.count == 1)
    }

    @Test func aRateLimitedTurnDoesNotHoldTheOtherRequests() async throws {
        let server = ChatServer()
        server.answer(429, ["error": "rate_limited"], headers: ["Retry-After": "40"])
        let (chat, diary, _, _) = makeChat(server)

        await chat.send("Toast")
        await diary.load(today)

        #expect(chat.messages[0].failure?.retryAt != nil)
        #expect(diary.loadErrors[today] == nil)
        #expect(diary.days[today] != nil)
    }

    @Test func retrySendsTheFailedMessageAgainAtTheEnd() async throws {
        let server = ChatServer()
        server.answer(502, ["error": "assistant_unavailable"])
        let (chat, _, _, _) = makeChat(server)
        await chat.send("Toast")
        let failed = chat.messages[0]
        #expect(failed.failure?.line == "No reply. The assistant is not available now.")
        server.answer(200, try turnJSON(reply: "Logged."))

        await chat.retry(failed.id)

        #expect(chat.messages.map(\.kind) == [.user("Toast"), .reply("Logged.")])
        #expect(chat.messages[0].state == .sent)
        #expect(server.turnBodies.count == 2)
    }

    // MARK: Day and storage

    @Test func aNewDayStartsAnEmptyChat() async throws {
        let server = ChatServer()
        server.answer(200, try turnJSON(reply: "Logged."))
        var now = "2026-11-02"
        let (chat, _, _, defaults) = makeChat(server, today: { now })
        await chat.send("Toast")
        #expect(chat.messages.count == 2)

        now = "2026-11-03"
        chat.startNewDayIfNeeded()
        #expect(chat.messages.isEmpty)
        #expect(chat.day == "2026-11-03")

        await chat.send("Porridge")
        #expect((server.turnBodies.last?["history"] as? [Any])?.isEmpty == true)
        let reopened = makeChat(server, defaults: defaults, today: { "2026-11-04" }).0
        #expect(reopened.messages.isEmpty)
    }

    @Test func todaysChatSurvivesARelaunchWithItsCards() async throws {
        let server = ChatServer()
        server.answer(200, try turnJSON(reply: "Logged.", writes: [("log_saved_meal", "log-saved-meal")]))
        let (chat, _, _, defaults) = makeChat(server)
        await chat.send("My usual breakfast")

        let reopened = makeChat(server, defaults: defaults).0

        #expect(reopened.messages == chat.messages)
        guard case .card(let card) = reopened.messages[1].kind else { Issue.record("Expected a card"); return }
        #expect(card.result.items.count == 2)
    }

    @Test func aMessageSendingWhenTheAppClosedCanBeSentAgain() throws {
        let defaults = UserDefaults(suiteName: "test-\(UUID().uuidString)")!
        let transcript = ChatTranscript(day: today, messages: [ChatMessage(kind: .user("Toast"), state: .sending)])
        defaults.set(try JSONEncoder().encode(transcript), forKey: ChatModel.storageKey("u1"))

        let chat = makeChat(defaults: defaults).0

        #expect(chat.messages[0].failure == .interrupted)
        #expect(chat.messages[0].failure?.retryable == true)
    }

    // MARK: Cards

    @Test func cardTitlesSayWhatChangedAndWhere() throws {
        let log = ChatCard(tool: .logFoods, result: try Fixture.decode(DiaryWriteResult.self, "log-foods"))
        #expect(log.title(today: log.result.date) == "Added to \(log.result.items[0].meal.lowercased)")
        #expect(log.title(today: "2026-12-01").hasSuffix(", \(Dates.shortText(log.result.date))"))
        let update = ChatCard(tool: .updateEntry, result: try Fixture.decode(DiaryWriteResult.self, "update-entry"))
        #expect(update.title(today: update.result.date) == "Changed in dinner")
        let delete = ChatCard(tool: .deleteEntries, result: try Fixture.decode(DiaryWriteResult.self, "delete-entries"))
        #expect(delete.title(today: delete.result.date) == "Removed from dinner")
        #expect(delete.struck)
        #expect(!delete.canEdit)
        let quickAdd = ChatCard(tool: .quickAdd, result: try Fixture.decode(DiaryWriteResult.self, "quick-add"))
        #expect(quickAdd.title(today: quickAdd.result.date) == "Added to snacks")
    }

    @Test func cardTotalsAddTheEntriesEnergy() throws {
        var card = ChatCard(tool: .logSavedMeal, result: try Fixture.decode(DiaryWriteResult.self, "log-saved-meal"))
        #expect(card.totalKcal == .complete(282))
        card.result.items[1].nutrients.energyKcal = nil
        #expect(card.totalKcal == .atLeast(190, unknownEntries: 1))
    }

    // MARK: Turn safety

    @Test func retryUsesTheSameTurnIdAsTheFailedAttemptAlsoAfterARelaunch() async throws {
        let server = ChatServer()
        server.answer(502, ["error": "assistant_unavailable"])
        let (chat, _, _, defaults) = makeChat(server)
        await chat.send("Two eggs")
        await chat.retry(chat.messages[0].id)
        let reopened = makeChat(server, defaults: defaults).0
        server.answer(200, try turnJSON(reply: "Logged."))
        await reopened.retry(reopened.messages[0].id)
        await reopened.send("And toast")

        let ids = server.turnBodies.compactMap { $0["turn_id"] as? String }
        #expect(ids.count == 4)
        #expect(Set(ids.prefix(3)).count == 1)
        #expect(ids[0] == ids[0].lowercased() && UUID(uuidString: ids[0]) != nil)
        #expect(ids[3] != ids[0])
    }

    @Test func aTurnStillRunningOnTheServerIsAmbiguous() async throws {
        let server = ChatServer()
        server.answer(409, ["error": "turn_in_progress"])
        let (chat, _, _, _) = makeChat(server)

        await chat.send("Two eggs")

        #expect(chat.messages[0].failure?.retryable == true)
        #expect(server.paths.withLock { $0 }.contains("/api/diary/days/\(today)"))
    }

    @Test func aReplyThatCannotBeReadReloadsTheDiary() async throws {
        let server = ChatServer()
        server.answer(200, ["reply": 3])
        let (chat, _, _, _) = makeChat(server)

        await chat.send("Two eggs")

        #expect(chat.messages[0].failure?.retryable == true)
        #expect(server.paths.withLock { $0 }.contains("/api/diary/days/\(today)"))
    }

    @Test func anIncompleteTurnShowsItsReplyAndCards() async throws {
        let server = ChatServer()
        server.answer(200, try turnJSON(reply: "I stopped early.", writes: [("log_foods", "log-foods")], incomplete: true))
        let (chat, _, _, _) = makeChat(server)

        await chat.send("Two eggs")

        #expect(chat.messages.count == 3)
        #expect(chat.messages[2].kind == .reply("I stopped early."))
    }

    @Test func aReplyAfterSignOutIsDroppedAndNotSaved() async throws {
        let server = ChatServer()
        server.answer(200, try turnJSON(reply: "Logged.", writes: [("log_foods", "log-foods")]))
        let gate = DispatchSemaphore(value: 0)
        server.hold.withLock { $0 = gate }
        let (chat, diary, _, defaults) = makeChat(server)
        let revision = diary.revision

        let turn = Task { await chat.send("Two eggs") }
        while !chat.isSending { await Task.yield() }
        chat.signedOut()
        gate.signal()
        _ = await turn.value

        #expect(chat.messages.isEmpty)
        #expect(!chat.isSending)
        #expect(defaults.data(forKey: ChatModel.storageKey("u1")) == nil)
        #expect(diary.revision == revision)
        chat.signedIn(as: "u2")
        #expect(chat.messages.isEmpty)
    }

    @Test func clearWhileATurnRunsDropsTheReplyButTheDiaryReloads() async throws {
        let server = ChatServer()
        server.answer(200, try turnJSON(reply: "Logged.", writes: [("log_foods", "log-foods")]))
        let gate = DispatchSemaphore(value: 0)
        server.hold.withLock { $0 = gate }
        let (chat, diary, _, defaults) = makeChat(server)
        let revision = diary.revision

        let turn = Task { await chat.send("Two eggs") }
        while !chat.isSending { await Task.yield() }
        chat.clear()
        #expect(!chat.isSending)
        gate.signal()
        _ = await turn.value

        #expect(chat.messages.isEmpty)
        #expect(defaults.data(forKey: ChatModel.storageKey("u1")) == nil)
        #expect(diary.revision > revision)
    }

    @Test func eachUserHasTheirOwnTranscript() async throws {
        let server = ChatServer()
        server.answer(200, try turnJSON(reply: "Logged."))
        let (chat, _, _, _) = makeChat(server)
        await chat.send("Two eggs")

        chat.signedIn(as: "u2")
        #expect(chat.messages.isEmpty)
        chat.signedIn(as: "u1")
        #expect(chat.messages.count == 2)
    }

    @Test func retryOnANewDayStartsTheDayInsteadOfSending() async throws {
        let server = ChatServer()
        server.answer(502, ["error": "assistant_unavailable"])
        var now = "2026-11-02"
        let (chat, _, _, _) = makeChat(server, today: { now })
        await chat.send("Two eggs")
        let failed = chat.messages[0].id

        now = "2026-11-03"
        server.answer(200, try turnJSON(reply: "Logged."))
        await chat.retry(failed)

        #expect(server.turnBodies.count == 1)
        #expect(chat.day == "2026-11-03")
        #expect(chat.messages.isEmpty)
    }

    @Test func retryWaitsForRetryAfter() async throws {
        let server = ChatServer()
        server.answer(429, ["error": "rate_limited"], headers: ["Retry-After": "40"])
        var clock = Date(timeIntervalSince1970: 1000)
        let (chat, _, _, _) = makeChat(server, now: { clock })
        await chat.send("Two eggs")
        let failure = try #require(chat.messages[0].failure)
        #expect(failure.text(at: clock) == "Not sent. Try again in 40 s.")
        #expect(!failure.canRetry(at: clock))

        server.answer(200, try turnJSON(reply: "Logged."))
        await chat.retry(chat.messages[0].id)
        #expect(server.turnBodies.count == 1)

        clock = clock.addingTimeInterval(41)
        await chat.retry(chat.messages[0].id)
        #expect(server.turnBodies.count == 2)
        #expect(chat.messages[0].state == .sent)
    }

    @Test func historyCarriesTheOperationsOfEachReply() async throws {
        let server = ChatServer()
        server.answer(200, try turnJSON(reply: "Logged.", writes: [("log_foods", "log-foods")]))
        let (chat, _, _, _) = makeChat(server)
        await chat.send("Toast")
        await chat.undo(chat.messages[1].id)
        server.answer(200, try turnJSON(reply: "OK."))

        await chat.send("Put it back")

        let history = try #require(server.turnBodies.last?["history"] as? [[String: Any]])
        #expect(history.count == 2)
        #expect(history[0]["operations"] == nil)
        let operations = try #require(history[1]["operations"] as? [[String: Any]])
        let logged = try Fixture.decode(DiaryWriteResult.self, "log-foods")
        #expect(operations.count == 1)
        #expect(operations[0]["operation_id"] as? String == logged.operationId)
        #expect(operations[0]["undone"] as? Bool == true)
    }

    @Test func clampCountsUTF16AndKeepsWholeCharacters() {
        #expect(AssistantTurnRequest.clamp("abc", to: 3) == "abc")
        let text = String(repeating: "a", count: 1999) + "\u{1F600}"
        #expect(text.count == 2000)
        #expect(text.utf16.count == 2001)
        #expect(AssistantTurnRequest.clamp(text, to: 2000) == String(repeating: "a", count: 1999))
        #expect(AssistantTurnRequest.clamp("e\u{301}x", to: 1) == "")
    }

    // MARK: Choices

    @Test func choicesDecodeAndStayWithTheReply() async throws {
        let server = ChatServer()
        server.answer(200, try turnJSON(reply: "Which yoghurt was it?", choices: yoghurtChoices))
        let (chat, _, _, defaults) = makeChat(server)

        await chat.send("Some yoghurt")

        let choices = try #require(chat.messages.last?.choices)
        #expect(choices.isActive)
        #expect(choices.options.count == 2)
        #expect(choices.options[0].food?.servingLabel == "1 pot (170 g)")
        #expect(choices.options[0].food?.kcal == 97)
        #expect(choices.options[1].food == nil)
        #expect(makeChat(server, defaults: defaults).0.messages.last?.choices == choices)
    }

    @Test func chooseSendsTheLabelOnceAsANewTurn() async throws {
        let server = ChatServer()
        server.answer(200, try turnJSON(reply: "Which yoghurt was it?", choices: yoghurtChoices))
        let (chat, _, _, _) = makeChat(server)
        await chat.send("Some yoghurt")
        let question = try #require(chat.messages.last)
        let option = try #require(question.choices?.options.first)
        server.answer(200, try turnJSON(reply: "Logged."))

        #expect(await chat.choose(option, from: question.id))
        #expect(await chat.choose(option, from: question.id) == false)

        let bodies = server.turnBodies
        #expect(bodies.count == 2)
        #expect(bodies[1]["message"] as? String == "Fage Total 0%, 1 pot")
        #expect(bodies[1]["turn_id"] as? String != bodies[0]["turn_id"] as? String)
        let answered = try #require(chat.messages.first { $0.id == question.id }?.choices)
        #expect(answered.chosen == 0)
        #expect(!answered.isActive)
    }

    @Test func choicesOnAnOlderMessageCloseWhenTheUserTypesInstead() async throws {
        let server = ChatServer()
        server.answer(200, try turnJSON(reply: "Which yoghurt was it?", choices: yoghurtChoices))
        let (chat, _, _, _) = makeChat(server)
        await chat.send("Some yoghurt")
        let question = try #require(chat.messages.last)
        server.answer(200, try turnJSON(reply: "Logged."))

        await chat.send("Glenisk, 1 pot")

        let closed = try #require(chat.messages.first { $0.id == question.id }?.choices)
        #expect(!closed.isActive)
        #expect(closed.chosen == nil)
        #expect(await chat.choose(closed.options[0], from: question.id) == false)
        #expect(server.turnBodies.count == 2)
    }

    @Test func aChoiceAccessibilityLabelReadsNameBrandServingAndEnergy() throws {
        let data = try JSONSerialization.data(withJSONObject: yoghurtChoices)
        let options = try JSON.decoder.decode([AssistantChoice].self, from: data)
        #expect(ChoiceCard.accessibilityLabel(options[0]) == "Fage Total 0%, Fage, 1 pot (170 g), 97 kilocalories")
        #expect(ChoiceCard.accessibilityLabel(options[1]) == "Something else")
    }

    // MARK: Dictation

    @Test func stopDuringStartUpNeverTurnsTheMicrophoneOn() async throws {
        let recording = FakeRecording()
        let (ready, release) = AsyncStream<Void>.makeStream()
        var preparing = false
        let dictation = Dictation(requestPermission: { true }) { _, _, _ in
            preparing = true
            for await _ in ready { break }
            return recording
        }

        // Stop while the speech assets download.
        let start = Task { await dictation.start(vocabulary: []) }
        while !preparing { await Task.yield() }
        await dictation.stop()
        #expect(dictation.phase == .idle)
        release.yield()
        await start.value

        #expect(!recording.started)
        #expect(recording.cancelled)
        #expect(dictation.phase == .idle)
        await dictation.stop()
        #expect(dictation.phase == .idle)
    }

    @Test func dictationStopsAndKeepsTheWords() async throws {
        let recording = FakeRecording()
        var deliver: (@MainActor (String, Bool) -> Void)?
        let dictation = Dictation(requestPermission: { true }) { _, onResult, _ in
            deliver = onResult
            return recording
        }

        await dictation.start(vocabulary: [])
        #expect(dictation.phase == .listening)
        #expect(recording.started)
        deliver?("Two eggs", true)
        await dictation.stop()

        #expect(recording.finished)
        #expect(dictation.transcript == "Two eggs")
        #expect(dictation.phase == .idle)
        deliver?("late words", true)
        #expect(dictation.transcript == "Two eggs")
    }
}

// MARK: Siri

extension ChatModelTests {
    @Test func siriGetsTheCardsAndReplyOfItsTurn() async throws {
        let server = ChatServer()
        server.answer(200, try turnJSON(reply: "Logged.", writes: [("log_foods", "log-foods")]))
        let (chat, _, _, _) = makeChat(server)

        guard case .answered(let answer) = await chat.sendFromSiri("Toast") else { Issue.record("Expected an answer"); return }

        #expect(answer.turnId == chat.messages[0].id)
        #expect(answer.cards.map(\.tool) == [.logFoods])
        #expect(answer.reply == "Logged.")
        #expect(answer.choices.isEmpty)
    }

    @Test func siriAnswersAChoiceInTheSameConversation() async throws {
        let server = ChatServer()
        server.answer(200, try turnJSON(reply: "Which yoghurt?", choices: yoghurtChoices))
        let (chat, _, _, _) = makeChat(server)
        guard case .answered(let question) = await chat.sendFromSiri("Yoghurt"), let from = question.choicesMessageId else {
            Issue.record("Expected a question")
            return
        }
        #expect(question.choices.map(\.label) == ["Fage Total 0%, 1 pot", "Something else"])

        server.answer(200, try turnJSON(reply: "Logged.", writes: [("log_foods", "log-foods")]))
        guard case .answered(let answer) = await chat.chooseFromSiri(question.choices[0], from: from) else {
            Issue.record("Expected an answer")
            return
        }

        #expect(server.turnBodies.last?["message"] as? String == "Fage Total 0%, 1 pot")
        #expect(answer.cards.count == 1)
        #expect(answer.choices.isEmpty)
    }

    @Test func siriUndoUndoesEveryCardOfTheTurn() async throws {
        let server = ChatServer()
        server.answer(200, try turnJSON(reply: "Logged.", writes: [("log_foods", "log-foods"), ("quick_add", "quick-add")]))
        let (chat, _, _, _) = makeChat(server)
        guard case .answered(let answer) = await chat.sendFromSiri("Toast and a snack") else { Issue.record("Expected an answer"); return }

        await chat.undoSiriTurn(answer.turnId)

        #expect(server.undoBodies.count == 2)
        guard case .answered(let after) = chat.siriTurn(answer.turnId) else { Issue.record("Expected an answer"); return }
        #expect(after.cards.allSatisfy { $0.undone })
    }

    @Test func anOfflineSendIsTheOfflineFailure() {
        #expect(SendFailure.from(APIError.offline) == .offline)
    }

    @Test func siriLinesAreShortAndBuiltFromTheNumbers() throws {
        let day = TodaySnapshot.sample
        #expect(SiriText.left(day) == "1,070 kcal left. Protein 110 of 160 grams, carbs 140 of 220, fat 55 of 70.")

        var over = day
        over.kcalLeft = -230
        #expect(SiriText.left(over).hasPrefix("230 kcal over."))

        let result = try Fixture.decode(DiaryWriteResult.self, "log-foods")
        let answer = SiriAnswer(turnId: UUID(), cards: [ChatCard(tool: .logFoods, result: result)], reply: "Logged to lunch.")
        let line = SiriText.logged(answer, today: day)
        #expect(line.hasPrefix("Logged "))
        #expect(line.hasSuffix("You have 1,070 kcal left."))

        let question = SiriAnswer(turnId: UUID(), reply: "A large egg has about 72 kcal.")
        #expect(SiriText.logged(question, today: day) == "A large egg has about 72 kcal.")
    }

    // MARK: Looked-up foods

    @Test func aLookupShowsTheReplyThenAnOpenProposalForTheMealOfTheTime() async throws {
        let server = ChatServer()
        var json = try turnJSON(reply: "Found it in Odeon's nutrition PDF.")
        json["proposals"] = [proposalJSON(macros: false)]
        server.answer(200, json)
        let (chat, diary, _, _) = makeChat(server)

        await chat.send("Odeon medium sweet popcorn")

        #expect(chat.messages.count == 3)
        #expect(chat.messages[1].kind == .reply("Found it in Odeon's nutrition PDF."))
        guard case .proposal(let item) = chat.messages[2].kind else { Issue.record("Expected a proposal"); return }
        #expect(item.isOpen)
        #expect(item.meal == diary.defaultMeal())
        #expect(item.proposal.proteinG == nil)
        #expect(item.proposal.sourceHost == "odeon.co.uk")
        #expect(item.proposal.servingText == "Medium, 191 g")
        #expect(item.proposal.sourceKind == .official)
    }

    @Test func savingAProposalConfirmsItOnceAndBecomesTheWriteCard() async throws {
        let server = ChatServer()
        var json = try turnJSON(reply: "Found it.")
        json["proposals"] = [proposalJSON()]
        server.answer(200, json)
        server.answerConfirm(200, ["food_id": "f-1", "write": ["tool": "log_foods", "output": try fixtureObject("log-foods")]])
        let (chat, diary, _, _) = makeChat(server)
        await chat.send("Odeon popcorn")
        let id = chat.messages[2].id
        chat.setProposalMeal(id, .dinner)
        let revision = diary.revision

        await chat.saveProposal(id)
        await chat.saveProposal(id)

        #expect(server.confirmBodies.count == 1)
        #expect(server.confirmBodies[0]["meal"] as? String == "dinner")
        #expect(server.confirmBodies[0]["date"] as? String == today)
        #expect(server.paths.withLock { $0 }.contains("/api/assistant/proposals/6f1c2a52-6c34-4d0e-9a7e-2f6f4f1d9b11/confirm"))
        guard case .card(let card) = chat.messages[2].kind else { Issue.record("Expected a write card"); return }
        #expect(card.tool == .logFoods)
        #expect(card.canUndo)
        #expect(diary.revision > revision)
    }

    @Test func aProposalForTomorrowKeepsItsMealAndDayAndCanMove() async throws {
        let server = ChatServer()
        let tomorrow = Dates.addDays(today, 1)
        var json = try turnJSON(reply: "Found it.")
        json["proposals"] = [proposalJSON().merging(["meal": "lunch", "date": tomorrow]) { $1 }]
        server.answer(200, json)
        server.answerConfirm(422, ["error": "confirm_failed"])
        let (chat, _, _, _) = makeChat(server)
        await chat.send("Odeon popcorn for lunch tomorrow")
        let id = chat.messages[2].id

        await chat.saveProposal(id)
        chat.setProposalDate(id, Dates.addDays(today, 2))
        await chat.saveProposal(id)

        #expect(server.confirmBodies[0]["meal"] as? String == "lunch")
        #expect(server.confirmBodies[0]["date"] as? String == tomorrow)
        #expect(server.confirmBodies[1]["date"] as? String == Dates.addDays(today, 2))
        #expect(Dates.relativeText(tomorrow, today: today) == "Tomorrow")
        #expect(Dates.relativeText(today, today: today) == "Today")
    }

    @Test func aFailedSaveKeepsTheProposalOpenWithTheError() async throws {
        let server = ChatServer()
        var json = try turnJSON(reply: "Found it.")
        json["proposals"] = [proposalJSON()]
        server.answer(200, json)
        server.answerConfirm(422, ["error": "confirm_failed"])
        let (chat, _, _, _) = makeChat(server)
        await chat.send("Odeon popcorn")
        let id = chat.messages[2].id

        await chat.saveProposal(id)

        guard case .proposal(let item) = chat.messages[2].kind else { Issue.record("Expected a proposal"); return }
        #expect(item.isOpen)
        #expect(item.error != nil)
        #expect(!chat.saving.contains(id))
    }

    @Test func notThisClosesTheProposalAndItStaysClosedAfterARelaunch() async throws {
        let server = ChatServer()
        var json = try turnJSON(reply: "Found it.")
        json["proposals"] = [proposalJSON(grams: NSNull())]
        server.answer(200, json)
        let (chat, _, api, defaults) = makeChat(server)
        await chat.send("Odeon popcorn")
        let id = chat.messages[2].id

        chat.dismissProposal(id)
        await chat.saveProposal(id)

        #expect(server.confirmBodies.isEmpty)
        let diary = DiaryStore(api: api, toasts: ToastCenter()) { "2026-11-02" }
        let relaunched = ChatModel(api: api, diary: diary, defaults: defaults, userId: "u1") { "2026-11-02" }
        guard case .proposal(let item) = relaunched.messages[2].kind else { Issue.record("Expected a proposal"); return }
        #expect(item.dismissed)
        #expect(item.proposal.servingText == "Medium")
    }

    @Test func aTurnWithOnlyAProposalAndNoReplyDoesNotSayItStopped() async throws {
        let server = ChatServer()
        var json = try turnJSON(reply: "")
        json["proposals"] = [proposalJSON()]
        server.answer(200, json)
        let (chat, _, _, _) = makeChat(server)

        await chat.send("Odeon popcorn")

        #expect(chat.messages.count == 2)
        guard case .proposal = chat.messages[1].kind else { Issue.record("Expected a proposal"); return }
    }

    // MARK: Label photos

    private var labelJSON: [String: Any] {
        [
            "values_per": "100g", "serving": ["label": "1 slice", "size": 45, "unit": "g"],
            "nutrients": ["energy_kcal": 221, "fat_g": NSNull(), "protein_g": 8.2, "carbohydrate_g": 38.4],
            "check": [String](), "not_read": ["fat_g"],
        ]
    }

    private func labelTurn() throws -> [String: Any] {
        var json = try turnJSON(reply: "Check the fat.")
        json["label"] = labelJSON
        json["proposals"] = [[
            "id": "6f1c2a52-6c34-4d0e-9a7e-2f6f4f1d9b11", "name": "Brown soda bread", "brand": NSNull(),
            "serving_name": "2 slices", "serving_grams": 90, "kcal": 198.9, "protein_g": 7.38, "carbs_g": 34.56,
            "fat_g": NSNull(), "source_url": NSNull(), "source_kind": "label", "meal": "lunch",
            "label": ["reading": labelJSON, "amount": 90, "unit": "g", "serving_count": 2],
        ] as [String: Any]]
        return json
    }

    @Test func aPhotoGoesWithItsMessageAndItsLabelStaysInTheHistory() async throws {
        let server = ChatServer()
        server.answer(200, try labelTurn())
        let (chat, _, _, _) = makeChat(server)
        let photo = Data([0xFF, 0xD8, 0xFF, 0xE0])

        await chat.send("", photo: photo)

        #expect(server.turnBodies[0]["image"] as? String == photo.base64EncodedString())
        #expect(server.turnBodies[0]["message"] as? String == "")
        #expect(chat.photo(of: chat.messages[0]) == photo)
        guard case .proposal(let item) = chat.messages[2].kind else { Issue.record("Expected a proposal"); return }
        #expect(item.meal == .lunch)
        #expect(item.proposal.servingText == "2 slices, 90 g")
        #expect(item.proposal.label?.reading.notRead == [.fatG])
        #expect(chat.labelPhoto(for: chat.messages[2].id) == photo)

        server.answer(200, try turnJSON(reply: "Done."))
        await chat.send("Make it 3 slices")
        let history = server.turnBodies[1]["history"] as? [[String: Any]]
        #expect(server.turnBodies[1]["image"] == nil)
        #expect(history?.first?["content"] as? String == "Photo of a food label")
        #expect((history?.first?["label"] as? [String: Any])?["not_read"] as? [String] == ["fat_g"])

        let sent = chat.messages[0]
        chat.clear()
        #expect(chat.photo(of: sent) == nil)
    }

    @Test func aFailedPhotoMessageIsSentAgainWithItsPhoto() async throws {
        let server = ChatServer()
        server.answer(502, ["error": "assistant_unavailable"])
        let (chat, _, _, _) = makeChat(server)
        await chat.send("Two slices", photo: Data([0xFF, 0xD8, 0xFF]))
        server.answer(200, try labelTurn())

        await chat.retry(chat.messages[0].id)

        #expect(server.turnBodies.count == 2)
        #expect(server.turnBodies[1]["image"] as? String == server.turnBodies[0]["image"] as? String)
        #expect(chat.messages[0].state == .sent)
    }

    @Test func correctedValuesGoWithTheConfirm() async throws {
        let server = ChatServer()
        server.answer(200, try labelTurn())
        server.answerConfirm(422, ["error": "confirm_failed"])
        let (chat, _, _, _) = makeChat(server)
        await chat.send("Two slices", photo: Data([0xFF, 0xD8, 0xFF]))
        let id = chat.messages[2].id
        let food = CreateFoodRequest(name: "Soda bread", valuesPer: .per100g, nutrients: Nutrients(energyKcal: 221, fatG: 2.6))

        await #expect(throws: APIError.self) { try await chat.confirmProposal(id, food: food) }
        #expect(chat.proposal(id)?.isOpen == true)

        server.answerConfirm(200, ["food_id": "f-1", "write": ["tool": "log_foods", "output": try fixtureObject("log-foods")]])
        try await chat.confirmProposal(id, food: food)

        let sent = server.confirmBodies[1]["food"] as? [String: Any]
        #expect(sent?["name"] as? String == "Soda bread")
        #expect((sent?["nutrients"] as? [String: Double])?["fat_g"] == 2.6)
        guard case .card = chat.messages[2].kind else { Issue.record("Expected a write card"); return }
    }
}
