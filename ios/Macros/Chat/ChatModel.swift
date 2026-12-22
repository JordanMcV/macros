import Foundation
import Observation

// Why a message did not get a reply. `line` shows under the bubble, `notice` as a system line below it.
struct SendFailure: Codable, Hashable, Sendable {
    var line: String
    var notice: String?
    var retryable = true
    // After a 429: Retry waits until this time.
    var retryAt: Date?

    static let interrupted = SendFailure(line: "Not sent. The app closed before the reply.")
    static let offline = SendFailure(line: "Not sent. No connection.")

    static func from(_ error: Error, now: Date = .now) -> SendFailure {
        guard let error = error as? APIError else { return SendFailure(line: "Not sent. Something went wrong.") }
        switch error {
        case .offline:
            return .offline
        case .rateLimited(let seconds):
            return SendFailure(line: "Not sent.", retryAt: now.addingTimeInterval(TimeInterval(seconds)))
        case .server(_, "assistant_disabled", _):
            return SendFailure(line: "Not sent.", notice: "Chat is off. The server has no OpenRouter key.", retryable: false)
        case .server(_, "assistant_unavailable", _):
            return SendFailure(line: "No reply. The assistant is not available now.")
        case .server(_, "turn_in_progress", _):
            return SendFailure(line: "No reply yet. The assistant is still working on this message.")
        case .decoding:
            return SendFailure(line: "No reply. The app could not read the answer.")
        case .unauthenticated:
            return SendFailure(line: "Not sent. \(ErrorText.describe(error))", retryable: false)
        default:
            return SendFailure(line: "Not sent. \(ErrorText.describe(error))")
        }
    }

    func waitSeconds(at now: Date) -> Int? {
        guard let retryAt, retryAt > now else { return nil }
        return Int(retryAt.timeIntervalSince(now).rounded(.up))
    }

    func text(at now: Date) -> String {
        guard let seconds = waitSeconds(at: now) else { return line }
        return "\(line) Try again in \(seconds) s."
    }

    func canRetry(at now: Date) -> Bool { retryable && waitSeconds(at: now) == nil }
}

enum SiriTurn: Sendable {
    case answered(SiriAnswer)
    case failed(SendFailure)
    // A message from the app was still on its way.
    case busy
}

struct SiriAnswer: Sendable {
    var turnId: UUID
    var cards: [ChatCard] = []
    var reply: String?
    var choices: [AssistantChoice] = []
    var choicesMessageId: UUID?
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

// A food the assistant looked up or read from a label photo, shown as a card until the user saves it or says it is not this.
// Saving turns it into the write card of the entry it logged.
struct ChatProposal: Codable, Hashable, Sendable {
    var proposal: AssistantProposal
    var meal: Meal
    // The day to log to. nil, the day of the chat.
    var date: IsoDate?
    var dismissed = false
    var error: String?

    var isOpen: Bool { !dismissed }
}

// The answers the assistant offered under one reply. They can be used once, and only until the
// next message.
struct ChatChoices: Codable, Hashable, Sendable {
    var options: [AssistantChoice]
    var chosen: Int?
    var closed = false

    var isActive: Bool { !closed }
}

struct ChatMessage: Codable, Hashable, Identifiable, Sendable {
    enum Kind: Codable, Hashable, Sendable {
        case user(String)
        case reply(String)
        case card(ChatCard)
        case proposal(ChatProposal)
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
    var choices: ChatChoices?
    // A user message sent with a photo. The file is in ChatPhotos under the message id.
    var hasPhoto: Bool?
    // What the server read from the photo.
    var label: LabelReading?

    // A user message is one turn; every attempt to send it carries the same id.
    var turnId: String { id.uuidString.lowercased() }

    var failure: SendFailure? {
        if case .failed(let failure) = state { return failure }
        return nil
    }
}

// The photos of today's messages, kept to show them and to send a failed message again.
struct ChatPhotos: Sendable {
    var directory = URL.cachesDirectory.appending(path: "chat-photos")

    private func file(_ id: UUID) -> URL { directory.appending(path: "\(id.uuidString).jpg") }

    func save(_ photo: Data, for id: UUID) {
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try? photo.write(to: file(id), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    func photo(for id: UUID) -> Data? { try? Data(contentsOf: file(id)) }

    func removeAll() { try? FileManager.default.removeItem(at: directory) }
}

// The conversation of one local day.
struct ChatTranscript: Codable, Hashable, Sendable {
    var day: IsoDate
    var messages: [ChatMessage] = []
}

// The Chat tab: the user's messages, the assistant's replies, and a card for each diary write. The
// transcript is kept for the current day, in memory and in UserDefaults under the signed-in user;
// a new day starts empty.
@MainActor
@Observable
final class ChatModel {
    private(set) var transcript: ChatTranscript
    private(set) var isSending = false
    private(set) var undoing: Set<UUID> = []
    private(set) var saving: Set<UUID> = []
    // Counts the requests to put the keyboard up, as from the widget's Log food button.
    private(set) var focusRequests = 0

    private let api: any MacrosAPI
    private let diary: DiaryStore
    private let defaults: UserDefaults
    private let photos: ChatPhotos
    private let today: () -> IsoDate
    private let now: () -> Date
    private(set) var userId: String?
    // Changes on sign-out, on a change of account and on Clear chat. A reply to a turn sent in an
    // earlier session is not shown or saved.
    private var session = 0
    static let storageKeyPrefix = "chat.transcript"

    func requestFocus() { focusRequests += 1 }

    init(
        api: any MacrosAPI, diary: DiaryStore, defaults: UserDefaults = .standard, photos: ChatPhotos = ChatPhotos(),
        userId: String? = nil, now: @escaping () -> Date = { .now }, today: @escaping () -> IsoDate
    ) {
        self.api = api
        self.diary = diary
        self.defaults = defaults
        self.photos = photos
        self.userId = userId
        self.now = now
        self.today = today
        transcript = Self.load(from: defaults, userId: userId) ?? ChatTranscript(day: today())
        startNewDayIfNeeded()
    }

    static func storageKey(_ userId: String) -> String { "\(storageKeyPrefix).\(userId)" }

    var messages: [ChatMessage] { transcript.messages }
    var day: IsoDate { transcript.day }
    // The message on the way has a photo to read.
    var isReadingPhoto: Bool { isSending && transcript.messages.last { $0.state == .sending }?.hasPhoto == true }

    func photo(of message: ChatMessage) -> Data? { message.hasPhoto == true ? photos.photo(for: message.id) : nil }

    // MARK: Turns

    // Sends a message unless a turn is on the way. Returns false when it did not take the message.
    @discardableResult
    func send(_ text: String, photo: Data? = nil) async -> Bool {
        await submit(text, photo: photo) != nil
    }

    // Sends a message and returns its id, or nil when it did not take the message.
    private func submit(_ text: String, photo: Data? = nil) async -> UUID? {
        let trimmed = AssistantTurnRequest.clamp(
            text.trimmingCharacters(in: .whitespacesAndNewlines), to: AssistantTurnRequest.messageLimit)
        guard !trimmed.isEmpty || photo != nil, !isSending else { return nil }
        startNewDayIfNeeded()
        closeChoices()
        var message = ChatMessage(kind: .user(trimmed), state: .sending)
        if let photo {
            message.hasPhoto = true
            photos.save(photo, for: message.id)
        }
        transcript.messages.append(message)
        await run(message.id)
        return message.id
    }

    // Sends the answer the user tapped, once.
    @discardableResult
    func choose(_ option: AssistantChoice, from messageId: UUID) async -> Bool {
        await submitChoice(option, from: messageId) != nil
    }

    private func submitChoice(_ option: AssistantChoice, from messageId: UUID) async -> UUID? {
        guard !isSending, let index = transcript.messages.firstIndex(where: { $0.id == messageId }),
            let choices = transcript.messages[index].choices, choices.isActive,
            let chosen = choices.options.firstIndex(of: option)
        else { return nil }
        if transcript.day != today() {
            startNewDayIfNeeded()
            return nil
        }
        transcript.messages[index].choices?.chosen = chosen
        return await submit(option.label)
    }

    // Sends a failed message again, from the end of the conversation, with the same turn id. A
    // message from an earlier day is not sent as today's: the new day starts instead.
    func retry(_ id: UUID) async {
        guard !isSending else { return }
        if transcript.day != today() {
            startNewDayIfNeeded()
            return
        }
        guard let index = transcript.messages.firstIndex(where: { $0.id == id }),
            transcript.messages[index].failure?.canRetry(at: now()) == true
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
        let photo = photo(of: transcript.messages[index])
        if transcript.messages[index].hasPhoto == true, photo == nil {
            setState(.failed(SendFailure(line: "Not sent. The photo is no longer on this iPhone.", retryable: false)), of: id)
            save()
            return
        }
        let request = AssistantTurnRequest(
            turnId: transcript.messages[index].turnId, history: Self.history(before: index, in: transcript.messages),
            message: text, image: photo?.base64EncodedString())
        let day = transcript.day
        let session = self.session
        let owner = userId
        let earlierDates = cardDates
        isSending = true
        save()
        defer { if session == self.session { isSending = false } }
        do {
            let turn = try await api.assistantTurn(request)
            if session == self.session, transcript.day == day {
                setState(.sent, of: id)
                if let index = transcript.messages.firstIndex(where: { $0.id == id }) {
                    transcript.messages[index].label = turn.label
                }
                append(turn)
                save()
            }
            if owner == userId { await diary.applied(turn.writes.map(\.output)) }
        } catch {
            if session == self.session, transcript.day == day {
                setState(.failed(SendFailure.from(error, now: now())), of: id)
                save()
            }
            if owner == userId, Self.mayHaveWritten(error) { await diary.mayHaveWritten(earlierDates) }
        }
    }

    // An answer that does not say whether the turn wrote: no answer, a server error, a turn still
    // running, or a 200 the app could not read.
    private static func mayHaveWritten(_ error: Error) -> Bool {
        guard let error = error as? APIError else { return false }
        switch error {
        case .decoding: return true
        case .server(_, "assistant_disabled", _): return false
        case .server(_, "turn_in_progress", _): return true
        default: return error.isAmbiguous
        }
    }

    private var cardDates: [IsoDate] {
        transcript.messages.compactMap { message in
            if case .card(let card) = message.kind { card.result.date } else { nil }
        }
    }

    private func append(_ turn: AssistantTurn) {
        for write in turn.writes {
            if write.tool == .undo, let undoneId = write.output.undoneOperationId {
                updateCards(where: { _, card in card.result.operationId == undoneId }) { $0.undone = true }
            }
            transcript.messages.append(ChatMessage(kind: .card(ChatCard(tool: write.tool, result: write.output))))
        }
        let choices = turn.choices.isEmpty ? nil : ChatChoices(options: turn.choices)
        let reply = turn.reply.trimmingCharacters(in: .whitespacesAndNewlines)
        if !reply.isEmpty {
            transcript.messages.append(ChatMessage(kind: .reply(reply), choices: choices))
        } else if turn.stoppedAtStepLimit || (turn.writes.isEmpty && turn.proposals.isEmpty) || choices != nil {
            transcript.messages.append(ChatMessage(kind: .notice("The assistant stopped before it replied."), choices: choices))
        }
        // The reply introduces the proposed food, so its card comes after it.
        let meal = diary.defaultMeal(at: now())
        for proposal in turn.proposals {
            transcript.messages.append(ChatMessage(kind: .proposal(ChatProposal(proposal: proposal, meal: proposal.meal ?? meal, date: proposal.date))))
        }
    }

    private func closeChoices() {
        for index in transcript.messages.indices where transcript.messages[index].choices?.closed == false {
            transcript.messages[index].choices?.closed = true
        }
    }

    // The conversation before `index`: sent messages and replies, the last 20. A reply carries the
    // operations of the cards shown above it, the last 10.
    static func history(before index: Int, in messages: [ChatMessage]) -> [AssistantHistoryMessage] {
        var history: [AssistantHistoryMessage] = []
        var operations: [AssistantOperation] = []
        for message in messages.prefix(index) {
            switch message.kind {
            case .user(let text) where message.state == .sent:
                operations = []
                history.append(
                    AssistantHistoryMessage(
                        role: .user, content: text.isEmpty ? "Photo of a food label" : limit(text), label: message.label))
            case .card(let card):
                operations.append(AssistantOperation(operationId: card.result.operationId, undone: card.undone))
            case .reply(let text):
                let recent = Array(operations.suffix(AssistantTurnRequest.operationLimit))
                history.append(
                    AssistantHistoryMessage(role: .assistant, content: limit(text), operations: recent.isEmpty ? nil : recent))
                operations = []
            default:
                break
            }
        }
        return Array(history.suffix(AssistantTurnRequest.historyLimit))
    }

    private static func limit(_ text: String) -> String {
        AssistantTurnRequest.clamp(text, to: AssistantTurnRequest.historyContentLimit)
    }

    // MARK: Siri

    // Siri sends through the chat, so the conversation shows in the Chat tab.
    func sendFromSiri(_ text: String) async -> SiriTurn {
        guard let id = await submit(text) else { return .busy }
        return siriTurn(id)
    }

    func chooseFromSiri(_ option: AssistantChoice, from messageId: UUID) async -> SiriTurn {
        guard let id = await submitChoice(option, from: messageId) else { return .busy }
        return siriTurn(id)
    }

    // What followed the user message `id`: its cards, the reply and any open choices.
    func siriTurn(_ id: UUID) -> SiriTurn {
        guard let index = transcript.messages.firstIndex(where: { $0.id == id }) else { return .failed(.interrupted) }
        if let failure = transcript.messages[index].failure { return .failed(failure) }
        var answer = SiriAnswer(turnId: id)
        for message in transcript.messages[(index + 1)...] {
            switch message.kind {
            case .user: return .answered(answer)
            case .card(let card): answer.cards.append(card)
            case .proposal: break
            case .reply(let text), .notice(let text):
                answer.reply = answer.reply ?? text
                if let choices = message.choices, choices.isActive {
                    answer.choices = choices.options
                    answer.choicesMessageId = message.id
                }
            }
        }
        return .answered(answer)
    }

    // Undo from the Siri result: every card of the turn that can still be undone.
    func undoSiriTurn(_ id: UUID) async {
        guard let index = transcript.messages.firstIndex(where: { $0.id == id }) else { return }
        var cardIds: [UUID] = []
        for message in transcript.messages[(index + 1)...] {
            if case .user = message.kind { break }
            if case .card(let card) = message.kind, card.canUndo { cardIds.append(message.id) }
        }
        for cardId in cardIds { await undo(cardId) }
    }

    // MARK: Proposals

    func saveProposal(_ id: UUID) async {
        let session = self.session
        updateProposal(id) { $0.error = nil }
        do {
            try await confirmProposal(id)
        } catch {
            if session == self.session {
                updateProposal(id) { $0.error = ErrorText.describe(error) }
                save()
            }
        }
    }

    // Saves the proposed food to the user's foods, with the user's corrections if any, and logs it to
    // the chosen meal. The card becomes the write card of that entry, with Undo.
    func confirmProposal(_ id: UUID, food: CreateFoodRequest? = nil) async throws {
        guard !saving.contains(id), let item = proposal(id), item.isOpen else { return }
        let day = transcript.day
        let session = self.session
        let owner = userId
        saving.insert(id)
        defer { saving.remove(id) }
        let result = try await api.confirmProposal(
            item.proposal.id, ProposalConfirmRequest(meal: item.meal, date: item.date ?? day, food: food))
        if session == self.session, transcript.day == day,
            let index = transcript.messages.firstIndex(where: { $0.id == id })
        {
            transcript.messages[index].kind = .card(ChatCard(tool: result.write.tool, result: result.write.output))
            save()
        }
        if owner == userId { await diary.applied([result.write.output]) }
    }

    // The photo a label food was read from: the newest one above its card.
    func labelPhoto(for id: UUID) -> Data? {
        guard let index = transcript.messages.firstIndex(where: { $0.id == id }) else { return nil }
        return transcript.messages[..<index].last { $0.label != nil }.flatMap(photo(of:))
    }

    func dismissProposal(_ id: UUID) {
        guard saving.contains(id) == false else { return }
        updateProposal(id) { $0.dismissed = true; $0.error = nil }
        save()
    }

    func setProposalMeal(_ id: UUID, _ meal: Meal) {
        updateProposal(id) { $0.meal = meal }
        save()
    }

    func setProposalDate(_ id: UUID, _ date: IsoDate) {
        updateProposal(id) { $0.date = date }
        save()
    }

    func proposal(_ id: UUID) -> ChatProposal? {
        guard let message = transcript.messages.first(where: { $0.id == id }), case .proposal(let item) = message.kind
        else { return nil }
        return item
    }

    private func updateProposal(_ id: UUID, _ change: (inout ChatProposal) -> Void) {
        guard let index = transcript.messages.firstIndex(where: { $0.id == id }),
            case .proposal(var item) = transcript.messages[index].kind
        else { return }
        change(&item)
        transcript.messages[index].kind = .proposal(item)
    }

    // MARK: Cards

    func undo(_ id: UUID) async {
        guard !undoing.contains(id), let card = card(id), card.canUndo else { return }
        undoing.insert(id)
        defer { undoing.remove(id) }
        do {
            _ = try await diary.undoWithoutToast(card.result.operationId, date: card.result.date)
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

    // MARK: Day, session and storage

    func startNewDayIfNeeded() {
        let now = today()
        guard transcript.day != now else { return }
        photos.removeAll()
        transcript = ChatTranscript(day: now)
        save()
    }

    // Clear chat: today's conversation starts again. The diary keeps its entries.
    func clear() {
        session += 1
        isSending = false
        photos.removeAll()
        transcript = ChatTranscript(day: today())
        if let userId { defaults.removeObject(forKey: Self.storageKey(userId)) }
    }

    // The profile loaded: show this user's conversation of today.
    func signedIn(as userId: String) {
        guard userId != self.userId else { return }
        session += 1
        isSending = false
        self.userId = userId
        transcript = Self.load(from: defaults, userId: userId) ?? ChatTranscript(day: today())
        startNewDayIfNeeded()
    }

    func signedOut() {
        clear()
        userId = nil
    }

    private func save() {
        guard let userId, let data = try? JSONEncoder().encode(transcript) else { return }
        defaults.set(data, forKey: Self.storageKey(userId))
    }

    // A message still sending when the app closed has no reply; it can be sent again.
    private static func load(from defaults: UserDefaults, userId: String?) -> ChatTranscript? {
        guard let userId, let data = defaults.data(forKey: storageKey(userId)),
            var transcript = try? JSONDecoder().decode(ChatTranscript.self, from: data)
        else { return nil }
        for index in transcript.messages.indices where transcript.messages[index].state == .sending {
            transcript.messages[index].state = .failed(.interrupted)
        }
        return transcript
    }
}
