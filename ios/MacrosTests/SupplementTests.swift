import Foundation
import Testing
@testable import Macros

private func nutrient(
    _ key: String?, _ name: String, _ amount: Double, _ unit: SupplementUnit = .mg, _ percent: Double? = nil
) -> SupplementNutrient {
    SupplementNutrient(key: key, name: name, amount: amount, unit: unit, nrvPercent: percent)
}

private func supplement(_ id: String, everyDay: Bool = true, _ nutrients: [SupplementNutrient] = []) -> Supplement {
    Supplement(
        supplementId: id, name: id, form: .tablet, doseCount: 1, everyDay: everyDay, labelCount: 1, nutrients: nutrients)
}

private func dose(
    _ id: String, of supplementId: String? = nil, date: IsoDate = "2026-11-10", takenAt: String? = nil,
    _ nutrients: [SupplementNutrient] = []
) -> SupplementDose {
    SupplementDose(
        doseId: id, supplementId: supplementId, date: date, takenAt: takenAt, name: id, form: .tablet, doseCount: 1,
        nutrients: nutrients)
}

struct SupplementTests {
    @Test func addsTheSameNutrientAcrossUnitsAndDropsAnIncompletePercentage() throws {
        let totals = SupplementTotals([
            dose("a", [nutrient("vitamin_c", "Vitamin C", 80, .mg, 100), nutrient("zinc", "Zinc", 5, .mg, 50)]),
            dose("b", [nutrient("vitamin_c", "Vitamin C", 0.5, .g, 625), nutrient("zinc", "Zinc", 1000, .ug)]),
            dose("c", [nutrient(nil, "Glucosamine", 500), nutrient(nil, "glucosamine", 250)]),
        ])
        #expect(totals.groups.map(\.title) == ["Minerals", "Vitamins", SupplementTotals.notInHealth])
        let zinc = try #require(totals.groups[0].rows.first)
        #expect(abs(zinc.amount - 6) < 1e-9)
        #expect(zinc.percent == nil)
        let vitaminC = try #require(totals.groups[1].rows.first)
        #expect(abs(vitaminC.amount - 580) < 1e-9)
        #expect(vitaminC.unit == .mg)
        #expect(vitaminC.percent == 725)
        #expect(totals.groups[2].rows.map(\.amount) == [750])
        #expect(!totals.groups[2].hasPercent)
    }

    @Test func theDayCountsOnlyEveryDaySupplementsAsLeft() {
        var day = SupplementDay(
            date: "2026-11-10", timeZone: testZone,
            supplements: [supplement("a"), supplement("b"), supplement("needed", everyDay: false)], doses: [])
        #expect(day.takeTitle == "Take all 2")
        day.doses = [dose("1", of: "a", takenAt: "2026-11-10T08:12:30.000Z")]
        #expect(day.takeTitle == "Take the last one")
        #expect(day.details(day.everyDay[0]) == "1 tablet · 08:12")
        day.doses.append(dose("2", of: "b"))
        #expect(day.allTaken)
        #expect(day.left.isEmpty)
        day.doses.append(dose("3", of: nil))
        #expect(day.deleted.map(\.name) == ["3"])
        day.supplements = [supplement("needed", everyDay: false)]
        #expect(!day.allTaken)
    }

    @Test func theLabelFillsTheFormAndKeepsATypedName() {
        var draft = SupplementDraft()
        draft.name = "Mine"
        draft.fill(from: SupplementReading(
            name: "Printed", brand: "Boots", form: .capsule, labelCount: 2,
            nutrients: [nutrient("vitamin_d", "Vitamin D", 10, .ug, 200), nutrient(nil, "EPA", 0.5)], notRead: []))
        #expect(draft.problem == nil)
        #expect(draft.request == SupplementRequest(
            name: "Mine", brand: "Boots", form: .capsule, doseCount: 2, everyDay: true, labelCount: 2,
            nutrients: [
                .init(name: "Vitamin D", amount: 10, unit: .ug, nrvPercent: 200),
                .init(name: "EPA", amount: 0.5, unit: .mg, nrvPercent: nil),
            ]))
        draft.rows[0].amount = ""
        #expect(draft.problem == "Enter an amount above 0 for Vitamin D.")
        draft.rows[0].amount = "10"
        draft.rows[0].percent = "x"
        #expect(draft.problem != nil)
    }

    @Test func anUnchangedSupplementGivesAnUnchangedDraft() {
        let saved = supplement("a", [nutrient("copper", "Copper", 0.055, .mg, 5.5)])
        #expect(SupplementDraft(saved) == SupplementDraft(saved))
        #expect(SupplementDraft(saved).request.nutrients.map(\.amount) == [0.055])
    }

    @Test func everyKnownNutrientHasAHealthType() {
        #expect(HealthKitStore.supplementKeys == Set(KnownNutrient.all.map(\.key)))
    }

    @Test func theServerFixtureHasScaledAmountsAndATime() throws {
        let day = try Fixture.decode(SupplementDay.self, "supplement-day")
        let dose = try #require(day.doses.first)
        #expect(dose.nutrients.first == nutrient("vitamin_d", "Vitamin D", 5, .ug, 100))
        #expect(dose.takenTime != nil)
    }
}

struct SupplementHealthPlanTests {
    private let all = Set(KnownNutrient.all.map(\.key))
    private let taken = dose(
        "a", takenAt: "2026-11-10T08:12:30.000Z",
        [nutrient("vitamin_d", "Vitamin D", 10, .ug), nutrient("calcium", "Calcium", 800), nutrient(nil, "EPA", 187)])

    private func day(_ doses: [SupplementDose]) -> ServerDay {
        var day = ServerDay(date: "2026-11-10", entries: [], waterMl: nil)
        day.doses = doses
        return day
    }

    private func record(_ spec: DoseSampleSpec) -> HealthDoseRecord {
        HealthDoseRecord(doseId: spec.doseId, date: spec.date, time: spec.time, keys: Set(spec.grams.keys))
    }

    @Test func savesTheKnownNutrientsInGramsAtTheTimeTaken() throws {
        let actions = HealthSyncPlanner.planDoses(days: [day([taken])], records: [], writable: all)
        guard case .saveDose(let spec) = try #require(actions.first) else { Issue.record("expected a save"); return }
        #expect(Set(spec.grams.keys) == ["vitamin_d", "calcium"])
        #expect(abs(spec.grams["vitamin_d"]! - 0.00001) < 1e-12)
        #expect(spec.time == taken.takenTime)
        #expect(HealthSyncPlanner.planDoses(days: [day([taken])], records: [record(spec)], writable: all).isEmpty)
    }

    @Test func replacesAPartlyDeletedDoseAndDeletesARemovedOne() throws {
        let spec = try #require(HealthSyncPlanner.spec(for: taken, timeZone: testZone, writable: all))
        var partial = record(spec)
        partial.keys = ["calcium"]
        #expect(HealthSyncPlanner.planDoses(days: [day([taken])], records: [partial], writable: all)
            == [.deleteDose(doseId: "a"), .saveDose(spec)])
        #expect(HealthSyncPlanner.planDoses(days: [day([])], records: [partial], writable: all) == [.deleteDose(doseId: "a")])
    }

    @Test func leavesOutTheTypesTheUserRefused() throws {
        #expect(HealthSyncPlanner.planDoses(days: [day([taken])], records: [], writable: []).isEmpty)
        let spec = try #require(HealthSyncPlanner.spec(for: taken, timeZone: testZone, writable: ["calcium"]))
        #expect(Array(spec.grams.keys) == ["calcium"])
        #expect(HealthSyncPlanner.planDoses(days: [day([taken])], records: [record(spec)], writable: ["calcium"]).isEmpty)
    }

    @Test func aDoseWithoutATimeGoesToNoonOfItsDay() throws {
        let past = dose("p", [nutrient("zinc", "Zinc", 5)])
        let spec = try #require(HealthSyncPlanner.spec(for: past, timeZone: testZone, writable: all))
        #expect(spec.time == HealthSyncPlanner.sampleTime(date: "2026-11-10", meal: nil, timeZone: testZone))
    }
}

@MainActor
struct SupplementStoreTests {
    private let date = "2026-11-10"

    private func makeStore(_ api: StubAPI) -> DiaryStore {
        DiaryStore(api: api, toasts: ToastCenter()) { "2026-11-10" }
    }

    @Test func aDoseReachesHealthAndUndoRemovesIt() async throws {
        let api = StubAPI()
        await api.setSupplements([supplement("a", [nutrient("zinc", "Zinc", 5)])])
        let health = FakeHealthStore()
        let defaults = UserDefaults(suiteName: "test-\(UUID().uuidString)")!
        defaults.set(true, forKey: "health.enabled")
        let sync = HealthSync(
            api: api, store: health, defaults: defaults, timeZone: { TimeZone(identifier: testZone)! }, today: { "2026-11-10" })
        let store = makeStore(api)
        var changes: [Bool] = []
        store.onDosesChanged = { _, added in changes.append(added) }

        await store.takeSupplements(["a"], date: date)
        await sync.requestSupplementAccess()
        await sync.sync(dates: [date])
        #expect(await health.doses.count == 1)

        let taken = try #require(store.supplementDays[date]?.doses.first)
        await store.untakeSupplement(taken, date: date)
        await sync.sync(dates: [date])
        #expect(await health.doses.isEmpty)
        #expect(changes == [true, false])
    }

    @Test func aLostAnswerStillTellsTheHealthSync() async {
        let api = StubAPI()
        let store = makeStore(api)
        await api.setFailWith(.offline)
        var changed: [IsoDate] = []
        store.onDosesChanged = { date, _ in changed.append(date) }
        await store.takeSupplements(["a"], date: date)
        #expect(changed == [date])
    }

    @Test func aFailedSaveThrowsForTheForm() async {
        let api = StubAPI()
        let store = makeStore(api)
        await api.setFailWith(.offline)
        await #expect(throws: APIError.offline) {
            try await store.saveSupplement("a", SupplementDraft(supplement("a")).request, date: date)
        }
    }
}
