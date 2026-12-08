import Foundation
import Testing
@testable import Macros

func makeEntry(
    _ id: String, version: Int = 1, meal: Meal = .lunch, kcal: Double? = 100, protein: Double? = 5, salt: Double? = nil
) -> Entry {
    Entry(
        entryId: id, version: version, meal: meal, foodId: nil, foodLabel: "Food \(id)", servingLabel: nil,
        quantity: .grams(100), conversion: nil, nutrients: Nutrients(energyKcal: kcal, proteinG: protein, saltG: salt),
        client: "web")
}

struct HealthSyncPlannerTests {
    private let day1 = "2026-11-10"
    private let day2 = "2026-11-11"

    private func record(_ id: String, version: Int = 1, date: IsoDate) -> HealthFoodRecord {
        HealthFoodRecord(entryId: id, version: version, date: date)
    }

    @Test func createsASampleForEachNewEntry() {
        let actions = HealthSyncPlanner.plan(
            days: [ServerDay(date: day1, entries: [makeEntry("a"), makeEntry("b")], waterMl: nil)], food: [], water: [])
        #expect(actions.count == 2)
        guard case .saveFood(let spec) = actions[0] else { Issue.record("expected a save"); return }
        #expect(spec.entryId == "a")
        #expect(spec.date == day1)
        #expect(spec.values[.energyKcal] == 100)
        #expect(spec.values[.carbohydrateG] == nil)
    }

    @Test func leavesAnUnchangedEntryAlone() {
        let actions = HealthSyncPlanner.plan(
            days: [ServerDay(date: day1, entries: [makeEntry("a", version: 2)], waterMl: nil)],
            food: [record("a", version: 2, date: day1)], water: [])
        #expect(actions.isEmpty)
    }

    @Test func replacesASampleWhenTheEntryVersionIsHigher() {
        let actions = HealthSyncPlanner.plan(
            days: [ServerDay(date: day1, entries: [makeEntry("a", version: 3, kcal: 250)], waterMl: nil)],
            food: [record("a", version: 2, date: day1)], water: [])
        #expect(actions.count == 1)
        guard case .saveFood(let spec) = actions.first else { Issue.record("expected a save"); return }
        #expect(spec.version == 3)
        #expect(spec.values[.energyKcal] == 250)
    }

    @Test func deletesFirstWhenHealthHoldsAHigherVersion() {
        let actions = HealthSyncPlanner.plan(
            days: [ServerDay(date: day1, entries: [makeEntry("a", version: 1)], waterMl: nil)],
            food: [record("a", version: 4, date: day1)], water: [])
        #expect(actions.first == .deleteFood(entryId: "a"))
        #expect(actions.count == 2)
    }

    @Test func replacesLeftOverNutrientSamplesOfALiveEntry() {
        let orphan = HealthFoodRecord(entryId: "a", version: 0, date: day1, complete: false)
        let actions = HealthSyncPlanner.plan(
            days: [ServerDay(date: day1, entries: [makeEntry("a", version: 1)], waterMl: nil)], food: [orphan], water: [])
        #expect(actions.first == .deleteFood(entryId: "a"))
        #expect(actions.count == 2)
    }

    @Test func deletesLeftOverNutrientSamplesOfARemovedEntry() {
        let orphan = HealthFoodRecord(entryId: "gone", version: 0, date: day1, complete: false)
        let actions = HealthSyncPlanner.plan(
            days: [ServerDay(date: day1, entries: [], waterMl: nil)], food: [orphan], water: [])
        #expect(actions == [.deleteFood(entryId: "gone")])
    }

    @Test func replacesASampleSetInAnotherTimeZone() {
        var record = record("a", version: 1, date: day1)
        record.timeZone = "America/New_York"
        let actions = HealthSyncPlanner.plan(
            days: [ServerDay(date: day1, entries: [makeEntry("a", version: 1)], waterMl: nil)], food: [record], water: [])
        #expect(actions.first == .deleteFood(entryId: "a"))
        guard case .saveFood(let spec) = actions.last else { Issue.record("expected a save"); return }
        #expect(spec.timeZone == testZone)
    }

    @Test func deletesARemovedEntry() {
        let actions = HealthSyncPlanner.plan(
            days: [ServerDay(date: day1, entries: [makeEntry("a")], waterMl: nil)],
            food: [record("a", date: day1), record("gone", date: day1)], water: [])
        #expect(actions == [.deleteFood(entryId: "gone")])
    }

    @Test func deletesAnEntryMovedToADateOutsideTheRun() {
        // Entry "a" moved from day1 to a later day; this run covers day1 only.
        let actions = HealthSyncPlanner.plan(
            days: [ServerDay(date: day1, entries: [], waterMl: nil)], food: [record("a", date: day1)], water: [])
        #expect(actions == [.deleteFood(entryId: "a")])
    }

    @Test func movesAnEntryWithinTheRunByReplacingIt() {
        let actions = HealthSyncPlanner.plan(
            days: [
                ServerDay(date: day1, entries: [], waterMl: nil),
                ServerDay(date: day2, entries: [makeEntry("a", version: 2, meal: .dinner)], waterMl: nil),
            ],
            food: [record("a", version: 1, date: day1)], water: [])
        #expect(actions.count == 1)
        guard case .saveFood(let spec) = actions.first else { Issue.record("expected a save"); return }
        #expect(spec.date == day2)
        #expect(spec.meal == .dinner)
    }

    @Test func leavesSamplesOfDatesOutsideTheRunAlone() {
        let actions = HealthSyncPlanner.plan(
            days: [ServerDay(date: day2, entries: [], waterMl: nil)], food: [record("old", date: day1)], water: [])
        #expect(actions.isEmpty)
    }

    @Test func aDayThatBecameEmptyLosesEverySample() {
        let actions = HealthSyncPlanner.plan(
            days: [ServerDay(date: day1, entries: [], waterMl: nil)],
            food: [record("a", date: day1), record("b", date: day1)],
            water: [HealthWaterRecord(date: day1, version: 1, millilitres: 500)])
        #expect(Set(actions) == [.deleteFood(entryId: "a"), .deleteFood(entryId: "b"), .deleteWater(date: day1)])
    }

    @Test func writesWaterAndReplacesItWhenItChanges() {
        let created = HealthSyncPlanner.plan(days: [ServerDay(date: day1, entries: [], waterMl: 750)], food: [], water: [])
        #expect(created == [.saveWater(WaterSampleSpec(date: day1, version: 1, millilitres: 750))])

        let same = HealthSyncPlanner.plan(
            days: [ServerDay(date: day1, entries: [], waterMl: 750)], food: [],
            water: [HealthWaterRecord(date: day1, version: 1, millilitres: 750)])
        #expect(same.isEmpty)

        let changed = HealthSyncPlanner.plan(
            days: [ServerDay(date: day1, entries: [], waterMl: 500)], food: [],
            water: [HealthWaterRecord(date: day1, version: 3, millilitres: 750)])
        #expect(changed == [.saveWater(WaterSampleSpec(date: day1, version: 4, millilitres: 500))])
    }

    @Test func skipsAnEntryWithNoKnownValues() {
        let actions = HealthSyncPlanner.plan(
            days: [ServerDay(date: day1, entries: [makeEntry("a", kcal: nil, protein: nil)], waterMl: nil)], food: [], water: [])
        #expect(actions.isEmpty)
    }

    @Test func aQuickAddWithEnergyOnlyIsWritten() {
        let spec = HealthSyncPlanner.spec(for: makeEntry("q", kcal: 850, protein: nil), date: day1)
        #expect(spec?.values == [.energyKcal: 850])
    }

    @Test func sodiumIsSaltDividedBy2Point5() {
        let spec = HealthSyncPlanner.spec(for: makeEntry("s", salt: 1), date: day1)
        #expect(spec?.values[.sodiumG] == 0.4)
    }

    @Test func samplesSitAtTheMealTimeInTheProfileZone() {
        let zone = TimeZone(identifier: "Europe/Dublin")!
        let time = HealthSyncPlanner.sampleTime(date: "2026-07-01", meal: .dinner, timeZone: zone)
        #expect(ISO8601DateFormatter().string(from: time) == "2026-07-01T18:00:00Z")
        let breakfast = HealthSyncPlanner.sampleTime(date: "2026-12-01", meal: .breakfast, timeZone: zone)
        #expect(ISO8601DateFormatter().string(from: breakfast) == "2026-12-01T08:00:00Z")
    }

    @Test func backfillRunsInBatchesOf30OldestFirst() {
        let dates = Dates.days(from: "2026-01-01", to: "2026-03-11").reversed()
        let batches = HealthSyncPlanner.batches(Array(dates))
        #expect(batches.map(\.count) == [30, 30, 10])
        #expect(batches[0].first == "2026-01-01")
        #expect(batches[2].last == "2026-03-11")
    }

    @Test func windowCoversRecentDaysAndChangedDates() {
        let window = HealthSyncPlanner.window(changed: ["2026-01-05", "2026-11-11", "2027-01-01"], today: "2026-11-11")
        #expect(window.count == 15)
        #expect(window.first == "2026-01-05")
        #expect(!window.contains("2027-01-01"))
    }

    @Test func runningThePlanTwiceChangesNothing() async throws {
        let store = FakeHealthStore()
        await store.seed(FoodSampleSpec(entryId: "gone", version: 1, date: day1, meal: .lunch, label: "x", values: [.energyKcal: 1]))
        await store.seed(FoodSampleSpec(entryId: "a", version: 1, date: day1, meal: .lunch, label: "x", values: [.energyKcal: 1]))
        let days = [
            ServerDay(date: day1, entries: [makeEntry("a", version: 2), makeEntry("b")], waterMl: 250),
            ServerDay(date: day2, entries: [makeEntry("c")], waterMl: nil),
        ]
        for pass in 0..<2 {
            let records = try await store.records(dates: [day1, day2], entryIds: ["a", "b", "c"])
            let actions = HealthSyncPlanner.plan(days: days, food: records.food, water: records.water)
            if pass == 1 { #expect(actions.isEmpty) }
            try await store.apply(actions)
        }
        let food = await store.food
        #expect(Set(food.keys) == ["a", "b", "c"])
        #expect(food["a"]?.version == 2)
        #expect(await store.water[day1]?.millilitres == 250)
    }
}
