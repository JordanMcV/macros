import Foundation

// The Set a goal form of web/src/pages/Goals.tsx, with the limits of server/src/goals/service.ts.
struct GoalForm: Equatable {
    static let maxEnergy = 10_000.0
    static let maxMacro = 2_000.0

    var effectiveFrom: IsoDate
    var energy: String
    var protein: String
    var carbs: String
    var fat: String

    // A new form starts today, with the current goal's values.
    init(today: IsoDate, current: GoalRow?) {
        effectiveFrom = today
        energy = Self.text(current?.energyKcal)
        protein = Self.text(current?.proteinG)
        carbs = Self.text(current?.carbohydrateG)
        fat = Self.text(current?.fatG)
    }

    // "2200", "62.5": plain digits, so the field reads back as the same number.
    static func text(_ value: Double?) -> String {
        guard let value else { return "" }
        return value == value.rounded() && abs(value) < 1e15 ? String(Int(value)) : String(value)
    }

    private static func number(_ text: String) -> Double? {
        let trimmed = text.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty else { return nil }
        return Double(trimmed.replacingOccurrences(of: ",", with: "."))
    }

    func backdated(today: IsoDate) -> Bool { effectiveFrom < today }

    private func validMacro(_ text: String) -> Bool {
        if text.trimmingCharacters(in: .whitespaces).isEmpty { return true }
        guard let value = Self.number(text) else { return false }
        return value >= 0 && value <= Self.maxMacro
    }

    func valid(today: IsoDate) -> Bool {
        guard effectiveFrom <= today, let energy = Self.number(energy), energy >= 0, energy <= Self.maxEnergy else {
            return false
        }
        return [protein, carbs, fat].allSatisfy(validMacro)
    }

    // A macro left empty has no target.
    func request() -> SetGoalRequest? {
        guard let energy = Self.number(energy) else { return nil }
        return SetGoalRequest(
            effectiveFrom: effectiveFrom, energyKcal: energy, proteinG: Self.number(protein),
            carbohydrateG: Self.number(carbs), fatG: Self.number(fat))
    }
}

enum GoalText {
    private static let dayMonthYear: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_GB")
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.timeZone = TimeZone(identifier: "UTC")!
        formatter.dateFormat = "d MMMM yyyy"
        return formatter
    }()

    // "8 November", with the year when it is not this year's: "1 September 2025".
    static func date(_ iso: IsoDate, today: IsoDate) -> String {
        if iso.prefix(4) == today.prefix(4) { return Dates.dayMonthText(iso) }
        return Dates.date(iso).map(dayMonthYear.string) ?? iso
    }

    // "2,200 kcal · P 160 g · C 220 g · F 70 g", leaving out a macro with no target.
    static func describe(_ goal: GoalRow) -> String {
        (["\(Format.kcal(goal.energyKcal ?? 0)) kcal"]
            + Format.macros.compactMap { key in
                goal[key].map { "\(Format.label(key).prefix(1)) \(Format.nutrient(key, $0)) g" }
            })
            .joined(separator: " · ")
    }

    static func warning(from: IsoDate, today: IsoDate, impact: GoalImpact?) -> String {
        let days = impact.map { ", for \($0.loggedDays) logged \($0.loggedDays == 1 ? "day" : "days")" } ?? ""
        return "This goal starts on \(date(from, today: today)), before today. Saving it changes remaining values and reports from that day on\(days)."
    }
}
