#if DEBUG
import Foundation

// Apple Health in sample mode: keeps what the sync writes in memory.
actor SampleHealthStore: HealthStoring {
    private var food: [String: FoodSampleSpec] = [:]
    private var water: [IsoDate: WaterSampleSpec] = [:]

    nonisolated var isAvailable: Bool { true }

    func requestAuthorization() async throws {}

    func writeAccess() async -> HealthWriteAccess { HealthWriteAccess(food: true, water: true) }

    func records(dates: [IsoDate], entryIds: [String]) async throws -> (food: [HealthFoodRecord], water: [HealthWaterRecord]) {
        (
            food.values.filter { dates.contains($0.date) || entryIds.contains($0.entryId) }
                .map { HealthFoodRecord(entryId: $0.entryId, version: $0.version, date: $0.date, timeZone: $0.timeZone) },
            water.values.filter { dates.contains($0.date) }
                .map {
                    HealthWaterRecord(date: $0.date, version: $0.version, millilitres: $0.millilitres, timeZone: $0.timeZone)
                }
        )
    }

    func ownDates() async throws -> [IsoDate] {
        Array(Set(food.values.map(\.date)).union(water.keys)).sorted()
    }

    func apply(_ actions: [HealthAction]) async throws {
        for action in actions {
            switch action {
            case .deleteFood(let id): food[id] = nil
            case .saveFood(let spec): food[spec.entryId] = spec
            case .deleteWater(let date): water[date] = nil
            case .saveWater(let spec): water[spec.date] = spec
            }
        }
    }

    func activity(date: IsoDate, timeZone: TimeZone) async throws -> HealthDayRequest {
        HealthDayRequest(activeKcal: 320, basalKcal: 1650, steps: 8412, weightKg: nil)
    }
}
#endif
