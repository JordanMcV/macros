#if DEBUG
import Foundation

// Sample mode's own foods and saved meals, which the Foods tab and the saved meal editor change.
actor SampleFoods {
    static let shared = SampleFoods()

    private static func id(_ n: Int) -> String { String(format: "00000000-0000-4000-8000-%012d", n) }
    static let editedFoodId = id(503)
    static let savedMealIds = [id(400), id(401), id(402), id(403)]

    private var mine: [Food]
    private var meals: [SavedMealDetail]

    init() {
        func food(_ n: Int, _ name: String, _ brand: String?, _ per100: Nutrients, basis: Basis = .mass, servings: [Serving] = []) -> Food {
            Food(
                foodId: Self.id(n), name: name, brand: brand, barcode: nil, basis: basis, per100: per100, servings: servings,
                source: .custom, sourceRevision: nil, foodRevision: "c\(n)", preparation: "as_sold",
                qualityNotes: ["Your custom food"], loggedBefore: true)
        }
        mine = [
            food(500, "Protein porridge", "Homemade", Nutrients(energyKcal: 142, fatG: 3.1, carbohydrateG: 19.4, proteinG: 9.8),
                 servings: [Serving(servingId: Self.id(5000), label: "1 bowl", grams: 300, ml: nil)]),
            food(501, "Chicken and rice bowl", "Homemade", Nutrients(energyKcal: 156, fatG: 4.2, carbohydrateG: 18, proteinG: 11.5)),
            food(502, "Overnight oats", "Homemade", Nutrients(energyKcal: 171, fatG: 5.1, carbohydrateG: 24, proteinG: 7.2)),
            food(503, "Brennans wholemeal bread", "Brennans", Nutrients(energyKcal: 238, fatG: 3.2, carbohydrateG: 38.1, proteinG: 11.4),
                 servings: [Serving(servingId: Self.id(5030), label: "1 slice", grams: 40, ml: nil)]),
            food(504, "Greek yoghurt 0%", "Glenisk", Nutrients(energyKcal: 57, fatG: 0.2, carbohydrateG: 3.6, proteinG: 10.3)),
            food(505, "Flat white", "Homemade", Nutrients(energyKcal: 48, fatG: 1.8, carbohydrateG: 4.6, proteinG: 3.3), basis: .volume),
        ]
        let foods = SampleData.foods + mine
        func find(_ name: String) -> Food { foods.first { $0.name == name }! }
        func serving(_ food: Food, _ count: Double = 1) -> Quantity { .serving(id: food.servings[0].servingId, count: count) }
        let oats = find("Porridge oats"), milk = find("Semi-skimmed milk"), banana = find("Banana")
        let bread = find("Brennans wholemeal bread"), yogurt = find("Greek yoghurt 0%"), bowl = find("Chicken and rice bowl")
        meals = [
            Self.meal(0, "Porridge breakfast", [(oats, .grams(50)), (milk, .millilitres(200)), (banana, serving(banana))]),
            Self.meal(1, "Chicken soup lunch", [(bowl, .grams(350)), (bread, serving(bread)), (nil, .grams(400))]),
            Self.meal(2, "Gym shake", [(milk, .millilitres(300)), (banana, serving(banana))]),
            Self.meal(3, "Toast and yoghurt", [(bread, serving(bread, 2)), (yogurt, .grams(150))]),
        ]
    }

    // A nil food is an item whose food is no longer available.
    private static func meal(_ n: Int, _ name: String, _ items: [(Food?, Quantity)]) -> SavedMealDetail {
        let detailItems = items.enumerated().map { index, pair in
            item(position: index, food: pair.0, quantity: pair.1)
        }
        return SavedMealDetail(
            savedMealId: Self.savedMealIds[n], name: name, version: 1, items: detailItems,
            totals: SavedMealMath.totals(detailItems.map(\.nutrients)), loggable: !detailItems.contains { $0.unavailable != nil },
            createdAt: "", updatedAt: "")
    }

    private static func item(position: Int, food: Food?, quantity: Quantity, itemId: String? = nil) -> SavedMealDetailItem {
        let id = itemId ?? UUID().uuidString.lowercased()
        guard let food else {
            return SavedMealDetailItem(
                itemId: id, position: position, foodId: Self.id(999), foodLabel: "Chicken and bacon soup", servingLabel: nil,
                quantity: quantity, foodRevision: "gone", revisionChanged: false, unavailable: "food_unavailable",
                conversion: nil, nutrients: nil, servings: [], basis: nil, per100: nil)
        }
        let amount = (try? FoodMath.resolve(basis: food.basis, servings: food.servings, quantity: quantity).get()) ?? 0
        var servingLabel: String?
        if case .serving(let servingId, _) = quantity { servingLabel = food.servings.first { $0.servingId == servingId }?.label }
        return SavedMealDetailItem(
            itemId: id, position: position, foodId: food.foodId, foodLabel: food.name, servingLabel: servingLabel,
            quantity: quantity, foodRevision: food.foodRevision, revisionChanged: false, unavailable: nil,
            conversion: Conversion(basis: food.basis, amount: amount, via: "serving"),
            nutrients: food.per100.scaled(by: amount / 100), servings: food.servings, basis: food.basis, per100: food.per100)
    }

    func myFoods() -> [Food] { mine }

    func savedMeals() -> [SavedMeal] { meals.map(Self.listed) }

    func savedMeal(_ id: String) throws -> SavedMealDetail {
        guard let meal = meals.first(where: { $0.savedMealId == id }) else { throw Self.notFound }
        return meal
    }

    func createFood(_ body: CreateFoodRequest) -> CreateFoodResult {
        let factor: Double = body.valuesPer == .serving ? 100 / (body.serving?.grams ?? body.serving?.ml ?? 100) : 1
        let servings = ([body.serving].compactMap { $0 } + (body.servings ?? [])).enumerated().map { index, serving in
            Serving(servingId: UUID().uuidString.lowercased(), label: serving.label, grams: serving.grams, ml: serving.ml)
        }
        let food = Food(
            foodId: UUID().uuidString.lowercased(), name: body.name, brand: body.brand, barcode: body.barcode,
            basis: body.valuesPer == .per100ml || body.serving?.ml != nil ? .volume : .mass, per100: body.nutrients.scaled(by: factor),
            servings: servings, source: .custom, sourceRevision: nil, foodRevision: UUID().uuidString, preparation: "as_sold",
            qualityNotes: ["Your custom food"], loggedBefore: false)
        mine.insert(food, at: 0)
        var warnings: [CreateFoodWarning] = []
        if let saturates = body.nutrients.saturatesG, let fat = body.nutrients.fatG, saturates > fat {
            warnings.append(CreateFoodWarning(code: "saturates_above_fat", nutrient: "saturates_g", value: saturates, limit: fat))
        }
        return CreateFoodResult(operationId: UUID().uuidString.lowercased(), food: food, warnings: warnings)
    }

    func customFood(_ id: String) throws -> CustomFoodDetail {
        guard let food = mine.first(where: { $0.foodId == id }) else { throw Self.notFound }
        let uses = meals.count { $0.items.contains { $0.foodId == id } }
        return CustomFoodDetail(food: food, per100: food.per100, savedMeals: uses, valuesPer: food.servings.isEmpty ? .hundred : .serving)
    }

    func editFood(_ id: String, _ body: EditFoodRequest) throws -> CustomFoodDetail {
        guard let index = mine.firstIndex(where: { $0.foodId == id }) else { throw Self.notFound }
        mine[index].name = body.name
        mine[index].brand = body.brand
        mine[index].barcode = body.barcode
        mine[index].servings = body.servings.map {
            Serving(servingId: $0.servingId ?? UUID().uuidString.lowercased(), label: $0.label, grams: $0.grams, ml: $0.ml)
        }
        for (key, value) in body.nutrients ?? [:] { mine[index].per100[key] = value }
        reloadMeals(using: id)
        return try customFood(id)
    }

    func deleteFood(_ id: String) throws -> DeleteFoodResult {
        guard let index = mine.firstIndex(where: { $0.foodId == id }) else { throw Self.notFound }
        mine.remove(at: index)
        reloadMeals(using: id)
        return DeleteFoodResult(foodId: id, deleted: true)
    }

    private func reloadMeals(using foodId: String) {
        let food = mine.first { $0.foodId == foodId }
        for index in meals.indices where meals[index].items.contains(where: { $0.foodId == foodId }) {
            meals[index].items = meals[index].items.map {
                $0.foodId == foodId ? Self.item(position: $0.position, food: food, quantity: $0.quantity, itemId: $0.itemId) : $0
            }
            meals[index].totals = SavedMealMath.totals(meals[index].items.map(\.nutrients))
            meals[index].loggable = !meals[index].items.contains { $0.unavailable != nil }
            meals[index].version += 1
        }
    }

    func create(_ body: CreateSavedMealFromItemsRequest) throws -> CreateSavedMealResult {
        guard !meals.contains(where: { $0.name == body.name }) else { throw Self.error(409, "name_taken") }
        var detail = SavedMealDetail(
            savedMealId: UUID().uuidString.lowercased(), name: body.name, version: 1, items: [],
            totals: SavedMealMath.totals([]), loggable: true, createdAt: "", updatedAt: "")
        detail = rebuilt(detail, body.items)
        meals.insert(detail, at: 0)
        return CreateSavedMealResult(operationId: UUID().uuidString.lowercased(), savedMeal: Self.listed(detail), quickAddEntryIds: [])
    }

    func edit(_ id: String, _ body: EditSavedMealRequest) throws -> SavedMeal {
        guard let index = meals.firstIndex(where: { $0.savedMealId == id }) else { throw Self.notFound }
        guard meals[index].version == body.version else { throw Self.conflict(meals[index].version) }
        var detail = meals[index]
        if let name = body.name {
            guard !meals.contains(where: { $0.name == name && $0.savedMealId != id }) else { throw Self.error(409, "name_taken") }
            detail.name = name
        }
        if let items = body.items { detail = rebuilt(detail, items) }
        detail.version += 1
        meals[index] = detail
        return Self.listed(detail)
    }

    func delete(_ id: String, _ body: DeleteSavedMealRequest) throws -> DeleteSavedMealResult {
        guard let index = meals.firstIndex(where: { $0.savedMealId == id }) else { throw Self.notFound }
        guard meals[index].version == body.version else { throw Self.conflict(meals[index].version) }
        meals.remove(at: index)
        return DeleteSavedMealResult(savedMealId: id, version: body.version + 1, deleted: true)
    }

    private func rebuilt(_ detail: SavedMealDetail, _ inputs: [SavedMealItemInput]) -> SavedMealDetail {
        let foods = SampleData.foods + mine
        var detail = detail
        detail.items = inputs.enumerated().map { index, input in
            if let itemId = input.itemId, let kept = detail.items.first(where: { $0.itemId == itemId }), kept.quantity == input.quantity,
                kept.foodId == input.foodId
            {
                var kept = kept
                kept.position = index
                return kept
            }
            return Self.item(position: index, food: foods.first { $0.foodId == input.foodId }, quantity: input.quantity, itemId: input.itemId)
        }
        detail.totals = SavedMealMath.totals(detail.items.map(\.nutrients))
        detail.loggable = !detail.items.contains { $0.unavailable != nil }
        return detail
    }

    private static func listed(_ detail: SavedMealDetail) -> SavedMeal {
        SavedMeal(
            savedMealId: detail.savedMealId, name: detail.name, version: detail.version,
            items: detail.items.map {
                SavedMealItem(
                    itemId: $0.itemId, position: $0.position, foodId: $0.foodId, foodLabel: $0.foodLabel,
                    servingLabel: $0.servingLabel, quantity: $0.quantity, foodRevision: $0.foodRevision,
                    revisionChanged: $0.revisionChanged, unavailable: $0.unavailable, conversion: $0.conversion,
                    nutrients: $0.nutrients)
            },
            totals: detail.totals, loggable: detail.loggable, createdAt: detail.createdAt, updatedAt: detail.updatedAt)
    }

    private static func error(_ status: Int, _ code: String) -> APIError { .server(status: status, code: code, currentVersion: nil) }
    private static var notFound: APIError { error(404, "not_found") }
    private static func conflict(_ version: Int) -> APIError { .server(status: 409, code: "version_conflict", currentVersion: version) }
}

extension SampleAPI {
    func createFood(_ body: CreateFoodRequest) async throws -> CreateFoodResult { await SampleFoods.shared.createFood(body) }

    func customFood(_ id: String) async throws -> CustomFoodDetail { try await SampleFoods.shared.customFood(id) }

    func editFood(_ id: String, _ body: EditFoodRequest) async throws -> CustomFoodDetail {
        try await SampleFoods.shared.editFood(id, body)
    }

    func deleteFood(_ id: String) async throws -> DeleteFoodResult { try await SampleFoods.shared.deleteFood(id) }

    func savedMeal(_ id: String) async throws -> SavedMealDetail { try await SampleFoods.shared.savedMeal(id) }

    func createSavedMeal(items body: CreateSavedMealFromItemsRequest) async throws -> CreateSavedMealResult {
        try await SampleFoods.shared.create(body)
    }

    func editSavedMeal(_ id: String, _ body: EditSavedMealRequest) async throws -> SavedMeal {
        try await SampleFoods.shared.edit(id, body)
    }

    func deleteSavedMeal(_ id: String, _ body: DeleteSavedMealRequest) async throws -> DeleteSavedMealResult {
        try await SampleFoods.shared.delete(id, body)
    }
}
#endif
