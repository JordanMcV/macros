import Foundation

// Codable mirrors of web/src/api/diary-contract.ts and the app routes of the iOS API contract. The
// JSON coders convert snake_case keys, so properties use camelCase.

typealias IsoDate = String

enum Meal: String, Codable, CaseIterable, Identifiable, Sendable {
    case breakfast, lunch, dinner, snacks

    var id: String { rawValue }

    var label: String {
        switch self {
        case .breakfast: "Breakfast"
        case .lunch: "Lunch"
        case .dinner: "Dinner"
        case .snacks: "Snacks"
        }
    }

    var lowercased: String { label.lowercased() }
}

enum NutrientKey: String, CaseIterable, Sendable {
    case energyKcal, energyKj, fatG, saturatesG, carbohydrateG, sugarsG, fibreG, proteinG, saltG
}

struct Nutrients: Codable, Hashable, Sendable {
    var energyKcal: Double?
    var energyKj: Double?
    var fatG: Double?
    var saturatesG: Double?
    var carbohydrateG: Double?
    var sugarsG: Double?
    var fibreG: Double?
    var proteinG: Double?
    var saltG: Double?

    subscript(key: NutrientKey) -> Double? {
        get {
            switch key {
            case .energyKcal: energyKcal
            case .energyKj: energyKj
            case .fatG: fatG
            case .saturatesG: saturatesG
            case .carbohydrateG: carbohydrateG
            case .sugarsG: sugarsG
            case .fibreG: fibreG
            case .proteinG: proteinG
            case .saltG: saltG
            }
        }
        set {
            switch key {
            case .energyKcal: energyKcal = newValue
            case .energyKj: energyKj = newValue
            case .fatG: fatG = newValue
            case .saturatesG: saturatesG = newValue
            case .carbohydrateG: carbohydrateG = newValue
            case .sugarsG: sugarsG = newValue
            case .fibreG: fibreG = newValue
            case .proteinG: proteinG = newValue
            case .saltG: saltG = newValue
            }
        }
    }

    func scaled(by factor: Double) -> Nutrients {
        var result = Nutrients()
        for key in NutrientKey.allCases {
            result[key] = self[key].map { $0 * factor }
        }
        return result
    }
}

// A total with unknown entries is a minimum ("at least").
enum TotalSummary: Codable, Hashable, Sendable {
    case complete(Double)
    case atLeast(Double, unknownEntries: Int)
    case unknown(unknownEntries: Int)

    private enum CodingKeys: String, CodingKey { case kind, value, unknownEntries }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        switch try container.decode(String.self, forKey: .kind) {
        case "complete":
            self = .complete(try container.decode(Double.self, forKey: .value))
        case "at_least":
            self = .atLeast(
                try container.decode(Double.self, forKey: .value),
                unknownEntries: try container.decode(Int.self, forKey: .unknownEntries))
        case "unknown":
            self = .unknown(unknownEntries: try container.decode(Int.self, forKey: .unknownEntries))
        case let kind:
            throw DecodingError.dataCorruptedError(
                forKey: .kind, in: container, debugDescription: "Unknown total kind \(kind)")
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .complete(let value):
            try container.encode("complete", forKey: .kind)
            try container.encode(value, forKey: .value)
        case .atLeast(let value, let unknown):
            try container.encode("at_least", forKey: .kind)
            try container.encode(value, forKey: .value)
            try container.encode(unknown, forKey: .unknownEntries)
        case .unknown(let unknown):
            try container.encode("unknown", forKey: .kind)
            try container.encode(unknown, forKey: .unknownEntries)
        }
    }

    var value: Double? {
        switch self {
        case .complete(let value), .atLeast(let value, _): value
        case .unknown: nil
        }
    }
}

struct NutrientTotals: Codable, Hashable, Sendable {
    var energyKcal: TotalSummary
    var energyKj: TotalSummary
    var fatG: TotalSummary
    var saturatesG: TotalSummary
    var carbohydrateG: TotalSummary
    var sugarsG: TotalSummary
    var fibreG: TotalSummary
    var proteinG: TotalSummary
    var saltG: TotalSummary

    subscript(key: NutrientKey) -> TotalSummary {
        switch key {
        case .energyKcal: energyKcal
        case .energyKj: energyKj
        case .fatG: fatG
        case .saturatesG: saturatesG
        case .carbohydrateG: carbohydrateG
        case .sugarsG: sugarsG
        case .fibreG: fibreG
        case .proteinG: proteinG
        case .saltG: saltG
        }
    }
}

struct Totals: Codable, Hashable, Sendable {
    var entries: Int
    var nutrients: NutrientTotals
}

enum Quantity: Codable, Hashable, Sendable {
    case grams(Double)
    case millilitres(Double)
    case serving(id: String, count: Double)

    private enum CodingKeys: String, CodingKey { case grams, millilitres, servingId, count }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        if let grams = try container.decodeIfPresent(Double.self, forKey: .grams) {
            self = .grams(grams)
        } else if let millilitres = try container.decodeIfPresent(Double.self, forKey: .millilitres) {
            self = .millilitres(millilitres)
        } else {
            self = .serving(
                id: try container.decode(String.self, forKey: .servingId),
                count: try container.decode(Double.self, forKey: .count))
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .grams(let value): try container.encode(value, forKey: .grams)
        case .millilitres(let value): try container.encode(value, forKey: .millilitres)
        case .serving(let id, let count):
            try container.encode(id, forKey: .servingId)
            try container.encode(count, forKey: .count)
        }
    }

    var amount: Double {
        switch self {
        case .grams(let value), .millilitres(let value): value
        case .serving(_, let count): count
        }
    }

    func with(amount: Double) -> Quantity {
        switch self {
        case .grams: .grams(amount)
        case .millilitres: .millilitres(amount)
        case .serving(let id, _): .serving(id: id, count: amount)
        }
    }
}

enum Basis: String, Codable, Sendable {
    case mass, volume
}

struct Conversion: Codable, Hashable, Sendable {
    var basis: Basis
    var amount: Double
    var via: String
    var servingId: String?
    var gramsPerMl: Double?
}

struct Entry: Codable, Hashable, Identifiable, Sendable {
    var entryId: String
    var version: Int
    var meal: Meal
    var foodId: String?
    var foodLabel: String
    var servingLabel: String?
    var quantity: Quantity?
    var conversion: Conversion?
    var nutrients: Nutrients
    var client: String
    // Only in log_foods and log_saved_meal results.
    var revisionChanged: Bool?

    var id: String { entryId }
}

struct MealSection: Codable, Hashable, Sendable {
    var entries: [Entry]
    var totals: Totals
}

struct DayMeals: Codable, Hashable, Sendable {
    var breakfast: MealSection
    var lunch: MealSection
    var dinner: MealSection
    var snacks: MealSection

    subscript(meal: Meal) -> MealSection {
        get {
            switch meal {
            case .breakfast: breakfast
            case .lunch: lunch
            case .dinner: dinner
            case .snacks: snacks
            }
        }
        set {
            switch meal {
            case .breakfast: breakfast = newValue
            case .lunch: lunch = newValue
            case .dinner: dinner = newValue
            case .snacks: snacks = newValue
            }
        }
    }

    var all: [Entry] { Meal.allCases.flatMap { self[$0].entries } }
}

struct GoalValues: Codable, Hashable, Sendable {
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

struct RemainingValue: Codable, Hashable, Sendable {
    var goal: Double
    var food: Double
    var exercise: Double
    var remaining: Double
    var unknownEntries: Int
}

struct Remaining: Codable, Hashable, Sendable {
    var energyKcal: RemainingValue?
    var proteinG: RemainingValue?
    var carbohydrateG: RemainingValue?
    var fatG: RemainingValue?
}

// Read from Apple Health by the app and stored on the server (PUT /api/health/days/:date).
struct Activity: Codable, Hashable, Sendable {
    var activeKcal: Double?
    var basalKcal: Double?
    var steps: Double?
    var weightKg: Double?
}

enum ExerciseSource: String, Codable, Sendable {
    case manual, health
}

// GET /api/diary/days/:date. `activity` and `exerciseSource` are new in the iOS contract; an older
// server leaves them out.
struct Day: Codable, Hashable, Sendable {
    var date: IsoDate
    var timeZone: String
    var meals: DayMeals
    var totals: Totals
    var goal: GoalValues?
    var remaining: Remaining?
    var waterMl: Double?
    var exerciseKcal: Double?
    var notes: String?
    var activity: Activity?
    var exerciseSource: ExerciseSource?
}

struct DaySummary: Codable, Hashable, Sendable {
    var date: IsoDate
    var totals: Totals
    var remaining: Remaining?
}

struct DiaryWriteResult: Codable, Hashable, Sendable {
    var operationId: String
    var date: IsoDate
    var timeZone: String
    var items: [Entry]
    var days: [DaySummary]
    // Only in undo results.
    var undoneOperationId: String?
}

struct SetDayResult: Codable, Hashable, Sendable {
    var operationId: String
    var date: IsoDate
    var timeZone: String
    var waterMl: Double?
    var exerciseKcal: Double?
    var day: DaySummary
}

// MARK: Foods

struct Serving: Codable, Hashable, Identifiable, Sendable {
    var servingId: String
    var label: String
    var grams: Double?
    var ml: Double?

    var id: String { servingId }
}

enum FoodSource: String, Codable, Sendable {
    case off, cofid, custom

    var label: String {
        switch self {
        case .off: "Open Food Facts"
        case .cofid: "CoFID generic food"
        case .custom: "Your food"
        }
    }
}

struct Food: Codable, Hashable, Identifiable, Sendable {
    var foodId: String
    var name: String
    var brand: String?
    var barcode: String?
    var basis: Basis
    var per100: Nutrients
    var servings: [Serving]
    var source: FoodSource
    var sourceRevision: String?
    var foodRevision: String
    var preparation: String
    var qualityNotes: [String]
    var loggedBefore: Bool

    var id: String { foodId }
}

struct FoodSearchResult: Codable, Sendable {
    var foods: [Food]
}

struct RecentFood: Codable, Hashable, Sendable {
    var food: Food
    var lastQuantity: Quantity
    var lastLoggedAt: String
    var timesLogged: Int?
}

struct RecentFoods: Codable, Sendable {
    var foods: [RecentFood]
}

// GET /api/foods/pairings: foods often logged in the same meal as another, with the quantity from
// the newest shared meal. `slots` is how many meals had the food, for "6 of your last 8 times".
struct PairedFood: Codable, Hashable, Sendable {
    var food: Food
    var lastQuantity: Quantity
    var timesPaired: Int
}

struct FoodPairings: Codable, Hashable, Sendable {
    var slots: Int
    var foods: [PairedFood]
}

// MARK: Saved meals

enum PreviewTotal: Codable, Hashable, Sendable {
    case complete(Double)
    case atLeast(Double)
    case unknown

    private enum CodingKeys: String, CodingKey { case kind, value }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        switch try container.decode(String.self, forKey: .kind) {
        case "complete": self = .complete(try container.decode(Double.self, forKey: .value))
        case "at_least": self = .atLeast(try container.decode(Double.self, forKey: .value))
        default: self = .unknown
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .complete(let value):
            try container.encode("complete", forKey: .kind)
            try container.encode(value, forKey: .value)
        case .atLeast(let value):
            try container.encode("at_least", forKey: .kind)
            try container.encode(value, forKey: .value)
        case .unknown:
            try container.encode("unknown", forKey: .kind)
        }
    }

    var value: Double? {
        switch self {
        case .complete(let value), .atLeast(let value): value
        case .unknown: nil
        }
    }
}

struct PreviewNutrients: Codable, Hashable, Sendable {
    var energyKcal: PreviewTotal
    var proteinG: PreviewTotal
    var carbohydrateG: PreviewTotal
    var fatG: PreviewTotal
}

struct PreviewTotals: Codable, Hashable, Sendable {
    var items: Int
    var unavailableItems: Int
    var nutrients: PreviewNutrients
}

struct SavedMealItem: Codable, Hashable, Identifiable, Sendable {
    var itemId: String
    var position: Int
    var foodId: String
    var foodLabel: String
    var servingLabel: String?
    var quantity: Quantity
    var foodRevision: String
    var revisionChanged: Bool
    var unavailable: String?
    var conversion: Conversion?
    var nutrients: Nutrients?

    var id: String { itemId }
}

struct SavedMeal: Codable, Hashable, Identifiable, Sendable {
    var savedMealId: String
    var name: String
    var version: Int
    var items: [SavedMealItem]
    var totals: PreviewTotals
    var loggable: Bool
    var createdAt: String
    var updatedAt: String

    var id: String { savedMealId }
}

struct SavedMealList: Codable, Sendable {
    var savedMeals: [SavedMeal]
    var total: Int
}

struct CreateSavedMealResult: Codable, Sendable {
    var operationId: String
    var savedMeal: SavedMeal
    var quickAddEntryIds: [String]
}

// MARK: App routes (iOS contract)

struct AppUser: Codable, Hashable, Sendable {
    var id: String
    var name: String
}

struct TokenResponse: Codable, Sendable {
    var token: String
    var tokenId: String
    var user: AppUser
}

struct AppMe: Codable, Hashable, Sendable {
    var user: AppUser
    var tokenId: String
    var timeZone: String
    // False when the server has no OpenRouter key: chat and label photos are off.
    var assistantEnabled: Bool
}

struct DiaryChanges: Codable, Sendable {
    var dates: [IsoDate]
    var now: String
}

struct APIErrorBody: Codable, Sendable {
    var error: String?
    var message: String?
    var currentVersion: Int?
}
