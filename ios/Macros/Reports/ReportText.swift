import Foundation

// The words of the web Reports summary, macro split and notes (web/src/pages/Reports.tsx).
enum ReportText {
    struct Stat: Equatable {
        var value: String
        var detail: String
        var atLeast = false
    }

    // "2,032", "kcal of 2,200"
    static func average(_ report: Report, goal: Double?) -> Stat {
        guard let average = report.stats.averages?.energyKcal else {
            return Stat(value: "–", detail: goal.map { "kcal of \(Format.kcal($0))" } ?? "kcal")
        }
        return Stat(
            value: Format.kcal(average.value), detail: goal.map { "kcal of \(Format.kcal($0))" } ?? "kcal",
            atLeast: average.daysWithUnknown > 0)
    }

    // "23", "days"; a dash before the first report loads
    static func streak(_ days: Int?) -> Stat {
        Stat(value: days.map(String.init) ?? "–", detail: days == 1 ? "day" : "days")
    }

    // The mean distance from goal plus exercise, over the logged days with a goal and fully known
    // energy. Today is left out until it is over. Nil when no day qualifies.
    static func goalDifference(_ report: Report, today: IsoDate) -> (kcal: Double, days: Int)? {
        let differences = report.days.compactMap { day -> Double? in
            guard day.logged, day.date != today, let goal = day.goal?.energyKcal,
                case .complete(let energy) = day.totals.nutrients.energyKcal
            else { return nil }
            return energy - (goal + day.exerciseKcal)
        }
        guard !differences.isEmpty else { return nil }
        return (differences.reduce(0, +) / Double(differences.count), differences.count)
    }

    // "On average 168 kcal under goal"
    static func goalDifferenceText(_ difference: Double) -> String {
        let amount = Format.kcal(abs(ReportBars.jsRound(difference)))
        if amount == "0" { return "On average on goal" }
        return "On average \(amount) kcal \(difference > 0 ? "over" : "under") goal"
    }

    // "3", "of 5 days"
    static func adherence(_ report: Report) -> Stat {
        let adherence = report.stats.adherence
        guard adherence.daysWithGoal > 0 else { return Stat(value: "–", detail: "no goal") }
        let determinate = adherence.daysWithinGoal + adherence.daysOverGoal
        return Stat(value: "\(adherence.daysWithinGoal)", detail: "of \(determinate) \(determinate == 1 ? "day" : "days")")
    }

    // [(6, "logged"), (1, "not logged"), (1, "with unknown energy")]
    static func counts(_ report: Report) -> [(count: Int, label: String)] {
        let stats = report.stats
        var counts = [
            (stats.loggedDays, "logged"), (stats.days - stats.loggedDays, "not logged"),
        ]
        if stats.adherence.daysIndeterminate > 0 { counts.append((stats.adherence.daysIndeterminate, "with unknown energy")) }
        return counts
    }

    // One macro of the split: the average and the rest, "at least 121" and "/ 160 g · 24%".
    static func split(_ key: NutrientKey, _ report: Report) -> (value: String, rest: String) {
        let percent = report.stats.macroSplit?.shares?[key].map { "\(Int(ReportBars.jsRound($0.percent)))%" } ?? "–"
        let goal = report.goal?[key]
        guard let average = report.stats.averages?[key] else {
            return ("–", goal.map { "/ \(Format.nutrient(key, $0)) g · \(percent)" } ?? "no goal · \(percent)")
        }
        let value = "\(average.daysWithUnknown > 0 ? "at least " : "")\(Format.nutrient(key, ReportBars.jsRound(average.value)))"
        let rest = goal.map { "/ \(Format.nutrient(key, $0)) g · \(percent)" } ?? "g · no goal · \(percent)"
        return (value, rest)
    }

    // "Protein is unknown for some entries on 2 days. The split leaves out 3 entries with unknown protein."
    static func notes(_ report: Report) -> String {
        let stats = report.stats
        var notes: [String] = []
        for key in [NutrientKey.energyKcal] + Format.macros {
            let days = stats.averages?[key]?.daysWithUnknown ?? 0
            if days > 0 {
                notes.append("\(Format.label(key)) is unknown for some entries on \(days) \(days == 1 ? "day" : "days").")
            }
        }
        if let split = stats.macroSplit, !split.complete {
            let counts = Format.macros.compactMap { key -> String? in
                let count = split.unknownEntries[key] ?? 0
                guard count > 0 else { return nil }
                return "\(count) \(count == 1 ? "entry" : "entries") with unknown \(Format.label(key).lowercased())"
            }
            notes.append("The split leaves out \(counts.joined(separator: " and ")).")
        }
        return notes.joined(separator: " ")
    }
}
