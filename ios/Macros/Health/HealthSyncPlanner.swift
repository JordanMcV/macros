import Foundation

// Apple Health is a projection of the diary (plan: "Apple Health"). The planner compares the
// server's days with what this app wrote to Health for the same dates, and returns the actions
// that make Health match. It is pure, so running it twice after the actions applied gives nothing.

enum HealthNutrient: String, CaseIterable, Hashable, Sendable {
    case energyKcal, proteinG, carbohydrateG, fatG, fibreG, sugarsG, saturatesG, sodiumG
}

struct FoodSampleSpec: Hashable, Sendable {
    var entryId: String
    var version: Int
    var date: IsoDate
    var meal: Meal
    var label: String
    var values: [HealthNutrient: Double]
    // The profile time zone of the day: the sample time is the meal's hour in it.
    var timeZone: String
}

struct WaterSampleSpec: Hashable, Sendable {
    var date: IsoDate
    var version: Int
    var millilitres: Double
    var timeZone: String

    var syncIdentifier: String { HealthWaterRecord.syncIdentifier(date) }
}

// What this app wrote to Health before, read back from the sample metadata. A record that is not
// complete is nutrient samples without their food correlation: an interrupted delete left them.
struct HealthFoodRecord: Hashable, Sendable {
    var entryId: String
    var version: Int
    var date: IsoDate
    // The time zone the sample time was set in; a sample in another zone is at the wrong time.
    var timeZone: String?
    var complete = true
}

struct HealthWaterRecord: Hashable, Sendable {
    var date: IsoDate
    var version: Int
    var millilitres: Double
    var timeZone: String?

    static func syncIdentifier(_ date: IsoDate) -> String { "water-\(date)" }
}

// One supplement dose: a sample for each nutrient, by the server's nutrient key, in grams. A logged
// dose never changes, so it has no version.
struct DoseSampleSpec: Hashable, Sendable {
    var doseId: String
    var date: IsoDate
    var time: Date
    var name: String
    var grams: [String: Double]
}

struct HealthDoseRecord: Hashable, Sendable {
    var doseId: String
    var date: IsoDate
    var time: Date
    var keys: Set<String>
}

enum HealthAction: Hashable, Sendable {
    case deleteDose(doseId: String)
    case saveDose(DoseSampleSpec)
    case deleteFood(entryId: String)
    case saveFood(FoodSampleSpec)
    case deleteWater(date: IsoDate)
    case saveWater(WaterSampleSpec)
}

struct ServerDay: Hashable, Sendable {
    var date: IsoDate
    var entries: [Entry]
    var waterMl: Double?
    var timeZone: String
    var doses: [SupplementDose] = []

    init(date: IsoDate, entries: [Entry], waterMl: Double?, timeZone: String) {
        self.date = date
        self.entries = entries
        self.waterMl = waterMl
        self.timeZone = timeZone
    }

    init(_ day: Day) {
        self.init(date: day.date, entries: day.meals.all, waterMl: day.waterMl, timeZone: day.timeZone)
    }
}

enum HealthSyncPlanner {
    static let backfillBatchSize = 30
    static let recentDays = 14

    // `food` and `water` are this app's samples for the dates of `days`, plus any sample that
    // shares an entry id with a server entry.
    static func plan(days: [ServerDay], food: [HealthFoodRecord], water: [HealthWaterRecord]) -> [HealthAction] {
        let dates = Set(days.map(\.date))
        var desired: [String: FoodSampleSpec] = [:]
        for day in days {
            for entry in day.entries {
                if let spec = spec(for: entry, date: day.date, timeZone: day.timeZone) { desired[entry.entryId] = spec }
            }
        }
        var existing: [String: HealthFoodRecord] = [:]
        for record in food {
            // Two samples for one entry should not happen; keep the newest, and the save below
            // replaces both. An incomplete record always loses, so it is deleted or replaced.
            if let other = existing[record.entryId], !record.complete || (other.complete && other.version >= record.version) {
                continue
            }
            existing[record.entryId] = record
        }

        var deletes: [HealthAction] = []
        var saves: [HealthAction] = []
        for spec in desired.values {
            guard let record = existing[spec.entryId] else {
                saves.append(.saveFood(spec))
                continue
            }
            let sameZone = record.timeZone == spec.timeZone
            if record.complete && sameZone && record.version == spec.version && record.date == spec.date { continue }
            // A higher version replaces the sample by its sync identifier. Anything else (an older
            // server version, the same version on another date or in another time zone, or
            // left-over nutrient samples) needs a delete first.
            if !record.complete || !sameZone || record.version >= spec.version {
                deletes.append(.deleteFood(entryId: spec.entryId))
            }
            saves.append(.saveFood(spec))
        }
        // Removed entries, and entries moved to a date outside this run.
        for record in existing.values where desired[record.entryId] == nil && dates.contains(record.date) {
            deletes.append(.deleteFood(entryId: record.entryId))
        }

        let waterByDate = Dictionary(water.map { ($0.date, $0) }, uniquingKeysWith: { $0.version >= $1.version ? $0 : $1 })
        for day in days {
            let millilitres = day.waterMl ?? 0
            let current = waterByDate[day.date]
            if millilitres <= 0 {
                if current != nil { deletes.append(.deleteWater(date: day.date)) }
            } else if current?.millilitres != millilitres || current?.timeZone != day.timeZone {
                saves.append(
                    .saveWater(
                        WaterSampleSpec(
                            date: day.date, version: (current?.version ?? 0) + 1, millilitres: millilitres,
                            timeZone: day.timeZone)))
            }
        }
        return deletes.sorted(by: order) + saves.sorted(by: order)
    }

    // The supplement doses. `writable` holds the nutrients the user lets this app write; samples of
    // the others cannot be saved or deleted, so `records` has only writable ones.
    static func planDoses(days: [ServerDay], records: [HealthDoseRecord], writable: Set<String>) -> [HealthAction] {
        let existing = Dictionary(records.map { ($0.doseId, $0) }, uniquingKeysWith: { a, _ in a })
        var kept: Set<String> = []
        var deletes: [HealthAction] = []
        var saves: [HealthAction] = []
        for day in days {
            for dose in day.doses {
                guard let spec = spec(for: dose, timeZone: day.timeZone, writable: writable) else { continue }
                kept.insert(spec.doseId)
                if let record = existing[spec.doseId] {
                    let sameTime = abs(record.time.timeIntervalSince(spec.time)) < 1
                    if sameTime && record.keys == Set(spec.grams.keys) { continue }
                    deletes.append(.deleteDose(doseId: spec.doseId))
                }
                saves.append(.saveDose(spec))
            }
        }
        for id in existing.keys where !kept.contains(id) { deletes.append(.deleteDose(doseId: id)) }
        return deletes.sorted(by: order) + saves.sorted(by: order)
    }

    // Nil when Health has no writable type for any nutrient of the dose.
    static func spec(for dose: SupplementDose, timeZone: String, writable: Set<String>) -> DoseSampleSpec? {
        var grams: [String: Double] = [:]
        for nutrient in dose.nutrients {
            guard let key = nutrient.key, writable.contains(key) else { continue }
            grams[key, default: 0] += nutrient.amount * nutrient.unit.grams
        }
        guard !grams.isEmpty else { return nil }
        return DoseSampleSpec(
            doseId: dose.doseId, date: dose.date,
            time: dose.takenTime ?? sampleTime(date: dose.date, meal: nil, timeZone: timeZone), name: dose.name, grams: grams)
    }

    // The Health values of an entry. Nil when it knows none, so nothing goes to Health.
    static func spec(for entry: Entry, date: IsoDate, timeZone: String) -> FoodSampleSpec? {
        let n = entry.nutrients
        let pairs: [(HealthNutrient, Double?)] = [
            (.energyKcal, n.energyKcal), (.proteinG, n.proteinG), (.carbohydrateG, n.carbohydrateG), (.fatG, n.fatG),
            (.fibreG, n.fibreG), (.sugarsG, n.sugarsG), (.saturatesG, n.saturatesG),
            (.sodiumG, n.saltG.map { $0 / 2.5 }),
        ]
        var values: [HealthNutrient: Double] = [:]
        for (key, value) in pairs {
            if let value, value.isFinite, value >= 0 { values[key] = value }
        }
        guard !values.isEmpty else { return nil }
        return FoodSampleSpec(
            entryId: entry.entryId, version: entry.version, date: date, meal: entry.meal, label: entry.foodLabel,
            values: values, timeZone: timeZone)
    }

    // The meal's usual time on the date, in the profile time zone, so Health's daily total lands on
    // the diary day.
    static func sampleTime(date: IsoDate, meal: Meal?, timeZone: String) -> Date {
        sampleTime(date: date, meal: meal, timeZone: TimeZone(identifier: timeZone) ?? .gmt)
    }

    static func sampleTime(date: IsoDate, meal: Meal?, timeZone: TimeZone) -> Date {
        let hour =
            switch meal {
            case .breakfast: 8
            case .lunch: 13
            case .snacks: 16
            case .dinner: 19
            case nil: 12
            }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        let parts = date.split(separator: "-").compactMap { Int($0) }
        return calendar.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2], hour: hour))!
    }

    // Oldest first, so an interrupted backfill resumes where it stopped.
    static func batches(_ dates: some Collection<IsoDate>, size: Int = backfillBatchSize) -> [[IsoDate]] {
        let sorted = Array(Set(dates)).sorted()
        return stride(from: 0, to: sorted.count, by: size).map { Array(sorted[$0..<min($0 + size, sorted.count)]) }
    }

    // The last `recentDays` days up to today, plus the dates the server reports as changed.
    static func window(changed: [IsoDate], today: IsoDate, recentDays: Int = recentDays) -> [IsoDate] {
        let recent = (0..<recentDays).map { Dates.addDays(today, -$0) }
        return Array(Set(recent + changed.filter { $0 <= today })).sorted()
    }

    private static func order(_ a: HealthAction, _ b: HealthAction) -> Bool { a.sortKey < b.sortKey }
}

private extension HealthAction {
    var sortKey: String {
        switch self {
        case .deleteFood(let id): "0|\(id)"
        case .deleteWater(let date): "1|\(date)"
        case .saveFood(let spec): "2|\(spec.date)|\(spec.entryId)"
        case .saveWater(let spec): "3|\(spec.date)"
        case .deleteDose(let id): "4|\(id)"
        case .saveDose(let spec): "5|\(spec.date)|\(spec.doseId)"
        }
    }
}
