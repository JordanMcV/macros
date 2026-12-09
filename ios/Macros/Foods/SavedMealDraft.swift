import Foundation

// An item in the saved meal editor: one the saved meal has, or a food the user picked. The editor
// rules of web/src/lib/saved-meals.ts.
struct DraftItem: Identifiable, Hashable {
    enum Source: Hashable {
        case saved(SavedMealDetailItem)
        case food(Food)
    }

    var key: String
    var source: Source
    var quantity: Quantity

    var id: String { key }

    static let itemLimit = 20
    static let nameLimit = 100

    init(saved item: SavedMealDetailItem) {
        key = item.itemId
        source = .saved(item)
        quantity = item.quantity
    }

    init(food: Food, quantity: Quantity) {
        key = UUID().uuidString.lowercased()
        source = .food(food)
        self.quantity = quantity
    }

    var name: String {
        switch source {
        case .saved(let item): item.foodLabel
        case .food(let food): food.name
        }
    }

    var foodId: String {
        switch source {
        case .saved(let item): item.foodId
        case .food(let food): food.foodId
        }
    }

    var unavailable: Bool {
        if case .saved(let item) = source { item.unavailable != nil } else { false }
    }

    private var basis: Basis? {
        switch source {
        case .saved(let item): item.basis
        case .food(let food): food.basis
        }
    }

    private var servings: [Serving] {
        switch source {
        case .saved(let item): item.servings
        case .food(let food): food.servings
        }
    }

    private var per100: Nutrients? {
        switch source {
        case .saved(let item): item.per100
        case .food(let food): food.per100
        }
    }

    // The amount in the food's basis unit, or nil when the item cannot be logged.
    private var basisAmount: Double? {
        guard !unavailable, let basis else { return nil }
        return try? FoodMath.resolve(basis: basis, servings: servings, quantity: quantity).get()
    }

    // The nutrients at the editor's amount, at full precision as a log converts them.
    var nutrients: Nutrients? {
        guard let amount = basisAmount, let per100 else { return nil }
        return per100.scaled(by: amount / 100)
    }

    // "50 g", "1 medium (118 g)", "2 × 1 slice (40 g)"
    var quantityText: String {
        if case .saved(let item) = source, unavailable || quantity == item.quantity {
            return Format.quantity(of: item.quantity, servingLabel: item.servingLabel, conversion: item.conversion)
        }
        var label: String?
        if case .serving(let id, _) = quantity { label = servings.first { $0.servingId == id }?.label }
        let conversion = basisAmount.map { Conversion(basis: basis ?? .mass, amount: $0, via: "serving") }
        return Format.quantity(of: quantity, servingLabel: label, conversion: conversion)
    }

    // The food the serving sheet shows, to change the amount. Nil when the item cannot be logged.
    var food: Food? {
        switch source {
        case .food(let food): return food
        case .saved(let item):
            guard !unavailable, let basis = item.basis, let per100 = item.per100 else { return nil }
            return Food(
                foodId: item.foodId, name: item.foodLabel, brand: nil, barcode: nil, basis: basis, per100: per100,
                servings: item.servings, source: .custom, sourceRevision: nil, foodRevision: item.foodRevision,
                preparation: "", qualityNotes: [], loggedBefore: true)
        }
    }

    // A kept item names its item_id, so the server keeps its saved food revision while the food and
    // quantity stay the same.
    var requestItem: SavedMealItemInput {
        var itemId: String?
        if case .saved(let item) = source { itemId = item.itemId }
        return SavedMealItemInput(itemId: itemId, foodId: foodId, quantity: quantity)
    }
}

extension Conversion {
    init(basis: Basis, amount: Double, via: String) {
        self.init(basis: basis, amount: amount, via: via, servingId: nil, gramsPerMl: nil)
    }
}

enum SavedMealMath {
    // summarisePreview of shared/src/totals.ts: an item that cannot be logged, or that lacks a value,
    // makes that total a minimum.
    static func totals(_ items: [Nutrients?]) -> PreviewTotals {
        let known = items.compactMap { $0 }
        let unavailable = items.count - known.count
        func total(_ key: NutrientKey) -> PreviewTotal {
            let values = known.compactMap { $0[key] }
            let unknown = known.count - values.count
            let sum = values.reduce(0, +)
            if unavailable == 0 && unknown == 0 { return .complete(sum) }
            return unknown + unavailable == items.count ? .unknown : .atLeast(sum)
        }
        return PreviewTotals(
            items: items.count, unavailableItems: unavailable,
            nutrients: PreviewNutrients(
                energyKcal: total(.energyKcal), proteinG: total(.proteinG), carbohydrateG: total(.carbohydrateG),
                fatG: total(.fatG)))
    }

    // True when the drafts are still exactly the saved meal's items, in order, at their amounts.
    static func keepsItems(_ drafts: [DraftItem], _ items: [SavedMealDetailItem]) -> Bool {
        guard drafts.count == items.count else { return false }
        return zip(drafts, items).allSatisfy { draft, item in
            guard case .saved(let saved) = draft.source else { return false }
            return saved.itemId == item.itemId && draft.quantity == item.quantity
        }
    }

    // "Protein is unknown for Greek style yogurt, so the protein total is a minimum."
    static func unknownNote(_ drafts: [DraftItem]) -> String? {
        let keys: [NutrientKey] = [.energyKcal, .proteinG, .carbohydrateG, .fatG]
        let parts = keys.compactMap { key -> (NutrientKey, String)? in
            let names = drafts.filter { !$0.unavailable && $0.nutrients != nil && $0.nutrients?[key] == nil }.map(\.name)
            return names.isEmpty ? nil : (key, Format.list(names))
        }
        guard let first = parts.first else { return nil }
        let sentence = parts.enumerated().map { index, part in
            index == 0
                ? "\(Format.label(part.0)) is unknown for \(part.1)"
                : "\(Format.label(part.0).lowercased()) for \(part.1)"
        }.joined(separator: "; ")
        return parts.count == 1
            ? "\(sentence), so the \(Format.label(first.0).lowercased()) total is a minimum."
            : "\(sentence), so those totals are minimums."
    }
}

// The words of savedMealError in web/src/lib/saved-meals.ts. The conflict notice says "somewhere
// else", as the approved board does, because the app has no tabs.
enum SavedMealErrorText {
    private static let messages: [String: String] = [
        "name_taken": "Another saved meal has this name. Choose a different name.",
        "saved_meal_limit": "You have 100 saved meals, the most allowed. Delete one first.",
        "version_conflict": "This saved meal changed somewhere else. Reload to see the latest version.",
        "not_found": "This saved meal no longer exists.",
        "item_not_found": "An item of this saved meal changed somewhere else. Reload to see the latest version.",
        "saved_meal_item_unavailable": "An item of this saved meal cannot be logged now. Replace the item first.",
    ]

    // Answers that mean the saved meal changed elsewhere, so the lists load again.
    static func isStale(_ error: Error) -> Bool {
        guard let code = (error as? APIError)?.code else { return false }
        return ["version_conflict", "not_found", "item_not_found", "saved_meal_item_unavailable"].contains(code)
    }

    static func describe(_ error: Error) -> String {
        if let code = (error as? APIError)?.code, let text = messages[code] { return text }
        return ErrorText.describe(error)
    }
}
