import Foundation
@testable import Macros

// HealthKit's rules as the sync relies on them: a save with a sync identifier replaces a sample with
// a lower version and is ignored when the stored version is the same or higher.
actor FakeHealthStore: HealthStoring {
    struct FoodSample: Equatable {
        var spec: FoodSampleSpec
    }

    private(set) var food: [String: FoodSampleSpec] = [:]
    private(set) var water: [IsoDate: WaterSampleSpec] = [:]
    private(set) var applied: [[HealthAction]] = []
    var activityValues: [IsoDate: HealthDayRequest] = [:]
    var failApply = false

    nonisolated var isAvailable: Bool { true }

    func requestAuthorization() async throws {}

    func writeAccess() async -> HealthWriteAccess { HealthWriteAccess(food: true, water: true) }

    func records(dates: [IsoDate], entryIds: [String]) async throws -> (food: [HealthFoodRecord], water: [HealthWaterRecord]) {
        let dateSet = Set(dates)
        let ids = Set(entryIds)
        let foodRecords = food.values
            .filter { dateSet.contains($0.date) || ids.contains($0.entryId) }
            .map { HealthFoodRecord(entryId: $0.entryId, version: $0.version, date: $0.date) }
        let waterRecords = water.values
            .filter { dateSet.contains($0.date) }
            .map { HealthWaterRecord(date: $0.date, version: $0.version, millilitres: $0.millilitres) }
        return (foodRecords, waterRecords)
    }

    func ownDates() async throws -> [IsoDate] {
        Array(Set(food.values.map(\.date)).union(water.keys)).sorted()
    }

    func apply(_ actions: [HealthAction], timeZone: TimeZone) async throws {
        if failApply { throw APIError.offline }
        applied.append(actions)
        for action in actions {
            switch action {
            case .deleteFood(let id): food[id] = nil
            case .saveFood(let spec):
                if let current = food[spec.entryId], current.version >= spec.version { continue }
                food[spec.entryId] = spec
            case .deleteWater(let date): water[date] = nil
            case .saveWater(let spec):
                if let current = water[spec.date], current.version >= spec.version { continue }
                water[spec.date] = spec
            }
        }
    }

    func activity(date: IsoDate, timeZone: TimeZone) async throws -> HealthDayRequest {
        activityValues[date] ?? HealthDayRequest()
    }

    func seed(_ spec: FoodSampleSpec) { food[spec.entryId] = spec }
    func seed(_ spec: WaterSampleSpec) { water[spec.date] = spec }
    func setFailApply(_ value: Bool) { failApply = value }
    func setActivity(_ date: IsoDate, _ values: HealthDayRequest) { activityValues[date] = values }
}
