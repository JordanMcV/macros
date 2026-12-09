import Foundation
import Testing
@testable import Macros

struct FoodsTests {
    private func object(_ value: some Encodable) throws -> [String: Any] {
        try JSONSerialization.jsonObject(with: JSON.encoder.encode(value)) as! [String: Any]
    }

    // MARK: Fixtures

    @Test func savedMealDetailCarriesTheFoodOfEachItem() throws {
        let detail = try Fixture.decode(SavedMealDetail.self, "saved-meal")
        let bread = try #require(detail.items.first)
        #expect(bread.basis == .mass)
        #expect(bread.per100?.energyKcal == 238)
        #expect(bread.servings.first?.grams == 40)
        #expect(detail.items.last?.basis == .volume)
    }

    @Test func createdFoodHasItsServingAndBarcode() throws {
        let result = try Fixture.decode(CreateFoodResult.self, "food-create")
        #expect(result.food.source == .custom)
        #expect(result.food.barcode == "5012345678900")
        #expect(result.food.servings.first?.grams == 30)
        #expect(result.warnings.isEmpty)
    }

    @Test func savedMealResultsDecode() throws {
        let created = try Fixture.decode(CreateSavedMealResult.self, "saved-meal-create")
        #expect(created.savedMeal.version == 1)
        let patched = try Fixture.decode(SavedMeal.self, "saved-meal-patch")
        #expect(patched.name == "Porridge with rye")
        #expect(patched.version == 2)
        #expect(patched.items.count == 2)
        let deleted = try Fixture.decode(DeleteSavedMealResult.self, "saved-meal-delete")
        #expect(deleted.deleted)
    }

    @Test func savedMealConflictCarriesTheCurrentVersion() throws {
        let error = LiveAPI.mapError(status: 409, data: try Fixture.data("error-saved-meal-version-conflict"))
        #expect(error == .server(status: 409, code: "version_conflict", currentVersion: 2))
        #expect(SavedMealErrorText.isStale(error))
    }

    // MARK: Requests

    @Test func editSendsKeptItemIdsAndFlatQuantities() throws {
        let body = EditSavedMealRequest(
            version: 3, name: nil,
            items: [
                SavedMealItemInput(itemId: "i1", foodId: "f1", quantity: .grams(50)),
                SavedMealItemInput(foodId: "f2", quantity: .serving(id: "s", count: 2)),
            ])
        let json = try object(body)
        #expect(json["version"] as? Int == 3)
        #expect(json.keys.contains("name") == false)
        let items = json["items"] as! [[String: Any]]
        #expect(items[0]["item_id"] as? String == "i1")
        #expect(items[0]["grams"] as? Double == 50)
        #expect(items[1].keys.contains("item_id") == false)
        #expect(items[1]["serving_id"] as? String == "s")
        #expect(items[1]["count"] as? Double == 2)
        #expect(items[1].keys.contains("food_revision") == false)
    }

    @Test func renameLeavesOutTheItems() throws {
        let json = try object(EditSavedMealRequest(version: 1, name: "Lunch"))
        #expect(json["name"] as? String == "Lunch")
        #expect(json.keys.contains("items") == false)
        let delete = try object(DeleteSavedMealRequest(version: 4))
        #expect(delete.count == 1 && delete["version"] as? Int == 4)
    }

    @Test func createFoodPerServingSendsTheServing() throws {
        var form = CreateFoodForm()
        form.name = " Flapjack "
        form.valuesPer = .serving
        form.values[.energyKcal] = "180"
        form.values[.fatG] = "7,5"
        #expect(form.problem == "Name and energy are required, and the serving with its size.")
        form.servingLabel = "1 bar"
        form.servingSize = "45"
        #expect(form.problem == nil)
        let json = try object(form.request())
        #expect(json["name"] as? String == "Flapjack")
        #expect(json["values_per"] as? String == "serving")
        #expect((json["serving"] as? [String: Any])?["grams"] as? Double == 45)
        #expect(json.keys.contains("servings") == false)
        #expect(json.keys.contains("brand") == false)
        let nutrients = json["nutrients"] as! [String: Any]
        #expect(nutrients["fat_g"] as? Double == 7.5)
        #expect(nutrients.keys.contains("protein_g") == false)
    }

    @Test func createFoodPer100mlAddsAnOptionalServingInMillilitres() throws {
        var form = CreateFoodForm()
        form.name = "Oat drink"
        form.valuesPer = .per100ml
        form.values[.energyKcal] = "46"
        form.servingLabel = "1 glass"
        form.servingSize = "250"
        let json = try object(form.request())
        let servings = json["servings"] as! [[String: Any]]
        #expect(servings[0]["ml"] as? Double == 250)
        #expect(json.keys.contains("serving") == false)
    }

    @Test func createFoodChecksTheBarcodeAndNumbers() {
        var form = CreateFoodForm()
        form.name = "Rye"
        form.values[.energyKcal] = "240"
        form.barcode = "1234"
        #expect(form.problem == "A barcode has 8 to 14 digits.")
        form.barcode = "12345678"
        let limits = "Enter each value as a number from 0 to 2,000, or to 10,000 for energy."
        form.values[.saltG] = "-1"
        #expect(form.problem == limits)
        form.values[.saltG] = "nan"
        #expect(form.problem == limits)
        form.values[.saltG] = "2000"
        #expect(form.problem == nil)
        form.values[.saltG] = "2000.5"
        #expect(form.problem == limits)
        form.values[.saltG] = ""
        form.values[.energyKcal] = "10000"
        #expect(form.problem == nil)
        form.values[.energyKcal] = "10001"
        #expect(form.problem == limits)
        form.values[.energyKcal] = "inf"
        #expect(form.problem == "Name and energy are required.")
        form.values[.energyKcal] = "240"
        form.servingSize = "2001"
        #expect(form.problem == "Enter the serving size as a number above 0 and up to 2,000.")
        form.servingSize = ""
        #expect(form.problem == nil)
        #expect(CreateFoodForm(barcode: "12345678").touched == false)
        #expect(form.touched)
    }

    // MARK: Editor

    @Test func draftsPreviewAtFullPrecision() throws {
        let detail = try Fixture.decode(SavedMealDetail.self, "saved-meal")
        var bread = DraftItem(saved: detail.items[0])
        #expect(Format.kcal(bread.nutrients?.energyKcal ?? 0) == "190")
        #expect(bread.quantityText == "2 × 1 slice (40 g)")
        guard case .serving(let id, _) = bread.quantity else { Issue.record("Expected a serving"); return }
        bread.quantity = .serving(id: id, count: 3)
        #expect(abs((bread.nutrients?.energyKcal ?? 0) - 285.6) < 0.001)
        #expect(bread.quantityText == "3 × 1 slice (40 g)")
        #expect(bread.requestItem.itemId == detail.items[0].itemId)
    }

    @Test func editingAnItemKeepsItsSavedUnit() throws {
        let detail = try Fixture.decode(SavedMealDetail.self, "saved-meal")
        let drink = try #require(DraftItem(saved: detail.items[1]).food)
        #expect(drink.basis == .volume)
        let (unit, amount) = FoodUnit.start(for: drink, last: .grams(250), keepsUnit: true)
        #expect(unit == .otherBasis && amount == 250)
        #expect(unit.quantity(amount, basis: drink.basis) == .grams(250))
        #expect(FoodUnit.start(for: drink, last: .millilitres(200), keepsUnit: true).0 == .basis)
        let logging = FoodUnit.start(for: drink, last: .grams(250))
        #expect(logging.0 == .serving(drink.servings[0].servingId) && logging.1 == 1)
    }

    @Test func keepsItemsNoticesAmountOrderAndRemoval() throws {
        let detail = try Fixture.decode(SavedMealDetail.self, "saved-meal")
        var drafts = detail.items.map(DraftItem.init(saved:))
        #expect(SavedMealMath.keepsItems(drafts, detail.items))
        drafts[1].quantity = .millilitres(250)
        #expect(!SavedMealMath.keepsItems(drafts, detail.items))
        drafts = detail.items.map(DraftItem.init(saved:))
        #expect(!SavedMealMath.keepsItems(drafts.reversed(), detail.items))
        #expect(!SavedMealMath.keepsItems(Array(drafts.prefix(1)), detail.items))
    }

    @Test func totalsAreMinimumsWithUnknownOrUnavailableItems() {
        let full = Nutrients(energyKcal: 100, fatG: 1, carbohydrateG: 10, proteinG: 5)
        let noProtein = Nutrients(energyKcal: 50, fatG: 1, carbohydrateG: 5)
        let complete = SavedMealMath.totals([full, full])
        #expect(complete.nutrients.energyKcal == .complete(200))
        let partial = SavedMealMath.totals([full, noProtein])
        #expect(partial.nutrients.proteinG == .atLeast(5))
        #expect(partial.nutrients.energyKcal == .complete(150))
        let unavailable = SavedMealMath.totals([full, nil])
        #expect(unavailable.unavailableItems == 1)
        #expect(unavailable.nutrients.energyKcal == .atLeast(100))
        #expect(SavedMealMath.totals([noProtein]).nutrients.proteinG == .unknown)
        #expect(SavedMealMath.totals([]).nutrients.energyKcal == .complete(0))
    }

    @Test func unknownNoteNamesTheItems() {
        let food = Food(
            foodId: "f", name: "Greek style yogurt", brand: nil, barcode: nil, basis: .mass,
            per100: Nutrients(energyKcal: 90, fatG: 5, carbohydrateG: 4), servings: [], source: .custom, sourceRevision: nil,
            foodRevision: "r", preparation: "", qualityNotes: [], loggedBefore: false)
        let note = SavedMealMath.unknownNote([DraftItem(food: food, quantity: .grams(150))])
        #expect(note == "Protein is unknown for Greek style yogurt, so the protein total is a minimum.")
    }
}
