import Foundation
import Testing
@testable import Macros

// The cases of web/src/pages/Goals.test.tsx, on the form model and the words.
struct GoalsTests {
    private let today = "2026-10-26"
    private let goal = GoalRow(effectiveFrom: "2026-10-01", energyKcal: 2200, proteinG: 160, carbohydrateG: 220, fatG: 70)
    private let older = GoalRow(effectiveFrom: "2025-09-01", energyKcal: 2400, proteinG: 150, carbohydrateG: 260, fatG: nil)

    private func object(_ value: some Encodable) throws -> [String: Any] {
        try JSONSerialization.jsonObject(with: JSON.encoder.encode(value)) as! [String: Any]
    }

    @Test func describesAGoalWithNoTargetForAnEmptyMacro() {
        #expect(GoalText.describe(goal) == "2,200 kcal · P 160 g · C 220 g · F 70 g")
        #expect(GoalText.describe(older) == "2,400 kcal · P 150 g · C 260 g")
        #expect(GoalText.date(goal.effectiveFrom, today: today) == "1 October")
        #expect(GoalText.date(older.effectiveFrom, today: today) == "1 September 2025")
    }

    @Test func startsTodayWithTheCurrentGoalsValues() {
        let form = GoalForm(today: today, current: GoalRow(effectiveFrom: "2026-10-01", energyKcal: 2200, proteinG: 62.5, carbohydrateG: nil, fatG: 70))
        #expect(form.effectiveFrom == today)
        #expect([form.energy, form.protein, form.carbs, form.fat] == ["2200", "62.5", "", "70"])
        #expect(!form.backdated(today: today))
        #expect(GoalForm(today: today, current: nil).energy == "")
    }

    @Test func savesAGoalWithAnEmptyMacroAsNull() throws {
        var form = GoalForm(today: today, current: goal)
        form.energy = "2100"
        form.fat = ""
        let body = try object(try #require(form.request()))
        #expect(body["effective_from"] as? String == today)
        #expect(body["energy_kcal"] as? Double == 2100)
        #expect(body["protein_g"] as? Double == 160)
        #expect(body["carbohydrate_g"] as? Double == 220)
        #expect(body["fat_g"] is NSNull)
        #expect((body["idempotency_key"] as? String)?.isEmpty == false)
    }

    @Test func doesNotSaveWithoutAnEnergyGoalOrOutsideTheLimits() {
        var form = GoalForm(today: today, current: nil)
        #expect(!form.valid(today: today))
        form.energy = "1800"
        #expect(form.valid(today: today))
        form.energy = "10001"
        #expect(!form.valid(today: today))
        form.energy = "10000"
        form.protein = "2001"
        #expect(!form.valid(today: today))
        form.protein = "abc"
        #expect(!form.valid(today: today))
        form.protein = "1,5"
        #expect(form.valid(today: today))
        #expect(form.request()?.proteinG == 1.5)
        form.effectiveFrom = "2026-10-27"
        #expect(!form.valid(today: today))
    }

    @Test func warnsHowManyLoggedDaysABackdatedGoalRestates() {
        var form = GoalForm(today: today, current: goal)
        form.effectiveFrom = "2026-10-10"
        #expect(form.backdated(today: today))
        #expect(
            GoalText.warning(from: form.effectiveFrom, today: today, impact: GoalImpact(effectiveFrom: "2026-10-10", loggedDays: 12))
                == "This goal starts on 10 October, before today. Saving it changes remaining values and reports from that day on, for 12 logged days.")
        #expect(
            GoalText.warning(from: form.effectiveFrom, today: today, impact: nil)
                == "This goal starts on 10 October, before today. Saving it changes remaining values and reports from that day on.")
        #expect(GoalText.warning(from: "2026-10-25", today: today, impact: GoalImpact(effectiveFrom: "2026-10-25", loggedDays: 1)).hasSuffix("for 1 logged day."))
    }

    @Test func decodesTheGoalFixtures() throws {
        let goals = try Fixture.decode(Goals.self, "goals")
        #expect(goals.current?.energyKcal == 2000)
        let set = try Fixture.decode(Goals.self, "goal-set")
        #expect(set.current?.effectiveFrom == "2026-11-01")
        #expect(set.history.map(\.effectiveFrom) == ["2026-11-01", "2026-01-01"])
        let impact = try Fixture.decode(GoalImpact.self, "goal-impact")
        #expect(impact.loggedDays == 2)
    }
}

@MainActor
struct GoalChangeTests {
    @Test func aNewGoalReloadsTheSelectedDayAndTellsReportsToReload() async {
        let api = StubAPI()
        let store = DiaryStore(api: api, toasts: ToastCenter()) { "2026-11-10" }
        let before = store.revision
        await store.goalChanged()
        #expect(store.revision == before + 1)
        #expect(await api.dayRequests == ["2026-11-10"])
    }
}

// The reports and goals routes, for the StubAPI of the other tests.
extension StubAPI {
    func report(from: IsoDate, to: IsoDate) async throws -> Report { fatalError() }
    func goals() async throws -> Goals { fatalError() }
    func goalImpact(_ effectiveFrom: IsoDate) async throws -> GoalImpact { fatalError() }
    func setGoal(_ body: SetGoalRequest) async throws -> Goals { fatalError() }
}
