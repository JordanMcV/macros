@testable import Macros

// Every test day is in this zone unless a test says otherwise.
let testZone = "Europe/Dublin"

extension ServerDay {
    init(date: IsoDate, entries: [Entry], waterMl: Double?) {
        self.init(date: date, entries: entries, waterMl: waterMl, timeZone: testZone)
    }
}

extension FoodSampleSpec {
    init(entryId: String, version: Int, date: IsoDate, meal: Meal, label: String, values: [HealthNutrient: Double]) {
        self.init(entryId: entryId, version: version, date: date, meal: meal, label: label, values: values, timeZone: testZone)
    }
}

extension WaterSampleSpec {
    init(date: IsoDate, version: Int, millilitres: Double) {
        self.init(date: date, version: version, millilitres: millilitres, timeZone: testZone)
    }
}

extension HealthFoodRecord {
    init(entryId: String, version: Int, date: IsoDate, complete: Bool = true) {
        self.init(entryId: entryId, version: version, date: date, timeZone: complete ? testZone : nil, complete: complete)
    }
}

extension HealthWaterRecord {
    init(date: IsoDate, version: Int, millilitres: Double) {
        self.init(date: date, version: version, millilitres: millilitres, timeZone: testZone)
    }
}

extension HealthSyncPlanner {
    static func spec(for entry: Entry, date: IsoDate) -> FoodSampleSpec? {
        spec(for: entry, date: date, timeZone: testZone)
    }
}
