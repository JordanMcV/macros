#if DEBUG
import Foundation

// Sample goals and reports: a goal change 31 days ago, and a made-up but steady diary behind it.
extension SampleAPI {
    func report(from: IsoDate, to: IsoDate) async throws -> Report {
        try await Task.sleep(for: .milliseconds(80))
        return SampleReports.report(from: from, to: to, today: today, goals: goalRows)
    }

    func goals() async throws -> Goals {
        Goals(today: today, current: goalRows.first { $0.effectiveFrom <= today }, history: goalRows)
    }

    func goalImpact(_ effectiveFrom: IsoDate) async throws -> GoalImpact {
        let days = Dates.days(from: effectiveFrom, to: today).filter { SampleReports.isLogged($0) }
        return GoalImpact(effectiveFrom: effectiveFrom, loggedDays: days.count)
    }

    func setGoal(_ body: SetGoalRequest) async throws -> Goals {
        goalRows.removeAll { $0.effectiveFrom == body.effectiveFrom }
        goalRows.append(
            GoalRow(
                effectiveFrom: body.effectiveFrom, energyKcal: body.energyKcal, proteinG: body.proteinG,
                carbohydrateG: body.carbohydrateG, fatG: body.fatG))
        goalRows.sort { $0.effectiveFrom > $1.effectiveFrom }
        return try await goals()
    }
}

enum SampleReports {
    static func goalRows(today: IsoDate) -> [GoalRow] {
        [
            GoalRow(effectiveFrom: Dates.addDays(today, -31), energyKcal: 2200, proteinG: 160, carbohydrateG: 220, fatG: 70),
            GoalRow(effectiveFrom: Dates.addDays(today, -200), energyKcal: 2400, proteinG: 140, carbohydrateG: 260, fatG: nil),
        ]
    }

    private static func number(_ date: IsoDate) -> Int {
        Int((Dates.date(date)?.timeIntervalSince1970 ?? 0) / 86_400)
    }

    static func isLogged(_ date: IsoDate) -> Bool { number(date) % 11 != 3 }

    private static func total(_ value: Double?, unknown: Bool = false) -> TotalSummary {
        guard let value else { return .unknown(unknownEntries: 4) }
        return unknown ? .atLeast(value, unknownEntries: 1) : .complete(value)
    }

    static func report(from: IsoDate, to: IsoDate, today: IsoDate, goals: [GoalRow]) -> Report {
        func goal(on date: IsoDate) -> GoalRow? { goals.first { $0.effectiveFrom <= date } }
        let days = Dates.days(from: from, to: to).map { date -> ReportDay in
            let n = number(date)
            let logged = isLogged(date) && date <= today
            let energy: Double = date == today ? 1_390 : 1_760 + Double((n * 37) % 560)
            let unknown = n % 13 == 5
            let row = goal(on: date)
            let values = row.map {
                GoalValues(energyKcal: $0.energyKcal, proteinG: $0.proteinG, carbohydrateG: $0.carbohydrateG, fatG: $0.fatG)
            }
            let adherence: DayAdherence
            if !logged {
                adherence = .notLogged
            } else if let target = row?.energyKcal {
                adherence = energy > target ? .over : unknown ? .indeterminate : .within
            } else {
                adherence = .noGoal
            }
            let known = logged ? energy : nil
            let nutrients = NutrientTotals(
                energyKcal: total(known, unknown: unknown), energyKj: total(known.map { $0 * 4.184 }),
                fatG: total(known.map { $0 * 0.27 / 9 }), saturatesG: total(nil),
                carbohydrateG: total(known.map { $0 * 0.47 / 4 }), sugarsG: total(nil), fibreG: total(nil),
                proteinG: total(known.map { $0 * 0.26 / 4 }), saltG: total(nil))
            return ReportDay(
                date: date, totals: Totals(entries: logged ? 6 : 0, nutrients: nutrients),
                completed: logged && date < today && n % 3 != 0, exerciseKcal: 0, logged: logged, goal: values,
                adherence: adherence)
        }
        let logged = days.filter(\.logged)
        func average(_ key: NutrientKey) -> NutrientAverage {
            let values = logged.compactMap { $0.totals.nutrients[key].value }
            let unknown = logged.filter { if case .complete = $0.totals.nutrients[key] { false } else { true } }.count
            return NutrientAverage(value: values.reduce(0, +) / Double(max(1, logged.count)), daysWithUnknown: unknown)
        }
        let kcal = MacroValues(
            proteinG: logged.reduce(0) { $0 + ($1.totals.nutrients.proteinG.value ?? 0) * 4 },
            carbohydrateG: logged.reduce(0) { $0 + ($1.totals.nutrients.carbohydrateG.value ?? 0) * 4 },
            fatG: logged.reduce(0) { $0 + ($1.totals.nutrients.fatG.value ?? 0) * 9 })
        let sum = kcal.proteinG + kcal.carbohydrateG + kcal.fatG
        func share(_ value: Double) -> MacroShare {
            MacroShare(kcal: value.rounded(), percent: (value / sum * 1000).rounded() / 10)
        }
        let withGoal = logged.filter { $0.goal?.energyKcal != nil }
        let within = withGoal.filter { $0.adherence == .within }.count
        let over = withGoal.filter { $0.adherence == .over }.count
        return Report(
            from: from, to: to, timeZone: TimeZone.current.identifier, days: days,
            stats: PeriodStats(
                days: days.count, loggedDays: logged.count, completedDays: days.filter(\.completed).count,
                averages: logged.isEmpty
                    ? nil
                    : NutrientAverages(
                        energyKcal: average(.energyKcal), proteinG: average(.proteinG),
                        carbohydrateG: average(.carbohydrateG), fatG: average(.fatG)),
                adherence: GoalAdherence(
                    daysWithGoal: withGoal.count, daysWithinGoal: within, daysOverGoal: over,
                    daysIndeterminate: withGoal.count - within - over,
                    percent: within + over == 0 ? nil : Double(within) / Double(within + over) * 100),
                macroSplit: logged.isEmpty
                    ? nil
                    : MacroSplit(
                        complete: true, unknownEntries: MacroValues(proteinG: 0, carbohydrateG: 0, fatG: 0),
                        shares: MacroValues(
                            proteinG: share(kcal.proteinG), carbohydrateG: share(kcal.carbohydrateG), fatG: share(kcal.fatG)))),
            goal: goal(on: to))
    }
}
#endif
