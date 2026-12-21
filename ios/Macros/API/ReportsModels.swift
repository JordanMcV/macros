import Foundation

// Reports and goals: mirrors of Report, ReportDay, Goals, GoalImpact and SetGoalRequest in
// web/src/api/diary-contract.ts.

enum DayAdherence: String, Codable, Hashable, Sendable {
    case within, over, indeterminate
    case noGoal = "no_goal"
    case notLogged = "not_logged"
}

struct ReportDay: Codable, Hashable, Sendable {
    var date: IsoDate
    var totals: Totals
    var exerciseKcal: Double
    var logged: Bool
    var goal: GoalValues?
    var adherence: DayAdherence
}

struct NutrientAverage: Codable, Hashable, Sendable {
    var value: Double
    var daysWithUnknown: Int
}

// The averages the screen shows; the route also sends the other nutrients.
struct NutrientAverages: Codable, Hashable, Sendable {
    var energyKcal: NutrientAverage
    var proteinG: NutrientAverage
    var carbohydrateG: NutrientAverage
    var fatG: NutrientAverage

    subscript(key: NutrientKey) -> NutrientAverage? {
        switch key {
        case .energyKcal: energyKcal
        case .proteinG: proteinG
        case .carbohydrateG: carbohydrateG
        case .fatG: fatG
        default: nil
        }
    }
}

struct GoalAdherence: Codable, Hashable, Sendable {
    var daysWithGoal: Int
    var daysWithinGoal: Int
    var daysOverGoal: Int
    var daysIndeterminate: Int
    var percent: Double?
}

struct MacroValues<Value: Codable & Hashable & Sendable>: Codable, Hashable, Sendable {
    var proteinG: Value
    var carbohydrateG: Value
    var fatG: Value

    subscript(key: NutrientKey) -> Value? {
        switch key {
        case .proteinG: proteinG
        case .carbohydrateG: carbohydrateG
        case .fatG: fatG
        default: nil
        }
    }
}

struct MacroShare: Codable, Hashable, Sendable {
    var kcal: Double
    var percent: Double
}

struct MacroSplit: Codable, Hashable, Sendable {
    var complete: Bool
    var unknownEntries: MacroValues<Int>
    var shares: MacroValues<MacroShare>?
}

struct PeriodStats: Codable, Hashable, Sendable {
    var days: Int
    var loggedDays: Int
    var averages: NutrientAverages?
    var adherence: GoalAdherence
    var macroSplit: MacroSplit?
}

struct GoalRow: Codable, Hashable, Sendable {
    var effectiveFrom: IsoDate
    var energyKcal: Double?
    var proteinG: Double?
    var carbohydrateG: Double?
    var fatG: Double?

    subscript(key: NutrientKey) -> Double? {
        switch key {
        case .energyKcal: energyKcal
        case .proteinG: proteinG
        case .carbohydrateG: carbohydrateG
        case .fatG: fatG
        default: nil
        }
    }
}

// Days in a row with an entry, up to today, whatever the period of the report.
struct LoggingStreak: Codable, Hashable, Sendable {
    var current: Int
    var longest: Int
}

struct Report: Codable, Hashable, Sendable {
    var from: IsoDate
    var to: IsoDate
    var timeZone: String
    var days: [ReportDay]
    var stats: PeriodStats
    var goal: GoalRow?
    var streak: LoggingStreak
}

struct Goals: Codable, Hashable, Sendable {
    var today: IsoDate
    var current: GoalRow?
    var history: [GoalRow]
}

struct GoalImpact: Codable, Hashable, Sendable {
    var effectiveFrom: IsoDate
    var loggedDays: Int
}

// The route needs every macro key; nil is sent as null, which means no target.
struct SetGoalRequest: Encodable, Hashable, Sendable {
    var idempotencyKey = newIdempotencyKey()
    var effectiveFrom: IsoDate
    var energyKcal: Double
    var proteinG: Double?
    var carbohydrateG: Double?
    var fatG: Double?

    private enum CodingKeys: String, CodingKey {
        case idempotencyKey, effectiveFrom, energyKcal, proteinG, carbohydrateG, fatG
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(idempotencyKey, forKey: .idempotencyKey)
        try container.encode(effectiveFrom, forKey: .effectiveFrom)
        try container.encode(energyKcal, forKey: .energyKcal)
        try container.encode(proteinG, forKey: .proteinG)
        try container.encode(carbohydrateG, forKey: .carbohydrateG)
        try container.encode(fatG, forKey: .fatG)
    }
}

extension SetGoalRequest: IdempotentRequest {}
