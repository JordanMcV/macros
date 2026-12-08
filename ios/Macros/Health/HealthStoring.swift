import Foundation

// The part of HealthKit the sync needs. HealthKitStore is the real one; tests use a fake.
protocol HealthStoring: Sendable {
    var isAvailable: Bool { get }
    func requestAuthorization() async throws
    func writeAccess() async -> HealthWriteAccess
    // This app's food and water samples for the dates, and the food samples of the entry ids.
    func records(dates: [IsoDate], entryIds: [String]) async throws -> (food: [HealthFoodRecord], water: [HealthWaterRecord])
    // Every date that has a food or water sample written by this app.
    func ownDates() async throws -> [IsoDate]
    func apply(_ actions: [HealthAction], timeZone: TimeZone) async throws
    func activity(date: IsoDate, timeZone: TimeZone) async throws -> HealthDayRequest
}

struct HealthWriteAccess: Equatable, Sendable {
    var food: Bool
    var water: Bool

    static let none = HealthWriteAccess(food: false, water: false)
}
