import Foundation

// Write bodies: each is the MCP tool input (shared/src/mcp/tools.ts). The client adds a new
// idempotency key per user action; a retry resends the same body.

struct LogFoodItem: Encodable, Hashable, Sendable {
    var foodId: String
    var foodRevision: String?
    var quantity: Quantity

    private enum CodingKeys: String, CodingKey { case foodId, foodRevision }

    func encode(to encoder: Encoder) throws {
        try quantity.encode(to: encoder)
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(foodId, forKey: .foodId)
        try container.encodeIfPresent(foodRevision, forKey: .foodRevision)
    }
}

struct LogFoodsRequest: Encodable, Hashable, Sendable {
    var idempotencyKey = newIdempotencyKey()
    var date: IsoDate
    var meal: Meal
    var items: [LogFoodItem]
}

struct QuickAddRequest: Encodable, Hashable, Sendable {
    var idempotencyKey = newIdempotencyKey()
    var date: IsoDate
    var meal: Meal
    var label: String
    var energyKcal: Double
    var proteinG: Double?
    var carbohydrateG: Double?
    var fatG: Double?
}

struct UpdateEntryRequest: Encodable, Hashable, Sendable {
    var idempotencyKey = newIdempotencyKey()
    var entryId: String
    var version: Int
    var quantity: Quantity?
    var quickAdd: QuickAddChange?
    var meal: Meal?
    var date: IsoDate?
}

// What changed in a quick add. A nil value in `nutrients` is sent as null, which makes it unknown.
struct QuickAddChange: Encodable, Hashable, Sendable {
    var label: String?
    var nutrients: [NutrientKey: Double?] = [:]

    private struct Key: CodingKey {
        var stringValue: String
        var intValue: Int? { nil }
        init(stringValue: String) { self.stringValue = stringValue }
        init?(intValue: Int) { nil }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: Key.self)
        try container.encodeIfPresent(label, forKey: Key(stringValue: "label"))
        for (key, value) in nutrients { try container.encode(value, forKey: Key(stringValue: key.rawValue)) }
    }
}

struct DeleteEntriesRequest: Encodable, Hashable, Sendable {
    var idempotencyKey = newIdempotencyKey()
    var entryIds: [String]
}

struct CopyMealRequest: Encodable, Hashable, Sendable {
    var idempotencyKey = newIdempotencyKey()
    var fromDate: IsoDate
    var toDate: IsoDate
    var meal: Meal?
    var toMeal: Meal?
}

// Each field is left out unless set. Notes and exercise may be sent as null, which clears them;
// a cleared exercise value falls back to Apple Health.
struct SetDayRequest: Encodable, Hashable, Sendable {
    var idempotencyKey = newIdempotencyKey()
    var date: IsoDate
    var waterMl: Double?
    var exerciseKcal: Change<Double>?
    var notes: Change<String>?

    enum Change<Value: Encodable & Hashable & Sendable>: Hashable, Sendable {
        case set(Value)
        case clear
    }

    private enum CodingKeys: String, CodingKey { case idempotencyKey, date, waterMl, exerciseKcal, notes }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(idempotencyKey, forKey: .idempotencyKey)
        try container.encode(date, forKey: .date)
        try container.encodeIfPresent(waterMl, forKey: .waterMl)
        try encode(exerciseKcal, .exerciseKcal, in: &container)
        try encode(notes, .notes, in: &container)
    }

    private func encode<Value>(
        _ change: Change<Value>?, _ key: CodingKeys, in container: inout KeyedEncodingContainer<CodingKeys>
    ) throws {
        switch change {
        case .set(let value): try container.encode(value, forKey: key)
        case .clear: try container.encodeNil(forKey: key)
        case nil: break
        }
    }
}

struct UndoRequest: Encodable, Hashable, Sendable {
    var idempotencyKey = newIdempotencyKey()
    var operationId: String
}

struct LogSavedMealRequest: Encodable, Hashable, Sendable {
    var idempotencyKey = newIdempotencyKey()
    var savedMealId: String
    var version: Int
    var date: IsoDate
    var diaryMeal: Meal
}

struct CreateSavedMealRequest: Encodable, Hashable, Sendable {
    var idempotencyKey = newIdempotencyKey()
    var name: String
    var fromDate: IsoDate
    var diaryMeal: Meal
}

struct TokenRequest: Encodable, Sendable {
    var code: String
    var verifier: String
    var deviceName: String
}

struct HealthDayRequest: Encodable, Hashable, Sendable {
    var activeKcal: Double?
    var basalKcal: Double?
    var steps: Double?
    var weightKg: Double?

    private enum CodingKeys: String, CodingKey { case activeKcal, basalKcal, steps, weightKg }

    // The route takes each value as a number or null, so nil is sent as null.
    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(activeKcal, forKey: .activeKcal)
        try container.encode(basalKcal, forKey: .basalKcal)
        try container.encode(steps, forKey: .steps)
        try container.encode(weightKg, forKey: .weightKg)
    }
}

func newIdempotencyKey() -> String {
    UUID().uuidString.lowercased()
}
