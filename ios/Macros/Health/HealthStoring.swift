import Foundation

// The part of HealthKit the sync needs. HealthKitStore is the real one; tests use a fake.
protocol HealthStoring: Sendable {
    var isAvailable: Bool { get }
    func requestAuthorization() async throws
    // The vitamin and mineral types. iOS shows its screen only for types it has not asked about.
    func requestSupplementAuthorization() async throws
    func writeAccess() async -> HealthWriteAccess
    // This app's food and water samples for the dates, and the food samples of the entry ids.
    func records(dates: [IsoDate], entryIds: [String]) async throws -> (food: [HealthFoodRecord], water: [HealthWaterRecord])
    // This app's supplement samples for the dates, and the nutrients it may write now.
    func doseRecords(dates: [IsoDate]) async throws -> (doses: [HealthDoseRecord], writable: Set<String>)
    // Every date that has a food, water or supplement sample written by this app.
    func ownDates() async throws -> [IsoDate]
    func apply(_ actions: [HealthAction]) async throws
    func activity(date: IsoDate, timeZone: TimeZone) async throws -> HealthDayRequest
}

struct HealthWriteAccess: Equatable, Sendable {
    var food: Bool
    var water: Bool

    static let none = HealthWriteAccess(food: false, water: false)
}
