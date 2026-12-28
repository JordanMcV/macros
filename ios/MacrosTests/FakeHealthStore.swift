import Foundation
import HealthKit
@testable import Macros

// Health as the sync relies on it. Like HealthKitStore, a food entry is a correlation plus its
// nutrient samples, and `apply` runs the same steps in the same order: delete nutrient samples,
// delete correlations, delete water, save. `failBefore` stops it between two steps.
actor FakeHealthStore: HealthStoring {
    enum Step: Sendable {
        case deleteMembers, deleteCorrelations, deleteWater, save
    }

    private(set) var food: [String: FoodSampleSpec] = [:]
    private(set) var members: [String: IsoDate] = [:]
    private(set) var water: [IsoDate: WaterSampleSpec] = [:]
    private(set) var doses: [String: DoseSampleSpec] = [:]
    var writable: Set<String> = []
    private(set) var supplementRequests = 0
    private(set) var applied: [[HealthAction]] = []
    var activityValues: [IsoDate: HealthDayRequest] = [:]
    var failBefore: Step?
    // Health refuses every read and write while the iPhone is locked.
    private var locked = false
    // Runs once, inside the next apply, before any change.
    private var duringApply: (@MainActor @Sendable () async -> Void)?

    nonisolated var isAvailable: Bool { true }

    func requestAuthorization() async throws {}

    func requestSupplementAuthorization() async throws {
        supplementRequests += 1
        writable = Set(KnownNutrient.all.map(\.key))
    }

    func doseRecords(dates: [IsoDate]) async throws -> (doses: [HealthDoseRecord], writable: Set<String>) {
        let records = doses.values.filter { dates.contains($0.date) }
            .map { spec in HealthDoseRecord(doseId: spec.doseId, date: spec.date, time: spec.time, keys: Set(spec.grams.keys)) }
        return (records, writable)
    }

    func writeAccess() async -> HealthWriteAccess { HealthWriteAccess(food: true, water: true) }

    func records(dates: [IsoDate], entryIds: [String]) async throws -> (food: [HealthFoodRecord], water: [HealthWaterRecord]) {
        try checkUnlocked()
        let dateSet = Set(dates)
        let ids = Set(entryIds)
        let complete = food.values
            .filter { dateSet.contains($0.date) || ids.contains($0.entryId) }
            .map { HealthFoodRecord(entryId: $0.entryId, version: $0.version, date: $0.date, timeZone: $0.timeZone) }
        let orphans = members
            .filter { food[$0.key] == nil && (dateSet.contains($0.value) || ids.contains($0.key)) }
            .map { HealthFoodRecord(entryId: $0.key, version: 0, date: $0.value, timeZone: nil, complete: false) }
        let waterRecords = water.values
            .filter { dateSet.contains($0.date) }
            .map { HealthWaterRecord(date: $0.date, version: $0.version, millilitres: $0.millilitres, timeZone: $0.timeZone) }
        return (complete + orphans, waterRecords)
    }

    func ownDates() async throws -> [IsoDate] {
        try checkUnlocked()
        return Array(Set(food.values.map(\.date)).union(members.values).union(water.keys).union(doses.values.map(\.date))).sorted()
    }

    func apply(_ actions: [HealthAction]) async throws {
        applied.append(actions)
        if let hook = duringApply {
            duringApply = nil
            await hook()
        }
        var foodDeletes: Set<String> = []
        var waterDeletes: Set<IsoDate> = []
        var foodSaves: [FoodSampleSpec] = []
        var waterSaves: [WaterSampleSpec] = []
        for action in actions {
            switch action {
            case .deleteFood(let id): foodDeletes.insert(id)
            case .saveFood(let spec):
                foodDeletes.insert(spec.entryId)
                foodSaves.append(spec)
            case .deleteWater(let date): waterDeletes.insert(date)
            case .saveWater(let spec):
                waterDeletes.insert(spec.date)
                waterSaves.append(spec)
            case .deleteDose(let id): doses[id] = nil
            case .saveDose(let spec): doses[spec.doseId] = spec
            }
        }
        try check(.deleteMembers)
        for id in foodDeletes { members[id] = nil }
        try check(.deleteCorrelations)
        for id in foodDeletes { food[id] = nil }
        try check(.deleteWater)
        for date in waterDeletes { water[date] = nil }
        try check(.save)
        for spec in foodSaves {
            food[spec.entryId] = spec
            members[spec.entryId] = spec.date
        }
        for spec in waterSaves { water[spec.date] = spec }
    }

    private func checkUnlocked() throws {
        if locked { throw HKError(.errorDatabaseInaccessible) }
    }

    private func check(_ step: Step) throws {
        if failBefore == step { throw APIError.offline }
        if step != .deleteMembers { try Task.checkCancellation() }
    }

    func activity(date: IsoDate, timeZone: TimeZone) async throws -> HealthDayRequest {
        try checkUnlocked()
        return activityValues[date] ?? HealthDayRequest()
    }

    func seed(_ spec: FoodSampleSpec) {
        food[spec.entryId] = spec
        members[spec.entryId] = spec.date
    }
    func seedOrphan(entryId: String, date: IsoDate) { members[entryId] = date }
    func seed(_ spec: WaterSampleSpec) { water[spec.date] = spec }
    func setLocked(_ value: Bool) { locked = value }
    func setFailApply(_ value: Bool) { failBefore = value ? .deleteMembers : nil }
    func setFailBefore(_ step: Step?) { failBefore = step }
    func setDuringApply(_ hook: @escaping @MainActor @Sendable () async -> Void) { duringApply = hook }
    func setActivity(_ date: IsoDate, _ values: HealthDayRequest) { activityValues[date] = values }
}
