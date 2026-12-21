import Foundation
import Testing
@testable import Macros

// The cases of web/src/pages/Reports.test.tsx, on the Swift port.
struct ReportsTests {
    static let today = "2026-10-26"
    static let goalValues = GoalValues(energyKcal: 2200, proteinG: 160, carbohydrateG: 220, fatG: 70)

    static func day(_ date: IsoDate, _ energy: Double?, _ adherence: DayAdherence) -> ReportDay {
        let logged = adherence != .notLogged
        let zero = TotalSummary.complete(0)
        let energyTotal: TotalSummary =
            energy == nil && logged ? .atLeast(1900, unknownEntries: 1) : .complete(energy ?? 0)
        return ReportDay(
            date: date,
            totals: Totals(
                entries: logged ? 4 : 0,
                nutrients: NutrientTotals(
                    energyKcal: energyTotal, energyKj: zero, fatG: zero, saturatesG: zero, carbohydrateG: zero,
                    sugarsG: zero, fibreG: zero, proteinG: zero, saltG: zero)),
            exerciseKcal: 0, logged: logged, goal: goalValues, adherence: adherence)
    }

    static func days(_ offset: Int) -> IsoDate { Dates.addDays(today, offset) }

    static let week: [ReportDay] = [
        day(days(-6), 2140, .within),
        day(days(-5), 2310, .over),
        day(days(-4), 1980, .within),
        day(days(-3), nil, .notLogged),
        day(days(-2), nil, .indeterminate),
        day(days(-1), 2260, .over),
        day(today, 1450, .within),
    ]

    static let report = Report(
        from: days(-6), to: today, timeZone: "Europe/Dublin", days: week,
        stats: PeriodStats(
            days: 7, loggedDays: 6,
            averages: NutrientAverages(
                energyKcal: NutrientAverage(value: 2032, daysWithUnknown: 0),
                proteinG: NutrientAverage(value: 121, daysWithUnknown: 2),
                carbohydrateG: NutrientAverage(value: 233, daysWithUnknown: 0),
                fatG: NutrientAverage(value: 68, daysWithUnknown: 0)),
            adherence: GoalAdherence(daysWithGoal: 6, daysWithinGoal: 3, daysOverGoal: 2, daysIndeterminate: 1, percent: 60),
            macroSplit: MacroSplit(
                complete: false, unknownEntries: MacroValues(proteinG: 3, carbohydrateG: 0, fatG: 0),
                shares: MacroValues(
                    proteinG: MacroShare(kcal: 484, percent: 24), carbohydrateG: MacroShare(kcal: 932, percent: 46),
                    fatG: MacroShare(kcal: 612, percent: 30)))),
        goal: GoalRow(effectiveFrom: "2026-10-01", energyKcal: 2200, proteinG: 160, carbohydrateG: 220, fatG: 70),
        streak: LoggingStreak(current: 3, longest: 3))

    // 90 days: no goal for the first 10, then within or over, with some days not logged.
    static let quarter: [ReportDay] = (0..<90).map { index in
        let date = days(index - 89)
        if index < 10 {
            var day = day(date, 1900, .noGoal)
            day.goal = nil
            return day
        }
        if index == 89 { return day(date, 1450, .within) }
        if index % 9 == 0 { return day(date, nil, .notLogged) }
        return day(date, index % 3 == 1 ? 2400 : 2000, index % 3 == 1 ? .over : .within)
    }

    private func withEnergy(_ day: ReportDay, _ total: TotalSummary) -> ReportDay {
        var day = day
        day.totals.nutrients.energyKcal = total
        return day
    }

    // MARK: Bars

    @Test func namesEachDaysBarWithItsEnergyItsDistanceFromTheGoalAndItsState() {
        let bars = ReportBars.daily(Self.week, today: Self.today, period: .week)
        #expect(bars.map { ReportBars.spoken($0).components(separatedBy: ", P ")[0] } == [
            "Tue 20 Oct: 2,140 kcal, 60 under goal",
            "Wed 21 Oct: 2,310 kcal, 110 over goal",
            "Thu 22 Oct: 1,980 kcal, 220 under goal",
            "Fri 23 Oct: Not logged",
            "Sat 24 Oct: at least 1,900 kcal, Some energy unknown",
            "Sun 25 Oct: 2,260 kcal, 60 over goal",
            "Today, so far: 1,450 kcal, Day in progress",
        ])
        #expect(bars.filter { $0.over == true }.map(\.energy) == [2310, 2260])
        #expect(bars.map(\.axis) == ["Tue", "Wed", "Thu", "Fri", "Sat", "Sun", "Today"])
        #expect(bars.filter { !$0.logged }.count == 1)
        #expect(bars.filter(\.capped).count == 1)
        #expect(bars.last?.partial == true)
        #expect(ReportBars.macros(bars[0]) == "P 0 · C 0 · F 0 g")
    }

    // iOS abbreviates September as "Sep" in en_GB, as the diary does; the web says "Sept".
    @Test func labelsEverySeventhDayBackFromTodayFor30Days() {
        let bars = ReportBars.daily(Array(Self.quarter.suffix(30)), today: Self.today, period: .month)
        #expect(bars.count == 30)
        #expect(bars.map(\.axis).filter { !$0.isEmpty } == ["28 Sep", "5 Oct", "12 Oct", "19 Oct", "26 Oct"])
    }

    @Test func shows90DaysAsOneBarPer7DayGroupCountedBackFromToday() {
        let bars = ReportBars.weekly(Self.quarter, today: Self.today)
        #expect(bars.count == 13)
        #expect(bars.map(\.axis).filter { !$0.isEmpty } == ["Aug", "Sep", "Oct"])
        #expect(ReportBars.spoken(bars[12]).hasPrefix("20 – 26 Oct: 2,133 kcal a day, 67 under goal"))
        #expect(ReportBars.spoken(bars[0]).hasPrefix("29 Jul – 3 Aug: 1,900 kcal a day, No goal"))
        let goal = ReportBars.currentGoal(Self.quarter)
        #expect(goal?.value == 2200)
        #expect(goal.flatMap { $0.since.map(ReportBars.dayMonth) } == "8 Aug")
        #expect(ReportBars.currentGoal(Self.week)?.since == nil)
    }

    @Test func leavesTodayOutOfItsGroupsAverageUnlessItIsTheOnlyLoggedDay() throws {
        let days = Array(Self.quarter.suffix(7))
        let week = try #require(ReportBars.weekly(days, today: Self.today).first)
        #expect(abs((week.energy ?? 0) - 12800 / 6) < 0.001)
        let onlyToday = days.map { $0.date == Self.today ? $0 : Self.day($0.date, nil, .notLogged) }
        #expect(ReportBars.weekly(onlyToday, today: Self.today).first?.energy == 1450)
    }

    @Test func comparesADayWithItsGoalPlusExercise() {
        var day = Self.day(Self.today, 2100, .within)
        day.goal?.energyKcal = 2000
        day.exerciseKcal = 500
        #expect(ReportBars.daily([day], today: Self.today, period: .week).first?.difference == -400)
        let week = ReportBars.weekly([day], today: Self.today).first
        #expect(week?.difference == -400)
        #expect(week?.over == false)
    }

    @Test func countsADayWithEveryEnergyValueUnknownInTheWeeklyAverageAsAMinimum() {
        var known = Self.day(Self.days(-1), 3000, .over)
        known.goal?.energyKcal = 2000
        var unknown = withEnergy(known, .unknown(unknownEntries: 3))
        unknown.date = Self.days(-2)
        unknown.adherence = .indeterminate
        let week = ReportBars.weekly([unknown, known], today: Self.today).first
        #expect(week?.energy == 1500)
        #expect(week?.atLeast == true)
        #expect(week?.difference == -500)
        #expect(week?.over == nil)
    }

    @Test func comparesAGroupOnlyOverItsDaysWithAGoal() {
        var before = Self.day(Self.days(-2), 4000, .noGoal)
        before.goal = nil
        var after = Self.day(Self.days(-1), 1800, .within)
        after.goal?.energyKcal = 2000
        let week = ReportBars.weekly([before, after], today: Self.today).first
        #expect(week?.energy == 2900)
        #expect(week?.hasGoal == true)
        #expect(week?.difference == -200)
        #expect(week?.over == false)
    }

    @Test func marksAGroupWithUnknownEnergyAsAMinimumAndOverOnlyWhenTheMinimumPassesTheGoal() {
        var days = Array(Self.quarter.suffix(7))
        days[0] = withEnergy(days[0], .atLeast(2000, unknownEntries: 1))
        let week = ReportBars.weekly(days, today: Self.today).first
        #expect(week?.atLeast == true)
        #expect(week?.over == nil)
    }

    @Test func roundsHalvesUpAsJavaScriptDoes() {
        #expect(ReportBars.jsRound(-60.5) == -60)
        #expect(ReportBars.jsRound(22.5) == 23)
        #expect(ReportBars.jsRound(33.4) == 33)
    }

    // MARK: Summary and split

    @Test func summarisesThePeriodWithIndeterminateDaysCountedApart() {
        let average = ReportText.average(Self.report, goal: 2200)
        #expect(average == ReportText.Stat(value: "2,032", detail: "kcal of 2,200"))
        #expect(ReportText.adherence(Self.report) == ReportText.Stat(value: "3", detail: "of 5 days"))
        #expect(ReportText.counts(Self.report).map { "\($0.count) \($0.label)" } == [
            "6 logged", "1 not logged", "1 with unknown energy",
        ])
        var noGoal = Self.report
        noGoal.stats.adherence = GoalAdherence(daysWithGoal: 0, daysWithinGoal: 0, daysOverGoal: 0, daysIndeterminate: 0)
        #expect(ReportText.adherence(noGoal) == ReportText.Stat(value: "–", detail: "no goal"))
        #expect(ReportText.average(noGoal, goal: nil).detail == "kcal")
    }

    @Test func namesTheStreakInDays() {
        #expect(ReportText.streak(23) == ReportText.Stat(value: "23", detail: "days"))
        #expect(ReportText.streak(1) == ReportText.Stat(value: "1", detail: "day"))
        #expect(ReportText.streak(0) == ReportText.Stat(value: "0", detail: "days"))
        #expect(ReportText.streak(nil) == ReportText.Stat(value: "–", detail: "days"))
    }

    @Test func averagesTheDistanceFromGoalPlusExerciseOverSettledDaysWithKnownEnergy() throws {
        // The week: 2140, 2310, 1980, 2260 against 2200 count; not logged, unknown energy and today do not.
        let week = try #require(ReportText.goalDifference(Self.report, today: Self.today))
        #expect(week.days == 4)
        #expect(abs(week.kcal - -27.5) < 0.001)
        #expect(ReportText.goalDifferenceText(week.kcal) == "On average 27 kcal under goal")

        var exercise = Self.report
        exercise.days[0].exerciseKcal = 400
        #expect(abs((ReportText.goalDifference(exercise, today: Self.today)?.kcal ?? 0) - -127.5) < 0.001)
        #expect(ReportText.goalDifferenceText(110) == "On average 110 kcal over goal")
        #expect(ReportText.goalDifferenceText(0.4) == "On average on goal")

        var noGoal = Self.report
        for index in noGoal.days.indices { noGoal.days[index].goal = nil }
        #expect(ReportText.goalDifference(noGoal, today: Self.today) == nil)
    }

    @Test func showsTheMacroSplitWithAtLeastAveragesAndWhatTheSplitLeavesOut() {
        let rows = Format.macros.map { key in
            let split = ReportText.split(key, Self.report)
            return "\(Format.label(key)) \(split.value) \(split.rest)"
        }
        #expect(rows == ["Protein at least 121 / 160 g · 24%", "Carbs 233 / 220 g · 46%", "Fat 68 / 70 g · 30%"])
        #expect(
            ReportText.notes(Self.report)
                == "Protein is unknown for some entries on 2 days. The split leaves out 3 entries with unknown protein.")
        var noGoal = Self.report
        noGoal.goal = nil
        let split = ReportText.split(.fatG, noGoal)
        #expect("\(split.value) \(split.rest)" == "68 g · no goal · 30%")
    }

    // MARK: Fixtures

    @Test func drawsTheReportFixturesForEachPeriod() throws {
        let week = try Fixture.decode(Report.self, "reports-7")
        let today = week.to
        let bars = ReportBars.daily(week.days, today: today, period: .week)
        #expect(bars.count == 7)
        let logged = try #require(bars.first { $0.key == "2026-11-02" })
        #expect(ReportBars.spoken(logged).hasPrefix("Mon 2 Nov: 686 kcal, 1,864 under goal, P "))
        #expect(ReportBars.spoken(bars[6]).hasPrefix("Today, so far: 611 kcal, Day in progress"))
        let goal = try #require(ReportBars.currentGoal(week.days))
        #expect(goal.value == 2200)
        #expect(goal.since == "2026-11-01")
        let protein = ReportText.split(.proteinG, week)
        #expect("\(protein.value) \(protein.rest)" == "34 / 140 g · 23%")
        #expect(ReportText.counts(week).map(\.count) == [2, 5])

        let month = try Fixture.decode(Report.self, "reports-30")
        #expect(ReportBars.daily(month.days, today: month.to, period: .month).count == 30)

        let quarter = try Fixture.decode(Report.self, "reports-90")
        let weeks = ReportBars.weekly(quarter.days, today: quarter.to)
        #expect(weeks.count == 13)
        #expect(weeks.filter(\.logged).count == 1)
        #expect(weeks.last?.key == Dates.addDays(quarter.to, -6))
    }
}
