import Foundation
import Testing
@testable import Macros

// A server with fixed days, for the sync engine.
actor StubAPI: MacrosAPI {
    var days: [IsoDate: Day] = [:]
    var changedDates: [IsoDate] = []
    private(set) var sinceValues: [String?] = []
    private(set) var dayRequests: [IsoDate] = []
    private(set) var healthDays: [IsoDate: HealthDayRequest] = [:]

    func setDay(_ date: IsoDate, entries: [Entry], water: Double? = nil, timeZone: String = testZone) {
        let empty = MealSection(entries: [], totals: SampleTotals.zero)
        var meals = DayMeals(breakfast: empty, lunch: empty, dinner: empty, snacks: empty)
        for meal in Meal.allCases {
            meals[meal] = MealSection(entries: entries.filter { $0.meal == meal }, totals: SampleTotals.zero)
        }
        days[date] = Day(
            date: date, timeZone: timeZone, meals: meals, totals: SampleTotals.zero, goal: nil, remaining: nil,
            waterMl: water, exerciseKcal: nil, notes: nil)
    }

    func setChanged(_ dates: [IsoDate]) { changedDates = dates }

    var supplements: [Supplement] = []
    private(set) var doses: [SupplementDose] = []
    private(set) var savedSupplements: [String] = []
    func setSupplements(_ list: [Supplement]) { supplements = list }

    func supplementDay(_ date: IsoDate) async throws -> SupplementDay {
        if let failWith { throw failWith }
        return SupplementDay(
            date: date, timeZone: testZone, supplements: supplements, doses: doses.filter { $0.date == date })
    }
    func supplementDoses(_ dates: [IsoDate]) async throws -> [SupplementDose] { doses.filter { dates.contains($0.date) } }
    func saveSupplement(_ id: String, _ body: SupplementRequest) async throws -> Supplement {
        if let failWith { throw failWith }
        savedSupplements.append(id)
        return Supplement(
            supplementId: id, name: body.name, form: body.form, doseCount: body.doseCount, everyDay: body.everyDay,
            labelCount: body.labelCount, nutrients: [])
    }
    func deleteSupplement(_ id: String) async throws { supplements.removeAll { $0.id == id } }
    func takeSupplements(_ ids: [String], on date: IsoDate) async throws -> SupplementDay {
        if let failWith { throw failWith }
        for supplement in supplements where ids.contains(supplement.id) {
            doses.append(
                SupplementDose(
                    doseId: "dose-\(supplement.id)-\(date)", supplementId: supplement.id, date: date, name: supplement.name,
                    form: supplement.form, doseCount: supplement.doseCount, nutrients: supplement.nutrients))
        }
        return try await supplementDay(date)
    }
    func untakeSupplements(_ doseIds: [String], on date: IsoDate) async throws -> SupplementDay {
        if let failWith { throw failWith }
        doses.removeAll { doseIds.contains($0.id) }
        return try await supplementDay(date)
    }
    func readSupplementLabel(_ photo: Data) async throws -> SupplementReading? { fatalError() }
    private var failWith: APIError?
    private var rateLimitAfter: Int?
    private var rateLimitSeconds = 0
    // The next day read after `requests` reads answers 429 once.
    func setRateLimit(after requests: Int, seconds: Int) {
        rateLimitAfter = requests
        rateLimitSeconds = seconds
    }
    func setFailWith(_ error: APIError?) { failWith = error }

    func day(_ date: IsoDate) async throws -> Day {
        if let limit = rateLimitAfter, dayRequests.count == limit {
            rateLimitAfter = nil
            throw APIError.rateLimited(retryAfter: rateLimitSeconds)
        }
        dayRequests.append(date)
        if let day = days[date] { return day }
        setDay(date, entries: [])
        return days[date]!
    }

    func changes(since: String?) async throws -> DiaryChanges {
        if let failWith { throw failWith }
        sinceValues.append(since)
        return DiaryChanges(dates: changedDates, now: "now-\(sinceValues.count)")
    }

    func putHealthDay(_ date: IsoDate, _ body: HealthDayRequest) async throws { healthDays[date] = body }

    func me() async throws -> AppMe {
        AppMe(user: AppUser(id: "u", name: "Sam"), tokenId: "t", timeZone: "Pacific/Auckland", assistantEnabled: true)
    }
    func revokeToken() async throws {}
    func logFoods(_ body: LogFoodsRequest) async throws -> DiaryWriteResult { fatalError() }
    func quickAdd(_ body: QuickAddRequest) async throws -> DiaryWriteResult { fatalError() }
    func updateEntry(_ body: UpdateEntryRequest) async throws -> DiaryWriteResult { fatalError() }
    func deleteEntries(_ body: DeleteEntriesRequest) async throws -> DiaryWriteResult { fatalError() }
    func copyMeal(_ body: CopyMealRequest) async throws -> DiaryWriteResult { fatalError() }
    private(set) var setDayBodies: [SetDayRequest] = []
    private var setDayFailures = 0
    func failSetDay(times: Int) { setDayFailures = times }

    // Each call yields first, so a test can start another save while one is on the way.
    func setDay(_ body: SetDayRequest) async throws -> SetDayResult {
        setDayBodies.append(body)
        await Task.yield()
        if setDayFailures > 0 {
            setDayFailures -= 1
            throw APIError.offline
        }
        if days[body.date] == nil { setDay(body.date, entries: []) }
        switch body.notes {
        case .set(let text): days[body.date]!.notes = text
        case .clear: days[body.date]!.notes = nil
        case nil: break
        }
        let day = days[body.date]!
        return SetDayResult(
            operationId: "op", date: body.date, timeZone: day.timeZone, waterMl: day.waterMl, exerciseKcal: day.exerciseKcal,
            day: DaySummary(date: body.date, totals: day.totals, remaining: nil))
    }
    func undo(_ body: UndoRequest) async throws -> DiaryWriteResult { fatalError() }
    func logSavedMeal(_ body: LogSavedMealRequest) async throws -> DiaryWriteResult { fatalError() }
    func createSavedMeal(_ body: CreateSavedMealRequest) async throws -> CreateSavedMealResult { fatalError() }
    func searchFoods(_ text: String) async throws -> [Food] { [] }
    func recentFoods() async throws -> [RecentFood] { [] }
    func frequentFoods() async throws -> [RecentFood] { [] }
    func foodPairings(foodId: String, date: IsoDate, meal: Meal) async throws -> FoodPairings {
        FoodPairings(slots: 0, foods: [])
    }
    func myFoods() async throws -> [Food] { [] }
    func savedMeals() async throws -> [SavedMeal] { [] }
}

enum SampleTotals {
    static let zero: Totals = {
        let zero = TotalSummary.complete(0)
        return Totals(
            entries: 0,
            nutrients: NutrientTotals(
                energyKcal: zero, energyKj: zero, fatG: zero, saturatesG: zero, carbohydrateG: zero, sugarsG: zero,
                fibreG: zero, proteinG: zero, saltG: zero))
    }()
}

@MainActor
struct HealthSyncTests {
    private let today = "2026-11-11"

    private func makeSync(
        _ api: StubAPI, _ store: FakeHealthStore, pause: @escaping (Duration) async throws -> Void = { _ in }
    ) -> (HealthSync, UserDefaults) {
        let defaults = UserDefaults(suiteName: "test-\(UUID().uuidString)")!
        defaults.set(true, forKey: "health.enabled")
        let today = self.today
        let sync = HealthSync(
            api: api, store: store, defaults: defaults, timeZone: { TimeZone(identifier: "Europe/Dublin")! },
            today: { today }, pause: pause)
        return (sync, defaults)
    }

    @Test func firstRunBackfillsEveryDateAndThenAsksForChangesOnly() async {
        let api = StubAPI()
        let store = FakeHealthStore()
        let old = Dates.days(from: "2026-01-01", to: "2026-02-15")
        for (index, date) in old.enumerated() { await api.setDay(date, entries: [makeEntry("e\(index)")]) }
        await api.setChanged(old)
        let (sync, defaults) = makeSync(api, store)

        await sync.syncAll()

        #expect(await store.food.count == old.count)
        #expect(await store.applied.count >= 2)
        #expect(sync.pendingDates.isEmpty)
        #expect(sync.lastError == nil)
        #expect(defaults.string(forKey: "health.changesNow") == "now-1")

        await sync.syncAll()
        #expect(await api.sinceValues == [nil, "now-1"])
    }

    @Test func anInterruptedRunKeepsTheDatesForTheNextRun() async {
        let api = StubAPI()
        let store = FakeHealthStore()
        await api.setDay("2026-11-10", entries: [makeEntry("a")])
        await api.setChanged(["2026-11-10"])
        await store.setFailApply(true)
        let (sync, defaults) = makeSync(api, store)

        await sync.syncAll()
        #expect(!sync.pendingDates.isEmpty)
        #expect(sync.lastError != nil)
        #expect(defaults.string(forKey: "health.changesNow") == nil)

        await store.setFailApply(false)
        await sync.syncAll()
        #expect(sync.pendingDates.isEmpty)
        #expect(await store.food["a"] != nil)
    }

    @Test func aRunOnALockedPhoneShowsNoErrorAndTheNextRunFinishes() async {
        let api = StubAPI()
        let store = FakeHealthStore()
        let (sync, defaults) = makeSync(api, store)
        await sync.syncAll()
        let synced = sync.lastSync
        await api.setDay("2026-11-10", entries: [makeEntry("a")])
        await api.setChanged(["2026-11-10"])
        await store.setLocked(true)

        await sync.syncAll()
        #expect(sync.lastError == nil)
        #expect(sync.lastSync == synced)
        #expect(sync.pendingDates.contains("2026-11-10"))
        #expect(defaults.string(forKey: "health.changesNow") == "now-1")

        await store.setLocked(false)
        await sync.syncAll()
        #expect(await store.food["a"] != nil)
        #expect(sync.pendingDates.isEmpty)
    }

    // The server lists no date for a day whose entries were all deleted while the app was gone.
    @Test func firstRunRemovesStaleSamplesOnDatesTheServerDoesNotList() async {
        let api = StubAPI()
        let store = FakeHealthStore()
        await store.seed(FoodSampleSpec(entryId: "stale", version: 1, date: "2026-03-01", meal: .lunch, label: "x", values: [:]))
        await store.seed(WaterSampleSpec(date: "2026-03-02", version: 1, millilitres: 500))
        await api.setDay("2026-03-01", entries: [])
        await api.setDay("2026-03-02", entries: [])
        let (sync, _) = makeSync(api, store)

        await sync.syncAll()

        #expect(await store.food.isEmpty)
        #expect(await store.water.isEmpty)
        #expect(await api.dayRequests.contains("2026-03-01"))
        #expect(sync.pendingDates.isEmpty)
    }

    @Test func laterRunsDoNotScanHealthForOldDates() async {
        let api = StubAPI()
        let store = FakeHealthStore()
        let (sync, _) = makeSync(api, store)
        await sync.syncAll()

        await store.seed(FoodSampleSpec(entryId: "old", version: 1, date: "2026-03-01", meal: .lunch, label: "x", values: [:]))
        await sync.syncAll()

        #expect(await store.food["old"] != nil)
        #expect(await !api.dayRequests.contains("2026-03-01"))
    }

    @Test func aRateLimitPausesForRetryAfterAndGoesOn() async {
        let api = StubAPI()
        let store = FakeHealthStore()
        let old = Dates.days(from: "2026-01-01", to: "2026-02-15")
        for (index, date) in old.enumerated() { await api.setDay(date, entries: [makeEntry("e\(index)")]) }
        await api.setChanged(old)
        await api.setRateLimit(after: 40, seconds: 7)
        var pauses: [Duration] = []
        var waitingDuringPause = false
        var sync: HealthSync!
        let made = makeSync(api, store) {
            pauses.append($0)
            waitingDuringPause = sync.waiting
        }
        sync = made.0
        let defaults = made.1

        await sync.syncAll()

        #expect(pauses == [.seconds(7)])
        #expect(waitingDuringPause)
        #expect(!sync.waiting)
        #expect(await store.food.count == old.count)
        #expect(sync.lastError == nil)
        #expect(sync.pendingDates.isEmpty)
        #expect(defaults.string(forKey: "health.changesNow") == "now-1")
        let requests = await api.dayRequests
        #expect(requests.count == Set(requests).count, "A day read before the pause is not read again")
    }

    @Test func aLongRateLimitEndsTheRunQuietlyAndKeepsTheDates() async {
        let api = StubAPI()
        let store = FakeHealthStore()
        await api.setDay("2026-11-10", entries: [makeEntry("a")])
        await api.setChanged(["2026-11-10"])
        await api.setRateLimit(after: 0, seconds: 600)
        var pauses: [Duration] = []
        let (sync, defaults) = makeSync(api, store) { pauses.append($0) }

        await sync.syncAll()
        #expect(pauses.isEmpty)
        #expect(sync.lastError == nil)
        #expect(sync.pendingDates.contains("2026-11-10"))
        #expect(defaults.string(forKey: "health.changesNow") == nil)

        await sync.syncAll()
        #expect(await store.food["a"] != nil)
        #expect(sync.pendingDates.isEmpty)
    }

    @Test func aDeleteInterruptedBetweenStepsFinishesOnTheNextRun() async {
        let api = StubAPI()
        let store = FakeHealthStore()
        await store.seed(FoodSampleSpec(entryId: "gone", version: 1, date: "2026-11-10", meal: .lunch, label: "x", values: [.energyKcal: 1]))
        await api.setDay("2026-11-10", entries: [])
        await store.setFailBefore(.deleteCorrelations)
        let (sync, _) = makeSync(api, store)

        await sync.sync(dates: ["2026-11-10"])
        #expect(await store.members["gone"] == nil)
        #expect(await store.food["gone"] != nil)
        #expect(sync.pendingDates == ["2026-11-10"])

        await store.setFailBefore(nil)
        await sync.sync(dates: ["2026-11-10"])
        #expect(await store.food["gone"] == nil)
        #expect(sync.pendingDates.isEmpty)
    }

    @Test func nutrientSamplesWithoutACorrelationAreSwept() async {
        let api = StubAPI()
        let store = FakeHealthStore()
        await store.seedOrphan(entryId: "gone", date: "2026-11-10")
        await store.seedOrphan(entryId: "a", date: "2026-11-10")
        await api.setDay("2026-11-10", entries: [makeEntry("a")])
        let (sync, _) = makeSync(api, store)

        await sync.sync(dates: ["2026-11-10"])

        #expect(await store.members["gone"] == nil)
        #expect(await store.food["a"] != nil)
        #expect(await store.members["a"] == "2026-11-10")
    }

    @Test func aSampleWrittenInTheWrongTimeZoneIsReplaced() async {
        let api = StubAPI()
        let store = FakeHealthStore()
        var wrong = FoodSampleSpec(entryId: "a", version: 1, date: "2026-11-10", meal: .lunch, label: "x", values: [.energyKcal: 100, .proteinG: 5])
        wrong.timeZone = "America/New_York"
        await store.seed(wrong)
        await store.seed(WaterSampleSpec(date: "2026-11-10", version: 1, millilitres: 500, timeZone: "America/New_York"))
        await api.setDay("2026-11-10", entries: [makeEntry("a")], water: 500, timeZone: "Pacific/Auckland")
        let (sync, _) = makeSync(api, store)
        var reported: [String] = []
        sync.onTimeZone = { reported.append($0) }

        await sync.sync(dates: ["2026-11-10"])

        #expect(await store.food["a"]?.timeZone == "Pacific/Auckland")
        #expect(await store.water["2026-11-10"]?.timeZone == "Pacific/Auckland")
        #expect(reported == ["Pacific/Auckland"])
    }

    @Test func aWriteDuringARunIsSyncedByThatRun() async {
        let api = StubAPI()
        let store = FakeHealthStore()
        await api.setDay("2026-11-10", entries: [makeEntry("a")])
        let (sync, _) = makeSync(api, store)
        await store.setDuringApply {
            await api.setDay("2026-11-10", entries: [makeEntry("a"), makeEntry("b")])
            await sync.sync(dates: ["2026-11-10"])
        }

        await sync.sync(dates: ["2026-11-10"])

        #expect(await store.food["b"] != nil)
        #expect(sync.pendingDates.isEmpty)
    }

    @Test func aFullSyncStartedDuringAnotherRunsAfterIt() async {
        let api = StubAPI()
        let store = FakeHealthStore()
        await api.setDay("2026-11-10", entries: [makeEntry("a")])
        let (sync, _) = makeSync(api, store)
        var second: Task<Void, Never>?
        await store.setDuringApply { second = Task { await sync.syncAll() } }

        await sync.syncAll()
        await second?.value

        #expect(await api.sinceValues == [nil, "now-1"])
    }

    @Test func anExpiringBackgroundTaskStopsBetweenBatches() async {
        let api = StubAPI()
        let store = FakeHealthStore()
        let dates = Dates.days(from: "2026-01-01", to: "2026-02-09")
        for (index, date) in dates.enumerated() { await api.setDay(date, entries: [makeEntry("e\(index)")]) }
        let (sync, _) = makeSync(api, store)
        await store.setDuringApply { withUnsafeCurrentTask { $0?.cancel() } }

        await Task { await sync.sync(dates: dates) }.value

        #expect(await store.applied.count == 1)
        #expect(sync.pendingDates.count == dates.count)
        #expect(sync.lastError == nil)
    }

    @Test func aWriteSyncsOnlyItsDates() async {
        let api = StubAPI()
        let store = FakeHealthStore()
        await api.setDay("2026-11-11", entries: [makeEntry("a")], water: 500)
        let (sync, _) = makeSync(api, store)

        await sync.sync(dates: ["2026-11-11"])

        #expect(await api.dayRequests == ["2026-11-11"])
        #expect(await store.water["2026-11-11"]?.millilitres == 500)
    }

    @Test func nothingRunsUntilHealthIsConnected() async {
        let api = StubAPI()
        let store = FakeHealthStore()
        let (sync, defaults) = makeSync(api, store)
        defaults.set(false, forKey: "health.enabled")
        let disabled = HealthSync(api: api, store: store, defaults: defaults, timeZone: { .current }, today: { "2026-11-11" })
        _ = sync
        await disabled.syncAll()
        #expect(await api.sinceValues.isEmpty)
    }

    @Test func activityUploadsOnlyChangedDays() async {
        let api = StubAPI()
        let store = FakeHealthStore()
        await store.setActivity(today, HealthDayRequest(activeKcal: 320, basalKcal: 1650, steps: 8412, weightKg: nil))
        let (sync, _) = makeSync(api, store)

        await sync.uploadActivity()
        #expect(await api.healthDays[today]?.steps == 8412)
        #expect(await api.healthDays.count == HealthSync.activityDays)

        await store.setActivity(today, HealthDayRequest(activeKcal: 400, basalKcal: 1650, steps: 9000, weightKg: 80))
        await sync.uploadActivity()
        #expect(await api.healthDays[today]?.weightKg == 80)
    }
}
