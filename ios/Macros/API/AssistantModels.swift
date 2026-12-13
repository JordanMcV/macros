import Foundation

// POST /api/assistant/turns (server/src/api/assistant.ts). The app keeps the conversation and sends
// its text with each turn; tool calls stay on the server.

struct AssistantHistoryMessage: Codable, Hashable, Sendable {
    enum Role: String, Codable, Sendable { case user, assistant }

    var role: Role
    var content: String
    // On an assistant message: the diary writes of that reply, so "undo that" can name them.
    var operations: [AssistantOperation]?
}

struct AssistantOperation: Codable, Hashable, Sendable {
    var operationId: String
    var undone: Bool
}

struct AssistantTurnRequest: Encodable, Hashable, Sendable {
    static let historyLimit = 20
    static let messageLimit = 2000
    static let historyContentLimit = 4000
    static let operationLimit = 10

    // The same id on every attempt of one user message: the server replays a finished turn
    // instead of writing again.
    var turnId: String
    var history: [AssistantHistoryMessage]
    var message: String

    // The server counts UTF-16 code units. This cuts at a character boundary, so an emoji or an
    // accented letter is never split.
    static func clamp(_ text: String, to limit: Int) -> String {
        guard text.utf16.count > limit else { return text }
        var count = 0
        var end = text.startIndex
        for index in text.indices {
            let next = text[index].utf16.count
            if count + next > limit { break }
            count += next
            end = text.index(after: index)
        }
        return String(text[..<end])
    }
}

// The diary tools whose calls the turn reports. Each output is the tool's own result, the same JSON
// as the matching /api/diary route.
enum AssistantTool: String, Codable, Sendable {
    case logFoods = "log_foods"
    case quickAdd = "quick_add"
    case logSavedMeal = "log_saved_meal"
    case updateEntry = "update_entry"
    case deleteEntries = "delete_entries"
    case undo
}

struct AssistantWrite: Codable, Hashable, Sendable {
    var tool: AssistantTool
    var output: DiaryWriteResult
}

// An answer the assistant offers to its own question. Tapping it sends `label` as the next message.
struct AssistantChoice: Codable, Hashable, Sendable {
    struct Food: Codable, Hashable, Sendable {
        var id: String
        var name: String
        var brand: String?
        var servingLabel: String
        var kcal: Double?
        var proteinG: Double?
        var carbsG: Double?
        var fatG: Double?
    }

    var label: String
    var food: Food?
}

struct AssistantTurn: Decodable, Sendable {
    var reply: String
    var writes: [AssistantWrite]
    var choices: [AssistantChoice]
    var model: String?
    var stoppedAtStepLimit: Bool
    // The turn stopped early; `reply` is a fixed sentence and `writes` holds what was done.
    var incomplete: Bool

    init(
        reply: String, writes: [AssistantWrite], choices: [AssistantChoice] = [], model: String?,
        stoppedAtStepLimit: Bool, incomplete: Bool = false
    ) {
        self.reply = reply
        self.writes = writes
        self.choices = choices
        self.model = model
        self.stoppedAtStepLimit = stoppedAtStepLimit
        self.incomplete = incomplete
    }

    private enum CodingKeys: String, CodingKey {
        case reply, writes, choices, model, stoppedAtStepLimit, incomplete
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        reply = try container.decode(String.self, forKey: .reply)
        writes = try container.decode([AssistantWrite].self, forKey: .writes)
        choices = try container.decodeIfPresent([AssistantChoice].self, forKey: .choices) ?? []
        model = try container.decodeIfPresent(String.self, forKey: .model)
        stoppedAtStepLimit = try container.decode(Bool.self, forKey: .stoppedAtStepLimit)
        incomplete = try container.decodeIfPresent(Bool.self, forKey: .incomplete) ?? false
    }
}

extension LiveAPI {
    // Not retried here: the user retries, with the same turn id. The route has its own limit of 20
    // turns a minute, and a turn may take up to a minute.
    func assistantTurn(_ body: AssistantTurnRequest) async throws -> AssistantTurn {
        try await call("POST", "/api/assistant/turns", body: body, retries: false, timeout: 90, sharedLimit: false)
    }
}
