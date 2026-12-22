import Foundation
import Testing
@testable import Macros

struct EditFoodFormTests {
    private func object(_ value: some Encodable) throws -> [String: Any] {
        try JSONSerialization.jsonObject(with: JSON.encoder.encode(value)) as! [String: Any]
    }

    // 6 pieces of 162 g hold 450 kcal, 25 g fat; no value for salt.
    private func rings(per serving: String? = "six") throws -> CustomFoodDetail {
        var detail = try Fixture.decode(CustomFoodDetail.self, "food-detail")
        detail.food.name = "Rocket Rings"
        detail.food.brand = "Eddie's"
        detail.food.barcode = nil
        detail.food.basis = .mass
        detail.food.servings = [
            Serving(servingId: "six", label: "6 piece", grams: 162, ml: nil),
            Serving(servingId: "one", label: "1 ring", grams: 27, ml: nil),
        ]
        detail.per100 = Nutrients(energyKcal: 450 / 1.62, fatG: 25 / 1.62)
        detail.valuesPerServingId = serving
        return detail
    }

    @Test func opensOnWhatTheValuesWereTypedPer() throws {
        let serving = EditFoodForm(try rings())
        #expect(serving.per == .serving("six"))
        #expect(serving.label(serving.per) == "6 piece")
        #expect(serving.texts[.energyKcal] == "450")
        #expect(serving.texts[.saltG] == nil)
        #expect(!serving.dirty)

        let one = EditFoodForm(try rings(per: "one"))
        #expect(one.per == .serving("one"))
        #expect(one.texts[.energyKcal] == "75")

        let hundred = EditFoodForm(try rings(per: nil))
        #expect(hundred.per == .hundred)
        #expect(hundred.texts[.energyKcal] == "277.78")
        #expect(!hundred.dirty)
    }

    @Test func changingWhatValuesArePerIsNotAnEdit() throws {
        var form = EditFoodForm(try rings())
        form.choose(.serving("one"))
        #expect(form.texts[.energyKcal] == "75")
        form.choose(.hundred)
        form.choose(.serving("six"))
        #expect(form.texts[.fatG] == "25")
        #expect(!form.dirty)
    }

    @Test func renameSendsNoNutrientsAndClearsTheBrandWithNull() throws {
        var form = EditFoodForm(try rings())
        form.name = "  Onion rings "
        form.brand = ""
        #expect(form.dirty && form.problem == nil)
        let body = try object(form.request())
        #expect(body["name"] as? String == "Onion rings")
        #expect(body["brand"] is NSNull)
        #expect(body["barcode"] is NSNull)
        #expect(body["nutrients"] == nil)
        #expect(body["values_per_serving"] == nil)
        let servings = try #require(body["servings"] as? [[String: Any]])
        #expect(servings.map { $0["serving_id"] as? String } == ["six", "one"])
    }

    @Test func onlyATypedValueIsSentAndPer100() throws {
        var form = EditFoodForm(try rings())
        form.type("486", for: .energyKcal)
        let request = form.request()
        let energy = try #require(request.nutrients?[.energyKcal] ?? nil)
        #expect(abs(energy - 300) < 1e-9)
        #expect(request.nutrients?.count == 1)
        let sent = try #require(try object(request)["nutrients"] as? [String: Any])
        #expect(Array(sent.keys) == ["energy_kcal"])

        form.choose(.hundred)
        #expect(try object(form.request())["values_per_serving"] is NSNull)
        #expect(request.valuesPerServing == 0)
    }

    @Test func resizingTheServingKeepsTheValuesShown() throws {
        var form = EditFoodForm(try rings())
        form.resize("six", to: "")
        #expect(form.problem != nil)
        form.resize("six", to: "180")
        #expect(form.texts[.energyKcal] == "450")
        let request = form.request()
        let energy = try #require(request.nutrients?[.energyKcal] ?? nil)
        #expect(abs(energy - 250) < 1e-9)
        #expect(request.servings.first == EditServingInput(servingId: "six", label: "6 piece", grams: 180, ml: nil))
    }

    @Test func resizingAnotherServingLeavesTheNutrients() throws {
        var form = EditFoodForm(try rings())
        form.resize("one", to: "30")
        #expect(form.request().nutrients == nil)
        #expect(form.texts[.energyKcal] == "450")
    }

    @Test func removingTheServingInUseGoesBackTo100() throws {
        var form = EditFoodForm(try rings())
        form.removeServing("six")
        #expect(form.per == .hundred)
        #expect(form.texts[.energyKcal] == "277.78")
        #expect(form.request().nutrients == nil)
        #expect(form.request().servings.map(\.servingId) == ["one"])
    }

    // Typing 162 down to nothing passes 16 and 1, which are valid sizes.
    @Test func aHalfTypedSizeNeverScalesTheValues() throws {
        for finish in [{ (form: inout EditFoodForm) in form.removeServing("six") }, { $0.choose(.hundred) }] {
            var form = EditFoodForm(try rings())
            for size in ["16", "1", ""] { form.resize("six", to: size) }
            finish(&form)
            #expect(form.per == .hundred)
            #expect(form.texts[.energyKcal] == "277.78")
        }
        var form = EditFoodForm(try rings())
        form.resize("six", to: "1")
        form.removeServing("six")
        #expect(form.request().nutrients == nil)
    }

    @Test func badTextSurvivesAChangeOfValuesPer() throws {
        var form = EditFoodForm(try rings())
        form.type(".", for: .fatG)
        form.choose(.hundred)
        #expect(form.texts[.fatG] == ".")
        #expect(form.problem != nil)
    }

    @Test func aServingWithBothSizesKeepsItsDensity() throws {
        var detail = try rings()
        detail.food.basis = .volume
        detail.food.servings = [Serving(servingId: "glass", label: "1 glass", grams: 258, ml: 250)]
        detail.valuesPerServingId = "glass"
        var form = EditFoodForm(detail)
        #expect(form.servings[0].unit == "ml")
        #expect(form.per == .serving("glass"))
        #expect(form.request().servings == [EditServingInput(servingId: "glass", label: "1 glass", grams: 258, ml: 250)])
        form.resize("glass", to: "500")
        #expect(form.request().servings == [EditServingInput(servingId: "glass", label: "1 glass", grams: 516, ml: 500)])
    }

    @Test func theHiddenSizeHasTheSameLimit() throws {
        var detail = try rings()
        detail.food.basis = .volume
        detail.food.servings = [Serving(servingId: "tub", label: "Tub", grams: 260, ml: 250)]
        var form = EditFoodForm(detail)
        form.resize("tub", to: "2000")
        #expect(form.problem != nil)
        form.resize("tub", to: "1900")
        #expect(form.problem == nil)

        detail.food.servings = [Serving(servingId: "tub", label: "Tub", grams: 240, ml: 240)]
        form = EditFoodForm(detail)
        form.resize("tub", to: "2000")
        #expect(form.request().servings == [EditServingInput(servingId: "tub", label: "Tub", grams: 2000, ml: 2000)])
    }

    @Test func recognisesASaveWhoseAnswerWasLost() throws {
        let before = try rings()
        var form = EditFoodForm(before)
        form.name = "Hoops"
        form.resize("six", to: "180")
        let request = form.request()
        var now = before
        now.food.loggedBefore.toggle()
        now.savedMeals += 1
        #expect(!EditFoodForm.applied(request, to: now))
        now.food.name = "Hoops"
        now.food.servings[0] = Serving(servingId: "new", label: "6 piece", grams: 180, ml: nil)
        #expect(!EditFoodForm.applied(request, to: now))
        now.per100.energyKcal = 250
        now.per100.fatG = 25 / 1.8
        #expect(EditFoodForm.applied(request, to: now))
    }

    @Test func anAddedServingNeedsANameAndASize() throws {
        var form = EditFoodForm(try rings())
        let id = form.addServing()
        #expect(form.dirty && form.problem != nil)
        form.servings[2].label = "Half"
        form.resize(id, to: "81")
        #expect(form.problem == nil)
        #expect(form.request().servings.last == EditServingInput(servingId: nil, label: "Half", grams: 81, ml: nil))
    }

    @Test func namesWhatStopsASave() throws {
        let clean = EditFoodForm(try rings())
        var form = clean
        form.name = " "
        #expect(form.problem != nil)
        form = clean
        form.type("", for: .energyKcal)
        #expect(form.dirty && form.problem != nil)
        form = clean
        form.type("abc", for: .fatG)
        #expect(form.dirty && form.problem != nil)
        form = clean
        form.type("5000", for: .fatG)
        #expect(form.problem != nil)
        form = clean
        form.barcode = "123"
        #expect(form.problem != nil)
        form = clean
        form.type("", for: .fatG)
        #expect(form.problem == nil)
        let sent = try #require(try object(form.request())["nutrients"] as? [String: Any])
        #expect(sent["fat_g"] is NSNull)
    }

    @Test func deleteMessageCountsSavedMeals() {
        #expect(!FoodEditorText.deleteMessage(savedMeals: 0).contains("saved meal"))
        #expect(FoodEditorText.deleteMessage(savedMeals: 1).contains("1 saved meal uses this food"))
        #expect(FoodEditorText.deleteMessage(savedMeals: 2).contains("2 saved meals use this food"))
    }
}
