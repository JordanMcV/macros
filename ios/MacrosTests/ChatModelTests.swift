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
    private let turnData = Mutex<[Data]>([])
    private let undoData = Mutex<[Data]>([])
    let paths = Mutex<[String]>([])

    func handle(_ request: URLRequest) -> (status: Int, headers: [String: String], body: Data) {
        let path = request.url?.path() ?? ""
        paths.withLock { $0.append(path) }
        let body = request.httpBody ?? request.httpBodyStream.map(Self.read) ?? Data()
        switch path {
        case "/api/assistant/turns":
            turnData.withLock { $0.append(body) }
            let answer = turn.withLock { $0 }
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

private func turnJSON(reply: String, writes: [(String, String)] = [], stopped: Bool = false) throws -> [String: Any] {
    [
        "reply": reply,
        "writes": try writes.map { tool, fixture in ["tool": tool, "output": try fixtureObject(fixture)] },
        "model": NSNull(),
        "stopped_at_step_limit": stopped,
    ]
}

@MainActor
struct ChatModelTests {
    private let today = "2026-11-02"

    private func makeChat(
        _ server: ChatServer = ChatServer(), defaults: UserDefaults = UserDefaults(suiteName: "test-\(UUID().uuidString)")!,
        today: @escaping () -> IsoDate = { "2026-11-02" }
    ) -> (ChatModel, DiaryStore, LiveAPI, UserDefaults) {
        let (api, _, _) = StubURLProtocol.api { server.handle($0) }
        let diary = DiaryStore(api: api, toasts: ToastCenter(), today: today)
        return (ChatModel(api: api, diary: diary, defaults: defaults, today: today), diary, api, defaults)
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
            history: [AssistantHistoryMessage(role: .user, content: "Two eggs"), AssistantHistoryMessage(role: .assistant, content: "Logged.")],
            message: "And toast")
        let object = try JSONSerialization.jsonObject(with: JSON.encoder.encode(request)) as! [String: Any]
        #expect(object["message"] as? String == "And toast")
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
        #expect(
            SendFailure.from(APIError.rateLimited(retryAfter: 30))
                == SendFailure(line: "Not sent.", notice: "Too many messages. Try again in a minute."))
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

        #expect(chat.messages[0].failure?.notice == "Too many messages. Try again in a minute.")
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
        defaults.set(try JSONEncoder().encode(transcript), forKey: ChatModel.storageKey)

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
}
