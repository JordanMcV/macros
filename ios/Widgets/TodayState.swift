import Foundation

struct MacroAmount: Codable, Hashable, Sendable {
    var value: Double?
    var goal: Double?

    var fraction: Double {
        guard let goal, goal > 0 else { return 0 }
        return min(1, max(0, (value ?? 0) / goal))
    }
}

// Today's numbers as the widgets show them.
struct TodaySnapshot: Codable, Hashable, Sendable {
    var date: IsoDate
    var kcalEaten: Double?
    // Nil without a goal for the date.
    var kcalLeft: Double?
    var kcalGoal: Double?
    var kcalBudget: Double?
    var protein: MacroAmount
    var carbs: MacroAmount
    var fat: MacroAmount
    var fetchedAt: Date

    init(day: Day, fetchedAt: Date) {
        let energy = day.remaining?.energyKcal
        date = day.date
        kcalEaten = day.totals.nutrients.energyKcal.value
        kcalLeft = energy?.remaining
        kcalGoal = energy?.goal
        kcalBudget = energy.map { $0.goal + $0.exercise }
        protein = MacroAmount(value: day.totals.nutrients.proteinG.value, goal: day.goal?.proteinG)
        carbs = MacroAmount(value: day.totals.nutrients.carbohydrateG.value, goal: day.goal?.carbohydrateG)
        fat = MacroAmount(value: day.totals.nutrients.fatG.value, goal: day.goal?.fatG)
        self.fetchedAt = fetchedAt
    }

    init(
        date: IsoDate, kcalEaten: Double?, kcalLeft: Double?, kcalGoal: Double?, kcalBudget: Double?, protein: MacroAmount, carbs: MacroAmount,
        fat: MacroAmount, fetchedAt: Date
    ) {
        self.date = date
        self.kcalEaten = kcalEaten
        self.kcalLeft = kcalLeft
        self.kcalGoal = kcalGoal
        self.kcalBudget = kcalBudget
        self.protein = protein
        self.carbs = carbs
        self.fat = fat
        self.fetchedAt = fetchedAt
    }

    var isOver: Bool { (kcalLeft ?? 0) < 0 }

    // Eaten against the budget (goal plus exercise), for the rings.
    var kcalFraction: Double {
        guard let kcalBudget, kcalBudget > 0 else { return 0 }
        return min(1, max(0, (kcalEaten ?? 0) / kcalBudget))
    }

    // A new day before the server has answered for it: the same goal, nothing eaten yet.
    func newDay(_ date: IsoDate) -> TodaySnapshot {
        TodaySnapshot(
            date: date, kcalEaten: 0, kcalLeft: kcalGoal, kcalGoal: kcalGoal, kcalBudget: kcalGoal,
            protein: MacroAmount(value: 0, goal: protein.goal), carbs: MacroAmount(value: 0, goal: carbs.goal),
            fat: MacroAmount(value: 0, goal: fat.goal), fetchedAt: fetchedAt)
    }

    static let sample = TodaySnapshot(
        date: "2026-11-11", kcalEaten: 1450, kcalLeft: 1070, kcalGoal: 2200, kcalBudget: 2520,
        protein: MacroAmount(value: 110, goal: 160), carbs: MacroAmount(value: 140, goal: 220),
        fat: MacroAmount(value: 55, goal: 70), fetchedAt: .now)
}

enum TodayState: Sendable {
    case signedOut
    // No answer from the server and nothing saved from an earlier answer.
    case unavailable
    // asOf is set when the numbers come from an earlier answer.
    case day(TodaySnapshot, asOf: Date?)
}
