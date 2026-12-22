import Foundation

// Create a food, and the food and saved meal editors' routes: shared/src/mcp/tools.ts (createFood,
// createSavedMeal), shared/src/custom-foods.ts and shared/src/saved-meals.ts (edit, delete, detail).

enum ValuesPer: String, Codable, CaseIterable, Identifiable, Sendable {
    case per100g = "100g"
    case per100ml = "100ml"
    case serving

    var id: String { rawValue }

    var label: String {
        switch self {
        case .per100g: "100 g"
        case .per100ml: "100 ml"
        case .serving: "Serving"
        }
    }
}

struct ServingInput: Codable, Hashable, Sendable {
    var label: String
    var grams: Double?
    var ml: Double?
}

struct CreateFoodRequest: Encodable, Hashable, Sendable {
    var idempotencyKey = newIdempotencyKey()
    var name: String
    var brand: String?
    var barcode: String?
    var valuesPer: ValuesPer
    var nutrients: Nutrients
    var serving: ServingInput?
    var servings: [ServingInput]?
}

struct CreateFoodWarning: Codable, Hashable, Sendable {
    var code: String
    var nutrient: String?
    var value: Double
    var limit: Double?

    var text: String {
        switch code {
        case "sugars_above_carbohydrate": "Sugars are higher than carbohydrate"
        case "saturates_above_fat": "Saturates are higher than fat"
        default: "A value is not valid"
        }
    }
}

struct CreateFoodResult: Codable, Hashable, Sendable {
    var operationId: String
    var food: Food
    var warnings: [CreateFoodWarning]
}

// GET /api/foods/:id: one of the user's own foods. `per100` is unrounded, unlike the one in `food`.
struct CustomFoodDetail: Codable, Hashable, Sendable {
    var food: Food
    var per100: Nutrients
    var savedMeals: Int
    // The serving the values were typed for, or nil for per 100.
    var valuesPerServingId: String?
}

struct EditServingInput: Encodable, Hashable, Sendable {
    var servingId: String?
    var label: String
    var grams: Double?
    var ml: Double?
}

// PATCH /api/foods/:id. A nil brand or barcode is sent as null, which clears it. `nutrients` holds
// only the values that changed, with a null for one that was cleared.
struct EditFoodRequest: Encodable, Hashable, Sendable {
    var name: String
    var brand: String?
    var barcode: String?
    var servings: [EditServingInput]
    var nutrients: [NutrientKey: Double?]?
    // The position in `servings` of the serving the nutrients were typed for, or nil for per 100.
    var valuesPerServing: Int?

    private enum CodingKeys: String, CodingKey { case name, brand, barcode, servings, nutrients, valuesPerServing }

    private struct Key: CodingKey {
        var stringValue: String
        var intValue: Int? { nil }
        init(stringValue: String) { self.stringValue = stringValue }
        init?(intValue: Int) { nil }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(name, forKey: .name)
        try container.encode(brand, forKey: .brand)
        try container.encode(barcode, forKey: .barcode)
        try container.encode(servings, forKey: .servings)
        if let nutrients {
            var values = container.nestedContainer(keyedBy: Key.self, forKey: .nutrients)
            for (key, value) in nutrients { try values.encode(value, forKey: Key(stringValue: key.rawValue)) }
            try container.encode(valuesPerServing, forKey: .valuesPerServing)
        }
    }
}

struct DeleteFoodResult: Codable, Hashable, Sendable {
    var foodId: String
    var deleted: Bool
}

// A saved meal item in a create or edit: a food and one quantity. An edit names the item_id of an
// item the saved meal already has; a new item has none.
struct SavedMealItemInput: Encodable, Hashable, Sendable {
    var itemId: String?
    var foodId: String
    var quantity: Quantity

    private enum CodingKeys: String, CodingKey { case itemId, foodId }

    func encode(to encoder: Encoder) throws {
        try quantity.encode(to: encoder)
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encodeIfPresent(itemId, forKey: .itemId)
        try container.encode(foodId, forKey: .foodId)
    }
}

struct CreateSavedMealFromItemsRequest: Encodable, Hashable, Sendable {
    var idempotencyKey = newIdempotencyKey()
    var name: String
    var items: [SavedMealItemInput]
}

// PATCH /api/saved-meals/:id. No idempotency key: the version guards a repeat.
struct EditSavedMealRequest: Encodable, Hashable, Sendable {
    var version: Int
    var name: String?
    var items: [SavedMealItemInput]?
}

struct DeleteSavedMealRequest: Encodable, Hashable, Sendable {
    var version: Int
}

struct DeleteSavedMealResult: Codable, Hashable, Sendable {
    var savedMealId: String
    var version: Int
    var deleted: Bool
}

// GET /api/saved-meals/:id: each item also carries its food's live servings, basis and per 100, so
// the editor can preview any amount. They are empty and nil when the food can no longer be logged.
struct SavedMealDetailItem: Codable, Hashable, Identifiable, Sendable {
    var itemId: String
    var position: Int
    var foodId: String
    var foodLabel: String
    var servingLabel: String?
    var quantity: Quantity
    var foodRevision: String
    var revisionChanged: Bool
    var unavailable: String?
    var conversion: Conversion?
    var nutrients: Nutrients?
    var servings: [Serving]
    var basis: Basis?
    var per100: Nutrients?

    var id: String { itemId }
}

struct SavedMealDetail: Codable, Hashable, Identifiable, Sendable {
    var savedMealId: String
    var name: String
    var version: Int
    var items: [SavedMealDetailItem]
    var totals: PreviewTotals
    var loggable: Bool
    var createdAt: String
    var updatedAt: String

    var id: String { savedMealId }
}

extension CreateFoodRequest: IdempotentRequest {}
extension CreateSavedMealFromItemsRequest: IdempotentRequest {}
