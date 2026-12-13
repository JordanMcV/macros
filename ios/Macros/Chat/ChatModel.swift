import Foundation
import Observation

// Why a message did not get a reply. `line` shows under the bubble, `notice` as a system line below it.
struct SendFailure: Codable, Hashable, Sendable {
    var line: String
    var notice: String?
    var retryable = true

    static let interrupted = SendFailure(line: "Not sent. The app closed before the reply.")

    static func from(_ error: Error) -> SendFailure {
        guard let error = error as? APIError else { return SendFailure(line: "Not sent. Something went wrong.") }
        switch error {
        case .offline:
            return SendFailure(line: "Not sent. No connection.")
        case .rateLimited:
            return SendFailure(line: "Not sent.", notice: "Too many messages. Try again in a minute.")
        case .server(_, "assistant_disabled", _):
            return SendFailure(line: "Not sent.", notice: "Chat is off. The server has no OpenRouter key.", retryable: false)
        case .server(_, "assistant_unavailable", _):
            return SendFailure(line: "No reply. The assistant is not available now.")
        case .unauthenticated:
            return SendFailure(line: "Not sent. \(ErrorText.describe(error))", retryable: false)
        default:
            return SendFailure(line: "Not sent. \(ErrorText.describe(error))")
        }
    }
}

// A diary write the assistant made, shown as a card with Undo.
struct ChatCard: Codable, Hashable, Sendable {
    var tool: AssistantTool
    var result: DiaryWriteResult
    var undone = false
    var undoError: String?

    var canUndo: Bool { !undone && tool != .undo }
    // The rows are struck through while their entries are not in the diary.
    var struck: Bool { (tool == .deleteEntries) != undone }
    var canEdit: Bool { !undone && tool != .deleteEntries && tool != .undo }

    func title(today: IsoDate) -> String {
        if undone { return "Undone" }
        let meals = Meal.allCases.filter { meal in result.items.contains { $0.meal == meal } }
        var place = meals.isEmpty ? "the diary" : Format.list(meals.map(\.lowercased))
        if result.date != today { place += ", \(Dates.shortText(result.date))" }
        switch tool {
        case .logFoods, .logSavedMeal, .quickAdd: return "Added to \(place)"
        case .updateEntry: return "Changed in \(place)"
        case .deleteEntries: return "Removed from \(place)"
        case .undo: return "Undid a change in \(place)"
        }
    }

    var totalKcal: TotalSummary {
        let values = result.items.map(\.nutrients.energyKcal)
        let known = values.compactMap { $0 }.reduce(0, +)
        let unknown = values.count - values.compactMap { $0 }.count
        if unknown == 0 { return .complete(known) }
        return unknown == values.count ? .unknown(unknownEntries: unknown) : .atLeast(known, unknownEntries: unknown)
    }
}

struct ChatMessage: Codable, Hashable, Identifiable, Sendable {
    enum Kind: Codable, Hashable, Sendable {
        case user(String)
        case reply(String)
        case card(ChatCard)
        case notice(String)
    }

    enum State: Codable, Hashable, Sendable {
        case sent
        case sending
        case failed(SendFailure)
    }

    var id = UUID()
    var kind: Kind
    var state: State = .sent

    var failure: SendFailure? {
        if case .failed(let failure) = state { return failure }
        return nil
    }
}

// The conversation of one local day.
struct ChatTranscript: Codable, Hashable, Sendable {
    var day: IsoDate
    var messages: [ChatMessage] = []
}

// The Chat tab: the user's messages, the assistant's replies, and a card for each diary write. The
// transcript is kept for the current day, in memory and in UserDefaults; a new day starts empty.
@MainActor
@Observable
final class ChatModel {
    private(set) var transcript: ChatTranscript
    private(set) var isSending = false
    private(set) var undoing: Set<UUID> = []

    private let api: any MacrosAPI
    private let diary: DiaryStore
    private let defaults: UserDefaults
    private let today: () -> IsoDate
    static let storageKey = "chat.transcript"

    init(api: any MacrosAPI, diary: DiaryStore, defaults: UserDefaults = .standard, today: @escaping () -> IsoDate) {
        self.api = api
        self.diary = diary
        self.defaults = defaults
        self.today = today
        transcript = Self.load(from: defaults) ?? ChatTranscript(day: today())
        startNewDayIfNeeded()
    }

    var messages: [ChatMessage] { transcript.messages }
    var day: IsoDate { transcript.day }

    // MARK: Turns

    // Sends a message unless a turn is on the way. Returns false when it did not take the message.
    @discardableResult
    func send(_ text: String) async -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !isSending else { return false }
        startNewDayIfNeeded()
        let message = ChatMessage(kind: .user(String(trimmed.prefix(AssistantTurnRequest.messageLimit))), state: .sending)
        transcript.messages.append(message)
        await run(message.id)
        return true
    }

    // Sends a failed message again, from the end of the conversation.
    func retry(_ id: UUID) async {
        guard !isSending, let index = transcript.messages.firstIndex(where: { $0.id == id }),
            transcript.messages[index].failure?.retryable == true
        else { return }
        var message = transcript.messages.remove(at: index)
        message.state = .sending
        transcript.messages.append(message)
        await run(id)
    }

    private func run(_ id: UUID) async {
        guard let index = transcript.messages.firstIndex(where: { $0.id == id }),
            case .user(let text) = transcript.messages[index].kind
        else { return }
        let request = AssistantTurnRequest(history: Self.history(before: index, in: transcript.messages), message: text)
        let day = transcript.day
        isSending = true
        save()
        defer { isSending = false }
        do {
            let turn = try await api.assistantTurn(request)
            if transcript.day == day {
                setState(.sent, of: id)
                append(turn)
                save()
            }
            await diary.applied(turn.writes.map(\.output))
        } catch {
            if transcript.day == day {
                setState(.failed(SendFailure.from(error)), of: id)
                save()
            }
            if let apiError = error as? APIError, apiError.isAmbiguous, apiError.code != "assistant_disabled" {
                await diary.mayHaveWritten()
            }
        }
    }

    private func append(_ turn: AssistantTurn) {
        for write in turn.writes {
            if write.tool == .undo, let undoneId = write.output.undoneOperationId {
                updateCards(where: { _, card in card.result.operationId == undoneId }) { $0.undone = true }
            }
            transcript.messages.append(ChatMessage(kind: .card(ChatCard(tool: write.tool, result: write.output))))
        }
        let reply = turn.reply.trimmingCharacters(in: .whitespacesAndNewlines)
        if !reply.isEmpty {
            transcript.messages.append(ChatMessage(kind: .reply(reply)))
        } else if turn.stoppedAtStepLimit || turn.writes.isEmpty {
            transcript.messages.append(ChatMessage(kind: .notice("The assistant stopped before it replied.")))
        }
    }

    // The text of the conversation before `index`: sent messages and replies, the last 20.
    static func history(before index: Int, in messages: [ChatMessage]) -> [AssistantHistoryMessage] {
        let text = messages.prefix(index).compactMap { message -> AssistantHistoryMessage? in
            switch message.kind {
            case .user(let text) where message.state == .sent:
                AssistantHistoryMessage(role: .user, content: String(text.prefix(AssistantTurnRequest.historyContentLimit)))
            case .reply(let text):
                AssistantHistoryMessage(role: .assistant, content: String(text.prefix(AssistantTurnRequest.historyContentLimit)))
            default:
                nil
            }
        }
        return Array(text.suffix(AssistantTurnRequest.historyLimit))
    }

    // MARK: Cards

    func undo(_ id: UUID) async {
        guard !undoing.contains(id), let card = card(id), card.canUndo else { return }
        undoing.insert(id)
        defer { undoing.remove(id) }
        do {
            _ = try await diary.undoWithoutToast(card.result.operationId)
            updateCard(id) { $0.undone = true; $0.undoError = nil }
        } catch {
            if (error as? APIError)?.code == "already_undone" {
                updateCard(id) { $0.undone = true; $0.undoError = nil }
            } else {
                updateCard(id) { $0.undoError = ErrorText.describe(error) }
            }
        }
        save()
    }

    // The entry to edit for a card row: the diary's latest version when the day is loaded.
    func latestEntry(_ entry: Entry, in card: ChatCard) -> Entry {
        let days = [diary.days[card.result.date]] + diary.days.values.map(Optional.some)
        for day in days.compactMap({ $0 }) {
            if let latest = day.meals.all.first(where: { $0.entryId == entry.entryId }) { return latest }
        }
        return entry
    }

    private func card(_ id: UUID) -> ChatCard? {
        guard let message = transcript.messages.first(where: { $0.id == id }), case .card(let card) = message.kind else {
            return nil
        }
        return card
    }

    private func updateCard(_ id: UUID, _ change: (inout ChatCard) -> Void) {
        updateCards(where: { message, _ in message.id == id }, change)
    }

    private func updateCards(where match: (ChatMessage, ChatCard) -> Bool, _ change: (inout ChatCard) -> Void) {
        for index in transcript.messages.indices {
            guard case .card(var card) = transcript.messages[index].kind, match(transcript.messages[index], card) else {
                continue
            }
            change(&card)
            transcript.messages[index].kind = .card(card)
        }
    }

    private func setState(_ state: ChatMessage.State, of id: UUID) {
        guard let index = transcript.messages.firstIndex(where: { $0.id == id }) else { return }
        transcript.messages[index].state = state
    }

    // MARK: Day and storage

    func startNewDayIfNeeded() {
        let now = today()
        guard transcript.day != now else { return }
        transcript = ChatTranscript(day: now)
        save()
    }

    func clear() {
        transcript = ChatTranscript(day: today())
        defaults.removeObject(forKey: Self.storageKey)
    }

    private func save() {
        guard let data = try? JSONEncoder().encode(transcript) else { return }
        defaults.set(data, forKey: Self.storageKey)
    }

    // A message still sending when the app closed has no reply; it can be sent again.
    private static func load(from defaults: UserDefaults) -> ChatTranscript? {
        guard let data = defaults.data(forKey: storageKey),
            var transcript = try? JSONDecoder().decode(ChatTranscript.self, from: data)
        else { return nil }
        for index in transcript.messages.indices where transcript.messages[index].state == .sending {
            transcript.messages[index].state = .failed(.interrupted)
        }
        return transcript
    }
}
