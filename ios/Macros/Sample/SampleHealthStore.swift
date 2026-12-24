#if DEBUG
import Foundation

// Apple Health in sample mode: keeps what the sync writes in memory.
actor SampleHealthStore: HealthStoring {
    private var food: [String: FoodSampleSpec] = [:]
    private var water: [IsoDate: WaterSampleSpec] = [:]
    private var doses: [String: DoseSampleSpec] = [:]

    nonisolated var isAvailable: Bool { true }

    func requestAuthorization() async throws {}
    func requestSupplementAuthorization() async throws {}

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

    func doseRecords(dates: [IsoDate]) async throws -> (doses: [HealthDoseRecord], writable: Set<String>) {
        let records = doses.values.filter { dates.contains($0.date) }
            .map { spec in HealthDoseRecord(doseId: spec.doseId, date: spec.date, time: spec.time, keys: Set(spec.grams.keys)) }
        return (records, Set(KnownNutrient.all.map(\.key)))
    }

    func ownDates() async throws -> [IsoDate] {
        Array(Set(food.values.map(\.date)).union(water.keys).union(doses.values.map(\.date))).sorted()
    }

    func apply(_ actions: [HealthAction]) async throws {
        for action in actions {
            switch action {
            case .deleteFood(let id): food[id] = nil
            case .saveFood(let spec): food[spec.entryId] = spec
            case .deleteWater(let date): water[date] = nil
            case .saveWater(let spec): water[spec.date] = spec
            case .deleteDose(let id): doses[id] = nil
            case .saveDose(let spec): doses[spec.doseId] = spec
            }
        }
    }

    func activity(date: IsoDate, timeZone: TimeZone) async throws -> HealthDayRequest {
        HealthDayRequest(activeKcal: 320, basalKcal: 1650, steps: 8412, weightKg: nil)
    }
}
#endif
