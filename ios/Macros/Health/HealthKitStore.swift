import Foundation
import HealthKit

// The real Health store. Each diary entry is one food correlation of quantity samples. Every
// sample carries the entry id and the diary date in its metadata, so the sync reads back exactly
// what it wrote, and a replace deletes the old samples before it saves the new ones.
final class HealthKitStore: HealthStoring {
    private let store = HKHealthStore()

    private enum Meta {
        static let entry = "MacrosEntry"
        static let date = "MacrosDate"
        static let meal = "MacrosMeal"
        static let zone = "MacrosTimeZone"
        static let dose = "MacrosDose"
    }

    private static let nutrientTypes: [HealthNutrient: (HKQuantityTypeIdentifier, HKUnit)] = [
        .energyKcal: (.dietaryEnergyConsumed, .kilocalorie()),
        .proteinG: (.dietaryProtein, .gram()),
        .carbohydrateG: (.dietaryCarbohydrates, .gram()),
        .fatG: (.dietaryFatTotal, .gram()),
        .fibreG: (.dietaryFiber, .gram()),
        .sugarsG: (.dietarySugar, .gram()),
        .saturatesG: (.dietaryFatSaturated, .gram()),
        .sodiumG: (.dietarySodium, .gram()),
    ]

    // By the server's nutrient key (server/src/supplements/nutrients.ts). Every amount is in grams.
    private static let supplementTypes: [String: HKQuantityType] = [
        "vitamin_a": .dietaryVitaminA, "thiamin": .dietaryThiamin, "riboflavin": .dietaryRiboflavin,
        "niacin": .dietaryNiacin, "pantothenic_acid": .dietaryPantothenicAcid, "vitamin_b6": .dietaryVitaminB6,
        "biotin": .dietaryBiotin, "folate": .dietaryFolate, "vitamin_b12": .dietaryVitaminB12,
        "vitamin_c": .dietaryVitaminC, "vitamin_d": .dietaryVitaminD, "vitamin_e": .dietaryVitaminE,
        "vitamin_k": .dietaryVitaminK, "calcium": .dietaryCalcium, "chloride": .dietaryChloride,
        "chromium": .dietaryChromium, "copper": .dietaryCopper, "iodine": .dietaryIodine, "iron": .dietaryIron,
        "magnesium": .dietaryMagnesium, "manganese": .dietaryManganese, "molybdenum": .dietaryMolybdenum,
        "phosphorus": .dietaryPhosphorus, "potassium": .dietaryPotassium, "selenium": .dietarySelenium,
        "sodium": .dietarySodium, "zinc": .dietaryZinc, "caffeine": .dietaryCaffeine,
    ].mapValues { (identifier: HKQuantityTypeIdentifier) in HKQuantityType(identifier) }

    static var supplementKeys: Set<String> { Set(supplementTypes.keys) }

    private var writableSupplementTypes: [String: HKQuantityType] {
        Self.supplementTypes.filter { store.authorizationStatus(for: $0.value) == .sharingAuthorized }
    }

    private static var foodTypes: [HKQuantityType] {
        nutrientTypes.values.map { HKQuantityType($0.0) }
    }

    private static let water = HKQuantityType(.dietaryWater)
    private static let foodCorrelation = HKCorrelationType(.food)

    private static let readTypes: Set<HKObjectType> = [
        HKQuantityType(.activeEnergyBurned), HKQuantityType(.basalEnergyBurned), HKQuantityType(.stepCount),
        HKQuantityType(.bodyMass),
    ]

    var isAvailable: Bool { HKHealthStore.isHealthDataAvailable() }

    func requestAuthorization() async throws {
        let share = Set(Self.foodTypes + [Self.water])
        // The app reads its own food and water samples back, so it asks to read them too.
        try await store.requestAuthorization(toShare: share, read: Self.readTypes.union(share))
    }

    func requestSupplementAuthorization() async throws {
        let types = Set(Self.supplementTypes.values)
        try await store.requestAuthorization(toShare: types, read: types)
    }

    func writeAccess() async -> HealthWriteAccess {
        HealthWriteAccess(
            food: Self.foodTypes.allSatisfy { store.authorizationStatus(for: $0) == .sharingAuthorized },
            water: store.authorizationStatus(for: Self.water) == .sharingAuthorized)
    }

    func records(dates: [IsoDate], entryIds: [String]) async throws -> (food: [HealthFoodRecord], water: [HealthWaterRecord]) {
        let own = HKQuery.predicateForObjects(from: HKSource.default())
        let byDate = HKQuery.predicateForObjects(withMetadataKey: Meta.date, allowedValues: dates)
        let byEntry = HKQuery.predicateForObjects(withMetadataKey: Meta.entry, allowedValues: entryIds)
        let foodPredicate = NSCompoundPredicate(andPredicateWithSubpredicates: [
            own, NSCompoundPredicate(orPredicateWithSubpredicates: [byDate, byEntry]),
        ])
        let correlations = try await HKSampleQueryDescriptor(
            predicates: [.correlation(type: Self.foodCorrelation, predicate: foodPredicate)], sortDescriptors: []
        ).result(for: store)
        let complete = correlations.compactMap { sample -> HealthFoodRecord? in
            guard let metadata = sample.metadata, let id = metadata[Meta.entry] as? String,
                let date = metadata[Meta.date] as? String
            else { return nil }
            let version = (metadata[HKMetadataKeySyncVersion] as? NSNumber)?.intValue ?? 0
            return HealthFoodRecord(
                entryId: id, version: version, date: date, timeZone: metadata[Meta.zone] as? String)
        }
        let food = complete + (try await orphans(matching: foodPredicate, skipping: Set(complete.map(\.entryId))))

        let waterPredicate = NSCompoundPredicate(andPredicateWithSubpredicates: [own, byDate])
        let waterSamples = try await HKSampleQueryDescriptor(
            predicates: [.quantitySample(type: Self.water, predicate: waterPredicate)], sortDescriptors: []
        ).result(for: store)
        let water = waterSamples.compactMap { sample -> HealthWaterRecord? in
            guard let date = sample.metadata?[Meta.date] as? String else { return nil }
            let version = (sample.metadata?[HKMetadataKeySyncVersion] as? NSNumber)?.intValue ?? 0
            return HealthWaterRecord(
                date: date, version: version, millilitres: sample.quantity.doubleValue(for: .literUnit(with: .milli)),
                timeZone: sample.metadata?[Meta.zone] as? String)
        }
        return (food, water)
    }

    func doseRecords(dates: [IsoDate]) async throws -> (doses: [HealthDoseRecord], writable: Set<String>) {
        let types = writableSupplementTypes
        let samples = try await doseSamples(
            types.values, HKQuery.predicateForObjects(withMetadataKey: Meta.date, allowedValues: dates))
        let keys = Dictionary(uniqueKeysWithValues: types.map { ($0.value, $0.key) })
        var found: [String: HealthDoseRecord] = [:]
        for sample in samples {
            guard let id = sample.metadata?[Meta.dose] as? String, let date = sample.metadata?[Meta.date] as? String,
                let key = keys[sample.quantityType]
            else { continue }
            found[id, default: HealthDoseRecord(doseId: id, date: date, time: sample.startDate, keys: [])].keys.insert(key)
        }
        return (Array(found.values), Set(types.keys))
    }

    // Food samples share the sodium type; only a dose's samples have the dose key.
    private func doseSamples(_ types: some Collection<HKQuantityType>, _ predicate: NSPredicate) async throws -> [HKQuantitySample] {
        guard !types.isEmpty else { return [] }
        let own = NSCompoundPredicate(andPredicateWithSubpredicates: [
            HKQuery.predicateForObjects(from: HKSource.default()), HKQuery.predicateForObjects(withMetadataKey: Meta.dose), predicate,
        ])
        return try await HKSampleQueryDescriptor(
            predicates: types.map { .quantitySample(type: $0, predicate: own) }, sortDescriptors: []
        ).result(for: store)
    }

    // Nutrient samples of this app whose entry has no correlation.
    private func orphans(matching predicate: NSPredicate, skipping ids: Set<String>) async throws -> [HealthFoodRecord] {
        var found: [String: HealthFoodRecord] = [:]
        for type in Self.foodTypes {
            let samples = try await HKSampleQueryDescriptor(
                predicates: [.quantitySample(type: type, predicate: predicate)], sortDescriptors: []
            ).result(for: store)
            for sample in samples {
                guard let id = sample.metadata?[Meta.entry] as? String, !ids.contains(id),
                    let date = sample.metadata?[Meta.date] as? String
                else { continue }
                found[id] = HealthFoodRecord(entryId: id, version: 0, date: date, timeZone: nil, complete: false)
            }
        }
        return Array(found.values)
    }

    func ownDates() async throws -> [IsoDate] {
        let predicate = NSCompoundPredicate(andPredicateWithSubpredicates: [
            HKQuery.predicateForObjects(from: HKSource.default()),
            HKQuery.predicateForObjects(withMetadataKey: Meta.date),
        ])
        let correlations = try await HKSampleQueryDescriptor(
            predicates: [.correlation(type: Self.foodCorrelation, predicate: predicate)], sortDescriptors: []
        ).result(for: store)
        let waterSamples = try await HKSampleQueryDescriptor(
            predicates: [.quantitySample(type: Self.water, predicate: predicate)], sortDescriptors: []
        ).result(for: store)
        var dates = Set(correlations.compactMap { $0.metadata?[Meta.date] as? String })
        dates.formUnion(waterSamples.compactMap { $0.metadata?[Meta.date] as? String })
        dates.formUnion(
            try await doseSamples(writableSupplementTypes.values, predicate).compactMap { $0.metadata?[Meta.date] as? String })
        for record in try await orphans(matching: predicate, skipping: []) {
            dates.insert(record.date)
        }
        return dates.sorted()
    }

    func apply(_ actions: [HealthAction]) async throws {
        var foodDeletes: [String] = []
        var waterDeletes: [IsoDate] = []
        var doseDeletes: [String] = []
        var saves: [HKSample] = []
        for action in actions {
            switch action {
            case .deleteFood(let id):
                foodDeletes.append(id)
            case .saveFood(let spec):
                foodDeletes.append(spec.entryId)
                if let correlation = correlation(for: spec) { saves.append(correlation) }
            case .deleteWater(let date):
                waterDeletes.append(date)
            case .saveWater(let spec):
                waterDeletes.append(spec.date)
                saves.append(waterSample(for: spec))
            case .deleteDose(let id):
                doseDeletes.append(id)
            case .saveDose(let spec):
                saves += doseSamples(for: spec)
            }
        }
        let own = HKQuery.predicateForObjects(from: HKSource.default())
        if !foodDeletes.isEmpty {
            let predicate = NSCompoundPredicate(andPredicateWithSubpredicates: [
                own, HKQuery.predicateForObjects(withMetadataKey: Meta.entry, allowedValues: foodDeletes),
            ])
            // Members first, the correlation last: if this stops halfway, the correlation is still
            // there, so the next run finds the entry and deletes it again.
            for type in Self.foodTypes {
                try Task.checkCancellation()
                _ = try await store.deleteObjects(of: type, predicate: predicate)
            }
            try Task.checkCancellation()
            _ = try await store.deleteObjects(of: Self.foodCorrelation, predicate: predicate)
        }
        try Task.checkCancellation()
        if !waterDeletes.isEmpty {
            let predicate = NSCompoundPredicate(andPredicateWithSubpredicates: [
                own, HKQuery.predicateForObjects(withMetadataKey: Meta.date, allowedValues: waterDeletes),
            ])
            _ = try await store.deleteObjects(of: Self.water, predicate: predicate)
        }
        if !doseDeletes.isEmpty {
            let predicate = NSCompoundPredicate(andPredicateWithSubpredicates: [
                own, HKQuery.predicateForObjects(withMetadataKey: Meta.dose, allowedValues: doseDeletes),
            ])
            // If this stops halfway, the samples left over show the dose again, and the next run
            // deletes or replaces it.
            for type in writableSupplementTypes.values {
                try Task.checkCancellation()
                _ = try await store.deleteObjects(of: type, predicate: predicate)
            }
        }
        try Task.checkCancellation()
        if !saves.isEmpty {
            try await store.save(saves)
        }
    }

    private func correlation(for spec: FoodSampleSpec) -> HKCorrelation? {
        let time = HealthSyncPlanner.sampleTime(date: spec.date, meal: spec.meal, timeZone: spec.timeZone)
        let sampleMetadata: [String: Any] = [Meta.entry: spec.entryId, Meta.date: spec.date]
        let samples: Set<HKSample> = Set(
            spec.values.compactMap { key, value -> HKSample? in
                guard let (identifier, unit) = Self.nutrientTypes[key] else { return nil }
                return HKQuantitySample(
                    type: HKQuantityType(identifier), quantity: HKQuantity(unit: unit, doubleValue: value), start: time,
                    end: time, metadata: sampleMetadata)
            })
        guard !samples.isEmpty else { return nil }
        let metadata: [String: Any] = [
            HKMetadataKeyFoodType: spec.label,
            HKMetadataKeySyncIdentifier: spec.entryId,
            HKMetadataKeySyncVersion: NSNumber(value: spec.version),
            Meta.entry: spec.entryId,
            Meta.date: spec.date,
            Meta.meal: spec.meal.rawValue,
            Meta.zone: spec.timeZone,
        ]
        return HKCorrelation(type: Self.foodCorrelation, start: time, end: time, objects: samples, metadata: metadata)
    }

    private func doseSamples(for spec: DoseSampleSpec) -> [HKQuantitySample] {
        spec.grams.compactMap { key, grams in
            guard let type = Self.supplementTypes[key] else { return nil }
            return HKQuantitySample(
                type: type, quantity: HKQuantity(unit: .gram(), doubleValue: grams), start: spec.time, end: spec.time,
                metadata: [HKMetadataKeyFoodType: spec.name, Meta.dose: spec.doseId, Meta.date: spec.date])
        }
    }

    private func waterSample(for spec: WaterSampleSpec) -> HKQuantitySample {
        let time = HealthSyncPlanner.sampleTime(date: spec.date, meal: nil, timeZone: spec.timeZone)
        return HKQuantitySample(
            type: Self.water, quantity: HKQuantity(unit: .literUnit(with: .milli), doubleValue: spec.millilitres),
            start: time, end: time,
            metadata: [
                HKMetadataKeySyncIdentifier: spec.syncIdentifier,
                HKMetadataKeySyncVersion: NSNumber(value: spec.version),
                Meta.date: spec.date,
                Meta.zone: spec.timeZone,
            ])
    }

    // MARK: Reads

    func activity(date: IsoDate, timeZone: TimeZone) async throws -> HealthDayRequest {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        let start = calendar.startOfDay(for: HealthSyncPlanner.sampleTime(date: date, meal: nil, timeZone: timeZone))
        let end = calendar.date(byAdding: .day, value: 1, to: start)!
        // Every sample that overlaps the day; the collection query counts only the part of a
        // sample that falls in the day, so a walk over midnight is split between the two days.
        let range = HKQuery.predicateForSamples(withStart: start, end: end, options: [])
        return HealthDayRequest(
            activeKcal: try await sum(.activeEnergyBurned, .kilocalorie(), range, day: start),
            basalKcal: try await sum(.basalEnergyBurned, .kilocalorie(), range, day: start),
            steps: try await sum(.stepCount, .count(), range, day: start),
            weightKg: try await latest(.bodyMass, .gramUnit(with: .kilo), range))
    }

    private func sum(
        _ identifier: HKQuantityTypeIdentifier, _ unit: HKUnit, _ range: NSPredicate, day start: Date
    ) async throws -> Double? {
        let descriptor = HKStatisticsCollectionQueryDescriptor(
            predicate: .quantitySample(type: HKQuantityType(identifier), predicate: range), options: .cumulativeSum,
            anchorDate: start, intervalComponents: DateComponents(day: 1))
        do {
            return try await descriptor.result(for: store).statistics(for: start)?.sumQuantity()?.doubleValue(for: unit)
        } catch let error as HKError where error.code == .errorNoData {
            return nil
        }
    }

    private func latest(_ identifier: HKQuantityTypeIdentifier, _ unit: HKUnit, _ range: NSPredicate) async throws -> Double? {
        let descriptor = HKSampleQueryDescriptor(
            predicates: [.quantitySample(type: HKQuantityType(identifier), predicate: range)],
            sortDescriptors: [SortDescriptor(\.endDate, order: .reverse)], limit: 1)
        return try await descriptor.result(for: store).first?.quantity.doubleValue(for: unit)
    }
}
