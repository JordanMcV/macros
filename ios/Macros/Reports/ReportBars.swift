import Foundation

// One bar of the energy chart: a day, or for 90 days the average of a 7-day group. A port of
// ChartBar, dailyBars and weeklyBars in web/src/pages/Reports.tsx.
struct ChartBar: Hashable, Identifiable, Sendable {
    var key: String
    var label: String
    var axis: String
    var now: Bool
    var logged: Bool
    // kcal, a minimum when atLeast. Nil when nothing is logged or every entry lacks energy.
    var energy: Double?
    var atLeast: Bool
    // Today before the diary is complete.
    var partial: Bool
    // Against the goal plus exercise: nil without a goal, or when unknown energy leaves it open.
    var over: Bool?
    var hasGoal: Bool
    // Energy minus the goal plus exercise, over the days that have a goal. A minimum when atLeast.
    var difference: Double?
    var macros: [NutrientKey: Double]
    var unit: String

    var id: String { key }

    // A logged bar whose energy is a minimum or unknown gets a cap on top.
    var capped: Bool { logged && (atLeast || energy == nil) }
}

enum ReportPeriod: Int, CaseIterable, Identifiable, Sendable {
    case week = 7, month = 30, quarter = 90

    var id: Int { rawValue }
    var label: String { "\(rawValue) days" }
}

enum ReportBars {
    private static func formatter(_ format: String) -> DateFormatter {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_GB")
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.timeZone = TimeZone(identifier: "UTC")!
        formatter.dateFormat = format
        return formatter
    }

    private static let weekdayFormat = formatter("EEE")
    private static let monthFormat = formatter("MMM")
    private static let dayMonthFormat = formatter("d MMM")

    // "Mon"
    static func weekday(_ date: IsoDate) -> String { Dates.date(date).map(weekdayFormat.string) ?? date }
    // "Oct"
    static func month(_ date: IsoDate) -> String { Dates.date(date).map(monthFormat.string) ?? date }
    // "26 Oct"
    static func dayMonth(_ date: IsoDate) -> String { Dates.date(date).map(dayMonthFormat.string) ?? date }

    private static func energy(of day: ReportDay) -> Double? { day.totals.nutrients.energyKcal.value }
    private static func grams(of day: ReportDay, _ key: NutrientKey) -> Double? { day.totals.nutrients[key].value }
    private static func isComplete(_ total: TotalSummary) -> Bool {
        if case .complete = total { return true }
        return false
    }

    static func daily(_ days: [ReportDay], today: IsoDate, period: ReportPeriod) -> [ChartBar] {
        days.enumerated().map { index, day in
            let energy = day.logged ? energy(of: day) : nil
            let partial = day.date == today && !day.completed
            let axis: String
            if period == .week {
                axis = day.date == today ? "Today" : weekday(day.date)
            } else {
                axis = (days.count - 1 - index) % 7 == 0 ? dayMonth(day.date) : ""
            }
            var macros: [NutrientKey: Double] = [:]
            if day.logged {
                for key in Format.macros { macros[key] = grams(of: day, key) }
            }
            let goal = day.goal?.energyKcal
            return ChartBar(
                key: day.date,
                label: partial ? "Today, so far" : Dates.shortText(day.date),
                axis: axis,
                now: day.date == today,
                logged: day.logged,
                energy: energy,
                atLeast: day.logged && !isComplete(day.totals.nutrients.energyKcal),
                partial: partial,
                over: day.adherence == .over ? true : day.adherence == .within ? false : nil,
                hasGoal: goal != nil,
                difference: energy.flatMap { value in goal.map { value - ($0 + day.exerciseKcal) } },
                macros: macros,
                unit: "kcal")
        }
    }

    // The average over every day of the pool, counting an unknown value as 0, so a pool with
    // unknown values gives a minimum. Nil when no value is known.
    private static func lowerMean(_ values: [Double?]) -> Double? {
        let known = values.compactMap { $0 }
        return known.isEmpty ? nil : known.reduce(0, +) / Double(values.count)
    }

    // 90 days as 7-day groups, counted back from today, each the average over its logged days.
    // Today counts only once its diary is complete, or when it is the only logged day of its group.
    static func weekly(_ days: [ReportDay], today: IsoDate) -> [ChartBar] {
        var bars: [ChartBar] = []
        var end = days.count - 1
        while end >= 0 {
            let group = Array(days[max(0, end - 6)...end])
            end -= 7
            guard let first = group.first, let last = group.last else { continue }
            let logged = group.filter(\.logged)
            let settled = logged.filter { !($0.date == today && !$0.completed) }
            let pool = settled.isEmpty ? logged : settled
            let energy = lowerMean(pool.map(energy(of:)))
            let atLeast = pool.contains { !isComplete($0.totals.nutrients.energyKcal) }
            // Only days with a goal take part in the comparison, each against its goal plus exercise.
            let goalDays = pool.filter { $0.goal?.energyKcal != nil }
            let goalEnergy = lowerMean(goalDays.map(energy(of:)))
            let allowance: Double? =
                goalDays.isEmpty
                ? nil
                : goalDays.reduce(0) { $0 + ($1.goal?.energyKcal ?? 0) + $1.exerciseKcal } / Double(goalDays.count)
            let goalUnknown = goalDays.contains { !isComplete($0.totals.nutrients.energyKcal) }
            let difference = goalEnergy.flatMap { value in allowance.map { value - $0 } }
            let over: Bool? = difference.flatMap { $0 > 0 ? true : goalUnknown ? nil : false }
            let sameMonth = first.date.prefix(7) == last.date.prefix(7)
            let monthStart = group.first { $0.date.hasSuffix("-01") }
            var macros: [NutrientKey: Double] = [:]
            for key in Format.macros { macros[key] = lowerMean(pool.map { grams(of: $0, key) }) }
            let start = sameMonth ? String(Int(first.date.suffix(2)) ?? 0) : dayMonth(first.date)
            bars.append(
                ChartBar(
                    key: first.date,
                    label: "\(start) – \(dayMonth(last.date))",
                    axis: monthStart.map { month($0.date) } ?? "",
                    now: false,
                    logged: !pool.isEmpty,
                    energy: energy,
                    atLeast: atLeast,
                    partial: false,
                    over: over,
                    hasGoal: !goalDays.isEmpty,
                    difference: difference,
                    macros: macros,
                    unit: "kcal a day"))
        }
        bars.reverse()
        if let firstDay = days.first, bars.first?.axis == "" { bars[0].axis = month(firstDay.date) }
        return bars
    }

    // The goal of the last day, and the day it started when it changed or began within the period.
    static func currentGoal(_ days: [ReportDay]) -> (value: Double, since: IsoDate?)? {
        let goals = days.map { $0.goal?.energyKcal }
        guard let latest = goals.last ?? nil else { return nil }
        var since = goals.count - 1
        while since > 0, goals[since - 1] == latest { since -= 1 }
        return (latest, since == 0 ? nil : days[since].date)
    }

    // MARK: Words

    // JavaScript's Math.round: halves round up, so -60.5 gives -60.
    static func jsRound(_ value: Double) -> Double { (value + 0.5).rounded(.down) }

    static func value(_ bar: ChartBar) -> String {
        if !bar.logged { return "Not logged" }
        guard let energy = bar.energy else { return "Energy unknown" }
        return "\(bar.atLeast ? "at least " : "")\(Format.kcal(energy))"
    }

    static func delta(_ bar: ChartBar) -> String {
        if !bar.logged { return "" }
        if bar.partial { return "Day in progress" }
        if bar.energy == nil { return "" }
        guard bar.hasGoal, let difference = bar.difference else { return "No goal" }
        let amount = Format.kcal(abs(jsRound(difference)))
        switch bar.over {
        case true?: return "\(bar.atLeast ? "at least " : "")\(amount) over goal"
        case false?: return "\(amount) under goal"
        case nil: return "Some energy unknown"
        }
    }

    // "P 121 · C 233 · F 68 g"
    static func macros(_ bar: ChartBar) -> String {
        guard bar.logged, Format.macros.contains(where: { bar.macros[$0] != nil }) else { return "" }
        let parts = Format.macros.map { key in
            let grams = bar.macros[key].map { Format.nutrient(key, jsRound($0)) } ?? "?"
            return "\(Format.label(key).prefix(1)) \(grams)"
        }
        return parts.joined(separator: " · ") + " g"
    }

    // The bar's name for VoiceOver, as the web's button label.
    static func spoken(_ bar: ChartBar) -> String {
        [
            "\(bar.label): \(value(bar))\(bar.energy == nil ? "" : " \(bar.unit)")",
            delta(bar),
            macros(bar),
        ].filter { !$0.isEmpty }.joined(separator: ", ")
    }
}
