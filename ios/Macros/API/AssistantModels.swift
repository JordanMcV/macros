import Foundation

// POST /api/assistant/turns (server/src/api/assistant.ts). The app keeps the conversation and sends
// its text with each turn; tool calls stay on the server.

struct AssistantHistoryMessage: Codable, Hashable, Sendable {
    enum Role: String, Codable, Sendable { case user, assistant }

    var role: Role
    var content: String
}

struct AssistantTurnRequest: Encodable, Hashable, Sendable {
    static let historyLimit = 20
    static let messageLimit = 2000
    static let historyContentLimit = 4000

    var history: [AssistantHistoryMessage]
    var message: String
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

struct AssistantTurn: Decodable, Sendable {
    var reply: String
    var writes: [AssistantWrite]
    var model: String?
    var stoppedAtStepLimit: Bool
}

extension LiveAPI {
    // Not retried: a turn has no idempotency key, so a second send could log the food twice. The
    // route has its own limit of 20 turns a minute, and a turn may take up to a minute.
    func assistantTurn(_ body: AssistantTurnRequest) async throws -> AssistantTurn {
        try await call("POST", "/api/assistant/turns", body: body, retries: false, timeout: 90, sharedLimit: false)
    }
}
