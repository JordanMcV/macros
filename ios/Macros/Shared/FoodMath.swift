import Foundation

// The conversion and scaling of shared/src/quantity.ts and shared/src/scaling.ts, so the serving
// sheet shows what the server will log.
enum FoodMath {
    static let maxAmount = 5000.0
    static let maxServings = 50.0
    private static let densityTolerance = 0.02

    enum Failure: Error, Equatable {
        case notPositive, aboveLimit, unknownServing, noConversion, conflictingDensity

        var message: String {
            switch self {
            case .notPositive: "Enter an amount above 0."
            case .aboveLimit: "That amount is too large."
            case .unknownServing: "That serving no longer exists. Choose another serving."
            case .noConversion: "This food has no serving or density for that unit. Choose another serving."
            case .conflictingDensity: "This food's servings disagree on its density. Log it in its own unit."
            }
        }
    }

    // The amount in the food's basis unit (grams for mass, millilitres for volume).
    static func resolve(basis: Basis, servings: [Serving], quantity: Quantity) -> Result<Double, Failure> {
        let unit: (grams: Double?, ml: Double?)
        let count: Double
        switch quantity {
        case .grams(let value):
            guard value > 0 else { return .failure(.notPositive) }
            guard value <= maxAmount else { return .failure(.aboveLimit) }
            unit = (value, nil)
            count = 1
        case .millilitres(let value):
            guard value > 0 else { return .failure(.notPositive) }
            guard value <= maxAmount else { return .failure(.aboveLimit) }
            unit = (nil, value)
            count = 1
        case .serving(let id, let value):
            guard value > 0 else { return .failure(.notPositive) }
            guard value <= maxServings else { return .failure(.aboveLimit) }
            guard let serving = servings.first(where: { $0.servingId == id }) else {
                return .failure(.unknownServing)
            }
            unit = (serving.grams, serving.ml)
            count = value
        }
        let same = positive(basis == .mass ? unit.grams : unit.ml)
        let other = positive(basis == .mass ? unit.ml : unit.grams)
        if let same { return .success(same * count) }
        guard let other else { return .failure(.noConversion) }
        switch density(of: servings) {
        case .failure(let failure): return .failure(failure)
        case .success(nil): return .failure(.noConversion)
        case .success(let density?):
            let perUnit = basis == .mass ? other * density : other / density
            return .success(perUnit * count)
        }
    }

    // The mean density (g per ml) of the servings that state both, or nil when none does.
    static func density(of servings: [Serving]) -> Result<Double?, Failure> {
        let densities = servings.compactMap { serving -> Double? in
            guard let grams = positive(serving.grams), let ml = positive(serving.ml) else { return nil }
            return grams / ml
        }.sorted()
        guard let lowest = densities.first, let highest = densities.last else { return .success(nil) }
        if highest > lowest * (1 + densityTolerance) * (1 + 1e-9) { return .failure(.conflictingDensity) }
        return .success(densities.reduce(0, +) / Double(densities.count))
    }

    static func preview(food: Food, quantity: Quantity) -> Result<Nutrients, Failure> {
        resolve(basis: food.basis, servings: food.servings, quantity: quantity).map { amount in
            food.per100.scaled(by: amount / 100)
        }
    }

    // An entry edit keeps the unit, so the nutrients scale with the amount.
    static func rescale(_ nutrients: Nutrients, from old: Quantity, to new: Quantity) -> Nutrients? {
        guard old.amount > 0, new.amount > 0 else { return nil }
        return nutrients.scaled(by: new.amount / old.amount)
    }

    private static func positive(_ value: Double?) -> Double? {
        guard let value, value.isFinite, value > 0 else { return nil }
        return value
    }
}
